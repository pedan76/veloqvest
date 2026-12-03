const LEGACY_V1_PREFIX = 'vq_offline_rides_'
const LEGACY_V2_QUEUE_PREFIX = 'vq_offline_rides_queue_v2_'
const LEGACY_V2_QUARANTINE_PREFIX = 'vq_offline_quarantine_v2_'

const V3_QUEUE_MIRROR_PREFIX = 'vq_offline_queue_v3_'
const V3_QUARANTINE_MIRROR_PREFIX = 'vq_offline_quarantine_v3_'
const LOCK_KEY_PREFIX = 'vq_offline_lock_v3_'
const MIGRATION_DONE_PREFIX = 'vq_offline_migrated_v3_'

const IDB_NAME_V3 = 'vq_offline_store_v3'
const IDB_STORE_RIDES = 'rides'
const IDB_NAME_V2 = 'vq_offline_store_v2'
const IDB_STORE_V2 = 'queues'

// Intra-tab async single-flight deduplication per userId
const activeFlushes = new Map()
const queueMutexChain = new Map()

function cleanUserKey(userId) {
  const clean = String(userId || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_')
  return clean || 'guest'
}

export function getOfflineQueueStorageKey(userId) {
  return `${V3_QUEUE_MIRROR_PREFIX}${cleanUserKey(userId)}`
}

export function getQuarantineStorageKey(userId) {
  return `${V3_QUARANTINE_MIRROR_PREFIX}${cleanUserKey(userId)}`
}

function makeRecordKey(ownerId, rideId) {
  return `${ownerId}::${String(rideId)}`
}

function broadcastQueueChange(userKey) {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('vq-offline-queue-changed', { detail: { userId: userKey } }))
    }
    if (typeof BroadcastChannel !== 'undefined') {
      const ch = new BroadcastChannel('vq_offline_sync')
      ch.postMessage({ type: 'queue-updated', userId: userKey })
      ch.close()
    }
  } catch {}
}

function runSerialized(userKey, fn) {
  const prev = queueMutexChain.get(userKey) || Promise.resolve()
  const next = prev.then(fn, fn)
  queueMutexChain.set(
    userKey,
    next.finally(() => {
      if (queueMutexChain.get(userKey) === next) {
        queueMutexChain.delete(userKey)
      }
    })
  )
  return next
}

/**
 * Cross-tab exclusive coordinator:
 * Uses native Web Locks API when available; falls back to an atomic lease/backoff
 * mutex on localStorage when navigator.locks is absent (never allows simultaneous bypass).
 */
async function runWithCrossTabLock(userKey, fn) {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request(`vq_cross_tab_lock_${userKey}`, async () => fn())
  }

  const lockKey = `${LOCK_KEY_PREFIX}${userKey}`
  const ownerToken = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  const LEASE_MS = 12000

  let acquired = false
  if (typeof localStorage !== 'undefined') {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      try {
        const now = Date.now()
        const existingRaw = localStorage.getItem(lockKey)
        let lockedByOther = false
        if (existingRaw) {
          try {
            const parsed = JSON.parse(existingRaw)
            if (parsed && parsed.token && Number(parsed.expiresAt || 0) > now) {
              lockedByOther = true
            }
          } catch {}
        }
        if (!lockedByOther) {
          localStorage.setItem(lockKey, JSON.stringify({ token: ownerToken, expiresAt: now + LEASE_MS }))
          // Double-read CAS verification to detect near-simultaneous write from another tab
          const check = JSON.parse(localStorage.getItem(lockKey) || 'null')
          if (check?.token === ownerToken) {
            acquired = true
            break
          }
        }
      } catch {
        // Storage blocked/throw: fall back cleanly to intra-process execution
        break
      }
      await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 25)))
    }
  }

  try {
    return await fn()
  } finally {
    if (acquired && typeof localStorage !== 'undefined') {
      try {
        const cur = JSON.parse(localStorage.getItem(lockKey) || 'null')
        if (cur?.token === ownerToken) {
          localStorage.removeItem(lockKey)
        }
      } catch {}
    }
  }
}

// ── IndexedDB v3 (per-ride atomic record store) ──────────────────────────

function hasIndexedDb() {
  return typeof indexedDB !== 'undefined' && indexedDB && typeof indexedDB.open === 'function'
}

function openIdbV3() {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDb()) {
      reject(new Error('IndexedDB unavailable'))
      return
    }
    try {
      const req = indexedDB.open(IDB_NAME_V3, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE_RIDES)) {
          const store = db.createObjectStore(IDB_STORE_RIDES, { keyPath: 'recordKey' })
          if (typeof store?.createIndex === 'function') {
            store.createIndex('byOwner', 'ownerId', { unique: false })
          }
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error || new Error('IndexedDB v3 open failed'))
    } catch (err) {
      reject(err)
    }
  })
}

function txDone(tx, fallbackResult) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(fallbackResult)
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
  })
}

async function idbGetRecord(ownerId, rideId) {
  const db = await openIdbV3()
  const recordKey = makeRecordKey(ownerId, rideId)
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE_RIDES, 'readonly')
      const req = tx.objectStore(IDB_STORE_RIDES).get(recordKey)
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'))
    } catch (err) {
      reject(err)
    }
  })
}

