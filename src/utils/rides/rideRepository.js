import { RIDE_STATES, assertValidTransition, canTransition } from './rideState.js'
import { cleanUserKey, makeRecordKey } from './rideValidation.js'

export const IDB_NAME_V3 = 'vq_offline_store_v3'
export const IDB_VERSION_V3 = 3
export const IDB_STORE_RIDES = 'rides'
export const IDB_STORE_META = 'meta'
export const IDB_STORE_TOMBSTONES = 'tombstones'
export const IDB_STORE_CONFLICTS = 'conflicts'

// Degraded in-memory store used ONLY while IndexedDB is unreachable.
// Never reported as durable persistent storage, and flushed to IDB once IDB recovers.
const memoryDegradedRides = new Map() // recordKey -> record
const memoryDegradedTombstones = new Map() // recordKey -> { recordKey, ownerId, id, reason, at }
const snapshotCacheByOwner = new Map() // ownerId -> { pending: [], quarantined: [] }

export function hasIndexedDb() {
  return typeof indexedDB !== 'undefined' && indexedDB && typeof indexedDB.open === 'function'
}

export function openIdbV3() {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDb()) {
      reject(new Error('IndexedDB unavailable'))
      return
    }
    try {
      const req = indexedDB.open(IDB_NAME_V3, IDB_VERSION_V3)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE_RIDES)) {
          const store = db.createObjectStore(IDB_STORE_RIDES, { keyPath: 'recordKey' })
          if (typeof store?.createIndex === 'function') {
            store.createIndex('byOwner', 'ownerId', { unique: false })
          }
        }
        if (!db.objectStoreNames.contains(IDB_STORE_META)) {
          db.createObjectStore(IDB_STORE_META, { keyPath: 'metaKey' })
        }
        if (!db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) {
          db.createObjectStore(IDB_STORE_TOMBSTONES, { keyPath: 'recordKey' })
        }
        if (!db.objectStoreNames.contains(IDB_STORE_CONFLICTS)) {
          db.createObjectStore(IDB_STORE_CONFLICTS, { keyPath: 'conflictKey' })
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

export function updateOwnerSnapshot(ownerId, records) {
  const cleanOwner = cleanUserKey(ownerId)
  const pending = []
  const quarantined = []
  for (const rec of records) {
    if (!rec || rec.ownerId !== cleanOwner) continue
    if (rec.status === RIDE_STATES.PENDING || rec.status === RIDE_STATES.SYNCING) {
      pending.push(rec.ride)
    } else if (rec.status === RIDE_STATES.QUARANTINED) {
      quarantined.push({
        ...rec.ride,
        syncError: rec.syncError,
        errorStatus: rec.errorStatus,
        failedAt: rec.failedAt,
        retryCount: rec.retryCount,
        status: RIDE_STATES.QUARANTINED
      })
    }
  }
  snapshotCacheByOwner.set(cleanOwner, { pending, quarantined })
}

export function hasOwnerSnapshot(ownerId) {
  return snapshotCacheByOwner.has(cleanUserKey(ownerId))
}

export function upsertOwnerSnapshotRecord(ownerId, rec) {
  if (!rec) return
  const cleanOwner = cleanUserKey(ownerId)
  if (!snapshotCacheByOwner.has(cleanOwner)) return
  const snap = snapshotCacheByOwner.get(cleanOwner)
  const rid = String(rec.id || rec.ride?.id || '')
  snap.pending = snap.pending.filter((r) => String(r?.id) !== rid)
  snap.quarantined = snap.quarantined.filter((r) => String(r?.id) !== rid)
  if (rec.status === RIDE_STATES.PENDING || rec.status === RIDE_STATES.SYNCING) {
    snap.pending.push(rec.ride)
  } else if (rec.status === RIDE_STATES.QUARANTINED) {
    snap.quarantined.push({
      ...rec.ride,
      syncError: rec.syncError,
      errorStatus: rec.errorStatus,
      failedAt: rec.failedAt,
      retryCount: rec.retryCount,
      status: RIDE_STATES.QUARANTINED
    })
  }
}

export function removeOwnerSnapshotRecord(ownerId, rideId) {
  const cleanOwner = cleanUserKey(ownerId)
  if (!snapshotCacheByOwner.has(cleanOwner)) return
  const snap = snapshotCacheByOwner.get(cleanOwner)
  const rid = String(rideId)
  snap.pending = snap.pending.filter((r) => String(r?.id) !== rid)
  snap.quarantined = snap.quarantined.filter((r) => String(r?.id) !== rid)
}

export function getCachedSnapshot(userId = null, status = RIDE_STATES.PENDING) {
  const ownerId = cleanUserKey(userId)
  const snap = snapshotCacheByOwner.get(ownerId)
  if (snap) {
    return status === RIDE_STATES.QUARANTINED ? [...snap.quarantined] : [...snap.pending]
  }
  const memList = []
  for (const rec of memoryDegradedRides.values()) {
    if (rec.ownerId === ownerId && rec.status === status) {
      memList.push(
        status === RIDE_STATES.QUARANTINED
          ? { ...rec.ride, syncError: rec.syncError, errorStatus: rec.errorStatus, failedAt: rec.failedAt }
          : rec.ride
      )
    }
  }
  return memList
}

export async function idbGetRecord(ownerId, rideId) {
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

export async function idbGetAllForOwner(ownerId) {
  const cleanOwner = cleanUserKey(ownerId)
  const db = await openIdbV3()
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE_RIDES, 'readonly')
      const store = tx.objectStore(IDB_STORE_RIDES)
      const finish = (rows) => {
        const list = (Array.isArray(rows) ? rows : [])
          .filter((r) => r && r.ownerId === cleanOwner && r.id)
          .sort((a, b) => Number(a.createdOrder || a.updatedAt || 0) - Number(b.createdOrder || b.updatedAt || 0))
        resolve(list)
      }
      if (typeof store.index === 'function') {
        try {
          const idx = store.index('byOwner')
          const req = idx.getAll(cleanOwner)
          req.onsuccess = () => finish(req.result)
          req.onerror = () => reject(req.error || new Error('IndexedDB index query failed'))
          return
        } catch {}
      }
      const req = store.getAll()
      req.onsuccess = () => finish(req.result)
      req.onerror = () => reject(req.error || new Error('IndexedDB getAll failed'))
    } catch (err) {
      reject(err)
    }
  })
}

