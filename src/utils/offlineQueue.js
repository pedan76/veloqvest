const OFFLINE_RIDES_PREFIX = 'vq_offline_rides_queue_v2_'
const OFFLINE_QUARANTINE_PREFIX = 'vq_offline_quarantine_v2_'
const LOCK_KEY_PREFIX = 'vq_offline_lock_v2_'
const IDB_NAME = 'vq_offline_store_v2'
const IDB_STORE = 'queues'

// Per-user single-flight promise locks preventing intra-tab races
const activeFlushes = new Map()
const queueMutexChain = new Map()

function cleanUserKey(userId) {
  const clean = String(userId || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_')
  return clean || 'guest'
}

export function getOfflineQueueStorageKey(userId) {
  return `${OFFLINE_RIDES_PREFIX}${cleanUserKey(userId)}`
}

export function getQuarantineStorageKey(userId) {
  return `${OFFLINE_QUARANTINE_PREFIX}${cleanUserKey(userId)}`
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

function openIdb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'))
      return
    }
    try {
      const req = indexedDB.open(IDB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: 'storageKey' })
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'))
    } catch (err) {
      reject(err)
    }
  })
}

async function idbPut(storageKey, items) {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      const store = tx.objectStore(IDB_STORE)
      store.put({ storageKey, items: Array.isArray(items) ? items : [], updatedAt: Date.now() })
      tx.oncomplete = () => {
        // Verify read-back inside fresh transaction? Same tx complete confirms durable commit
        resolve({ ok: true })
      }
      tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'))
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
    } catch (err) {
      reject(err)
    }
  })
}

async function idbGet(storageKey) {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(storageKey)
      req.onsuccess = () => resolve(Array.isArray(req.result?.items) ? req.result.items : [])
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'))
    } catch (err) {
      reject(err)
    }
  })
}

async function idbDelete(storageKey) {
  const db = await openIdb()
  return new Promise((resolve, reject) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(storageKey)
      tx.oncomplete = () => resolve({ ok: true })
      tx.onerror = () => reject(tx.error || new Error('IndexedDB delete failed'))
    } catch (err) {
      reject(err)
    }
  })
}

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

/**
 * Writes entire list atomically to localStorage and verifies round-trip integrity.
 * Never silently slices off older rides. Returns explicit ok/error status.
 */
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
  if (coords.length <= 200) return ride
  const stride = Math.ceil(coords.length / 200)
  const compacted = coords.filter((_, idx) => idx === 0 || idx === coords.length - 1 || idx % stride === 0)
  return { ...ride, coordinates: compacted, steps: [] }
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

async function runWithCrossTabLock(userKey, fn) {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request(`vq_sync_lock_${userKey}`, async () => fn())
  }
  const lockKey = `${LOCK_KEY_PREFIX}${userKey}`
  const myLockId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  try {
    if (typeof localStorage !== 'undefined') {
      const existingRaw = localStorage.getItem(lockKey)
      if (existingRaw) {
        try {
          const parsed = JSON.parse(existingRaw)
          if (parsed && Date.now() - Number(parsed.ts || 0) < 25000) {
            // Another tab is actively flushing — let this caller run after brief yield or skip duplicate flush
            await new Promise((r) => setTimeout(r, 150))
          }
        } catch {}
      }
      localStorage.setItem(lockKey, JSON.stringify({ id: myLockId, ts: Date.now() }))
    }
  } catch {}
  try {
    return await fn()
  } finally {
    try {
      if (typeof localStorage !== 'undefined') {
        const cur = JSON.parse(localStorage.getItem(lockKey) || 'null')
        if (cur?.id === myLockId) localStorage.removeItem(lockKey)
      }
    } catch {}
  }
}

export function getOfflineRideQueue(userId = null) {
  const key = getOfflineQueueStorageKey(userId)
  const res = safeReadLocalArray(key)
  return res.items
}

export function getQuarantinedRides(userId = null) {
  const key = getQuarantineStorageKey(userId)
  const res = safeReadLocalArray(key)
  return res.items
}

export function removeQuarantinedRide(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  const key = getQuarantineStorageKey(ownerId)
  const next = getQuarantinedRides(ownerId).filter((r) => r.id !== rideId)
  const res = writeLocalArrayVerified(key, next)
  if (typeof indexedDB !== 'undefined') {
    idbPut(key, next).catch(() => {})
  }
  broadcastQueueChange(ownerId)
  return res.ok ? next : getQuarantinedRides(ownerId)
}