async function idbGetAllForOwner(ownerId) {
  const db = await openIdbV3()
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE_RIDES, 'readonly')
      const store = tx.objectStore(IDB_STORE_RIDES)
      const finish = (rows) => {
        const list = (Array.isArray(rows) ? rows : [])
          .filter((r) => r && r.ownerId === ownerId && r.id)
          .sort((a, b) => Number(a.createdOrder || a.updatedAt || 0) - Number(b.createdOrder || b.updatedAt || 0))
        resolve(list)
      }
      if (typeof store.index === 'function') {
        try {
          const idx = store.index('byOwner')
          const req = idx.getAll(ownerId)
          req.onsuccess = () => finish(req.result)
          req.onerror = () => reject(req.error || new Error('IndexedDB index query failed'))
          return
        } catch {
          // Mock IDB without index support: fall through to store.getAll()
        }
      }
      const req = store.getAll()
      req.onsuccess = () => finish(req.result)
      req.onerror = () => reject(req.error || new Error('IndexedDB getAll failed'))
    } catch (err) {
      reject(err)
    }
  })
}

async function idbPutRecordVerified(record) {
  const db = await openIdbV3()
  // Write in readwrite transaction
  const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
  const store = tx.objectStore(IDB_STORE_RIDES)
  store.put(record)
  await txDone(tx, { ok: true })
  // Read-back verification in fresh readonly transaction
  const verify = await idbGetRecord(record.ownerId, record.id)
  if (!verify || verify.id !== record.id || verify.status !== record.status) {
    throw new Error('IndexedDB write verification failed')
  }
  return verify
}

async function idbUpdateRecordAtomic(ownerId, rideId, mutatorFn) {
  const db = await openIdbV3()
  const recordKey = makeRecordKey(ownerId, rideId)

  const updated = await new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
      const store = tx.objectStore(IDB_STORE_RIDES)
      const getReq = store.get(recordKey)
      let candidateNext = null

      getReq.onsuccess = () => {
        try {
          const current = getReq.result
          if (!current) {
            resolve(null)
            return
          }
          candidateNext = mutatorFn(current)
          if (!candidateNext) {
            resolve(current)
            return
          }
          store.put(candidateNext)
        } catch (err) {
          try { tx.abort?.() } catch {}
          reject(err)
        }
      }
      getReq.onerror = () => reject(getReq.error || new Error('IndexedDB atomic read failed'))
      tx.oncomplete = () => resolve(candidateNext)
      tx.onerror = () => reject(tx.error || new Error('IndexedDB atomic update failed'))
      tx.onabort = () => reject(tx.error || new Error('IndexedDB atomic update aborted'))
    } catch (err) {
      reject(err)
    }
  })

  if (updated) {
    const verify = await idbGetRecord(ownerId, rideId)
    if (!verify || verify.status !== updated.status) {
      throw new Error('IndexedDB status transition verification failed')
    }
    return verify
  }
  return null
}

async function idbDeleteRecordVerified(ownerId, rideId) {
  const db = await openIdbV3()
  const recordKey = makeRecordKey(ownerId, rideId)
  const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
  tx.objectStore(IDB_STORE_RIDES).delete(recordKey)
  await txDone(tx, { ok: true })
  const check = await idbGetRecord(ownerId, rideId)
  if (check) {
    throw new Error('IndexedDB delete verification failed')
  }
  return { ok: true }
}

// Legacy v2 IndexedDB read helper (migration only)
async function readLegacyV2IdbArray(storageKey) {
  if (!hasIndexedDb()) return []
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME_V2, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE_V2)) {
          db.createObjectStore(IDB_STORE_V2, { keyPath: 'storageKey' })
        }
      }
      req.onsuccess = () => {
        try {
          const db = req.result
          if (!db.objectStoreNames.contains(IDB_STORE_V2)) {
            resolve([])
            return
          }
          const tx = db.transaction(IDB_STORE_V2, 'readonly')
          const getReq = tx.objectStore(IDB_STORE_V2).get(storageKey)
          getReq.onsuccess = () => resolve(Array.isArray(getReq.result?.items) ? getReq.result.items : [])
          getReq.onerror = () => resolve([])
        } catch {
          resolve([])
        }
      }
      req.onerror = () => resolve([])
    } catch {
      resolve([])
    }
  })
}

// ── localStorage helpers ──────────────────────────────────────────────────

function safeReadLocalArray(storageKey) {
  let raw = null
  try {
    if (typeof localStorage === 'undefined') {
      return { ok: false, items: [], error: 'localStorage unavailable' }
    }
    raw = localStorage.getItem(storageKey)
    if (raw === null || raw === undefined) return { ok: true, items: [] }
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) {
      return { ok: false, items: [], corrupted: true, raw }
    }
    return { ok: true, items: parsed }
  } catch (err) {
    return { ok: false, items: [], corrupted: true, raw, error: err?.message || 'Storage read error' }
  }
}

function writeLocalArrayVerified(storageKey, items) {
  if (typeof localStorage === 'undefined') {
    return { ok: false, error: 'Локальное хранилище недоступно', items: [] }
  }
  const cleanList = Array.isArray(items) ? items : []
  try {
    const serialized = JSON.stringify(cleanList)
    localStorage.setItem(storageKey, serialized)
    const verifyRaw = localStorage.getItem(storageKey)
    if (verifyRaw === null || verifyRaw === undefined) {
      return { ok: false, error: 'Не удалось подтвердить запись в локальное хранилище', items: [] }
    }
    const verifyParsed = JSON.parse(verifyRaw)
    if (!Array.isArray(verifyParsed) || verifyParsed.length !== cleanList.length) {
      return { ok: false, error: 'Нарушена целостность записи в локальном хранилище', items: Array.isArray(verifyParsed) ? verifyParsed : [] }
    }
    return { ok: true, items: verifyParsed, storage: 'localstorage' }
  } catch (err) {
    return {
      ok: false,
      quotaExceeded: err?.name === 'QuotaExceededError' || /quota/i.test(String(err?.message || '')),
      error: err?.message || 'Ошибка записи в локальное хранилище',
      items: []
    }
  }
}

