import { RIDE_STATES, isValidRideState } from './rideState.js'

export function cleanUserKey(userId) {
  const clean = String(userId || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_')
  return clean || 'guest'
}

export function makeRecordKey(ownerId, rideId) {
  return `${cleanUserKey(ownerId)}::${String(rideId)}`
}

export function normalizeRideRecord(rawRide, explicitOwnerId = null, forcedStatus = RIDE_STATES.PENDING) {
  if (!rawRide || typeof rawRide !== 'object' || !rawRide.id) return null
  const ownerId = cleanUserKey(explicitOwnerId || rawRide.userId || 'guest')
  const rideId = String(rawRide.id)
  const status = isValidRideState(forcedStatus) ? forcedStatus : RIDE_STATES.PENDING
  const now = Date.now()
  const cleanRide = {
    ...rawRide,
    id: rideId,
    userId: ownerId,
    queuedAt: rawRide.queuedAt || new Date(now).toISOString()
  }
  delete cleanRide._writtenViaFallback
  delete cleanRide.syncError
  delete cleanRide.errorStatus
  delete cleanRide.failedAt
  delete cleanRide.status

  const parsedCreated = rawRide.createdAt ? Date.parse(rawRide.createdAt) : NaN
  const createdOrder =
    Number.isFinite(Number(rawRide.createdOrder)) && Number(rawRide.createdOrder) > 0
      ? Number(rawRide.createdOrder)
      : Number.isFinite(parsedCreated)
        ? parsedCreated
        : now

  return {
    recordKey: makeRecordKey(ownerId, rideId),
    id: rideId,
    ownerId,
    userId: ownerId,
    status,
    syncError: status === RIDE_STATES.QUARANTINED ? String(rawRide.syncError || 'Отклонено сервером') : '',
    errorStatus: status === RIDE_STATES.QUARANTINED ? Number(rawRide.errorStatus || 0) : 0,
    failedAt: status === RIDE_STATES.QUARANTINED ? rawRide.failedAt || new Date(now).toISOString() : null,
    retryCount: Number(rawRide.retryCount || 0),
    queuedAt: cleanRide.queuedAt,
    updatedAt: Number(rawRide.updatedAt || now),
    createdOrder,
    ride: cleanRide
  }
}

export function ridesHaveSamePayload(a, b) {
  if (!a || !b) return false
  const distA = Number(a.distance || 0)
  const distB = Number(b.distance || 0)
  const timeA = Math.round(Number(a.time || 0))
  const timeB = Math.round(Number(b.time || 0))
  const coordsA = Array.isArray(a.coordinates) ? a.coordinates.length : 0
  const coordsB = Array.isArray(b.coordinates) ? b.coordinates.length : 0
  return Math.abs(distA - distB) <= 0.1 && Math.abs(timeA - timeB) <= 1 && coordsA === coordsB
}

const CONFIRMED_SYNC_STATUSES = new Set(['saved', 'already_saved'])

/**
 * Strict server-client persistence contract validator.
 * Rejects undefined, null, skipped:true, unpersisted 200/201, mismatched IDs, and unknown statuses.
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