export async function idbPutRecordVerified(record) {
  const db = await openIdbV3()
  const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
  tx.objectStore(IDB_STORE_RIDES).put(record)
  await txDone(tx, { ok: true })
  const verify = await idbGetRecord(record.ownerId, record.id)
  if (!verify || verify.id !== record.id || verify.status !== record.status) {
    throw new Error('IndexedDB write verification failed')
  }
  return verify
}

export async function idbTransitionRecordAtomic(ownerId, rideId, nextStatus, patch = {}) {
  const db = await openIdbV3()
  const cleanOwner = cleanUserKey(ownerId)
  const recordKey = makeRecordKey(cleanOwner, rideId)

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
          assertValidTransition(current.status, nextStatus)
          candidateNext = {
            ...current,
            ...patch,
            status: nextStatus,
            updatedAt: Date.now()
          }
          store.put(candidateNext)
        } catch (err) {
          try { tx.abort?.() } catch {}
          reject(err)
        }
      }
      getReq.onerror = () => reject(getReq.error || new Error('IndexedDB read failed'))
      tx.oncomplete = () => resolve(candidateNext)
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transition failed'))
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transition aborted'))
    } catch (err) {
      reject(err)
    }
  })

  if (updated) {
    const verify = await idbGetRecord(cleanOwner, rideId)
    if (!verify || verify.status !== nextStatus) {
      throw new Error('IndexedDB status transition verification failed')
    }
    return verify
  }
  return null
}

