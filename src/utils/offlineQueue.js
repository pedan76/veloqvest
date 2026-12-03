const OFFLINE_RIDES_PREFIX = 'vq_offline_rides_queue_v2_'
const MAX_QUEUED_RIDES = 50
const IDB_NAME = 'vq_offline_store'
const IDB_STORE = 'rides'

// Per-user single-flight promise locks preventing concurrent flush/enqueue races
const activeFlushes = new Map()
const queueMutexChain = new Map()

function cleanUserKey(userId) {
  const clean = String(userId || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_')
  return clean || 'guest'
}

export function getOfflineQueueStorageKey(userId) {
  return `${OFFLINE_RIDES_PREFIX}${cleanUserKey(userId)}`
}

function mirrorToIndexedDb(op, userKey, payload = null) {
  try {
    if (typeof indexedDB === 'undefined') return
    const req = indexedDB.open(IDB_NAME, 1)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'storageKey' })
      }
    }
    req.onsuccess = () => {
      try {
        const db = req.result
        const tx = db.transaction(IDB_STORE, 'readwrite')
        const store = tx.objectStore(IDB_STORE)
        const key = getOfflineQueueStorageKey(userKey)
        if (op === 'put') {
          store.put({ storageKey: key, items: Array.isArray(payload) ? payload : [], updatedAt: Date.now() })
        } else if (op === 'delete') {
          store.delete(key)
        }
      } catch {}
    }
  } catch {}
}

/**
 * Restores queue from IndexedDB backup if localStorage was evicted.
 */
export async function hydrateOfflineQueueFromIdb(userId) {
  const key = getOfflineQueueStorageKey(userId)
  if (getOfflineRideQueue(userId).length > 0 || typeof indexedDB === 'undefined') {
    return getOfflineRideQueue(userId)
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'storageKey' })
        }
      }
      req.onsuccess = () => {
        try {
          const db = req.result
          const tx = db.transaction(IDB_STORE, 'readonly')
          const getReq = tx.objectStore(IDB_STORE).get(key)
          getReq.onsuccess = () => {
            const items = Array.isArray(getReq.result?.items) ? getReq.result.items : []
            if (items.length > 0) {
              writeQueueRaw(userId, items)
            }
            resolve(items)
          }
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

function compactRideForQuota(ride) {
  const coords = Array.isArray(ride?.coordinates) ? ride.coordinates : []
  if (coords.length <= 250) return ride
  const stride = Math.ceil(coords.length / 250)
  const compacted = coords.filter((_, idx) => idx === 0 || idx === coords.length - 1 || idx % stride === 0)
  return { ...ride, coordinates: compacted, steps: [] }
}

function writeQueueRaw(userId, items) {
  const key = getOfflineQueueStorageKey(userId)
  const trimmed = (Array.isArray(items) ? items : []).slice(-MAX_QUEUED_RIDES)
  try {
    localStorage.setItem(key, JSON.stringify(trimmed))
    mirrorToIndexedDb('put', userId, trimmed)
    return { ok: true, items: trimmed }
  } catch (err) {
    // Recover gracefully on QuotaExceededError by compacting oversized polylines
    try {
      const compacted = trimmed.map(compactRideForQuota)
      localStorage.setItem(key, JSON.stringify(compacted))
      mirrorToIndexedDb('put', userId, compacted)
      return { ok: true, compacted: true, items: compacted }
    } catch {
      return { ok: false, error: err?.message || 'Storage quota exceeded', items: trimmed }
    }
  }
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

export function getOfflineRideQueue(userId = null) {
  try {
    const key = getOfflineQueueStorageKey(userId)
    const raw = localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function enqueueOfflineRide(ride, explicitUserId = null) {
  if (!ride || !ride.id) return []
  const ownerId = cleanUserKey(explicitUserId || ride.userId || 'guest')
  const normalized = {
    ...ride,
    id: String(ride.id),
    userId: ownerId,
    queuedAt: ride.queuedAt || new Date().toISOString()
  }
  const current = getOfflineRideQueue(ownerId)
  if (current.some((item) => item.id === normalized.id)) {
    return current
  }
  const next = [...current, normalized].slice(-MAX_QUEUED_RIDES)
  const written = writeQueueRaw(ownerId, next)
  return written.items
}

export function removeOfflineRideFromQueue(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  const queue = getOfflineRideQueue(ownerId).filter((item) => item.id !== rideId)
  writeQueueRaw(ownerId, queue)
  return queue
}

export function clearOfflineRideQueue(userId = null) {
  const ownerId = cleanUserKey(userId)
  try {
    localStorage.removeItem(getOfflineQueueStorageKey(ownerId))
    mirrorToIndexedDb('delete', ownerId)
  } catch {}
}

/**
 * Atomically flushes queued offline rides for a specific user.
 * Re-reads live queue on every confirmed server acknowledgment so concurrent
 * enqueues made during network requests are NEVER overwritten or lost.
 */
export async function flushOfflineRideQueue(saveFn, userId = null) {
  const ownerId = cleanUserKey(userId)
  if (typeof saveFn !== 'function') {
    return { synced: 0, remaining: getOfflineRideQueue(ownerId).length }
  }

  if (activeFlushes.has(ownerId)) {
    return activeFlushes.get(ownerId)
  }

  const flushPromise = (async () => {
    const initialSnapshot = getOfflineRideQueue(ownerId)
    if (!initialSnapshot.length) {
      return { synced: 0, remaining: 0 }
    }

    let synced = 0
    for (const candidate of initialSnapshot) {
      if (!candidate?.id || cleanUserKey(candidate.userId || ownerId) !== ownerId) {
        continue
      }
      try {
        await saveFn(candidate)
        // Server explicitly confirmed or deduplicated — atomically remove ONLY this id from live queue
        await runSerialized(ownerId, () => {
          const live = getOfflineRideQueue(ownerId).filter((item) => item.id !== candidate.id)
          writeQueueRaw(ownerId, live)
        })
        synced += 1
      } catch (err) {
        const status = Number(err?.status)
        if (status === 400 || status === 404 || status === 409) {
          // Non-retryable client conflict/validation error: drop bad item cleanly without touching others
          await runSerialized(ownerId, () => {
            const live = getOfflineRideQueue(ownerId).filter((item) => item.id !== candidate.id)
            writeQueueRaw(ownerId, live)
          })
        } else {
          // Network offline or transient 5xx: preserve remaining entries and stop early
          break
        }
      }
    }

    return {
      synced,
      remaining: getOfflineRideQueue(ownerId).length
    }
  })().finally(() => {
    activeFlushes.delete(ownerId)
  })

  activeFlushes.set(ownerId, flushPromise)
  return flushPromise
}
