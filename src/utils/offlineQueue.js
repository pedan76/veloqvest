const LEGACY_V1_PREFIX = 'vq_offline_rides_'
const LEGACY_V2_QUEUE_PREFIX = 'vq_offline_rides_queue_v2_'
const LEGACY_V2_QUARANTINE_PREFIX = 'vq_offline_quarantine_v2_'

const V3_QUEUE_MIRROR_PREFIX = 'vq_offline_queue_v3_'
const V3_QUARANTINE_MIRROR_PREFIX = 'vq_offline_quarantine_v3_'
const V3_TOMBSTONES_PREFIX = 'vq_offline_tombstones_v3_'
const LOCK_KEY_PREFIX = 'vq_offline_lock_v3_'
const MIGRATION_DONE_PREFIX = 'vq_offline_migrated_v3_'

const IDB_NAME_V3 = 'vq_offline_store_v3'
const IDB_VERSION_V3 = 2
const IDB_STORE_RIDES = 'rides'
const IDB_STORE_META = 'meta'
const IDB_STORE_TOMBSTONES = 'tombstones'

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

function getTombstonesStorageKey(userId) {
  return `${V3_TOMBSTONES_PREFIX}${cleanUserKey(userId)}`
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
 * Cross-tab exclusive coordinator (FAIL-CLOSED on timeout):
 * - Uses native Web Locks API when available with an AbortSignal timeout.
 * - Falls back to a Compare-And-Swap lease mutex on localStorage with heartbeat renewal
 *   when Web Locks is unavailable.
 * - NEVER continues into `fn()` if lock acquisition timed out while another live tab
 *   still holds a fresh lease (throws an explicit LockTimeoutError with `.isLockTimeout = true`).
 */
async function runWithCrossTabLock(userKey, fn, options = {}) {
  const timeoutMs = Math.max(100, Number(options.lockTimeoutMs) || 10000)

  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    const lockName = `vq_cross_tab_lock_${userKey}`
    if (typeof AbortController !== 'undefined') {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('Cross-tab lock timeout')), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        return await navigator.locks.request(lockName, { signal: ac.signal }, async () => {
          clearTimeout(timer)
          return fn()
        })
      } catch (err) {
        if (err?.name === 'AbortError' || /lock timeout/i.test(String(err?.message || ''))) {
          const lockErr = new Error('Операция заблокирована другой активной вкладкой (таймаут ожидания)')
          lockErr.isLockTimeout = true
          throw lockErr
        }
        throw err
      } finally {
        clearTimeout(timer)
      }
    }
    return navigator.locks.request(lockName, async () => fn())
  }

  const lockKey = `${LOCK_KEY_PREFIX}${userKey}`
  const ownerToken = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  const LEASE_MS = 8000

  let acquired = false
  let storageAccessible = typeof localStorage !== 'undefined'

  if (storageAccessible) {
    const deadline = Date.now() + timeoutMs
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
          const check = JSON.parse(localStorage.getItem(lockKey) || 'null')
          if (check?.token === ownerToken) {
            acquired = true
            break
          }
        }
      } catch {
        storageAccessible = false
        break
      }
      await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 25)))
    }

    if (storageAccessible && !acquired) {
      const lockErr = new Error('Не удалось получить межвкладочную блокировку: другая вкладка удерживает очередь')
      lockErr.isLockTimeout = true
      throw lockErr
    }
  }

  // Heartbeat lease renewal while long operations execute
  let heartbeat = null
  if (acquired && typeof localStorage !== 'undefined') {
    heartbeat = setInterval(() => {
      try {
        const cur = JSON.parse(localStorage.getItem(lockKey) || 'null')
        if (cur?.token === ownerToken) {
          localStorage.setItem(lockKey, JSON.stringify({ token: ownerToken, expiresAt: Date.now() + LEASE_MS }))
        }
      } catch {}
    }, 2800)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
  }

  try {
    return await fn()
  } finally {
    if (heartbeat) clearInterval(heartbeat)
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

// ── IndexedDB v3 (per-ride + meta + tombstones) ───────────────────────────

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

async function idbPutRecordVerified(record) {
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

// ── Durable Meta & Synced/Deleted Tombstones ──────────────────────────────

function readLocalTombstones(ownerId) {
  const res = safeReadLocalArray(getTombstonesStorageKey(ownerId))
  return new Set(res.ok ? res.items.map(String) : [])
}

function recordLocalTombstone(ownerId, rideId) {
  if (typeof localStorage === 'undefined') return
  try {
    const key = getTombstonesStorageKey(ownerId)
    const cur = safeReadLocalArray(key)
    const list = cur.ok ? cur.items.map(String) : []
    const idStr = String(rideId)
    if (!list.includes(idStr)) {
      const next = [...list.slice(-1499), idStr]
      localStorage.setItem(key, JSON.stringify(next))
    }
  } catch {}
}

async function idbGetMeta(metaKey) {
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_META)) return null
    return await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE_META, 'readonly')
        const req = tx.objectStore(IDB_STORE_META).get(metaKey)
        req.onsuccess = () => resolve(req.result || null)
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  } catch {
    return null
  }
}