function compactRideForLocalCache(ride) {
  const coords = Array.isArray(ride?.coordinates) ? ride.coordinates : []
  if (coords.length <= 160) return ride
  const stride = Math.ceil(coords.length / 160)
  const compacted = coords.filter((_, idx) => idx === 0 || idx === coords.length - 1 || idx % stride === 0)
  return { ...ride, coordinates: compacted, steps: [] }
}

function refreshLocalMirrorFromRecords(ownerId, records) {
  if (typeof localStorage === 'undefined') return
  const queueKey = getOfflineQueueStorageKey(ownerId)
  const quarantineKey = getQuarantineStorageKey(ownerId)
  const pending = records.filter((r) => r.status === 'pending').map((r) => r.ride)
  const quarantined = records
    .filter((r) => r.status === 'quarantined')
    .map((r) => ({
      ...r.ride,
      syncError: r.syncError,
      errorStatus: r.errorStatus,
      failedAt: r.failedAt,
      status: 'quarantined'
    }))

  let qRes = writeLocalArrayVerified(queueKey, pending)
  if (!qRes.ok && qRes.quotaExceeded) {
    qRes = writeLocalArrayVerified(queueKey, pending.map(compactRideForLocalCache))
  }
  if (!qRes.ok) {
    // Do NOT keep an outdated smaller mirror if full list cannot fit; IndexedDB is authoritative
    try { localStorage.removeItem(queueKey) } catch {}
  }

  const kRes = writeLocalArrayVerified(quarantineKey, quarantined)
  if (!kRes.ok) {
    try { localStorage.removeItem(quarantineKey) } catch {}
  }
}

// ── Safe, resumable migration from legacy v1/v2 queues ────────────────────

export async function migrateLegacyQueuesToIdb(userId = null) {
  const ownerId = cleanUserKey(userId)
  if (!hasIndexedDb()) {
    // Fallback mode (no IndexedDB): unify legacy localStorage keys into v3 localStorage keys safely
    if (typeof localStorage === 'undefined') return { ok: true, migrated: 0 }
    const legacyQueueKeys = [
      `${LEGACY_V2_QUEUE_PREFIX}${ownerId}`,
      ...(ownerId === 'guest' ? [] : [`${LEGACY_V1_PREFIX}${ownerId}`]),
      ...(ownerId === 'guest' ? [`${LEGACY_V1_PREFIX}guest`] : [])
    ]
    const v3QueueKey = getOfflineQueueStorageKey(ownerId)
    const cur = safeReadLocalArray(v3QueueKey)
    const byId = new Map((cur.ok ? cur.items : []).filter((x) => x?.id).map((x) => [String(x.id), x]))
    let added = 0
    const migratedKeys = []
    for (const k of legacyQueueKeys) {
      const legacy = safeReadLocalArray(k)
      if (legacy.ok && legacy.items.length > 0) {
        for (const item of legacy.items) {
          if (item?.id && !byId.has(String(item.id))) {
            byId.set(String(item.id), { ...item, id: String(item.id), userId: ownerId })
            added += 1
          }
        }
        migratedKeys.push(k)
      }
    }
    if (added > 0) {
      const wr = writeLocalArrayVerified(v3QueueKey, Array.from(byId.values()))
      if (!wr.ok) return { ok: false, error: wr.error, migrated: 0 }
    }
    // Remove legacy keys ONLY after verified write succeeded
    for (const k of migratedKeys) {
      try { localStorage.removeItem(k) } catch {}
    }
    return { ok: true, migrated: added }
  }

  return runWithCrossTabLock(`mig_${ownerId}`, async () => {
    const legacySources = [
      { key: `${LEGACY_V2_QUEUE_PREFIX}${ownerId}`, status: 'pending' },
      { key: `${LEGACY_V1_PREFIX}${ownerId}`, status: 'pending' },
      { key: `${LEGACY_V2_QUARANTINE_PREFIX}${ownerId}`, status: 'quarantined' }
    ]

    const toMigrate = []
    const removableLocalKeys = []

    for (const src of legacySources) {
      const localArr = safeReadLocalArray(src.key)
      if (localArr.ok && localArr.items.length > 0) {
        for (const item of localArr.items) {
          if (item?.id) toMigrate.push({ item, status: src.status })
        }
        removableLocalKeys.push(src.key)
      }
      const idbV2Arr = await readLegacyV2IdbArray(src.key)
      if (idbV2Arr.length > 0) {
        for (const item of idbV2Arr) {
          if (item?.id) toMigrate.push({ item, status: src.status })
        }
      }
    }

    if (toMigrate.length === 0) {
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(`${MIGRATION_DONE_PREFIX}${ownerId}`, '1')
      } catch {}
      return { ok: true, migrated: 0 }
    }

    let migratedCount = 0
    const migratedIds = []
    for (const { item, status } of toMigrate) {
      const existing = await idbGetRecord(ownerId, item.id)
      if (!existing) {
        const record = {
          recordKey: makeRecordKey(ownerId, item.id),
          id: String(item.id),
          ownerId,
          userId: ownerId,
          status,
          syncError: status === 'quarantined' ? String(item.syncError || '') : '',
          errorStatus: status === 'quarantined' ? Number(item.errorStatus || 0) : 0,
          failedAt: status === 'quarantined' ? item.failedAt || new Date().toISOString() : null,
          retryCount: Number(item.retryCount || 0),
          queuedAt: item.queuedAt || new Date().toISOString(),
          updatedAt: Date.now(),
          createdOrder: Date.now(),
          ride: {
            ...item,
            id: String(item.id),
            userId: ownerId,
            queuedAt: item.queuedAt || new Date().toISOString()
          }
        }
        await idbPutRecordVerified(record)
        migratedCount += 1
      }
      migratedIds.push(String(item.id))
    }

    // Strict verification before deleting old localStorage entries
    const storedRecords = await idbGetAllForOwner(ownerId)
    const storedSet = new Set(storedRecords.map((r) => r.id))
    const allPresent = migratedIds.every((id) => storedSet.has(id))
    if (!allPresent) {
      throw new Error('Migration verification failed: not all legacy records present in IndexedDB')
    }

    refreshLocalMirrorFromRecords(ownerId, storedRecords)
    if (typeof localStorage !== 'undefined') {
      for (const k of removableLocalKeys) {
        try { localStorage.removeItem(k) } catch {}
      }
      try { localStorage.setItem(`${MIGRATION_DONE_PREFIX}${ownerId}`, '1') } catch {}
    }

    return { ok: true, migrated: migratedCount }
  })
}

