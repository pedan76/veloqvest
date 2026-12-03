import { calculateDistance } from './geo.js'

export const MAX_PLAUSIBLE_BIKE_KMH = 75
export const GPS_MAX_ACCURACY_M = 140
export const GPS_DRIFT_MIN_KM = 0.0045 // 4.5 m floor for stationary noise filtering
export const GPS_STOP_SENSOR_KMH = 1.6
export const GPS_MAX_STALE_MS = 25000

/**
 * Pure, deterministic GPS sample evaluator.
 * Distinguishes null/missing coords.speed from explicit 0 m/s stops, uses anchored
 * cumulative displacement so steady riding (3..60 km/h) without coords.speed never
 * loses distance across 1s ticks, and filters stationary drift and teleportation spikes.
 */
export function evaluateGpsSample({
  prevCoord,
  prevTimestamp,
  nextCoord,
  nextTimestamp,
  accuracyM = 0,
  sensorSpeedMs = null,
  recentSpeedsKmh = [],
  nowMs = null
}) {
  const accuracy = Number.isFinite(Number(accuracyM)) ? Math.max(0, Number(accuracyM)) : 0
  if (
    !Array.isArray(nextCoord) ||
    nextCoord.length < 2 ||
    !Number.isFinite(nextCoord[0]) ||
    !Number.isFinite(nextCoord[1]) ||
    nextCoord[0] < -90 ||
    nextCoord[0] > 90 ||
    nextCoord[1] < -180 ||
    nextCoord[1] > 180
  ) {
    return { ignored: true, reason: 'invalid_coords', advanceAnchor: false, gpsStatus: 'none' }
  }

  // Reject stale cached coordinates or out-of-order timestamps
  if (prevTimestamp && Number.isFinite(nextTimestamp) && nextTimestamp <= prevTimestamp) {
    return { ignored: true, reason: 'stale_order', advanceAnchor: false, gpsStatus: accuracy > 0 && accuracy <= 25 ? 'good' : 'weak' }
  }
  if (Number.isFinite(nowMs) && Number.isFinite(nextTimestamp) && nowMs - nextTimestamp > GPS_MAX_STALE_MS) {
    return { ignored: true, reason: 'stale_age', advanceAnchor: false, gpsStatus: 'weak' }
  }

  const gpsStatus = accuracy > 0 && accuracy <= 25 ? 'good' : 'weak'

  if (prevCoord && accuracy > GPS_MAX_ACCURACY_M) {
    return {
      ignored: true,
      reason: 'low_accuracy',
      advanceAnchor: false,
      gpsStatus: 'weak'
    }
  }

  if (!prevCoord || !prevTimestamp) {
    return {
      ignored: false,
      isSpike: false,
      isMoving: false,
      advanceAnchor: true,
      deltaKm: 0,
      speedKmh: 0,
      gpsStatus
    }
  }

  const distKm = calculateDistance(prevCoord, nextCoord)
  const dtSec = Math.max(0.001, (nextTimestamp - prevTimestamp) / 1000)
  const dtHours = dtSec / 3600
  const impliedKmh = distKm / dtHours

  // Long outage recovery (>45s without fix): reset anchor cleanly without phantom tunnel line
  if (dtSec > 45 && distKm > 0.35) {
    return {
      ignored: false,
      isSpike: false,
      isMoving: false,
      resetAnchor: true,
      advanceAnchor: true,
      deltaKm: 0,
      speedKmh: 0,
      gpsStatus
    }
  }

  // Reject impossible teleportation spikes (>80m under 3s or >75 km/h implied speed)
  const isSpike =
    (dtSec < 3 && distKm > 0.08) ||
    impliedKmh > MAX_PLAUSIBLE_BIKE_KMH

  if (isSpike) {
    return {
      ignored: false,
      isSpike: true,
      isMoving: false,
      advanceAnchor: false,
      deltaKm: 0,
      speedKmh: 0,
      gpsStatus
    }
  }

  // Strictly distinguish missing/null/NaN coords.speed from explicit numeric 0 m/s
  const hasSensorSpeed =
    sensorSpeedMs !== null &&
    sensorSpeedMs !== undefined &&
    sensorSpeedMs !== '' &&
    Number.isFinite(Number(sensorSpeedMs)) &&
    Number(sensorSpeedMs) >= 0

  const rawSensorKmh = hasSensorSpeed ? Number(sensorSpeedMs) * 3.6 : null

  if (rawSensorKmh !== null && rawSensorKmh < GPS_STOP_SENSOR_KMH) {
    // Sensor explicitly reports stationary or walking below cycling stop floor;
    // keep anchor stationary if displacement is small noise so drift never adds up
    const breakOutKm = Math.max(0.015, Math.min(0.03, (accuracy / 1000) * 0.8))
    if (distKm < breakOutKm) {
      return {
        ignored: false,
        isSpike: false,
        isMoving: false,
        advanceAnchor: false,
        deltaKm: 0,
        speedKmh: 0,
        gpsStatus
      }
    }
  }

  // Adaptive cumulative drift gate based on horizontal accuracy circle (capped 4.5m..14m)
  const driftGateKm = Math.max(
    GPS_DRIFT_MIN_KM,
    Math.min(0.014, (accuracy / 1000) * 0.45)
  )

  // If speed sensor isn't available and net displacement from anchor hasn't crossed drift gate yet,
  // hold anchor (advanceAnchor: false) so subsequent updates accumulate into real distance
  if (rawSensorKmh === null && distKm < driftGateKm) {
    const inferredMoving = impliedKmh >= 2.2 && distKm >= 0.0025
    return {
      ignored: false,
      isSpike: false,
      isMoving: inferredMoving && dtSec <= 4 && recentSpeedsKmh.length > 0 && recentSpeedsKmh[recentSpeedsKmh.length - 1] >= 2.2,
      advanceAnchor: false,
      deltaKm: 0,
      speedKmh:
        inferredMoving && recentSpeedsKmh.length > 0
          ? Math.round(recentSpeedsKmh[recentSpeedsKmh.length - 1])
          : 0,
      gpsStatus
    }
  }

  // Also reject stationary drift when sensor confirms stop or displacement negligible over long window
  if (rawSensorKmh === null && impliedKmh < 1.8 && distKm < driftGateKm * 1.5) {
    return {
      ignored: false,
      isSpike: false,
      isMoving: false,
      advanceAnchor: false,
      deltaKm: 0,
      speedKmh: 0,
      gpsStatus
    }
  }

  const rawKmh =
    rawSensorKmh !== null && rawSensorKmh <= MAX_PLAUSIBLE_BIKE_KMH
      ? rawSensorKmh
      : Math.min(impliedKmh, MAX_PLAUSIBLE_BIKE_KMH)

  const samples = [...recentSpeedsKmh.slice(-2), rawKmh].filter((v) => Number.isFinite(v) && v >= 0)
  const smoothedKmh = Math.round(samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length))

  return {
    ignored: false,
    isSpike: false,
    isMoving: rawSensorKmh !== null ? rawSensorKmh >= GPS_STOP_SENSOR_KMH || distKm >= driftGateKm : true,
    advanceAnchor: true,
    deltaKm: distKm,
    speedKmh: smoothedKmh,
    rawKmh: Math.round(rawKmh),
    gpsStatus
  }
}
