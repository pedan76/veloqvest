import { RIDE_STATES } from './rideState.js'
import { cleanUserKey, normalizeRideRecord, ridesHaveSamePayload } from './rideValidation.js'
import {
  hasIndexedDb,
  idbGetAllForOwner,
  idbGetMeta,
  idbGetRecord,
  idbPutMeta,
  idbPutRecordVerified,
  getTombstoneMapForOwner,
  recordTombstone,
  saveConflictRecord
} from './rideRepository.js'

const IDB_NAME_V2 = 'vq_offline_store_v2'
const IDB_STORE_V2 = 'queues'

export const HISTORICAL_LOCAL_PREFIXES = Object.freeze({
  V1: 'vq_offline_rides_',
  V2_QUEUE: 'vq_offline_rides_queue_v2_',
  V2_QUARANTINE: 'vq_offline_quarantine_v2_',
  V3_QUEUE: 'vq_offline_queue_v3_',
  V3_QUARANTINE: 'vq_offline_quarantine_v3_',
  V3_TOMBSTONES: 'vq_offline_tombstones_v3_',
  V3_MIG_DONE: 'vq_offline_migrated_v3_'
})

/**
 * Strictly distinguishes:
 * - 'empty': readable and empty
 * - 'ok': readable and contains array items
 * - 'unavailable': localStorage missing or throws SecurityError
 * - 'corrupted': invalid JSON or non-array (preserved in backup key!)
 */
function readLocalSourceStrict(storageKey) {
  if (typeof localStorage === 'undefined') {
    return { status: 'unavailable', items: [] }
  }
  let raw = null
  try {
    raw = localStorage.getItem(storageKey)
  } catch (err) {
    return { status: 'read_error', items: [], error: err?.message || 'localStorage read failed' }
  }
  if (raw === null || raw === undefined) {
    return { status: 'empty', items: [] }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return { status: 'corrupted', items: [], raw }
    }
    return { status: parsed.length > 0 ? 'ok' : 'empty', items: parsed }
  } catch (err) {
    return { status: 'corrupted', items: [], raw, error: err?.message || 'JSON parse failed' }
  }
}

/**
 * Strictly distinguishes read success (empty/ok) vs unavailable vs read_error on legacy IDB v2.
 * NEVER converts read_error into empty array!
 */
function readLegacyV2IdbStrict(storageKey) {
  if (!hasIndexedDb()) {
    return Promise.resolve({ status: 'unavailable', items: [] })
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME_V2, 1)
      req.onupgradeneeded = () => {
        try {
          const db = req.result
          if (!db.objectStoreNames.contains(IDB_STORE_V2)) {
            db.createObjectStore(IDB_STORE_V2, { keyPath: 'storageKey' })
          }
        } catch {}
      }
      req.onsuccess = () => {
        try {
          const db = req.result
          if (!db.objectStoreNames.contains(IDB_STORE_V2)) {
            resolve({ status: 'empty', items: [] })
            return
          }
          const tx = db.transaction(IDB_STORE_V2, 'readonly')
          const getReq = tx.objectStore(IDB_STORE_V2).get(storageKey)
          getReq.onsuccess = () => {
            const val = getReq.result
            if (!val) {
              resolve({ status: 'empty', items: [] })
              return
            }
            if (!Array.isArray(val.items)) {
              resolve({ status: 'corrupted', items: [] })
              return
            }
            resolve({ status: val.items.length > 0 ? 'ok' : 'empty', items: val.items })
          }
          getReq.onerror = () => resolve({ status: 'read_error', items: [], error: getReq.error?.message || 'IDB v2 get error' })
        } catch (err) {
          resolve({ status: 'read_error', items: [], error: err?.message || 'IDB v2 tx error' })
        }
      }
      req.onerror = () => resolve({ status: 'read_error', items: [], error: req.error?.message || 'IDB v2 open error' })
    } catch (err) {
      resolve({ status: 'read_error', items: [], error: err?.message || 'IDB v2 exception' })
    }
  })
}

function deleteLegacyV2IdbKey(storageKey) {
  if (!hasIndexedDb()) return Promise.resolve(false)
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME_V2, 1)
      req.onsuccess = () => {
        try {
          const db = req.result
          if (!db.objectStoreNames.contains(IDB_STORE_V2)) {
            resolve(true)
            return
          }
          const tx = db.transaction(IDB_STORE_V2, 'readwrite')
          tx.objectStore(IDB_STORE_V2).delete(storageKey)
          tx.oncomplete = () => resolve(true)
          tx.onerror = () => resolve(false)
        } catch {
          resolve(false)
        }
      }
      req.onerror = () => resolve(false)
    } catch {
      resolve(false)
    }
  })
}

