import { RIDE_STATES } from './rideState.js'
import { cleanUserKey, normalizeRideRecord, ridesHaveSamePayload, validateSyncPersistenceResponse } from './rideValidation.js'
import {
  clearOwnerIdbAndMemory,
  clearTombstone,
  deleteDegradedMemoryRecord,
  flushDegradedMemoryToIdb,
  getCachedSnapshot,
  getDegradedMemoryAll,
  getDegradedMemoryRecord,
  getTombstoneMapForOwner,
  hasIndexedDb,
  hasOwnerSnapshot,
  idbDeleteRecordVerified,
  idbGetAllForOwner,
  idbGetRecord,
  idbPutRecordVerified,
  idbReleaseLease,
  idbTransitionRecordAtomic,
  idbTryAcquireLease,
  putDegradedMemoryRecord,
  recordTombstone,
  recoverStuckSyncingRides,
  removeOwnerSnapshotRecord,
  saveConflictRecord,
  updateOwnerSnapshot,
  upsertOwnerSnapshotRecord
} from './rideRepository.js'
import { clearHistoricalLocalKeys, migrateLegacyRides } from './rideMigration.js'

const LOCK_KEY_PREFIX = 'vq_sync_lock_v4_'
const queueMutexChain = new Map()

export function broadcastQueueChange(userKey) {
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
      if (queueMutexChain.get(userKey) === next) queueMutexChain.delete(userKey)
    })
  )
  return next
}

/**
 * Fail-closed cross-tab exclusive coordinator:
 * - Web Locks API (with AbortSignal timeout).
 * - CAS lease mutex on localStorage when Web Locks is absent, with heartbeat lease renewal.
 * - Throws LockTimeoutError if lock cannot be acquired (never bypasses!).
 */
export async function runWithCrossTabLock(userKey, fn, options = {}) {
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
  let lockMode = null // 'ls' | 'idb'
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
            if (parsed && parsed.token && Number(parsed.expiresAt || 0) > now) lockedByOther = true
          } catch {}
        }
        if (!lockedByOther) {
          localStorage.setItem(lockKey, JSON.stringify({ token: ownerToken, expiresAt: now + LEASE_MS }))
          const check = JSON.parse(localStorage.getItem(lockKey) || 'null')
          if (check?.token === ownerToken) {
            acquired = true
            lockMode = 'ls'
            break
          }
        }
      } catch {
        storageAccessible = false
        break
      }
      await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 25)))
    }
  }

  // Tier 3 fallback: IndexedDB meta transaction lease when both Web Locks & localStorage are unavailable
  if (!acquired && !storageAccessible && hasIndexedDb()) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const leaseRes = await idbTryAcquireLease(lockKey, ownerToken, LEASE_MS)
        if (!leaseRes.supported) break
        if (leaseRes.acquired) {
          acquired = true
          lockMode = 'idb'
          break
        }
      } catch {
        break
      }
      await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 25)))
    }
  }

  // Fail-closed: NEVER execute protected operation without an acquired lock!
  if (!acquired) {
    const lockErr = new Error('Не удалось получить межвкладочную блокировку: все механизмы блокировки заняты или недоступны')
    lockErr.isLockTimeout = true
    lockErr.lockUnavailable = !storageAccessible && !hasIndexedDb()
    throw lockErr
  }

  let heartbeat = null
  if (lockMode === 'ls' && typeof localStorage !== 'undefined') {
    heartbeat = setInterval(() => {
      try {
        const cur = JSON.parse(localStorage.getItem(lockKey) || 'null')
        if (cur?.token === ownerToken) {
          localStorage.setItem(lockKey, JSON.stringify({ token: ownerToken, expiresAt: Date.now() + LEASE_MS }))
        }
      } catch {}
    }, 2800)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
  } else if (lockMode === 'idb') {
    heartbeat = setInterval(() => {
      idbTryAcquireLease(lockKey, ownerToken, LEASE_MS).catch(() => {})
    }, 2800)
    if (typeof heartbeat.unref === 'function') heartbeat.unref()
  }

  try {
    return await fn()
  } finally {
    if (heartbeat) clearInterval(heartbeat)
    if (lockMode === 'ls' && typeof localStorage !== 'undefined') {
      try {
        const cur = JSON.parse(localStorage.getItem(lockKey) || 'null')
        if (cur?.token === ownerToken) localStorage.removeItem(lockKey)
      } catch {}
    } else if (lockMode === 'idb') {
      await idbReleaseLease(lockKey, ownerToken)
    }
  }
}

