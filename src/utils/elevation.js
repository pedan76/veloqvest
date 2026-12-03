import { calculateDistance } from './geo.js'
import { getStreetForCoord } from './bikeNetwork.js'

export function getBishkekElevation(lat, lon) {
  const base = 753
  const dLat = 42.8765 - lat
  const dLon = lon - 74.6037
  return Math.round(base + dLat * 2950 + dLon * 90)
}

export function analyzeElevationProfile(coords, elevs) {
  if (!coords || coords.length < 2 || !elevs || elevs.length !== coords.length) {
    return { ascent: 0, descent: 0, minElev: 0, maxElev: 0, avgGrade: 0, maxGrade: 0, profile: [], segments: [] }
  }

  let totalAscent = 0
  let totalDescent = 0
  let minElev = elevs[0]
  let maxElev = elevs[0]
  let maxGrade = 0

  const profile = []
  let cumDist = 0
  profile.push({
    coord: coords[0],
    elev: elevs[0],
    dist: 0,
    grade: 0,
    street: getStreetForCoord(coords[0])
  })

  for (let i = 1; i < coords.length; i++) {
    const d = calculateDistance(coords[i - 1], coords[i])
    cumDist += d
    const dElev = elevs[i] - elevs[i - 1]
    if (dElev > 0) totalAscent += dElev
    else totalDescent += Math.abs(dElev)

    minElev = Math.min(minElev, elevs[i])
    maxElev = Math.max(maxElev, elevs[i])

    const grade = d > 0.03 ? Number(((dElev / (d * 1000)) * 100).toFixed(1)) : 0
    maxGrade = Math.max(maxGrade, Math.abs(grade))

    profile.push({
      coord: coords[i],
      elev: elevs[i],
      dist: Number(cumDist.toFixed(2)),
      grade,
      street: getStreetForCoord(coords[i])
    })
  }

  // Группировка в сегменты: где происходят подъёмы и спуски
  const rawSegments = []
  let curType = null
  let segStartIdx = 0

  for (let i = 1; i < profile.length; i++) {
    const dDist = profile[i].dist - profile[i - 1].dist
    const dElev = profile[i].elev - profile[i - 1].elev
    const grade = dDist > 0.04 ? (dElev / (dDist * 1000)) * 100 : 0

    let type = 'flat'
    if (grade > 1.2) type = 'climb'
    else if (grade < -1.2) type = 'descent'

    if (curType === null) {
      curType = type
      segStartIdx = 0
    } else if (type !== curType) {
      const segDist = profile[i - 1].dist - profile[segStartIdx].dist
      const segElevDiff = profile[i - 1].elev - profile[segStartIdx].elev
      const segGrade = segDist > 0.06 ? Number(((segElevDiff / (segDist * 1000)) * 100).toFixed(1)) : 0
      rawSegments.push({
        id: `seg-${rawSegments.length}`,
        type: curType,
        startDist: profile[segStartIdx].dist,
        endDist: profile[i - 1].dist,
        distKm: Number(segDist.toFixed(2)),
        elevDiff: Math.round(segElevDiff),
        grade: segGrade,
        startElev: profile[segStartIdx].elev,
        endElev: profile[i - 1].elev,
        locationName: profile[Math.floor((segStartIdx + i - 1) / 2)].street,
        coords: coords.slice(segStartIdx, i),
        startCoord: profile[segStartIdx].coord,
        endCoord: profile[i - 1].coord
      })
      curType = type
      segStartIdx = i - 1
    }
  }

  if (curType !== null && segStartIdx < profile.length - 1) {
    const segDist = profile[profile.length - 1].dist - profile[segStartIdx].dist
    const segElevDiff = profile[profile.length - 1].elev - profile[segStartIdx].elev
    const segGrade = segDist > 0.06 ? Number(((segElevDiff / (segDist * 1000)) * 100).toFixed(1)) : 0
    rawSegments.push({
      id: `seg-${rawSegments.length}`,
      type: curType,
      startDist: profile[segStartIdx].dist,
      endDist: profile[profile.length - 1].dist,
      distKm: Number(segDist.toFixed(2)),
      elevDiff: Math.round(segElevDiff),
      grade: segGrade,
      startElev: profile[segStartIdx].elev,
      endElev: profile[profile.length - 1].elev,
      locationName: profile[Math.floor((segStartIdx + profile.length - 1) / 2)].street,
      coords: coords.slice(segStartIdx),
      startCoord: profile[segStartIdx].coord,
      endCoord: profile[profile.length - 1].coord
    })
  }

  // Фильтруем ощутимые участки (длина от 200м или перепад от 5м)
  const segments = rawSegments.filter(s => s.distKm >= 0.2 || Math.abs(s.elevDiff) >= 5).map(s => ({
    ...s,
    startKm: s.startDist,
    endKm: s.endDist,
    lengthKm: s.distKm,
    diff: s.elevDiff,
    street: s.locationName || 'Улица Бишкека'
  }))
  const avgGrade = cumDist > 0 ? Number(((totalAscent / (cumDist * 1000)) * 100).toFixed(1)) : 0

  return {
    ascent: Math.round(totalAscent),
    descent: Math.round(totalDescent),
    minElev: Math.round(minElev),
    maxElev: Math.round(maxElev),
    avgGrade,
    maxGrade: Number(maxGrade.toFixed(1)),
    profile,
    segments,
    allSegments: rawSegments.map(s => ({
      ...s,
      startKm: s.startDist,
      endKm: s.endDist,
      lengthKm: s.distKm,
      diff: s.elevDiff,
      street: s.locationName || 'Улица Бишкека'
    }))
  }
}

