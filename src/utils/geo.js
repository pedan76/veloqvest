import { BIKE_LANE_KEYWORDS } from '../data/constants.js'

export function calculateBearingDeg(from, to) {
  if (!from || !to) return 0
  const toRad = deg => (deg * Math.PI) / 180
  const lat1 = toRad(from[0])
  const lat2 = toRad(to[0])
  const dLon = toRad(to[1] - from[1])
  const y = Math.sin(dLon) * Math.cos(lat2)
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon)
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
}

export function getRouteForwardBearing(routeCoordinates, currentLocation) {
  if (!Array.isArray(routeCoordinates) || routeCoordinates.length < 2) return null

  let startIdx = 0
  let originPt = routeCoordinates[0]

  if (currentLocation) {
    let bestSegIdx = 0
    let minDistKm = Infinity
    for (let i = 0; i < routeCoordinates.length - 1; i++) {
      const m = pointToSegmentMetricsKm(currentLocation, routeCoordinates[i], routeCoordinates[i + 1])
      if (m.distKm < minDistKm) {
        minDistKm = m.distKm
        bestSegIdx = i
      }
    }
    if (minDistKm <= 0.35) {
      startIdx = bestSegIdx
      originPt = routeCoordinates[bestSegIdx]
    }
  }

  let accKm = 0
  let targetPt = routeCoordinates[Math.min(startIdx + 1, routeCoordinates.length - 1)]
  for (let i = startIdx; i < routeCoordinates.length - 1; i++) {
    accKm += calculateDistance(routeCoordinates[i], routeCoordinates[i + 1])
    targetPt = routeCoordinates[i + 1]
    if (accKm >= 0.08) break
  }

  if (calculateDistance(originPt, targetPt) < 0.005 && routeCoordinates.length >= 2) {
    return calculateBearingDeg(
      routeCoordinates[routeCoordinates.length - 2],
      routeCoordinates[routeCoordinates.length - 1]
    )
  }

  return calculateBearingDeg(originPt, targetPt)
}

export function getActiveNavigationTurn(routeCoordinates, routeSteps, currentLocation) {
  if (!Array.isArray(routeSteps) || routeSteps.length === 0) return null

  if (routeSteps.length === 1) {
    return {
      nextStep: routeSteps[0],
      distMeters: Math.round(routeSteps[0].distance || 0),
      upcomingSteps: [],
      arrived: routeSteps[0]?.maneuver?.type === 'arrive'
    }
  }

  if (!currentLocation || !Array.isArray(routeCoordinates) || routeCoordinates.length < 2) {
    return {
      nextStep: routeSteps[1],
      distMeters: Math.round(routeSteps[0].distance || 0),
      upcomingSteps: routeSteps.slice(2, 5),
      arrived: false
    }
  }

  // Находим ближайшую точку велосипедиста на маршруте
  let riderIdx = 0
  let minRiderDistKm = Infinity
  for (let i = 0; i < routeCoordinates.length; i++) {
    const d = calculateDistance(currentLocation, routeCoordinates[i])
    if (d < minRiderDistKm) {
      minRiderDistKm = d
      riderIdx = i
    }
  }

  // Сопоставляем каждый шаг с индексом на линии маршрута (строго по возрастанию)
  let searchFrom = 0
  const stepIndices = routeSteps.map((step, sIdx) => {
    const loc = step?.maneuver?.location
    if (!loc || loc.length < 2) {
      return sIdx === routeSteps.length - 1 ? routeCoordinates.length - 1 : searchFrom
    }
    const coord = [loc[1], loc[0]]
    let bestIdx = searchFrom
    let bestD = Infinity
    for (let i = searchFrom; i < routeCoordinates.length; i++) {
      const d = calculateDistance(coord, routeCoordinates[i])
      if (d < bestD) {
        bestD = d
        bestIdx = i
      }
    }
    searchFrom = bestIdx
    return bestIdx
  })

  // Ищем ближайший предстоящий поворот впереди по маршруту (переключаем за ~25 м)
  let nextIdx = routeSteps.length - 1
  for (let k = 1; k < routeSteps.length; k++) {
    const loc = routeSteps[k]?.maneuver?.location
    const stepCoord = loc && loc.length >= 2 ? [loc[1], loc[0]] : routeCoordinates[stepIndices[k]]
    const directKm = stepCoord ? calculateDistance(currentLocation, stepCoord) : Infinity
    if (stepIndices[k] > riderIdx && directKm > 0.025) {
      nextIdx = k
      break
    }
    if (k === routeSteps.length - 1) {
      nextIdx = k
    }
  }

  const targetRouteIdx = stepIndices[nextIdx]
  let alongKm = 0
  if (targetRouteIdx > riderIdx) {
    for (let i = riderIdx; i < targetRouteIdx; i++) {
      alongKm += calculateDistance(routeCoordinates[i], routeCoordinates[i + 1])
    }
    alongKm += minRiderDistKm
  } else {
    const loc = routeSteps[nextIdx]?.maneuver?.location
    const stepCoord = loc && loc.length >= 2 ? [loc[1], loc[0]] : routeCoordinates[routeCoordinates.length - 1]
    alongKm = calculateDistance(currentLocation, stepCoord)
  }

  const distMeters = Math.max(0, Math.round(alongKm * 1000))
  return {
    nextStep: routeSteps[nextIdx],
    distMeters,
    upcomingSteps: routeSteps.slice(nextIdx + 1, nextIdx + 4),
    arrived: nextIdx === routeSteps.length - 1 && distMeters <= 25
  }
}