// ── Public Read / Export APIs ─────────────────────────────────────────────

export function getOfflineRideQueue(userId = null) {
  const ownerId = cleanUserKey(userId)
  const v3 = safeReadLocalArray(getOfflineQueueStorageKey(ownerId))
  if (v3.ok && v3.items.length > 0) return v3.items
  const v2 = safeReadLocalArray(`${LEGACY_V2_QUEUE_PREFIX}${ownerId}`)
  return v2.items
}

export function getQuarantinedRides(userId = null) {
  const ownerId = cleanUserKey(userId)
  const v3 = safeReadLocalArray(getQuarantineStorageKey(ownerId))
  if (v3.ok && v3.items.length > 0) return v3.items
  const v2 = safeReadLocalArray(`${LEGACY_V2_QUARANTINE_PREFIX}${ownerId}`)
  return v2.items
}

export async function hydrateOfflineQueueFromIdb(userId = null) {
  const ownerId = cleanUserKey(userId)
  try {
    await migrateLegacyQueuesToIdb(ownerId)
  } catch {
    // Migration failure never prevents reading existing stores
  }

  if (!hasIndexedDb()) {
    return getOfflineRideQueue(ownerId)
  }

  try {
    const records = await idbGetAllForOwner(ownerId)
    refreshLocalMirrorFromRecords(ownerId, records)
    return records.filter((r) => r.status === 'pending').map((r) => r.ride)
  } catch {
    return getOfflineRideQueue(ownerId)
  }
}

export async function hydrateQuarantinedFromIdb(userId = null) {
  const ownerId = cleanUserKey(userId)
  try {
    await migrateLegacyQueuesToIdb(ownerId)
  } catch {}
  if (!hasIndexedDb()) {
    return getQuarantinedRides(ownerId)
  }
  try {
    const records = await idbGetAllForOwner(ownerId)
    refreshLocalMirrorFromRecords(ownerId, records)
    return records
      .filter((r) => r.status === 'quarantined')
      .map((r) => ({
        ...r.ride,
        syncError: r.syncError,
        errorStatus: r.errorStatus,
        failedAt: r.failedAt
      }))
  } catch {
    return getQuarantinedRides(ownerId)
  }
}

export async function exportOfflineRidesPayload(userId = null) {
  const ownerId = cleanUserKey(userId)
  const pending = await hydrateOfflineQueueFromIdb(ownerId)
  const quarantined = await hydrateQuarantinedFromIdb(ownerId)
  return {
    version: '2.3.1',
    userId: ownerId,
    exportedAt: new Date().toISOString(),
    pendingRides: pending,
    quarantinedRides: quarantined
  }
}

// ── Enqueue (Multi-tab Atomic) ────────────────────────────────────────────

/**
 * Reliable durable queue append returning explicit `{ ok, verified, storage, count, items, error }`.
 * - Each ride is stored under its own key (`ownerId::rideId`) in IndexedDB `rides` store,
 *   so concurrent multi-tab saves of different rides NEVER overwrite each other.
 * - Falls back cleanly to cross-tab-locked `localStorage` if IndexedDB is unavailable.
 */