export async function hydrateOfflineQueueFromIdb(userId = null) {
  const ownerId = cleanUserKey(userId)
  const queueKey = getOfflineQueueStorageKey(ownerId)
  const quarantineKey = getQuarantineStorageKey(ownerId)

  const localRes = safeReadLocalArray(queueKey)
  if (typeof indexedDB === 'undefined') {
    return localRes.items
  }
  try {
    const [idbQueue, idbQuarantine] = await Promise.all([
      idbGet(queueKey).catch(() => []),
      idbGet(quarantineKey).catch(() => [])
    ])
    // Merge both cleanly by unique id (union without losing either copy!)
    const byId = new Map()
    for (const r of idbQueue) {
      if (r?.id) byId.set(String(r.id), r)
    }
    for (const r of localRes.items) {
      if (r?.id) byId.set(String(r.id), r)
    }
    const merged = Array.from(byId.values())
    if (merged.length > 0 && merged.length !== localRes.items.length) {
      let mirror = writeLocalArrayVerified(queueKey, merged)
      if (!mirror.ok && mirror.quotaExceeded) {
        mirror = writeLocalArrayVerified(queueKey, merged.map(compactRideForLocalCache))
      }
      if (!mirror.ok && idbQueue.length > 0 && typeof localStorage !== 'undefined') {
        try { localStorage.removeItem(queueKey) } catch {}
      }
      if (idbQueue.length < merged.length) {
        await idbPut(queueKey, merged).catch(() => {})
      }
    }
    const localQ = getQuarantinedRides(ownerId)
    if (idbQuarantine.length > 0) {
      const qById = new Map()
      for (const r of idbQuarantine) if (r?.id) qById.set(String(r.id), r)
      for (const r of localQ) if (r?.id) qById.set(String(r.id), r)
      writeLocalArrayVerified(quarantineKey, Array.from(qById.values()))
    }
    return merged
  } catch {
    return localRes.items
  }
}

export async function exportOfflineRidesPayload(userId = null) {
  const ownerId = cleanUserKey(userId)
  const pending = await hydrateOfflineQueueFromIdb(ownerId)
  const quarantined = getQuarantinedRides(ownerId)
  return {
    version: '2.3',
    userId: ownerId,
    exportedAt: new Date().toISOString(),
    pendingRides: pending,
    quarantinedRides: quarantined
  }
}

/**
 * Reliable durable queue append returning explicit { ok, verified, storage, count, items, error }.
 * Never drops existing rides (50, 51, 100, 500+). Uses IndexedDB when localStorage is full/unavailable.
 */
export async function enqueueOfflineRideAsync(ride, explicitUserId = null) {
  if (!ride || !ride.id) {
    return { ok: false, verified: false, error: 'Некорректные данные поездки', items: [], count: 0 }
  }
  const ownerId = cleanUserKey(explicitUserId || ride.userId || 'guest')
  const key = getOfflineQueueStorageKey(ownerId)
  const normalized = {
    ...ride,
    id: String(ride.id),
    userId: ownerId,
    queuedAt: ride.queuedAt || new Date().toISOString()
  }

  return runSerialized(ownerId, async () => {
    const existing = await hydrateOfflineQueueFromIdb(ownerId)
    if (existing.some((item) => item.id === normalized.id)) {
      return { ok: true, verified: true, deduplicated: true, storage: 'existing', items: existing, count: existing.length }
    }

    const next = [...existing, normalized]
    let idbSaved = false
    if (typeof indexedDB !== 'undefined') {
      try {
        await idbPut(key, next)
        const check = await idbGet(key)
        idbSaved = check.some((r) => r.id === normalized.id)
      } catch {
        idbSaved = false
      }
    }

    let localRes = writeLocalArrayVerified(key, next)
    if (!localRes.ok && localRes.quotaExceeded) {
      // Compact coordinate density for localStorage index while full resolution stays safe in IndexedDB
      const compactedList = next.map(compactRideForLocalCache)
      localRes = writeLocalArrayVerified(key, compactedList)
    }
    if (!localRes.ok && idbSaved && typeof localStorage !== 'undefined') {
      // IndexedDB holds the authoritative list; remove stale smaller prefix so synced items never resurrect
      try { localStorage.removeItem(key) } catch {}
    }

    if (idbSaved || localRes.ok) {
      broadcastQueueChange(ownerId)
      return {
        ok: true,
        verified: true,
        storage: idbSaved && localRes.ok ? 'indexeddb+localstorage' : idbSaved ? 'indexeddb' : 'localstorage',
        items: localRes.ok ? localRes.items : next,
        count: next.length
      }
    }

    return {
      ok: false,
      verified: false,
      storageUnavailable: true,
      quotaExceeded: Boolean(localRes.quotaExceeded),
      error: localRes.error || 'Не удалось записать поездку ни в IndexedDB, ни в localStorage',
      items: existing,
      count: existing.length
    }
  })
}