async function idbPutMeta(metaKey, payload) {
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_META)) return
    const tx = db.transaction(IDB_STORE_META, 'readwrite')
    tx.objectStore(IDB_STORE_META).put({ metaKey, ...payload })
    await txDone(tx, true)
  } catch {}
}

async function recordTombstone(ownerId, rideId, reason = 'synced') {
  recordLocalTombstone(ownerId, rideId)
  if (!hasIndexedDb()) return
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) return
    const tx = db.transaction(IDB_STORE_TOMBSTONES, 'readwrite')
    tx.objectStore(IDB_STORE_TOMBSTONES).put({
      recordKey: makeRecordKey(ownerId, rideId),
      ownerId,
      id: String(rideId),
      reason,
      at: new Date().toISOString()
    })
    await txDone(tx, true)
  } catch {}
}

async function clearTombstone(ownerId, rideId) {
  try {
    if (typeof localStorage !== 'undefined') {
      const key = getTombstonesStorageKey(ownerId)
      const cur = safeReadLocalArray(key)
      if (cur.ok) {
        localStorage.setItem(key, JSON.stringify(cur.items.filter((x) => String(x) !== String(rideId))))
      }
    }
  } catch {}
  if (!hasIndexedDb()) return
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) return
    const tx = db.transaction(IDB_STORE_TOMBSTONES, 'readwrite')
    tx.objectStore(IDB_STORE_TOMBSTONES).delete(makeRecordKey(ownerId, rideId))
    await txDone(tx, true)
  } catch {}
}

async function getTombstoneSetForOwner(ownerId) {
  const localSet = readLocalTombstones(ownerId)
  if (!hasIndexedDb()) return localSet
  try {
    const db = await openIdbV3()
    if (!db.objectStoreNames.contains(IDB_STORE_TOMBSTONES)) return localSet
    const rows = await new Promise((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE_TOMBSTONES, 'readonly')
        const req = tx.objectStore(IDB_STORE_TOMBSTONES).getAll()
        req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : [])
        req.onerror = () => resolve([])
      } catch {
        resolve([])
      }
    })
    for (const r of rows) {
      if (r?.ownerId === ownerId && r?.id) localSet.add(String(r.id))
    }
  } catch {}
  return localSet
}

// Legacy v2 IndexedDB read & cleanup helpers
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