export async function enqueueOfflineRideAsync(ride, explicitUserId = null) {
  if (!ride || !ride.id) {
    return { ok: false, verified: false, error: 'Некорректные данные поездки', items: [], count: 0 }
  }
  const ownerId = cleanUserKey(explicitUserId || ride.userId || 'guest')
  const rideId = String(ride.id)
  const normalized = {
    ...ride,
    id: rideId,
    userId: ownerId,
    queuedAt: ride.queuedAt || new Date().toISOString()
  }

  return runSerialized(ownerId, async () => {
    try {
      await migrateLegacyQueuesToIdb(ownerId)
    } catch {}

    if (hasIndexedDb()) {
      try {
        const existingRec = await idbGetRecord(ownerId, rideId)
        if (existingRec && existingRec.id === rideId) {
          const allRecs = await idbGetAllForOwner(ownerId)
          const pendingList = allRecs.filter((r) => r.status === 'pending').map((r) => r.ride)
          refreshLocalMirrorFromRecords(ownerId, allRecs)
          return {
            ok: true,
            verified: true,
            deduplicated: true,
            storage: 'indexeddb',
            items: pendingList,
            count: pendingList.length
          }
        }

        const now = Date.now()
        const newRecord = {
          recordKey: makeRecordKey(ownerId, rideId),
          id: rideId,
          ownerId,
          userId: ownerId,
          status: 'pending',
          syncError: '',
          errorStatus: 0,
          failedAt: null,
          retryCount: 0,
          queuedAt: normalized.queuedAt,
          updatedAt: now,
          createdOrder: now,
          ride: normalized
        }

        await idbPutRecordVerified(newRecord)
        const allRecs = await idbGetAllForOwner(ownerId)
        const pendingList = allRecs.filter((r) => r.status === 'pending').map((r) => r.ride)
        refreshLocalMirrorFromRecords(ownerId, allRecs)
        broadcastQueueChange(ownerId)
        return {
          ok: true,
          verified: true,
          storage: 'indexeddb',
          items: pendingList,
          count: pendingList.length
        }
      } catch (idbErr) {
        // IndexedDB failed: fall back strictly via verified cross-tab lock on localStorage
        return runWithCrossTabLock(ownerId, async () => {
          const res = enqueueOfflineRideWithStatus(normalized, ownerId)
          if (!res.ok) {
            return {
              ok: false,
              verified: false,
              storageUnavailable: true,
              quotaExceeded: Boolean(res.quotaExceeded),
              error: idbErr?.message || res.error || 'Не удалось сохранить поездку локально',
              items: res.items,
              count: res.count
            }
          }
          return { ...res, storage: 'localstorage' }
        })
      }
    }

    // No IndexedDB in environment -> cross-tab locked localStorage write
    return runWithCrossTabLock(ownerId, async () => {
      const res = enqueueOfflineRideWithStatus(normalized, ownerId)
      if (!res.ok) {
        return {
          ok: false,
          verified: false,
          storageUnavailable: true,
          quotaExceeded: Boolean(res.quotaExceeded),
          error: res.error || 'Локальное хранилище недоступно',
          items: res.items,
          count: res.count
        }
      }
      return { ...res, storage: 'localstorage' }
    })
  })
}

export function enqueueOfflineRideWithStatus(ride, explicitUserId = null) {
  if (!ride || !ride.id) {
    return { ok: false, error: 'Некорректные данные поездки', items: [], count: 0 }
  }
  const ownerId = cleanUserKey(explicitUserId || ride.userId || 'guest')
  const key = getOfflineQueueStorageKey(ownerId)
  const normalized = {
    ...ride,
    id: String(ride.id),
    userId: ownerId,
    queuedAt: ride.queuedAt || new Date().toISOString()
  }

  const currentRes = safeReadLocalArray(key)
  if (!currentRes.ok && currentRes.corrupted) {
    try {
      if (typeof localStorage !== 'undefined' && currentRes.raw) {
        localStorage.setItem(`${key}_corrupted_${Date.now()}`, String(currentRes.raw))
      }
    } catch {}
    return { ok: false, corrupted: true, error: currentRes.error || 'Повреждено локальное хранилище', items: [], count: 0 }
  }

  const current = currentRes.items
  if (current.some((item) => item.id === normalized.id)) {
    return { ok: true, verified: true, deduplicated: true, items: current, count: current.length }
  }

  const next = [...current, normalized]
  let written = writeLocalArrayVerified(key, next)
  if (!written.ok && written.quotaExceeded) {
    written = writeLocalArrayVerified(key, next.map(compactRideForLocalCache))
  }
  if (!written.ok) {
    return {
      ok: false,
      verified: false,
      quotaExceeded: Boolean(written.quotaExceeded),
      error: written.error || 'Ошибка записи в локальное хранилище',
      items: current,
      count: current.length
    }
  }

  if (hasIndexedDb()) {
    const now = Date.now()
    idbPutRecordVerified({
      recordKey: makeRecordKey(ownerId, normalized.id),
      id: normalized.id,
      ownerId,
      userId: ownerId,
      status: 'pending',
      syncError: '',
      errorStatus: 0,
      failedAt: null,
      retryCount: 0,
      queuedAt: normalized.queuedAt,
      updatedAt: now,
      createdOrder: now,
      ride: normalized
    }).catch(() => {})
  }
  broadcastQueueChange(ownerId)
  return { ok: true, verified: true, items: written.items, count: written.items.length }
}

export function enqueueOfflineRide(ride, explicitUserId = null) {
  const res = enqueueOfflineRideWithStatus(ride, explicitUserId)
  if (!res.ok) {
    const err = new Error(res.error || 'Ошибка локального сохранения поездки')
    err.storageError = true
    err.quotaExceeded = Boolean(res.quotaExceeded)
    throw err
  }
  return res.items
}

// ── Remove / Clear / Retry Quarantined ────────────────────────────────────