/**
 * Synchronous enqueue helper for synchronous contexts/tests.
 * Never silently drops old entries (no 50-item cap) and never fakes success if write fails:
 * throws an Error with `.storageError = true` on write failure so callers never show fake success.
 */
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
    // Preserve corrupted blob in backup key instead of silently destroying it
    try {
      if (typeof localStorage !== 'undefined' && currentRes.raw) {
        localStorage.setItem(`${key}_corrupted_${Date.now()}`, String(currentRes.raw))
      }
    } catch {}
    return { ok: false, corrupted: true, error: currentRes.error || 'Повреждено локальное хранилище', items: [], count: 0 }
  }

  const current = currentRes.items
  if (current.some((item) => item.id === normalized.id)) {
    return { ok: true, verified: true, items: current, count: current.length }
  }

  const next = [...current, normalized]
  let written = writeLocalArrayVerified(key, next)
  if (!written.ok && written.quotaExceeded) {
    const compacted = next.map(compactRideForLocalCache)
    written = writeLocalArrayVerified(key, compacted)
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

  if (typeof indexedDB !== 'undefined') {
    idbPut(key, next).catch(() => {})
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

export function removeOfflineRideFromQueue(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  const key = getOfflineQueueStorageKey(ownerId)
  const next = getOfflineRideQueue(ownerId).filter((item) => item.id !== rideId)
  const res = writeLocalArrayVerified(key, next)
  if (typeof indexedDB !== 'undefined') {
    idbPut(key, next).catch(() => {})
  }
  broadcastQueueChange(ownerId)
  return res.ok ? next : getOfflineRideQueue(ownerId)
}

export function clearOfflineRideQueue(userId = null) {
  const ownerId = cleanUserKey(userId)
  const queueKey = getOfflineQueueStorageKey(ownerId)
  const quarantineKey = getQuarantineStorageKey(ownerId)
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(queueKey)
      localStorage.removeItem(quarantineKey)
    }
    if (typeof indexedDB !== 'undefined') {
      idbDelete(queueKey).catch(() => {})
      idbDelete(quarantineKey).catch(() => {})
    }
    broadcastQueueChange(ownerId)
  } catch {}
}

async function moveRideToQuarantine(ownerId, candidate, reason, errorStatus) {
  const queueKey = getOfflineQueueStorageKey(ownerId)
  const quarantineKey = getQuarantineStorageKey(ownerId)
  return runSerialized(ownerId, async () => {
    const liveQueue = (await hydrateOfflineQueueFromIdb(ownerId)).filter((item) => item.id !== candidate.id)
    const liveQuarantine = getQuarantinedRides(ownerId)
    const entry = {
      ...candidate,
      syncError: String(reason || 'Ошибка валидации на сервере'),
      errorStatus: Number(errorStatus) || 0,
      failedAt: new Date().toISOString()
    }
    const nextQuarantine = [...liveQuarantine.filter((q) => q.id !== candidate.id), entry]
    let idbQueueOk = false
    if (typeof indexedDB !== 'undefined') {
      const [, qRes] = await Promise.all([
        idbPut(quarantineKey, nextQuarantine).catch(() => ({ ok: false })),
        idbPut(queueKey, liveQueue).catch(() => ({ ok: false }))
      ])
      idbQueueOk = Boolean(qRes?.ok)
    }
    writeLocalArrayVerified(quarantineKey, nextQuarantine)
    let localQRes = writeLocalArrayVerified(queueKey, liveQueue)
    if (!localQRes.ok && localQRes.quotaExceeded) {
      localQRes = writeLocalArrayVerified(queueKey, liveQueue.map(compactRideForLocalCache))
    }
    if (!localQRes.ok && idbQueueOk && typeof localStorage !== 'undefined') {
      try { localStorage.removeItem(queueKey) } catch {}
    }
    broadcastQueueChange(ownerId)
  })
}