export async function idbDeleteRecordVerified(ownerId, rideId) {
  const db = await openIdbV3()
  const cleanOwner = cleanUserKey(ownerId)
  const recordKey = makeRecordKey(cleanOwner, rideId)
  const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
  tx.objectStore(IDB_STORE_RIDES).delete(recordKey)
  await txDone(tx, { ok: true })
  const check = await idbGetRecord(cleanOwner, rideId)
  if (check) {
    throw new Error('IndexedDB delete verification failed')
  }
  return { ok: true }
}

export async function idbGetMeta(metaKey) {
  const db = await openIdbV3()
  if (!db.objectStoreNames.contains(IDB_STORE_META)) return null
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE_META, 'readonly')
      const req = tx.objectStore(IDB_STORE_META).get(metaKey)
      req.onsuccess = () => resolve(req.result || null)
      req.onerror = () => reject(req.error || new Error('Meta read failed'))
    } catch (err) {
      reject(err)
    }
  })
}

export async function idbPutMeta(metaKey, payload) {
  const db = await openIdbV3()
  if (!db.objectStoreNames.contains(IDB_STORE_META)) return
  const tx = db.transaction(IDB_STORE_META, 'readwrite')
  tx.objectStore(IDB_STORE_META).put({ metaKey, ...payload })
  await txDone(tx, true)
}

export async function recordTombstone(ownerId, rideId, reason = 'synced') {
  const cleanOwner = cleanUserKey(ownerId)
  const key = makeRecordKey(cleanOwner, rideId)
  const entry = {
    recordKey: key,
    ownerId: cleanOwner,
    id: String(rideId),
    reason,
    at: new Date().toISOString()
  }
  // Keep in memory map too so if IDB was temporarily down when synced/deleted,
  // IDB recovery will flush this tombstone BEFORE reading stale IDB copies!
  memoryDegradedTombstones.set(key, entry)
  memoryDegradedRides.delete(key)

  if (!hasIndexedDb()) return
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) return
    const tx = db.transaction(IDB_STORE_TOMBSTONES, 'readwrite')
    tx.objectStore(IDB_STORE_TOMBSTONES).put(entry)
    await txDone(tx, true)
    memoryDegradedTombstones.delete(key)
  } catch {}
}

export async function clearTombstone(ownerId, rideId) {
  const cleanOwner = cleanUserKey(ownerId)
  const key = makeRecordKey(cleanOwner, rideId)
  memoryDegradedTombstones.delete(key)
  if (!hasIndexedDb()) return
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) return
    const tx = db.transaction(IDB_STORE_TOMBSTONES, 'readwrite')
    tx.objectStore(IDB_STORE_TOMBSTONES).delete(key)
    await txDone(tx, true)
  } catch {}
}

export async function getTombstoneMapForOwner(ownerId) {
  const cleanOwner = cleanUserKey(ownerId)
  const out = new Map()
  for (const t of memoryDegradedTombstones.values()) {
    if (t.ownerId === cleanOwner) out.set(String(t.id), t)
  }
  if (!hasIndexedDb()) return out
  const db = await openIdbV3()
  if (!db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) return out
  const rows = await new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE_TOMBSTONES, 'readonly')
      const req = tx.objectStore(IDB_STORE_TOMBSTONES).getAll()
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : [])
      req.onerror = () => reject(req.error || new Error('Tombstones read failed'))
    } catch (err) {
      reject(err)
    }
  })
  for (const r of rows) {
    if (r?.ownerId === cleanOwner && r?.id) out.set(String(r.id), r)
  }
  return out
}

