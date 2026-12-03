import { calculateDistance } from './geo.js'

export const MAX_PLAUSIBLE_BIKE_KMH = 75
export const GPS_MAX_ACCURACY_M = 140
export const GPS_DRIFT_BASE_KM = 0.005 // 5m minimum base movement threshold
export const GPS_STOP_SENSOR_KMH = 1.6

/**
 * Pure, testable GPS movement sample evaluator.
 * Filters out coarse fixes, teleportation spikes, and stationary GPS jitter while
 * accurately distinguishing riding vs. stopped/paused periods.
 */
export function evaluateGpsSample({
  prevCoord,
  prevTimestamp,
  nextCoord,
  nextTimestamp,
  accuracyM = 0,
  sensorSpeedMs = null,
  recentSpeedsKmh = []
}) {
  const accuracy = Number.isFinite(Number(accuracyM)) ? Number(accuracyM) : 0
  if (!Array.isArray(nextCoord) || nextCoord.length < 2 || !Number.isFinite(nextCoord[0]) || !Number.isFinite(nextCoord[1])) {
    return { ignored: true, reason: 'invalid_coords', gpsStatus: 'none' }
  }

  if (prevCoord && accuracy > GPS_MAX_ACCURACY_M) {
    return {
      ignored: true,
      reason: 'low_accuracy',
      gpsStatus: 'weak'
    }
  }

  const gpsStatus = accuracy > 0 && accuracy <= 25 ? 'good' : accuracy <= 90 ? 'weak' : 'weak'

  if (!prevCoord || !prevTimestamp) {
    return {
      ignored: false,
      isSpike: false,
      isMoving: false,
      deltaKm: 0,
      speedKmh: 0,
      gpsStatus
    }
  }

  const distKm = calculateDistance(prevCoord, nextCoord)
  const dtSec = Math.max(0.001, (nextTimestamp - prevTimestamp) / 1000)
  const dtHours = dtSec / 3600
  const impliedKmh = distKm / dtHours

  // Reject impossible GPS teleportation spikes (e.g. jump >80m under 3s or >75 km/h)
  const isSpike =
    (dtSec < 3 && distKm > 0.08) ||
    impliedKmh > MAX_PLAUSIBLE_BIKE_KMH

  if (isSpike) {
    return {
      ignored: false,
      isSpike: true,
      isMoving: false,
      deltaKm: 0,
      speedKmh: 0,
      gpsStatus
    }
  }

  const hasSensorSpeed = sensorSpeedMs !== null && sensorSpeedMs !== undefined && Number(sensorSpeedMs) >= 0
  const rawSensorKmh = hasSensorSpeed ? Number(sensorSpeedMs) * 3.6 : null

  // Adaptive stationary drift filter based on current GPS horizontal accuracy circle
  const adaptiveDriftThresholdKm = Math.max(
    GPS_DRIFT_BASE_KM,
    Math.min(0.025, (accuracy / 1000) * 0.85)
  )

  const stoppedBySensor = rawSensorKmh !== null && rawSensorKmh < GPS_STOP_SENSOR_KMH
  const stationaryJitter = distKm < adaptiveDriftThresholdKm && (rawSensorKmh === null || stoppedBySensor)

  if (stationaryJitter || stoppedBySensor) {
    return {
      ignored: false,
      isSpike: false,
      isMoving: false,
      deltaKm: 0,
      speedKmh: 0,
      gpsStatus
    }
  }

  const rawKmh =
    rawSensorKmh !== null && rawSensorKmh <= MAX_PLAUSIBLE_BIKE_KMH
      ? rawSensorKmh
      : Math.min(impliedKmh, MAX_PLAUSIBLE_BIKE_KMH)

  // Gentle 3-sample moving average to suppress momentary speed spikes
  const samples = [...recentSpeedsKmh.slice(-2), rawKmh].filter((v) => Number.isFinite(v) && v >= 0)
  const smoothedKmh = Math.round(samples.reduce((a, b) => a + b, 0) / Math.max(1, samples.length))

  return {
    ignored: false,
    isSpike: false,
    isMoving: smoothedKmh >= GPS_STOP_SENSOR_KMH || distKm >= adaptiveDriftThresholdKm,
    deltaKm: distKm,
    speedKmh: smoothedKmh,
    rawKmh: Math.round(rawKmh),
    gpsStatus
  }
}