export function isBikeLaneStreet(name) {
  if (!name) return false
  const lower = name.toLowerCase()
  return BIKE_LANE_KEYWORDS.some(k => lower.includes(k))
}

export function formatStepInstruction(step) {
  if (step.instruction) return step.instruction
  const type = step.maneuver?.type || ''
  const modifier = step.maneuver?.modifier || ''
  const name = step.name ? step.name.trim() : ''
  const isBike = step.isBike !== undefined ? step.isBike : isBikeLaneStreet(name)

  const roadText = isBike
    ? (name ? `по велодорожке ${name}` : 'по выделенной велодорожке')
    : (name ? `по тротуару вдоль ${name}` : 'по безопасному тротуару')

  if (type === 'depart') {
    return isBike
      ? `Выезд на велодорожку ${name || ''}`.trim()
      : `Старт: по тротуару ${name || ''}`.trim()
  }
  if (type === 'arrive') return `Прибытие в пункт назначения ${name || ''}`.trim()
  if (type === 'roundabout') return `Круговое движение ${roadText}`.trim()

  let action = 'Прямо'
  if (modifier === 'left') action = 'Поверните налево'
  else if (modifier === 'slight left') action = 'Плавный поворот налево'
  else if (modifier === 'sharp left') action = 'Крутой поворот налево'
  else if (modifier === 'right') action = 'Поверните направо'
  else if (modifier === 'slight right') action = 'Плавный поворот направо'
  else if (modifier === 'sharp right') action = 'Крутой поворот направо'
  else if (modifier === 'uturn') action = 'Развернитесь'

  return `${action} ${roadText}`.trim()
}