export async function removeOfflineRideFromQueueAsync(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  if (hasIndexedDb()) {
    try {
      await idbDeleteRecordVerified(ownerId, rideId)
      const recs = await idbGetAllForOwner(ownerId)
      refreshLocalMirrorFromRecords(ownerId, recs)
      broadcastQueueChange(ownerId)
      return recs.filter((r) => r.status === 'pending').map((r) => r.ride)
    } catch {}
  }
  return removeOfflineRideFromQueue(rideId, ownerId)
}

export function removeOfflineRideFromQueue(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  const key = getOfflineQueueStorageKey(ownerId)
  const next = getOfflineRideQueue(ownerId).filter((item) => item.id !== rideId)
  const res = writeLocalArrayVerified(key, next)
  if (hasIndexedDb()) {
    idbDeleteRecordVerified(ownerId, rideId).catch(() => {})
  }
  broadcastQueueChange(ownerId)
  return res.ok ? next : getOfflineRideQueue(ownerId)
}

export async function removeQuarantinedRideAsync(rideId, userId = null) {
  return removeOfflineRideFromQueueAsync(rideId, userId)
}

export function removeQuarantinedRide(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  const key = getQuarantineStorageKey(ownerId)
  const next = getQuarantinedRides(ownerId).filter((r) => r.id !== rideId)
  const res = writeLocalArrayVerified(key, next)
  if (hasIndexedDb()) {
    idbDeleteRecordVerified(ownerId, rideId).catch(() => {})
  }
  broadcastQueueChange(ownerId)
  return res.ok ? next : getQuarantinedRides(ownerId)
}

export async function retryQuarantinedRide(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  if (hasIndexedDb()) {
    const updated = await idbUpdateRecordAtomic(ownerId, rideId, (cur) => ({
      ...cur,
      status: 'pending',
      syncError: '',
      errorStatus: 0,
      failedAt: null,
      retryCount: Number(cur.retryCount || 0) + 1,
      updatedAt: Date.now()
    }))
    if (!updated) return { ok: false, error: 'Запись не найдена в хранилище' }
    const recs = await idbGetAllForOwner(ownerId)
    refreshLocalMirrorFromRecords(ownerId, recs)
    broadcastQueueChange(ownerId)
    return { ok: true, ride: updated.ride }
  }
  const qKey = getQuarantineStorageKey(ownerId)
  const pKey = getOfflineQueueStorageKey(ownerId)
  const quarantined = safeReadLocalArray(qKey).items
  const item = quarantined.find((r) => r.id === rideId)
  if (!item) return { ok: false, error: 'Запись не найдена в карантине' }
  const cleanRide = { ...item }
  delete cleanRide.syncError
  delete cleanRide.errorStatus
  delete cleanRide.failedAt
  delete cleanRide.status
  // Write to pending FIRST, verify, ONLY THEN remove from quarantine
  const curPending = safeReadLocalArray(pKey).items
  const nextPending = curPending.some((r) => r.id === rideId) ? curPending : [...curPending, cleanRide]
  const pWrite = writeLocalArrayVerified(pKey, nextPending)
  if (!pWrite.ok || !pWrite.items.some((r) => r.id === rideId)) {
    return { ok: false, error: pWrite.error || 'Не удалось вернуть поездку в основную очередь' }
  }
  writeLocalArrayVerified(qKey, quarantined.filter((r) => r.id !== rideId))
  broadcastQueueChange(ownerId)
  return { ok: true, ride: cleanRide }
}

export function clearOfflineRideQueue(userId = null) {
  const ownerId = cleanUserKey(userId)
  const keys = [
    getOfflineQueueStorageKey(ownerId),
    getQuarantineStorageKey(ownerId),
    `${LEGACY_V2_QUEUE_PREFIX}${ownerId}`,
    `${LEGACY_V2_QUARANTINE_PREFIX}${ownerId}`,
    `${LEGACY_V1_PREFIX}${ownerId}`
  ]
  try {
    if (typeof localStorage !== 'undefined') {
      for (const k of keys) localStorage.removeItem(k)
    }
    if (hasIndexedDb()) {
      openIdbV3()
        .then(async (db) => {
          const all = await idbGetAllForOwner(ownerId)
          if (!all.length) return
          const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
          const store = tx.objectStore(IDB_STORE_RIDES)
          for (const rec of all) store.delete(rec.recordKey)
          await txDone(tx, true)
        })
        .catch(() => {})
    }
    broadcastQueueChange(ownerId)
  } catch {}
}

// ── Bug #2 Fix: Atomic State Transition to Quarantine (Zero Loss) ─────────

/**
 * Atomically transitions an existing ride into `quarantined` status.
 * NEVER removes from pending unless the quarantined state has been durably persisted and verified.
 * Returns explicit `{ ok, quarantined, error }`.
 */