export async function saveConflictRecord(ownerId, rideId, versions) {
  if (!hasIndexedDb()) return
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_CONFLICTS)) return
    const tx = db.transaction(IDB_STORE_CONFLICTS, 'readwrite')
    tx.objectStore(IDB_STORE_CONFLICTS).put({
      conflictKey: `${makeRecordKey(ownerId, rideId)}::${Date.now()}`,
      ownerId: cleanUserKey(ownerId),
      id: String(rideId),
      detectedAt: new Date().toISOString(),
      versions
    })
    await txDone(tx, true)
  } catch {}
}

/**
 * Flushes any degraded in-memory tombstones & rides created while IndexedDB was temporarily down
 * back into IndexedDB cleanly once IndexedDB becomes available again.
 * Preserves exact statuses (pending vs quarantined) and NEVER overwrites IDB with stale memory!
 */
export async function flushDegradedMemoryToIdb(ownerId) {
  if (!hasIndexedDb()) return false
  const cleanOwner = cleanUserKey(ownerId)
  const hasTombstones = Array.from(memoryDegradedTombstones.values()).some((t) => t.ownerId === cleanOwner)
  const hasRides = Array.from(memoryDegradedRides.values()).some((r) => r.ownerId === cleanOwner)
  if (!hasTombstones && !hasRides) return true

  const db = await openIdbV3()

  // 1. Flush pending tombstones FIRST so synced/deleted rides during IDB outage are deleted from IDB!
  for (const [key, tomb] of Array.from(memoryDegradedTombstones.entries())) {
    if (tomb.ownerId !== cleanOwner) continue
    if (db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) {
      const tTx = db.transaction(IDB_STORE_TOMBSTONES, 'readwrite')
      tTx.objectStore(IDB_STORE_TOMBSTONES).put(tomb)
      await txDone(tTx, true)
    }
    const existing = await idbGetRecord(cleanOwner, tomb.id)
    if (existing) {
      await idbDeleteRecordVerified(cleanOwner, tomb.id)
    }
    memoryDegradedTombstones.delete(key)
  }

  // 2. Flush degraded rides preserving exact status (pending or quarantined)
  const tombMap = await getTombstoneMapForOwner(cleanOwner)
  for (const [key, rec] of Array.from(memoryDegradedRides.entries())) {
    if (rec.ownerId !== cleanOwner) continue
    if (tombMap.has(rec.id)) {
      memoryDegradedRides.delete(key)
      continue
    }
    const existing = await idbGetRecord(cleanOwner, rec.id)
    if (!existing) {
      await idbPutRecordVerified(rec)
    } else if (
      existing.status === RIDE_STATES.PENDING &&
      rec.status === RIDE_STATES.QUARANTINED &&
      canTransition(existing.status, RIDE_STATES.QUARANTINED)
    ) {
      // Preserve quarantine transition performed while IDB was down (BUG-04 fix!)
      await idbTransitionRecordAtomic(cleanOwner, rec.id, RIDE_STATES.QUARANTINED, {
        syncError: rec.syncError,
        errorStatus: rec.errorStatus,
        failedAt: rec.failedAt,
        retryCount: rec.retryCount
      })
    }
    memoryDegradedRides.delete(key)
  }
  return true
}

export function putDegradedMemoryRecord(record) {
  memoryDegradedRides.set(record.recordKey, record)
  const ownerList = Array.from(memoryDegradedRides.values()).filter((r) => r.ownerId === record.ownerId)
  updateOwnerSnapshot(record.ownerId, ownerList)
}

export function getDegradedMemoryRecord(ownerId, rideId) {
  return memoryDegradedRides.get(makeRecordKey(ownerId, rideId)) || null
}

export function getDegradedMemoryAll(ownerId) {
  const cleanOwner = cleanUserKey(ownerId)
  return Array.from(memoryDegradedRides.values()).filter((r) => r.ownerId === cleanOwner)
}

export function deleteDegradedMemoryRecord(ownerId, rideId) {
  const cleanOwner = cleanUserKey(ownerId)
  memoryDegradedRides.delete(makeRecordKey(cleanOwner, rideId))
  updateOwnerSnapshot(cleanOwner, getDegradedMemoryAll(cleanOwner))
}