async function prepareAuthoritativeIdb(ownerId) {
  await flushDegradedMemoryToIdb(ownerId)
  await migrateLegacyRides(ownerId).catch(() => {})
  await recoverStuckSyncingRides(ownerId)
  const recs = await idbGetAllForOwner(ownerId)
  updateOwnerSnapshot(ownerId, recs)
  return recs
}

export async function hydratePendingRides(userId = null) {
  const ownerId = cleanUserKey(userId)
  if (hasIndexedDb()) {
    try {
      const recs = await prepareAuthoritativeIdb(ownerId)
      return recs.filter((r) => r.status === RIDE_STATES.PENDING).map((r) => r.ride)
    } catch {}
  }
  return getCachedSnapshot(ownerId, RIDE_STATES.PENDING)
}

export async function hydrateQuarantinedRides(userId = null) {
  const ownerId = cleanUserKey(userId)
  if (hasIndexedDb()) {
    try {
      const recs = await prepareAuthoritativeIdb(ownerId)
      return recs
        .filter((r) => r.status === RIDE_STATES.QUARANTINED)
        .map((r) => ({
          ...r.ride,
          syncError: r.syncError,
          errorStatus: r.errorStatus,
          failedAt: r.failedAt,
          retryCount: r.retryCount,
          status: RIDE_STATES.QUARANTINED
        }))
    } catch {}
  }
  return getCachedSnapshot(ownerId, RIDE_STATES.QUARANTINED)
}

/**
 * Persists a new ride atomically in IndexedDB (`status: 'pending'`).
 * When IndexedDB is unavailable, places the ride in degraded memory buffer and explicitly reports
 * `{ ok: false, persistent: false, inMemoryOnly: true, storageUnavailable: true }` so UI NEVER shows fake success!
 */
export async function saveRideLocally(ride, explicitUserId = null) {
  if (!ride || !ride.id) {
    return { ok: false, verified: false, persistent: false, error: 'Некорректные данные поездки', items: [], count: 0 }
  }
  const ownerId = cleanUserKey(explicitUserId || ride.userId || 'guest')
  const norm = normalizeRideRecord(ride, ownerId, RIDE_STATES.PENDING)

  return runSerialized(ownerId, async () => {
    await clearTombstone(ownerId, norm.id)

    if (hasIndexedDb()) {
      try {
        await flushDegradedMemoryToIdb(ownerId)
        await migrateLegacyRides(ownerId).catch(() => {})
        if (!hasOwnerSnapshot(ownerId)) {
          const allRecs = await idbGetAllForOwner(ownerId)
          updateOwnerSnapshot(ownerId, allRecs)
        }
        const existing = await idbGetRecord(ownerId, norm.id)
        if (existing) {
          if (!ridesHaveSamePayload(existing.ride, norm.ride)) {
            await saveConflictRecord(ownerId, norm.id, [existing, norm])
            const pendingList = getCachedSnapshot(ownerId, RIDE_STATES.PENDING)
            return {
              ok: false,
              verified: false,
              persistent: false,
              conflict: true,
              storage: 'indexeddb',
              error: 'Конфликт ID поездки: сохранённая запись отличается от новой',
              existingId: existing.id,
              items: pendingList,
              count: pendingList.length
            }
          }
          upsertOwnerSnapshotRecord(ownerId, existing)
          const pendingList = getCachedSnapshot(ownerId, RIDE_STATES.PENDING)
          return {
            ok: true,
            verified: true,
            persistent: true,
            deduplicated: true,
            storage: 'indexeddb',
            items: pendingList,
            count: pendingList.length
          }
        }

        await idbPutRecordVerified(norm)
        upsertOwnerSnapshotRecord(ownerId, norm)
        const pendingList = getCachedSnapshot(ownerId, RIDE_STATES.PENDING)
        broadcastQueueChange(ownerId)
        return {
          ok: true,
          verified: true,
          persistent: true,
          storage: 'indexeddb',
          items: pendingList,
          count: pendingList.length
        }
      } catch (idbErr) {
        const memExisting = getDegradedMemoryRecord(ownerId, norm.id)
        if (memExisting && !ridesHaveSamePayload(memExisting.ride, norm.ride)) {
          const memPending = getDegradedMemoryAll(ownerId).filter((r) => r.status === RIDE_STATES.PENDING).map((r) => r.ride)
          return {
            ok: false,
            verified: false,
            persistent: false,
            conflict: true,
            inMemoryOnly: true,
            storageUnavailable: true,
            storage: 'memory',
            error: 'Конфликт ID поездки в памяти: сохранённая запись отличается от новой',
            existingId: memExisting.id,
            items: memPending,
            count: memPending.length
          }
        }
        // Store in temporary RAM buffer ONLY (NOT durable!), report persistent: false honestly
        putDegradedMemoryRecord(norm)
        const memPending = getDegradedMemoryAll(ownerId).filter((r) => r.status === RIDE_STATES.PENDING).map((r) => r.ride)
        return {
          ok: false,
          verified: false,
          persistent: false,
          inMemoryOnly: true,
          storageUnavailable: true,
          storage: 'memory',
          error: idbErr?.message || 'IndexedDB временно недоступна: поездка удержана только в памяти браузера',
          items: memPending,
          count: memPending.length
        }
      }
    }

    const memExisting = getDegradedMemoryRecord(ownerId, norm.id)
    if (memExisting && !ridesHaveSamePayload(memExisting.ride, norm.ride)) {
      const memPending = getDegradedMemoryAll(ownerId).filter((r) => r.status === RIDE_STATES.PENDING).map((r) => r.ride)
      return {
        ok: false,
        verified: false,
        persistent: false,
        conflict: true,
        inMemoryOnly: true,
        storageUnavailable: true,
        storage: 'memory',
        error: 'Конфликт ID поездки в памяти: сохранённая запись отличается от новой',
        existingId: memExisting.id,
        items: memPending,
        count: memPending.length
      }
    }
    putDegradedMemoryRecord(norm)
    const memPending = getDegradedMemoryAll(ownerId).filter((r) => r.status === RIDE_STATES.PENDING).map((r) => r.ride)
    return {
      ok: false,
      verified: false,
      persistent: false,
      inMemoryOnly: true,
      storageUnavailable: true,
      storage: 'memory',
      error: 'Постоянное хранилище IndexedDB недоступно',
      items: memPending,
      count: memPending.length
    }
  })
}