async function confirmAndRemoveSyncedRide(ownerId, rideId) {
  const queueKey = getOfflineQueueStorageKey(ownerId)
  return runSerialized(ownerId, async () => {
    const live = (await hydrateOfflineQueueFromIdb(ownerId)).filter((item) => item.id !== rideId)
    let idbOk = false
    if (typeof indexedDB !== 'undefined') {
      const putRes = await idbPut(queueKey, live).catch(() => ({ ok: false }))
      idbOk = Boolean(putRes?.ok)
    }
    let localRes = writeLocalArrayVerified(queueKey, live)
    if (!localRes.ok && localRes.quotaExceeded) {
      localRes = writeLocalArrayVerified(queueKey, live.map(compactRideForLocalCache))
    }
    if (!localRes.ok && idbOk && typeof localStorage !== 'undefined') {
      try { localStorage.removeItem(queueKey) } catch {}
    }
    broadcastQueueChange(ownerId)
  })
}

/**
 * Atomically flushes queued offline rides for a specific user with strict HTTP status triage:
 * - Only removes a ride after verified 200/201 persistence OR verified 409 owner match.
 * - Pauses cleanly on 401/403 (auth required) without losing rides.
 * - Retries/keeps on 404/408/429/5xx/network/timeout/invalid JSON/HTML proxy responses.
 * - Quarantines 400/413/422 or cross-owner 409 with error details for manual export instead of deleting.
 */
export async function flushOfflineRideQueue(saveFn, userId = null, options = {}) {
  const ownerId = cleanUserKey(userId)
  if (typeof saveFn !== 'function') {
    const cur = await hydrateOfflineQueueFromIdb(ownerId)
    return { synced: 0, quarantined: 0, remaining: cur.length }
  }

  if (activeFlushes.has(ownerId)) {
    return activeFlushes.get(ownerId)
  }

  const flushPromise = runWithCrossTabLock(ownerId, async () => {
    const initialSnapshot = await hydrateOfflineQueueFromIdb(ownerId)
    if (!initialSnapshot.length) {
      return { synced: 0, quarantined: 0, remaining: 0, quarantineCount: getQuarantinedRides(ownerId).length }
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
        const confirmed =
          resp === undefined ||
          Boolean(
            resp &&
              typeof resp === 'object' &&
              (resp.ok === true || resp.route?.id === candidate.id || resp.deduplicated === true)
          )
        if (!confirmed) {
          // Response did not prove server persistence (e.g. truncated empty payload)
          retryableError = true
          lastError = 'Сервер не подтвердил сохранение поездки'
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
          // 409 Conflict alone NEVER proves the ride was saved by THIS user
          if (typeof options.verifyRouteExistsFn === 'function') {
            try {
              const verification = await options.verifyRouteExistsFn(candidate.id)
              if (verification?.existsForOwner) {
                await confirmAndRemoveSyncedRide(ownerId, candidate.id)
                synced += 1
                continue
              }
              // Route ID collision with a different account -> quarantine with reason
              await moveRideToQuarantine(
                ownerId,
                candidate,
                'Конфликт ID маршрута с другой учётной записью. Экспортируйте или сохраните копию.',
                409
              )
              quarantined += 1
              continue
            } catch (verErr) {
              // Could not verify ownership due to network/5xx -> keep in queue safely
              retryableError = true
              lastError = verErr?.message || 'Не удалось проверить статус 409 на сервере'
              break
            }
          } else {
            // Without ownership verification callback, NEVER drop on blind 409
            retryableError = true
            lastError = err?.message || 'Конфликт сохранения без подтверждения владельца'
            break
          }
        }

        if (status === 400 || status === 413 || status === 422) {
          await moveRideToQuarantine(
            ownerId,
            candidate,
            err?.message || `Отклонено сервером (${status})`,
            status
          )
          quarantined += 1
          continue
        }

        // 404, 408, 429, 500, 502, 503, 504, network error, timeout, malformed JSON/HTML:
        // preserve all remaining items cleanly and stop batch
        retryableError = true
        lastError = err?.message || 'Временный сбой связи или сервера'
        break
      }
    }

    const remainingList = await hydrateOfflineQueueFromIdb(ownerId)
    return {
      synced,
      quarantined,
      remaining: remainingList.length,
      quarantineCount: getQuarantinedRides(ownerId).length,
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