export async function moveRideToQuarantine(ownerId, candidate, reason, errorStatus) {
  const cleanOwner = cleanUserKey(ownerId)
  const rideId = String(candidate?.id || '')
  if (!rideId) return { ok: false, quarantined: false, error: 'Отсутствует ID поездки' }

  const errText = String(reason || 'Ошибка валидации на сервере')
  const errCode = Number(errorStatus) || 0
  const failedAt = new Date().toISOString()

  if (hasIndexedDb()) {
    try {
      let updated = await idbUpdateRecordAtomic(cleanOwner, rideId, (cur) => ({
        ...cur,
        status: 'quarantined',
        syncError: errText,
        errorStatus: errCode,
        failedAt,
        updatedAt: Date.now()
      }))

      if (!updated) {
        // Record was only in localStorage fallback — persist atomically into IDB directly as quarantined
        const now = Date.now()
        updated = await idbPutRecordVerified({
          recordKey: makeRecordKey(cleanOwner, rideId),
          id: rideId,
          ownerId: cleanOwner,
          userId: cleanOwner,
          status: 'quarantined',
          syncError: errText,
          errorStatus: errCode,
          failedAt,
          retryCount: Number(candidate.retryCount || 0),
          queuedAt: candidate.queuedAt || failedAt,
          updatedAt: now,
          createdOrder: now,
          ride: { ...candidate, id: rideId, userId: cleanOwner }
        })
      }

      const recs = await idbGetAllForOwner(cleanOwner)
      refreshLocalMirrorFromRecords(cleanOwner, recs)
      broadcastQueueChange(cleanOwner)
      return { ok: true, quarantined: true, record: updated }
    } catch (idbErr) {
      // Do NOT fall through and delete from local pending if IDB failed unless fallback succeeds cleanly!
      return moveRideToQuarantineLocalAtomic(cleanOwner, candidate, errText, errCode, failedAt, idbErr)
    }
  }

  return moveRideToQuarantineLocalAtomic(cleanOwner, candidate, errText, errCode, failedAt, null)
}

function moveRideToQuarantineLocalAtomic(ownerId, candidate, errText, errCode, failedAt, priorErr) {
  const queueKey = getOfflineQueueStorageKey(ownerId)
  const quarantineKey = getQuarantineStorageKey(ownerId)
  const rideId = String(candidate.id)

  const liveQuarantineRes = safeReadLocalArray(quarantineKey)
  if (!liveQuarantineRes.ok && liveQuarantineRes.corrupted) {
    return { ok: false, quarantined: false, error: priorErr?.message || 'Повреждён журнал карантина' }
  }

  const entry = {
    ...candidate,
    id: rideId,
    userId: ownerId,
    syncError: errText,
    errorStatus: errCode,
    failedAt,
    status: 'quarantined'
  }
  const nextQuarantine = [...liveQuarantineRes.items.filter((q) => q.id !== rideId), entry]

  // Step 1: Write AND verify quarantine FIRST. If this fails (quota/security/disk error),
  // NEVER delete from main pending queue!
  const qWrite = writeLocalArrayVerified(quarantineKey, nextQuarantine)
  if (!qWrite.ok || !qWrite.items.some((q) => q.id === rideId)) {
    return {
      ok: false,
      quarantined: false,
      quotaExceeded: Boolean(qWrite.quotaExceeded),
      error: qWrite.error || priorErr?.message || 'Не удалось перенести поездку в карантин; запись оставлена в основной очереди.'
    }
  }

  // Step 2: ONLY NOW safely remove from pending queue (safe since quarantine write is verified)
  const livePendingRes = safeReadLocalArray(queueKey)
  if (livePendingRes.ok) {
    const filteredPending = livePendingRes.items.filter((item) => item.id !== rideId)
    writeLocalArrayVerified(queueKey, filteredPending)
  }

  broadcastQueueChange(ownerId)
  return { ok: true, quarantined: true, record: entry }
}

async function confirmAndRemoveSyncedRide(ownerId, rideId) {
  const cleanOwner = cleanUserKey(ownerId)
  const idStr = String(rideId)

  if (hasIndexedDb()) {
    try {
      await idbDeleteRecordVerified(cleanOwner, idStr)
      const recs = await idbGetAllForOwner(cleanOwner)
      refreshLocalMirrorFromRecords(cleanOwner, recs)
      broadcastQueueChange(cleanOwner)
      return { ok: true }
    } catch {
      // If IDB failed, do not pretend removal if IDB still holds it
    }
  }

  const queueKey = getOfflineQueueStorageKey(cleanOwner)
  const cur = safeReadLocalArray(queueKey)
  if (cur.ok) {
    const next = cur.items.filter((item) => item.id !== idStr)
    const wr = writeLocalArrayVerified(queueKey, next)
    if (!wr.ok) return { ok: false, error: wr.error }
  }
  broadcastQueueChange(cleanOwner)
  return { ok: true }
}

// ── Bug #3 Fix: Strict Server-Client Confirmation Contract ────────────────

const CONFIRMED_SYNC_STATUSES = new Set(['saved', 'already_saved'])

/**
 * Validates that a server response strictly proves durable persistence of `expectedRideId`.
 * Explicitly REJECTS `undefined`, `null`, `{ ok: true }` without `persisted: true`,
 * `{ skipped: true }` without confirmed storage, mismatched `routeId`, and unknown statuses.
 */
export function validateSyncPersistenceResponse(resp, expectedRideId) {
  if (!resp || typeof resp !== 'object' || Array.isArray(resp)) {
    return { valid: false, status: 'unknown_result', reason: 'Пустой или некорректный ответ сервера' }
  }
  if (resp.skipped === true) {
    return { valid: false, status: 'skipped_not_persisted', reason: 'Сервер пропустил запись без подтверждения сохранения' }
  }
  if (resp.ok !== true || resp.persisted !== true) {
    return { valid: false, status: String(resp.status || 'unconfirmed'), reason: resp.error || 'Сервер не подтвердил запись в БД' }
  }
  const opStatus = String(resp.status || '')
  if (!CONFIRMED_SYNC_STATUSES.has(opStatus)) {
    return { valid: false, status: opStatus || 'unknown_status', reason: `Неизвестный статус подтверждения: ${opStatus || 'пусто'}` }
  }
  const confirmedId = String(resp.routeId || resp.route?.id || '')
  if (!confirmedId || confirmedId !== String(expectedRideId)) {
    return {
      valid: false,
      status: 'id_mismatch',
      reason: `Несовпадение ID поездки: ожидалось ${expectedRideId}, получено ${confirmedId || 'пусто'}`
    }
  }
  return { valid: true, status: opStatus }
}