export async function transitionToQuarantine(ownerId, candidate, reason, errorStatus) {
  const cleanOwner = cleanUserKey(ownerId)
  const rideId = String(candidate?.id || '')
  if (!rideId) return { ok: false, quarantined: false, error: 'Отсутствует ID поездки' }

  const errText = String(reason || 'Отклонено сервером')
  const errCode = Number(errorStatus) || 0
  const failedAt = new Date().toISOString()

  if (hasIndexedDb()) {
    try {
      await flushDegradedMemoryToIdb(cleanOwner)
      let updated = await idbTransitionRecordAtomic(cleanOwner, rideId, RIDE_STATES.QUARANTINED, {
        syncError: errText,
        errorStatus: errCode,
        failedAt
      })
      if (!updated) {
        const norm = normalizeRideRecord({ ...candidate, syncError: errText, errorStatus: errCode, failedAt }, cleanOwner, RIDE_STATES.QUARANTINED)
        updated = await idbPutRecordVerified(norm)
      }
      upsertOwnerSnapshotRecord(cleanOwner, updated)
      broadcastQueueChange(cleanOwner)
      return { ok: true, quarantined: true, record: updated }
    } catch (err) {
      // If IDB is reachable and already holds this ride, keep it safely in IDB (do NOT mask as degraded memory)
      try {
        const stillInIdb = await idbGetRecord(cleanOwner, rideId)
        if (stillInIdb) {
          return {
            ok: false,
            quarantined: false,
            error: err?.message || 'Ошибка записи карантина в IndexedDB'
          }
        }
      } catch {}
      // IDB itself is unreachable -> fallback to degraded memory preserving quarantined state (BUG-04 fix)
      const existingMem = getDegradedMemoryRecord(cleanOwner, rideId)
      const base = existingMem || normalizeRideRecord(candidate, cleanOwner, RIDE_STATES.PENDING)
      putDegradedMemoryRecord({
        ...base,
        status: RIDE_STATES.QUARANTINED,
        syncError: errText,
        errorStatus: errCode,
        failedAt,
        updatedAt: Date.now()
      })
      return {
        ok: false,
        quarantined: false,
        inMemoryOnly: true,
        error: err?.message || 'Ошибка записи карантина в IndexedDB'
      }
    }
  }

  const existingMem = getDegradedMemoryRecord(cleanOwner, rideId)
  const base = existingMem || normalizeRideRecord(candidate, cleanOwner, RIDE_STATES.PENDING)
  putDegradedMemoryRecord({
    ...base,
    status: RIDE_STATES.QUARANTINED,
    syncError: errText,
    errorStatus: errCode,
    failedAt,
    updatedAt: Date.now()
  })
  return { ok: false, quarantined: false, inMemoryOnly: true, error: 'IndexedDB недоступна' }
}