export function formatRideTime(totalSec) {
  const hrs = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hrs > 0) {
    return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`
  }
  return `${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`
}

export function calculateDistance(a, b) {
  if (!a || !b) return 0

  const R = 6371
  const rad = value => value * Math.PI / 180

  const dLat = rad(b[0] - a[0])
  const dLon = rad(b[1] - a[1])

  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[0])) *
    Math.cos(rad(b[0])) *
    Math.sin(dLon / 2) ** 2

  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x))
}

export function toLocalKmXY(point, origin, cosLat) {
  const ky = 111.32
  const kx = 111.32 * cosLat
  return [(point[1] - origin[1]) * kx, (point[0] - origin[0]) * ky]
}

export function pointToSegmentMetricsKm(point, segA, segB) {
  const cosLat = Math.cos(((segA[0] + segB[0]) * 0.5 * Math.PI) / 180)
  const [px, py] = toLocalKmXY(point, segA, cosLat)
  const [bx, by] = toLocalKmXY(segB, segA, cosLat)
  const lenSq = bx * bx + by * by
  if (lenSq < 1e-9) {
    return { distKm: Math.hypot(px, py), t: 0 }
  }
  const tRaw = (px * bx + py * by) / lenSq
  const tClamped = Math.max(0, Math.min(1, tRaw))
  const projX = tClamped * bx
  const projY = tClamped * by
  return { distKm: Math.hypot(px - projX, py - projY), t: tRaw }
}

export function segmentsIntersectKm(a, b, c, d, origin, cosLat) {
  const [ax, ay] = toLocalKmXY(a, origin, cosLat)
  const [bx, by] = toLocalKmXY(b, origin, cosLat)
  const [cx, cy] = toLocalKmXY(c, origin, cosLat)
  const [dx, dy] = toLocalKmXY(d, origin, cosLat)

  const cross = (ux, uy, vx, vy) => ux * vy - uy * vx
  const d1 = cross(dx - cx, dy - cy, ax - cx, ay - cy)
  const d2 = cross(dx - cx, dy - cy, bx - cx, by - cy)
  const d3 = cross(bx - ax, by - ay, cx - ax, cy - ay)
  const d4 = cross(bx - ax, by - ay, dx - ax, dy - ay)
  const eps = 1e-9

  if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
    ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) {
    return true
  }

  const onSeg = (px, py, qx, qy, rx, ry) =>
    Math.abs(cross(qx - px, qy - py, rx - px, ry - py)) <= eps &&
    rx >= Math.min(px, qx) - eps && rx <= Math.max(px, qx) + eps &&
    ry >= Math.min(py, qy) - eps && ry <= Math.max(py, qy) + eps

  return onSeg(cx, cy, dx, dy, ax, ay) ||
    onSeg(cx, cy, dx, dy, bx, by) ||
    onSeg(ax, ay, bx, by, cx, cy) ||
    onSeg(ax, ay, bx, by, dx, dy)
}


/**
 * Returns shortest perpendicular distance in kilometers from a GPS point to route polyline.
 */
export function getClosestDistanceToRouteKm(routeCoordinates, point) {
  if (!Array.isArray(routeCoordinates) || routeCoordinates.length < 2 || !Array.isArray(point)) {
    return 0
  }
  let minKm = Infinity
  for (let i = 1; i < routeCoordinates.length; i++) {
    const metrics = pointToSegmentMetricsKm(point, routeCoordinates[i - 1], routeCoordinates[i])
    if (metrics.distKm < minKm) minKm = metrics.distKm
  }
  return Number.isFinite(minKm) ? minKm : 0
}

/**
 * Computes approximate remaining distance in kilometers from rider GPS coordinate along active polyline.
 */
export function getRemainingDistanceKm(routeCoordinates, currentLocation, fallbackTotalKm = 0) {
  if (!Array.isArray(routeCoordinates) || routeCoordinates.length < 2) return Number(fallbackTotalKm) || 0
  if (!Array.isArray(currentLocation)) return Number(fallbackTotalKm) || 0

  let bestSegIdx = 0
  let bestDistKm = Infinity
  let bestT = 0
  for (let i = 1; i < routeCoordinates.length; i++) {
    const metrics = pointToSegmentMetricsKm(currentLocation, routeCoordinates[i - 1], routeCoordinates[i])
    if (metrics.distKm < bestDistKm) {
      bestDistKm = metrics.distKm
      bestSegIdx = i - 1
      bestT = metrics.t
    }
  }

  let remKm = 0
  const segStart = routeCoordinates[bestSegIdx]
  const segEnd = routeCoordinates[bestSegIdx + 1]
  remKm += calculateDistance(segStart, segEnd) * (1 - bestT)
  for (let i = bestSegIdx + 2; i < routeCoordinates.length; i++) {
    remKm += calculateDistance(routeCoordinates[i - 1], routeCoordinates[i])
  }
  return Math.max(0, Math.round(remKm * 100) / 100)
}