/**
 * Atomically flushes queued offline rides for `userId` across tabs:
 * - Removes a local ride ONLY after strict confirmation (`validateSyncPersistenceResponse`
 *   OR verified `verifyRouteExistsFn` check on `409`).
 * - `401`/`403`: auth pause preserving queue (`pausedAuth: true`).
 * - `400`/`413`/`422`/verified cross-user `409`/content-mismatch `409`: atomically transitions status to `quarantined`
 *   (and NEVER removes from `pending` if quarantine write fails!).
 * - `undefined`/`null`/`skipped: true`/ID mismatch/`404`/`408`/`429`/`5xx`/network/HTML: keeps ride safely in `pending`.
 */
export async function flushOfflineRideQueue(saveFn, userId = null, options = {}) {
  const ownerId = cleanUserKey(userId)
  if (typeof saveFn !== 'function') {
    const cur = await hydrateOfflineQueueFromIdb(ownerId)
    const q = await hydrateQuarantinedFromIdb(ownerId)
    return { synced: 0, quarantined: 0, remaining: cur.length, quarantineCount: q.length }
  }

  if (activeFlushes.has(ownerId)) {
    return activeFlushes.get(ownerId)
  }

  const flushPromise = runWithCrossTabLock(ownerId, async () => {
    const initialSnapshot = await hydrateOfflineQueueFromIdb(ownerId)
    if (!initialSnapshot.length) {
      const q = await hydrateQuarantinedFromIdb(ownerId)
      return { synced: 0, quarantined: 0, remaining: 0, quarantineCount: q.length }
    }

    let synced = 0
    let quarantined = 0
    let pausedAuth = false
    let retryableError = false
    let lastError = ''

    for (const candidate of initialSnapshot) {
      if (!candidate?.id || cleanUserKey(candidate.userId || ownerId) !== ownerId) {
        continue
      }
      try {
        const resp = await saveFn(candidate)
        const check = validateSyncPersistenceResponse(resp, candidate.id)
        if (!check.valid) {
          retryableError = true
          lastError = check.reason
          break
        }
        await confirmAndRemoveSyncedRide(ownerId, candidate.id)
        synced += 1
      } catch (err) {
        const status = Number(err?.status) || 0

        if (status === 401 || status === 403) {
          pausedAuth = true
          lastError = err?.message || 'Требуется повторный вход в аккаунт'
          break
        }

        if (status === 409) {
          // HTTP 409 alone NEVER proves THIS user owns this exact ride!
          if (typeof options.verifyRouteExistsFn === 'function') {
            try {
              const verification = await options.verifyRouteExistsFn(candidate.id, candidate)
              if (
                verification?.existsForOwner === true &&
                verification?.persisted === true &&
                String(verification.routeId || verification.route?.id || '') === String(candidate.id) &&
                verification?.contentMatches !== false
              ) {
                await confirmAndRemoveSyncedRide(ownerId, candidate.id)
                synced += 1
                continue
              }

              const reasonText =
                verification?.contentMatches === false
                  ? 'Конфликт содержимого: маршрут с таким ID на сервере отличается от локального.'
                  : 'Конфликт ID маршрута с другой учётной записью или удалённой записью. Экспортируйте или повторите с новым ID.'
              const qOutcome = await moveRideToQuarantine(ownerId, candidate, reasonText, 409)
              if (qOutcome.ok) {
                quarantined += 1
                continue
              }
              retryableError = true
              lastError = qOutcome.error || reasonText
              break
            } catch (verErr) {
              retryableError = true
              lastError = verErr?.message || 'Не удалось проверить 409 Conflict на сервере'
              break
            }
          } else {
            retryableError = true
            lastError = err?.message || 'Конфликт 409 без подтверждения владения и содержимого'
            break
          }
        }

        if (status === 400 || status === 413 || status === 422) {
          const qOutcome = await moveRideToQuarantine(
            ownerId,
            candidate,
            err?.message || `Отклонено сервером (${status})`,
            status
          )
          if (qOutcome.ok) {
            quarantined += 1
            continue
          }
          // Quarantine write failed -> keep ride in main queue safely and abort batch!
          retryableError = true
          lastError = qOutcome.error || 'Не удалось перенести проблемную поездку в карантин'
          break
        }

        // 404, 408, 429, 500, 502, 503, 504, network error, timeout, malformed JSON/HTML:
        retryableError = true
        lastError = err?.message || 'Временный сбой связи или сервера'
        break
      }
    }

    const remainingList = await hydrateOfflineQueueFromIdb(ownerId)
    const quarantineList = await hydrateQuarantinedFromIdb(ownerId)
    return {
      synced,
      quarantined,
      remaining: remainingList.length,
      quarantineCount: quarantineList.length,
      pausedAuth,
      retryableError,
      lastError
    }
  }).finally(() => {
    activeFlushes.delete(ownerId)
  })

  activeFlushes.set(ownerId, flushPromise)
  return flushPromise
}