export async function retryQuarantinedRide(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  await clearTombstone(ownerId, rideId)
  if (hasIndexedDb()) {
    try {
      const updated = await idbTransitionRecordAtomic(ownerId, rideId, RIDE_STATES.PENDING, {
        syncError: '',
        errorStatus: 0,
        failedAt: null,
        retryCount: Number((await idbGetRecord(ownerId, rideId))?.retryCount || 0) + 1
      })
      if (!updated) return { ok: false, error: 'Запись не найдена в IndexedDB' }
      upsertOwnerSnapshotRecord(ownerId, updated)
      broadcastQueueChange(ownerId)
      return { ok: true, ride: updated.ride }
    } catch (err) {
      return { ok: false, error: err?.message || 'Ошибка возврата из карантина' }
    }
  }
  const mem = getDegradedMemoryRecord(ownerId, rideId)
  if (!mem) return { ok: false, error: 'Запись не найдена' }
  putDegradedMemoryRecord({
    ...mem,
    status: RIDE_STATES.PENDING,
    syncError: '',
    errorStatus: 0,
    failedAt: null,
    retryCount: Number(mem.retryCount || 0) + 1
  })
  return { ok: true, ride: mem.ride }
}

export async function removeRidePermanently(rideId, userId = null) {
  const ownerId = cleanUserKey(userId)
  const idStr = String(rideId)
  await recordTombstone(ownerId, idStr, 'deleted')
  deleteDegradedMemoryRecord(ownerId, idStr)

  if (hasIndexedDb()) {
    try {
      await idbDeleteRecordVerified(ownerId, idStr)
      removeOwnerSnapshotRecord(ownerId, idStr)
      broadcastQueueChange(ownerId)
      return getCachedSnapshot(ownerId, RIDE_STATES.PENDING)
    } catch {}
  }
  return getCachedSnapshot(ownerId, RIDE_STATES.PENDING)
}

export async function markRideSyncedExternal(userId, rideId) {
  const ownerId = cleanUserKey(userId)
  const idStr = String(rideId)
  await recordTombstone(ownerId, idStr, 'synced')
  deleteDegradedMemoryRecord(ownerId, idStr)
  if (hasIndexedDb()) {
    try {
      await idbDeleteRecordVerified(ownerId, idStr)
      removeOwnerSnapshotRecord(ownerId, idStr)
    } catch {}
  }
  broadcastQueueChange(ownerId)
}

export async function clearAllRidesForOwner(userId = null) {
  const ownerId = cleanUserKey(userId)
  clearHistoricalLocalKeys(ownerId)
  await clearOwnerIdbAndMemory(ownerId)
  broadcastQueueChange(ownerId)
}