/**
 * Estimates realistic bicycle trip duration (minutes) accounting for terrain grade,
 * surface quality (bike lanes ratio), and selected riding profile (instead of static 15 km/h).
 */
export function estimateBikeDurationMinutes(coords, elevProfile, bikeLaneDistKm = 0, routeMode = 'comfortable', fallbackTotalKm = 0) {
  if (!Array.isArray(coords) || coords.length < 2) {
    const d = Number(fallbackTotalKm) || 0
    return Math.max(1, Math.round((d / 17.5) * 60))
  }

  const baseSpeed =
    routeMode === 'fast'
      ? 20.5
      : routeMode === 'bikelanes'
        ? 17.0
        : 18.0

  let totalKm = 0
  for (let i = 1; i < coords.length; i++) {
    totalKm += calculateDistance(coords[i - 1], coords[i])
  }
  const laneShare = totalKm > 0 ? Math.min(1, (Number(bikeLaneDistKm) || 0) / totalKm) : 0
  const surfaceFactor = 1 + laneShare * 0.08 // Dedicated smooth lanes allow ~8% steadier cruise

  const points = Array.isArray(elevProfile?.profile) && elevProfile.profile.length >= 2 ? elevProfile.profile : null
  let totalMinutes = 0

  if (points) {
    for (let i = 1; i < points.length; i++) {
      const curDist = Number(points[i].dist ?? points[i].distKm)
      const prevDist = Number(points[i - 1].dist ?? points[i - 1].distKm)
      const segKm = Math.max(0, curDist - prevDist)
      if (!Number.isFinite(segKm) || segKm <= 0.001) continue
      const dElev = Number(points[i].elev) - Number(points[i - 1].elev)
      const safeElevDelta = Number.isFinite(dElev) ? dElev : 0
      const gradePct = (safeElevDelta / (segKm * 1000)) * 100

      let speedKmh = baseSpeed * surfaceFactor
      if (gradePct > 1.2) {
        speedKmh = Math.max(6.5, speedKmh / (1 + (gradePct - 1.2) * 0.115))
      } else if (gradePct < -1.2) {
        speedKmh = Math.min(25.5, speedKmh * (1 + Math.min(0.32, Math.abs(gradePct + 1.2) * 0.055)))
      }
      totalMinutes += (segKm / speedKmh) * 60
    }
  }
  if (!Number.isFinite(totalMinutes) || totalMinutes <= 0) {
    totalMinutes = (totalKm / (baseSpeed * surfaceFactor)) * 60
  }

  // Realistic urban intersections / crossings overhead
  totalMinutes += totalKm * 0.42
  return Math.max(1, Math.round(totalMinutes))
}

