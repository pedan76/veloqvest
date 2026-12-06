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
 * Confirmed async ride persistence (replaces legacy unconfirmed sync wrapper).
 * Resolves with `{ ok: true, verified: true, persistent: true }` ONLY after IndexedDB transaction verification.
 */
export async function enqueueOfflineRideWithStatus(ride, explicitUserId = null) {
  return saveRideLocally(ride, explicitUserId)
}

/**
 * @deprecated Synchronous ride save retired in 2.5.1 because IndexedDB persistence is asynchronous.
 * Use `await enqueueOfflineRideAsync(ride, explicitUserId)` instead.
 */
export function enqueueOfflineRide() {
  const err = new Error('Синхронное сохранение поездки выведено из эксплуатации: используйте await enqueueOfflineRideAsync()')
  err.storageError = true
  err.deprecated = true
  throw err
}