/**
 * 10-step idempotent migration from all legacy localStorage & IndexedDB v2 formats
 * into authoritative IndexedDB v3 (`vq_offline_store_v3`).
 * - Never marks migration complete if ANY source failed to read or IDB is unavailable.
 * - Preserves conflicts in `conflicts` store and quarantined status over pending.
 * - Respects synced/deleted tombstones so synced rides never resurrect.
 */
export async function migrateLegacyRides(userId = null) {
  const ownerId = cleanUserKey(userId)
  if (!hasIndexedDb()) {
    return { ok: false, incomplete: true, migrated: 0, error: 'IndexedDB недоступна для миграции' }
  }

  const metaKey = `migration_v25_done::${ownerId}`
  let metaDone = null
  try {
    metaDone = await idbGetMeta(metaKey)
  } catch (err) {
    return { ok: false, incomplete: true, migrated: 0, error: err?.message || 'Не удалось прочитать статус миграции' }
  }

  const localSources = [
    { key: `${HISTORICAL_LOCAL_PREFIXES.V1}${ownerId}`, defaultStatus: RIDE_STATES.PENDING },
    { key: `${HISTORICAL_LOCAL_PREFIXES.V2_QUEUE}${ownerId}`, defaultStatus: RIDE_STATES.PENDING },
    { key: `${HISTORICAL_LOCAL_PREFIXES.V2_QUARANTINE}${ownerId}`, defaultStatus: RIDE_STATES.QUARANTINED },
    { key: `${HISTORICAL_LOCAL_PREFIXES.V3_QUEUE}${ownerId}`, defaultStatus: RIDE_STATES.PENDING },
    { key: `${HISTORICAL_LOCAL_PREFIXES.V3_QUARANTINE}${ownerId}`, defaultStatus: RIDE_STATES.QUARANTINED }
  ]
  const legacyTombstoneKey = `${HISTORICAL_LOCAL_PREFIXES.V3_TOMBSTONES}${ownerId}`

  // Fast exit ONLY if metaDone is recorded AND no uncleaned legacy localStorage keys remain
  const anyLocalLeft =
    typeof localStorage !== 'undefined' &&
    localSources.some((s) => {
      try {
        return localStorage.getItem(s.key) !== null
      } catch {
        return true
      }
    })
  if (metaDone && !anyLocalLeft) {
    return { ok: true, migrated: 0, alreadyCompleted: true }
  }

  // Stage 1-3: Read all sources strictly
  const collected = []
  const cleanableLocalKeys = []
  const cleanableV2IdbKeys = []
  let hadReadError = false

  // Migrate legacy localStorage tombstones first so synced/deleted IDs are never resurrected!
  const legacyTombRead = readLocalSourceStrict(legacyTombstoneKey)
  if (legacyTombRead.status === 'ok') {
    for (const tid of legacyTombRead.items) {
      if (tid) await recordTombstone(ownerId, String(tid), 'migrated_tombstone')
    }
    cleanableLocalKeys.push(legacyTombstoneKey)
  } else if (legacyTombRead.status === 'empty') {
    if (typeof localStorage !== 'undefined' && localStorage.getItem(legacyTombstoneKey) !== null) {
      cleanableLocalKeys.push(legacyTombstoneKey)
    }
  } else if (legacyTombRead.status === 'read_error') {
    hadReadError = true
  }

  for (const src of localSources) {
    const lsRead = readLocalSourceStrict(src.key)
    if (lsRead.status === 'ok') {
      collected.push({ source: `ls:${src.key}`, items: lsRead.items, defaultStatus: src.defaultStatus })
      cleanableLocalKeys.push(src.key)
    } else if (lsRead.status === 'empty') {
      if (typeof localStorage !== 'undefined') {
        try {
          if (localStorage.getItem(src.key) !== null) cleanableLocalKeys.push(src.key)
        } catch {}
      }
    } else if (lsRead.status === 'corrupted') {
      try {
        if (typeof localStorage !== 'undefined' && lsRead.raw) {
          localStorage.setItem(`${src.key}_corrupted_${Date.now()}`, String(lsRead.raw))
          localStorage.removeItem(src.key)
        }
      } catch {}
      hadReadError = true
    } else if (lsRead.status === 'read_error') {
      hadReadError = true
    }
  }

  // Only read legacy v2 IDB if v25 migration hasn't finalized v2 cleanup yet
  if (!metaDone) {
    const v2IdbKeys = [
      { key: `${HISTORICAL_LOCAL_PREFIXES.V2_QUEUE}${ownerId}`, defaultStatus: RIDE_STATES.PENDING },
      { key: `${HISTORICAL_LOCAL_PREFIXES.V2_QUARANTINE}${ownerId}`, defaultStatus: RIDE_STATES.QUARANTINED }
    ]
    for (const v2 of v2IdbKeys) {
      const idbRead = await readLegacyV2IdbStrict(v2.key)
      if (idbRead.status === 'ok') {
        collected.push({ source: `idb2:${v2.key}`, items: idbRead.items, defaultStatus: v2.defaultStatus })
        cleanableV2IdbKeys.push(v2.key)
      } else if (idbRead.status === 'read_error' || idbRead.status === 'unavailable' || idbRead.status === 'corrupted') {
        hadReadError = true
      }
    }
  }

  if (hadReadError && collected.length === 0) {
    // BUG-02 fix: NEVER mark migration done when a source failed to read or was unavailable!
    return { ok: false, incomplete: true, migrated: 0, error: 'Один или несколько источников миграции временно недоступны' }
  }

  // Stage 4-6: Normalize, check owner, check tombstones, detect & merge conflicts
  const tombstones = await getTombstoneMapForOwner(ownerId)
  const mergedById = new Map()

  for (const batch of collected) {
    for (const rawItem of batch.items) {
      if (!rawItem || !rawItem.id) continue
      if (rawItem.userId && cleanUserKey(rawItem.userId) !== ownerId) continue

      const itemStatus =
        rawItem.status === RIDE_STATES.QUARANTINED || batch.defaultStatus === RIDE_STATES.QUARANTINED
          ? RIDE_STATES.QUARANTINED
          : RIDE_STATES.PENDING
      const norm = normalizeRideRecord(rawItem, ownerId, itemStatus)
      if (!norm) continue

      // BUG-03 fix: never resurrect already-synced or deleted rides
      if (tombstones.has(norm.id)) continue

      const prev = mergedById.get(norm.id)
      if (!prev) {
        mergedById.set(norm.id, norm)
      } else {
        // Conflict resolution without relying solely on timestamps:
        // 1) Keep quarantined status over pending (BUG-04 fix)
        // 2) If payload actually differs, record conflicting copy in `conflicts` store for diagnostics
        if (!ridesHaveSamePayload(prev.ride, norm.ride)) {
          await saveConflictRecord(ownerId, norm.id, [prev, norm])
        }
        if (prev.status !== RIDE_STATES.QUARANTINED && norm.status === RIDE_STATES.QUARANTINED) {
          mergedById.set(norm.id, norm)
        }
      }
    }
  }

  // Stage 7-8: Transactional write to IndexedDB v3 + strict read-back verification
  let migratedCount = 0
  const expectedIds = []
  for (const rec of mergedById.values()) {
    const existing = await idbGetRecord(ownerId, rec.id)
    if (!existing) {
      await idbPutRecordVerified(rec)
      migratedCount += 1
    } else {
      if (!ridesHaveSamePayload(existing.ride, rec.ride)) {
        await saveConflictRecord(ownerId, rec.id, [existing, rec])
      }
      if (existing.status === RIDE_STATES.PENDING && rec.status === RIDE_STATES.QUARANTINED) {
        await idbPutRecordVerified({ ...existing, ...rec, status: RIDE_STATES.QUARANTINED })
      }
    }
    expectedIds.push(rec.id)
  }

  const stored = await idbGetAllForOwner(ownerId)
  const storedIds = new Set(stored.map((r) => r.id))
  const allPresent = expectedIds.every((id) => storedIds.has(id))
  if (!allPresent) {
    throw new Error('Ошибка верификации миграции: не все поездки подтверждены в IndexedDB')
  }

  // Stage 9-10: Cleanup old sources & record completion ledger ONLY if no source errored
  if (!hadReadError) {
    for (const v2Key of cleanableV2IdbKeys) {
      await deleteLegacyV2IdbKey(v2Key)
    }
    if (typeof localStorage !== 'undefined') {
      for (const lsKey of cleanableLocalKeys) {
        try { localStorage.removeItem(lsKey) } catch {}
      }
      try { localStorage.removeItem(`${HISTORICAL_LOCAL_PREFIXES.V3_MIG_DONE}${ownerId}`) } catch {}
    }
    await idbPutMeta(metaKey, { completedAt: new Date().toISOString(), count: migratedCount })
  }

  return { ok: !hadReadError, incomplete: hadReadError, migrated: migratedCount }
}

export function clearHistoricalLocalKeys(ownerId) {
  if (typeof localStorage === 'undefined') return
  const keys = [
    `${HISTORICAL_LOCAL_PREFIXES.V1}${ownerId}`,
    `${HISTORICAL_LOCAL_PREFIXES.V2_QUEUE}${ownerId}`,
    `${HISTORICAL_LOCAL_PREFIXES.V2_QUARANTINE}${ownerId}`,
    `${HISTORICAL_LOCAL_PREFIXES.V3_QUEUE}${ownerId}`,
    `${HISTORICAL_LOCAL_PREFIXES.V3_QUARANTINE}${ownerId}`,
    `${HISTORICAL_LOCAL_PREFIXES.V3_TOMBSTONES}${ownerId}`,
    `${HISTORICAL_LOCAL_PREFIXES.V3_MIG_DONE}${ownerId}`
  ]
  for (const k of keys) {
    try { localStorage.removeItem(k) } catch {}
  }
}