export async function recoverStuckSyncingRides(ownerId) {
  const recs = await idbGetAllForOwner(ownerId)
  for (const r of recs) {
    if (r.status === RIDE_STATES.SYNCING) {
      await idbTransitionRecordAtomic(ownerId, r.id, RIDE_STATES.PENDING, {})
    }
  }
}

export async function clearOwnerIdbAndMemory(ownerId) {
  const cleanOwner = cleanUserKey(ownerId)
  snapshotCacheByOwner.delete(cleanOwner)
  for (const [k, v] of Array.from(memoryDegradedRides.entries())) {
    if (v.ownerId === cleanOwner) memoryDegradedRides.delete(k)
  }
  for (const [k, v] of Array.from(memoryDegradedTombstones.entries())) {
    if (v.ownerId === cleanOwner) memoryDegradedTombstones.delete(k)
  }
  if (!hasIndexedDb()) return
  try {
    const db = await openIdbV3()
    const all = await idbGetAllForOwner(cleanOwner)
    if (all.length) {
      const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
      const store = tx.objectStore(IDB_STORE_RIDES)
      for (const rec of all) store.delete(rec.recordKey)
      await txDone(tx, true)
    }
    if (db.objectStoreNames.contains(IDB_STORE_META)) {
      const mTx = db.transaction(IDB_STORE_META, 'readwrite')
      mTx.objectStore(IDB_STORE_META).delete(`migration_v25_done::${cleanOwner}`)
      mTx.objectStore(IDB_STORE_META).delete(`migration_v2_done::${cleanOwner}`)
      await txDone(mTx, true)
    }
    if (db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) {
      const tTx = db.transaction(IDB_STORE_TOMBSTONES, 'readwrite')
      const tStore = tTx.objectStore(IDB_STORE_TOMBSTONES)
      const tAll = await new Promise((r) => {
        const g = tStore.getAll()
        g.onsuccess = () => r(g.result || [])
        g.onerror = () => r([])
      })
      for (const row of tAll) {
        if (row?.ownerId === cleanOwner) tStore.delete(row.recordKey)
      }
      await txDone(tTx, true)
    }
  } catch {}
}

export async function idbTryAcquireLease(lockKey, ownerToken, leaseMs = 8000) {
  if (!hasIndexedDb()) return { supported: false, acquired: false }
  const db = await openIdbV3()
  if (!db.objectStoreNames.contains(IDB_STORE_META)) return { supported: false, acquired: false }
  const metaKey = `lock::${String(lockKey)}`
  const now = Date.now()
  const acquired = await new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE_META, 'readwrite')
      const store = tx.objectStore(IDB_STORE_META)
      const getReq = store.get(metaKey)
      let won = false
      getReq.onsuccess = () => {
        const cur = getReq.result
        if (!cur || !cur.token || Number(cur.expiresAt || 0) <= now || cur.token === ownerToken) {
          store.put({ metaKey, token: ownerToken, expiresAt: now + leaseMs })
          won = true
        }
      }
      getReq.onerror = () => reject(getReq.error || new Error('IDB lease read failed'))
      tx.oncomplete = () => resolve(won)
      tx.onerror = () => reject(tx.error || new Error('IDB lease tx failed'))
      tx.onabort = () => reject(tx.error || new Error('IDB lease tx aborted'))
    } catch (err) {
      reject(err)
    }
  })
  return { supported: true, acquired }
}

export async function idbReleaseLease(lockKey, ownerToken) {
  if (!hasIndexedDb()) return
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_META)) return
    const metaKey = `lock::${String(lockKey)}`
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE_META, 'readwrite')
        const store = tx.objectStore(IDB_STORE_META)
        const getReq = store.get(metaKey)
        getReq.onsuccess = () => {
          if (getReq.result?.token === ownerToken) {
            store.delete(metaKey)
          }
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  } catch {}
}