export async function flushRideQueue(saveFn, userId = null, options = {}) {
  const ownerId = cleanUserKey(userId)
  if (typeof saveFn !== 'function') {
    const p = await hydratePendingRides(ownerId)
    const q = await hydrateQuarantinedRides(ownerId)
    return { synced: 0, quarantined: 0, remaining: p.length, quarantineCount: q.length }
  }

  try {
    return await runWithCrossTabLock(
      ownerId,
        async () => {
          const snapshot = await hydratePendingRides(ownerId)
          if (!snapshot.length) {
            const q = await hydrateQuarantinedRides(ownerId)
            return { synced: 0, quarantined: 0, remaining: 0, quarantineCount: q.length }
          }

          let synced = 0
          let quarantined = 0
          let pausedAuth = false
          let retryableError = false
          let lastError = ''

          for (const candidate of snapshot) {
            if (!candidate?.id || cleanUserKey(candidate.userId || ownerId) !== ownerId) continue

            // State transition: pending -> syncing
            if (hasIndexedDb()) {
              try {
                await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.SYNCING, {})
              } catch {}
            }

            try {
              const resp = await saveFn(candidate)
              const check = validateSyncPersistenceResponse(resp, candidate.id)
              if (!check.valid) {
                if (hasIndexedDb()) {
                  await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.PENDING, {}).catch(() => {})
                }
                retryableError = true
                lastError = check.reason
                break
              }
              await markRideSyncedExternal(ownerId, candidate.id)
              synced += 1
            } catch (err) {
              const status = Number(err?.status) || 0

              if (status === 401 || status === 403) {
                if (hasIndexedDb()) {
                  await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.PENDING, {}).catch(() => {})
                }
                pausedAuth = true
                lastError = err?.message || 'Требуется повторный вход в аккаунт'
                break
              }

              if (status === 409) {
                if (typeof options.verifyRouteExistsFn === 'function') {
                  try {
                    const ver = await options.verifyRouteExistsFn(candidate.id, candidate)
                    if (
                      ver?.existsForOwner === true &&
                      ver?.persisted === true &&
                      String(ver.routeId || ver.route?.id || '') === String(candidate.id) &&
                      ver?.contentMatches !== false
                    ) {
                      await markRideSyncedExternal(ownerId, candidate.id)
                      synced += 1
                      continue
                    }
                    const reasonText =
                      ver?.contentMatches === false
                        ? 'Конфликт содержимого: маршрут с таким ID на сервере отличается от локального.'
                        : 'Конфликт ID маршрута с другой учётной записью или удалённой записью.'
                    const qRes = await transitionToQuarantine(ownerId, candidate, reasonText, 409)
                    if (qRes.ok) {
                      quarantined += 1
                      continue
                    }
                    if (hasIndexedDb()) {
                      await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.PENDING, {}).catch(() => {})
                    }
                    retryableError = true
                    lastError = qRes.error || reasonText
                    break
                  } catch (verErr) {
                    if (hasIndexedDb()) {
                      await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.PENDING, {}).catch(() => {})
                    }
                    retryableError = true
                    lastError = verErr?.message || 'Не удалось проверить 409 Conflict'
                    break
                  }
                } else {
                  if (hasIndexedDb()) {
                    await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.PENDING, {}).catch(() => {})
                  }
                  retryableError = true
                  lastError = err?.message || 'Конфликт 409 без подтверждения владельца'
                  break
                }
              }

              if (status === 400 || status === 413 || status === 422) {
                const qRes = await transitionToQuarantine(
                  ownerId,
                  candidate,
                  err?.message || `Отклонено сервером (${status})`,
                  status
                )
                if (qRes.ok) {
                  quarantined += 1
                  continue
                }
                if (hasIndexedDb()) {
                  await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.PENDING, {}).catch(() => {})
                }
                retryableError = true
                lastError = qRes.error || 'Не удалось перенести поездку в карантин'
                break
              }

              if (hasIndexedDb()) {
                await idbTransitionRecordAtomic(ownerId, candidate.id, RIDE_STATES.PENDING, {}).catch(() => {})
              }
              retryableError = true
              lastError = err?.message || 'Временный сбой связи или сервера'
              break
            }
          }

          const remainingList = await hydratePendingRides(ownerId)
          const quarantineList = await hydrateQuarantinedRides(ownerId)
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
          remaining: getCachedSnapshot(ownerId, RIDE_STATES.PENDING).length,
          quarantineCount: getCachedSnapshot(ownerId, RIDE_STATES.QUARANTINED).length,
          lockTimeout: true,
          retryableError: true,
          lastError: lockErr.message
        }
      }
    throw lockErr
  }
}

export async function getDiagnostics(userId = null) {
  const ownerId = cleanUserKey(userId)
  const pending = await hydratePendingRides(ownerId)
  const quarantined = await hydrateQuarantinedRides(ownerId)
  const tombstones = await getTombstoneMapForOwner(ownerId)
  return {
    storageEngine: hasIndexedDb() ? 'indexeddb' : 'memory_degraded',
    pendingCount: pending.length,
    quarantineCount: quarantined.length,
    tombstoneCount: tombstones.size,
    hasWebLocks: typeof navigator !== 'undefined' && Boolean(navigator.locks?.request)
  }
}