async function deleteLegacyV2IdbArray(storageKey) {
  if (!hasIndexedDb()) return
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME_V2, 1)
      req.onsuccess = () => {
        try {
          const db = req.result
          if (!db.objectStoreNames.contains(IDB_STORE_V2)) {
            resolve(false)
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
    try { localStorage.removeItem(queueKey) } catch {}
  }

  const kRes = writeLocalArrayVerified(quarantineKey, quarantined)
  if (!kRes.ok) {
    try { localStorage.removeItem(quarantineKey) } catch {}
  }
}

// ── Bug #2.4-A Fix: Recover localStorage fallback rides into IDB safely ───

async function recoverLocalFallbackToIdb(ownerId) {
  if (!hasIndexedDb() || typeof localStorage === 'undefined') return 0
  const tombstones = await getTombstoneSetForOwner(ownerId)
  const queueRes = safeReadLocalArray(getOfflineQueueStorageKey(ownerId))
  const quarRes = safeReadLocalArray(getQuarantineStorageKey(ownerId))

  const candidates = []
  if (queueRes.ok) {
    for (const r of queueRes.items) {
      if (r?.id) candidates.push({ item: r, status: 'pending' })
    }
  }
  if (quarRes.ok) {
    for (const r of quarRes.items) {
      if (r?.id) candidates.push({ item: r, status: 'quarantined' })
    }
  }
  if (candidates.length === 0) return 0

  let recovered = 0
  for (const { item, status } of candidates) {
    const rideId = String(item.id)
    // Skip records already known synced/deleted OR belonging to a different user!
    if (tombstones.has(rideId)) continue
    if (item.userId && cleanUserKey(item.userId) !== ownerId) continue

    const existing = await idbGetRecord(ownerId, rideId)
    if (!existing) {
      const now = Date.now()
      const cleanRide = { ...item, id: rideId, userId: ownerId }
      delete cleanRide._writtenViaFallback
      await idbPutRecordVerified({
        recordKey: makeRecordKey(ownerId, rideId),
        id: rideId,
        ownerId,
        userId: ownerId,
        status,
        syncError: status === 'quarantined' ? String(item.syncError || '') : '',
        errorStatus: status === 'quarantined' ? Number(item.errorStatus || 0) : 0,
        failedAt: status === 'quarantined' ? item.failedAt || new Date().toISOString() : null,
        retryCount: Number(item.retryCount || 0),
        queuedAt: item.queuedAt || new Date().toISOString(),
        updatedAt: now,
        createdOrder: now,
        ride: cleanRide
      })
      recovered += 1
    }
  }
  return recovered
}

// ── Bug #2.4-B Fix: Idempotent, non-resurrecting migration v1/v2 -> v3 ────

export async function migrateLegacyQueuesToIdb(userId = null) {
  const ownerId = cleanUserKey(userId)
  if (!hasIndexedDb()) {
    if (typeof localStorage === 'undefined') return { ok: true, migrated: 0 }
    const legacyQueueKeys = [
      `${LEGACY_V2_QUEUE_PREFIX}${ownerId}`,
      ...(ownerId === 'guest' ? [] : [`${LEGACY_V1_PREFIX}${ownerId}`]),
      ...(ownerId === 'guest' ? [`${LEGACY_V1_PREFIX}guest`] : [])
    ]
    const v3QueueKey = getOfflineQueueStorageKey(ownerId)
    const cur = safeReadLocalArray(v3QueueKey)
    const tombstones = readLocalTombstones(ownerId)
    const byId = new Map((cur.ok ? cur.items : []).filter((x) => x?.id).map((x) => [String(x.id), x]))
    let added = 0
    const migratedKeys = []
    for (const k of legacyQueueKeys) {
      const legacy = safeReadLocalArray(k)
      if (legacy.ok && legacy.items.length > 0) {
        for (const item of legacy.items) {
          const itemId = String(item?.id || '')
          if (itemId && !byId.has(itemId) && !tombstones.has(itemId)) {
            byId.set(itemId, { ...item, id: itemId, userId: ownerId })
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
    for (const k of migratedKeys) {
      try { localStorage.removeItem(k) } catch {}
    }
    return { ok: true, migrated: added }
  }

  return runWithCrossTabLock(`mig_${ownerId}`, async () => {
    const metaKey = `migration_v2_done::${ownerId}`
    const idbMetaDone = await idbGetMeta(metaKey)
    const lsMigDone = typeof localStorage !== 'undefined' && localStorage.getItem(`${MIGRATION_DONE_PREFIX}${ownerId}`) === '1'

    const legacySources = [
      { key: `${LEGACY_V2_QUEUE_PREFIX}${ownerId}`, status: 'pending' },
      { key: `${LEGACY_V1_PREFIX}${ownerId}`, status: 'pending' },
      { key: `${LEGACY_V2_QUARANTINE_PREFIX}${ownerId}`, status: 'quarantined' }
    ]

    const hasRemainingLegacyLocal =
      typeof localStorage !== 'undefined' &&
      legacySources.some((s) => {
        const arr = safeReadLocalArray(s.key)
        return arr.ok && arr.items.length > 0
      })

    if ((idbMetaDone || lsMigDone) && !hasRemainingLegacyLocal) {
      // Migration already completed & verified — never re-import old IDB v2 entries!
      return { ok: true, migrated: 0, alreadyCompleted: true }
    }

    const tombstones = await getTombstoneSetForOwner(ownerId)
    const toMigrate = []
    const removableLocalKeys = []
    const removableV2IdbKeys = []

    for (const src of legacySources) {
      const localArr = safeReadLocalArray(src.key)
      if (localArr.ok && localArr.items.length > 0) {
        for (const item of localArr.items) {
          if (item?.id) toMigrate.push({ item, status: src.status })
        }
        removableLocalKeys.push(src.key)
      }
      if (!idbMetaDone && !lsMigDone) {
        const idbV2Arr = await readLegacyV2IdbArray(src.key)
        if (idbV2Arr.length > 0) {
          for (const item of idbV2Arr) {
            if (item?.id) toMigrate.push({ item, status: src.status })
          }
          removableV2IdbKeys.push(src.key)
        }
      }
    }

    if (toMigrate.length === 0) {
      await idbPutMeta(metaKey, { completedAt: new Date().toISOString(), count: 0 })
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(`${MIGRATION_DONE_PREFIX}${ownerId}`, '1')
      } catch {}
      return { ok: true, migrated: 0 }
    }

    let migratedCount = 0
    const expectedIds = []
    for (const { item, status } of toMigrate) {
      const itemId = String(item.id)
      // Do NOT resurrect items already confirmed synced or deleted!
      if (tombstones.has(itemId)) continue
      if (item.userId && cleanUserKey(item.userId) !== ownerId) continue

      const existing = await idbGetRecord(ownerId, itemId)
      if (!existing) {
        const now = Date.now()
        await idbPutRecordVerified({
          recordKey: makeRecordKey(ownerId, itemId),
          id: itemId,
          ownerId,
          userId: ownerId,
          status,
          syncError: status === 'quarantined' ? String(item.syncError || '') : '',
          errorStatus: status === 'quarantined' ? Number(item.errorStatus || 0) : 0,
          failedAt: status === 'quarantined' ? item.failedAt || new Date().toISOString() : null,
          retryCount: Number(item.retryCount || 0),
          queuedAt: item.queuedAt || new Date().toISOString(),
          updatedAt: now,
          createdOrder: now,
          ride: {
            ...item,
            id: itemId,
            userId: ownerId,
            queuedAt: item.queuedAt || new Date().toISOString()
          }
        })
        migratedCount += 1
      }
      expectedIds.push(itemId)
    }

    // Strict verification in IndexedDB before touching ANY old source
    const storedRecords = await idbGetAllForOwner(ownerId)
    const storedSet = new Set(storedRecords.map((r) => r.id))
    const allPresent = expectedIds.every((id) => storedSet.has(id))
    if (!allPresent) {
      throw new Error('Migration verification failed: not all legacy records present in IndexedDB')
    }

    // Clean up legacy IDB v2 & legacy localStorage keys + write completion ledger
    for (const v2Key of removableV2IdbKeys) {
      await deleteLegacyV2IdbArray(v2Key)
    }
    refreshLocalMirrorFromRecords(ownerId, storedRecords)
    await idbPutMeta(metaKey, { completedAt: new Date().toISOString(), count: migratedCount })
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
  } catch {}

  if (!hasIndexedDb()) {
    return getOfflineRideQueue(ownerId)
  }

  try {
    // Recover any fallback items written to localStorage while IDB was temporarily down BEFORE refreshing mirror!
    await recoverLocalFallbackToIdb(ownerId)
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
    await recoverLocalFallbackToIdb(ownerId)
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
    version: '2.4',
    userId: ownerId,
    exportedAt: new Date().toISOString(),
    pendingRides: pending,
    quarantinedRides: quarantined
  }
}

// ── Enqueue (Multi-tab Atomic + IDB Recovery Aware) ───────────────────────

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

    // If explicitly re-enqueued, clear any stale tombstone for this rideId
    await clearTombstone(ownerId, rideId)

    if (hasIndexedDb()) {
      try {
        await recoverLocalFallbackToIdb(ownerId)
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
        await idbPutRecordVerified({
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
        })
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
        try {
          return await runWithCrossTabLock(ownerId, async () => {
            const res = enqueueOfflineRideWithStatus({ ...normalized, _writtenViaFallback: true }, ownerId)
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
        } catch (lockErr) {
          return {
            ok: false,
            verified: false,
            lockTimeout: Boolean(lockErr?.isLockTimeout),
            storageUnavailable: !lockErr?.isLockTimeout,
            error: lockErr?.message || 'Ошибка блокировки локального хранилища',
            items: [],
            count: 0
          }
        }
      }
    }

    try {
      return await runWithCrossTabLock(ownerId, async () => {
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
    } catch (lockErr) {
      return {
        ok: false,
        verified: false,
        lockTimeout: Boolean(lockErr?.isLockTimeout),
        error: lockErr?.message || 'Ошибка блокировки локального хранилища',
        items: [],
        count: 0
      }
    }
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
  await recordTombstone(ownerId, rideId, 'deleted')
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
  recordLocalTombstone(ownerId, rideId)
  const key = getOfflineQueueStorageKey(ownerId)
  const next = getOfflineRideQueue(ownerId).filter((item) => item.id !== rideId)
  const res = writeLocalArrayVerified(key, next)
  if (hasIndexedDb()) {
    recordTombstone(ownerId, rideId, 'deleted').catch(() => {})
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
  recordLocalTombstone(ownerId, rideId)
  const key = getQuarantineStorageKey(ownerId)
  const next = getQuarantinedRides(ownerId).filter((r) => r.id !== rideId)
  const res = writeLocalArrayVerified(key, next)
  if (hasIndexedDb()) {
    recordTombstone(ownerId, rideId, 'deleted').catch(() => {})
    idbDeleteRecordVerified(ownerId, rideId).catch(() => {})
  }
  broadcastQueueChange(ownerId)
  return res.ok ? next : getQuarantinedRides(ownerId)
}

export async function retryQuarantinedRide(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  await clearTombstone(ownerId, rideId)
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
    getTombstonesStorageKey(ownerId),
    `${MIGRATION_DONE_PREFIX}${ownerId}`,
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
          if (all.length) {
            const tx = db.transaction(IDB_STORE_RIDES, 'readwrite')
            const store = tx.objectStore(IDB_STORE_RIDES)
            for (const rec of all) store.delete(rec.recordKey)
            await txDone(tx, true)
          }
          if (db.objectStoreNames.contains(IDB_STORE_META)) {
            const mTx = db.transaction(IDB_STORE_META, 'readwrite')
            mTx.objectStore(IDB_STORE_META).delete(`migration_v2_done::${ownerId}`)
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
              if (row?.ownerId === ownerId) tStore.delete(row.recordKey)
            }
            await txDone(tTx, true)
          }
        })
        .catch(() => {})
    }
    broadcastQueueChange(ownerId)
  } catch {}
}

// ── Atomic State Transition to Quarantine ─────────────────────────────────

export async function moveRideToQuarantine(ownerId, candidate, reason, errorStatus) {
  const cleanOwner = cleanUserKey(ownerId)
  const rideId = String(candidate?.id || '')
  if (!rideId) return { ok: false, quarantined: false, error: 'Отсутствует ID поездки' }

  const errText = String(reason || 'Ошибка валидации на сервере')
  const errCode = Number(errorStatus) || 0
  const failedAt = new Date().toISOString()

  if (hasIndexedDb()) {
    try {
      await recoverLocalFallbackToIdb(cleanOwner)
      let updated = await idbUpdateRecordAtomic(cleanOwner, rideId, (cur) => ({
        ...cur,
        status: 'quarantined',
        syncError: errText,
        errorStatus: errCode,
        failedAt,
        updatedAt: Date.now()
      }))

      if (!updated) {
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

  const qWrite = writeLocalArrayVerified(quarantineKey, nextQuarantine)
  if (!qWrite.ok || !qWrite.items.some((q) => q.id === rideId)) {
    return {
      ok: false,
      quarantined: false,
      quotaExceeded: Boolean(qWrite.quotaExceeded),
      error: qWrite.error || priorErr?.message || 'Не удалось перенести поездку в карантин; запись оставлена в основной очереди.'
    }
  }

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

  await recordTombstone(cleanOwner, idStr, 'synced')

  if (hasIndexedDb()) {
    try {
      await idbDeleteRecordVerified(cleanOwner, idStr)
      const recs = await idbGetAllForOwner(cleanOwner)
      refreshLocalMirrorFromRecords(cleanOwner, recs)
      broadcastQueueChange(cleanOwner)
      return { ok: true }
    } catch {}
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

// ── Strict Server-Client Confirmation Contract ────────────────────────────

const CONFIRMED_SYNC_STATUSES = new Set(['saved', 'already_saved'])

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
 * Diagnostics helper returning safe non-PII queue state snapshot.
 */
export async function getOfflineQueueDiagnostics(userId = null) {
  const ownerId = cleanUserKey(userId)
  const pending = await hydrateOfflineQueueFromIdb(ownerId)
  const quarantined = await hydrateQuarantinedFromIdb(ownerId)
  const tombstones = await getTombstoneSetForOwner(ownerId)
  return {
    storageEngine: hasIndexedDb() ? 'indexeddb+localstorage' : 'localstorage',
    pendingCount: pending.length,
    quarantineCount: quarantined.length,
    tombstoneCount: tombstones.size,
    hasWebLocks: typeof navigator !== 'undefined' && Boolean(navigator.locks?.request)
  }
}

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

  const flushPromise = (async () => {
    try {
      return await runWithCrossTabLock(
        ownerId,
        async () => {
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
                retryableError = true
                lastError = qOutcome.error || 'Не удалось перенести проблемную поездку в карантин'
                break
              }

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
        },
        { lockTimeoutMs: options.lockTimeoutMs }
      )
    } catch (lockErr) {
      if (lockErr?.isLockTimeout) {
        return {
          synced: 0,
          quarantined: 0,
          remaining: getOfflineRideQueue(ownerId).length,
          quarantineCount: getQuarantinedRides(ownerId).length,
          lockTimeout: true,
          retryableError: true,
          lastError: lockErr.message
        }
      }
      throw lockErr
    }
  })().finally(() => {
    activeFlushes.delete(ownerId)
  })

  activeFlushes.set(ownerId, flushPromise)
  return flushPromise
}
