/**
 * VeloQuest 2.5 Public Facade for Ride Storage & Synchronization.
 * Cleanly delegates to single-source IndexedDB repository, strict state machine,
 * idempotent legacy migration, fail-closed cross-tab sync, and manual export.
 */
import { RIDE_STATES } from './rides/rideState.js'
import { cleanUserKey, validateSyncPersistenceResponse } from './rides/rideValidation.js'
import { getCachedSnapshot } from './rides/rideRepository.js'
import { HISTORICAL_LOCAL_PREFIXES, migrateLegacyRides } from './rides/rideMigration.js'
import {
  clearAllRidesForOwner,
  flushRideQueue,
  getDiagnostics,
  hydratePendingRides,
  hydrateQuarantinedRides,
  markRideSyncedExternal,
  removeRidePermanently,
  retryQuarantinedRide,
  saveRideLocally,
  transitionToQuarantine
} from './rides/rideSync.js'
import { exportOfflineRidesPayload, parseImportedRidesBackup } from './rides/rideExport.js'

export {
  RIDE_STATES,
  validateSyncPersistenceResponse,
  exportOfflineRidesPayload,
  parseImportedRidesBackup,
  retryQuarantinedRide,
  markRideSyncedExternal
}

export function getOfflineQueueStorageKey(userId) {
  return `${HISTORICAL_LOCAL_PREFIXES.V3_QUEUE}${cleanUserKey(userId)}`
}

export function getQuarantineStorageKey(userId) {
  return `${HISTORICAL_LOCAL_PREFIXES.V3_QUARANTINE}${cleanUserKey(userId)}`
}

export async function migrateLegacyQueuesToIdb(userId = null) {
  return migrateLegacyRides(userId)
}

export async function hydrateOfflineQueueFromIdb(userId = null) {
  return hydratePendingRides(userId)
}

export async function hydrateQuarantinedFromIdb(userId = null) {
  return hydrateQuarantinedRides(userId)
}

export async function enqueueOfflineRideAsync(ride, explicitUserId = null) {
  return saveRideLocally(ride, explicitUserId)
}

export async function moveRideToQuarantine(ownerId, candidate, reason, errorStatus) {
  return transitionToQuarantine(ownerId, candidate, reason, errorStatus)
}

export async function removeOfflineRideFromQueueAsync(rideId, userId = null) {
  return removeRidePermanently(rideId, userId)
}

export async function removeQuarantinedRideAsync(rideId, userId = null) {
  return removeRidePermanently(rideId, userId)
}

export async function flushOfflineRideQueue(saveFn, userId = null, options = {}) {
  return flushRideQueue(saveFn, userId, options)
}

export async function getOfflineQueueDiagnostics(userId = null) {
  return getDiagnostics(userId)
}

export function getOfflineRideQueue(userId = null) {
  return getCachedSnapshot(userId, RIDE_STATES.PENDING)
}

export function getQuarantinedRides(userId = null) {
  return getCachedSnapshot(userId, RIDE_STATES.QUARANTINED)
}

export function removeOfflineRideFromQueue(rideId, userId = null) {
  void removeRidePermanently(rideId, userId)
  return getCachedSnapshot(userId, RIDE_STATES.PENDING).filter((r) => r.id !== rideId)
}

export function removeQuarantinedRide(rideId, userId = null) {
  void removeRidePermanently(rideId, userId)
  return getCachedSnapshot(userId, RIDE_STATES.QUARANTINED).filter((r) => r.id !== rideId)
}

export function clearOfflineRideQueue(userId = null) {
  void clearAllRidesForOwner(userId)
}

/**
 * Legacy synchronous helper preserved ONLY for compatibility; routes directly into async IDB repository.
 */
export function enqueueOfflineRideWithStatus(ride, explicitUserId = null) {
  if (!ride || !ride.id) {
    return { ok: false, error: 'Некорректные данные поездки', items: [], count: 0 }
  }
  void saveRideLocally(ride, explicitUserId)
  const items = getCachedSnapshot(explicitUserId || ride.userId || 'guest', RIDE_STATES.PENDING)
  return { ok: true, verified: false, items, count: items.length }
}

export function enqueueOfflineRide(ride, explicitUserId = null) {
  const res = enqueueOfflineRideWithStatus(ride, explicitUserId)
  if (!res.ok) {
    const err = new Error(res.error || 'Ошибка сохранения поездки')
    err.storageError = true
    throw err
  }
  return res.items
}
