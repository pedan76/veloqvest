/**
 * Single authoritative state machine for VeloQuest ride persistence & sync.
 * Every status transition in the client storage layer MUST pass `canTransition`.
 */
export const RIDE_STATES = Object.freeze({
  ACTIVE: 'active',
  PENDING: 'pending',
  SYNCING: 'syncing',
  SYNCED: 'synced',
  QUARANTINED: 'quarantined',
  DELETED: 'deleted'
})

const ALLOWED_TRANSITIONS = Object.freeze({
  [RIDE_STATES.ACTIVE]: new Set([RIDE_STATES.PENDING, RIDE_STATES.SYNCED, RIDE_STATES.DELETED]),
  [RIDE_STATES.PENDING]: new Set([
    RIDE_STATES.PENDING,
    RIDE_STATES.SYNCING,
    RIDE_STATES.SYNCED,
    RIDE_STATES.QUARANTINED,
    RIDE_STATES.DELETED
  ]),
  [RIDE_STATES.SYNCING]: new Set([
    RIDE_STATES.PENDING,
    RIDE_STATES.SYNCED,
    RIDE_STATES.QUARANTINED,
    RIDE_STATES.DELETED
  ]),
  [RIDE_STATES.SYNCED]: new Set([RIDE_STATES.DELETED]),
  [RIDE_STATES.QUARANTINED]: new Set([
    RIDE_STATES.QUARANTINED,
    RIDE_STATES.PENDING,
    RIDE_STATES.DELETED
  ]),
  [RIDE_STATES.DELETED]: new Set([RIDE_STATES.PENDING])
})

export function isValidRideState(state) {
  return Object.values(RIDE_STATES).includes(state)
}

export function canTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState]
  return Boolean(allowed && allowed.has(toState))
}

export function assertValidTransition(fromState, toState) {
  if (!canTransition(fromState, toState)) {
    throw new Error(`Недопустимый переход состояния поездки: ${fromState} -> ${toState}`)
  }
}