export async function fetchElevationData(coords, signal = null) {
  if (!coords || coords.length < 2) {
    return { ascent: 0, descent: 0, minElev: 0, maxElev: 0, avgGrade: 0, maxGrade: 0, profile: [], segments: [] }
  }

  const step = Math.max(1, Math.floor(coords.length / 32))
  const sampleIndices = []
  for (let i = 0; i < coords.length; i += step) {
    sampleIndices.push(i)
  }
  if (sampleIndices[sampleIndices.length - 1] !== coords.length - 1) {
    sampleIndices.push(coords.length - 1)
  }

  const sampledCoords = sampleIndices.map(idx => coords[idx])
  let elevations = null

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  try {
    const lats = sampledCoords.map(c => c[0].toFixed(5)).join(',')
    const lons = sampledCoords.map(c => c[1].toFixed(5)).join(',')
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2800)
    const onAbort = () => controller.abort(signal.reason || new DOMException('Aborted', 'AbortError'))
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    try {
      const res = await fetch(url, { signal: controller.signal })
      if (res.ok) {
        const data = await res.json()
        if (Array.isArray(data.elevation) && data.elevation.length === sampledCoords.length) {
          elevations = data.elevation.map(Math.round)
        }
      }
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
  } catch (e) {
    if (e?.name === 'AbortError' && signal?.aborted) {
      throw e
    }
    // fallback to local Bishkek elevation model
  }

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }

  if (!elevations) {
    elevations = sampledCoords.map(c => getBishkekElevation(c[0], c[1]))
  }

  // Строим высоты для КАЖДОЙ исходной точки маршрута методом линейной интерполяции
  // чтобы линия на карте имела плавный переход цветов на каждом повороте
  const allElevations = new Array(coords.length)
  for (let s = 0; s < sampleIndices.length - 1; s++) {
    const idxA = sampleIndices[s]
    const idxB = sampleIndices[s + 1]
    const elevA = elevations[s]
    const elevB = elevations[s + 1]
    const span = idxB - idxA

    for (let j = idxA; j <= idxB; j++) {
      const t = span > 0 ? (j - idxA) / span : 0
      allElevations[j] = Math.round(elevA + t * (elevB - elevA))
    }
  }
  allElevations[0] = elevations[0]
  allElevations[coords.length - 1] = elevations[elevations.length - 1]

  // Создаем попарные отрезки маршрута с определением подъема, спуска или плоского участка
  const coloredSegments = []
  for (let i = 0; i < coords.length - 1; i++) {
    const pt1 = coords[i]
    const pt2 = coords[i + 1]
    const dKm = calculateDistance(pt1, pt2)
    const e1 = allElevations[i] ?? getBishkekElevation(pt1[0], pt1[1])
    const e2 = allElevations[i + 1] ?? getBishkekElevation(pt2[0], pt2[1])
    const diff = e2 - e1
    const grade = dKm > 0.005 ? (diff / (dKm * 1000)) * 100 : 0

    let slopeType = 'flat'
    // Цвета: НЕ красный!
    // Подъём: Тёплый солнечный оранжево-янтарный (#f59e0b)
    // Спуск: Яркий лазурно-бирюзовый (#06b6d4)
    // Равнина: Насыщенный синий индиго (#4f46e5)
    let color = '#4f46e5'

    if (grade >= 1.0 || diff >= 1) {
      slopeType = 'climb'
      color = '#f59e0b'
    } else if (grade <= -1.0 || diff <= -1) {
      slopeType = 'descent'
      color = '#06b6d4'
    }

    coloredSegments.push({
      coords: [pt1, pt2],
      slopeType,
      color,
      grade: Number(grade.toFixed(1)),
      diff: Math.round(diff),
      startElev: e1,
      endElev: e2
    })
  }

  const analysis = analyzeElevationProfile(sampledCoords, elevations)
  return {
    ...analysis,
    coloredSegments
  }
}
