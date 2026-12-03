/**
 * Bicycle routing providers & quality-based selector for VeloQuest 2.1.
 * Strictly bicycle profiles — pedestrian/car-only/ferry profiles are excluded.
 * Includes route geometry integrity validation, in-flight request deduplication,
 * 429 provider cooldowns, and controlled exponential backoff retries.
 */

const VALID_MODES = new Set(['bikelanes', 'comfortable', 'fast'])
const inFlightRequests = new Map()
const providerCooldownUntil = new Map()

export function normalizeRouteMode(mode) {
  const clean = String(mode || '').trim().toLowerCase()
  return VALID_MODES.has(clean) ? clean : 'comfortable'
}

export function decodePolyline6(str) {
  if (!str || typeof str !== 'string') return []
  let index = 0
  let lat = 0
  let lon = 0
  const coordinates = []

  while (index < str.length) {
    let b
    let shift = 0
    let result = 0
    do {
      b = str.charCodeAt(index++) - 63
      result |= (b & 0x1f) << shift
      shift += 5
    } while (b >= 0x20 && index < str.length)
    const dlat = (result & 1) !== 0 ? ~(result >> 1) : result >> 1
    lat += dlat

    shift = 0
    result = 0
    do {
      b = str.charCodeAt(index++) - 63
      result |= (b & 0x1f) << shift
      shift += 5
    } while (b >= 0x20 && index < str.length)
    const dlon = (result & 1) !== 0 ? ~(result >> 1) : result >> 1
    lon += dlon

    coordinates.push([lat / 1e6, lon / 1e6])
  }
  return coordinates
}

export function isValidCoordPair(pt) {
  return (
    Array.isArray(pt) &&
    pt.length >= 2 &&
    Number.isFinite(pt[0]) &&
    Number.isFinite(pt[1]) &&
    pt[0] >= -90 &&
    pt[0] <= 90 &&
    pt[1] >= -180 &&
    pt[1] <= 180
  )
}

function haversineMeters(a, b) {
  const R = 6371000
  const dLat = ((b[0] - a[0]) * Math.PI) / 180
  const dLon = ((b[1] - a[1]) * Math.PI) / 180
  const lat1 = (a[0] * Math.PI) / 180
  const lat2 = (b[0] * Math.PI) / 180
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
}

function computePolylineStats(coords) {
  let total = 0
  let maxSegmentM = 0
  let uniqueCount = coords.length > 0 ? 1 : 0
  let lastDistinct = coords[0]

  for (let i = 1; i < coords.length; i++) {
    const seg = haversineMeters(coords[i - 1], coords[i])
    total += seg
    if (seg > maxSegmentM) maxSegmentM = seg
    if (lastDistinct && haversineMeters(lastDistinct, coords[i]) >= 3) {
      uniqueCount += 1
      lastDistinct = coords[i]
    }
  }
  return { totalMeters: total, maxSegmentM, uniqueCount }
}

/**
 * Strictly validates route geometry integrity:
 * - all points finite within [-90..90, -180..180]
 * - at least 2 distinct points (>= 3m apart)
 * - real polyline length (not spoofed by reportedDistanceM)
 * - consistent reportedDistanceM vs actual geometry
 * - no giant air-line segment jumps (> 1200m)
 * - realistic travel duration (no 0s or >90 km/h speeds)
 * - tight adaptive start/end tolerance (90m..220m, eliminating 650m leeway)
 */
export function validateRouteGeometry(coords, pFrom, pTo, reportedDistanceM = 0, durationSec = null) {
  if (!Array.isArray(coords) || coords.length < 2) return false
  if (!isValidCoordPair(pFrom) || !isValidCoordPair(pTo)) return false
  for (const pt of coords) {
    if (!isValidCoordPair(pt)) return false
  }

  const directM = haversineMeters(pFrom, pTo)
  const { totalMeters: polyM, maxSegmentM, uniqueCount } = computePolylineStats(coords)

  if (uniqueCount < 2) return false
  if (polyM < 12 && directM > 20) return false
  if (polyM < 5) return false

  const reported = Number(reportedDistanceM) || 0
  if (reported > 80 && polyM < reported * 0.45) return false
  if (polyM > 120 && reported > polyM * 2.5) return false

  if (coords.length === 2 && directM > 140) return false
  if (maxSegmentM > 1200) return false

  if (durationSec !== null && durationSec !== undefined && polyM > 150) {
    const dur = Number(durationSec)
    if (!Number.isFinite(dur) || dur <= 0) return false
    if (polyM / dur > 25) return false
  }

  const maxEndpointGapM = Math.min(220, Math.max(90, directM * 0.25))
  const startGapM = haversineMeters(pFrom, coords[0])
  const endGapM = haversineMeters(pTo, coords[coords.length - 1])
  if (startGapM > maxEndpointGapM || endGapM > maxEndpointGapM) return false

  return true
}

export async function fetchWithAbort(
  url,
  options = {},
  timeoutMs = 6500,
  externalSignal = null,
  { providerKey = '', maxRetries = 1 } = {}
) {
  if (externalSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  if (providerKey) {
    const cooldownEnd = providerCooldownUntil.get(providerKey) || 0
    if (Date.now() < cooldownEnd) {
      throw new Error(`${providerKey} in cooldown`)
    }
  }

  let attempt = 0
  while (true) {
    if (externalSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'AbortError')), timeoutMs)
    const onExternalAbort = () => controller.abort(externalSignal.reason || new DOMException('Aborted', 'AbortError'))
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }

    try {
      const resp = await fetch(url, {
        ...options,
        signal: controller.signal
      })

      if (resp.status === 429 && providerKey) {
        const retryHeader = Number(resp.headers?.get?.('Retry-After'))
        const waitMs = Number.isFinite(retryHeader) && retryHeader > 0 ? Math.min(180000, retryHeader * 1000) : 60000
        providerCooldownUntil.set(providerKey, Date.now() + waitMs)
        return resp
      }

      if ((resp.status === 502 || resp.status === 503 || resp.status === 504) && attempt < maxRetries) {
        attempt += 1
        const jitter = 250 + attempt * 350 + Math.floor(Math.random() * 150)
        await new Promise((r) => setTimeout(r, jitter))
        continue
      }

      return resp
    } catch (err) {
      if (externalSignal?.aborted) throw err
      if (attempt < maxRetries && err?.name !== 'AbortError') {
        attempt += 1
        await new Promise((r) => setTimeout(r, 300 + attempt * 300))
        continue
      }
      throw err
    } finally {
      clearTimeout(timer)
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort)
      }
    }
  }
}

function mapValhallaManeuver(maneuver, coords) {
  const type = Number(maneuver?.type ?? 8)
  let osrmType = 'continue'
  let modifier = 'straight'

  if (type === 1 || type === 2 || type === 3) {
    osrmType = 'depart'
  } else if (type === 4 || type === 5 || type === 6) {
    osrmType = 'arrive'
  } else if (type === 15 || type === 16 || type === 9) {
    osrmType = 'turn'
    modifier = 'left'
  } else if (type === 10 || type === 11 || type === 12) {
    osrmType = 'turn'
    modifier = 'right'
  } else if (type === 13 || type === 14) {
    osrmType = 'turn'
    modifier = 'uturn'
  } else if (type === 26 || type === 27) {
    osrmType = 'roundabout'
    modifier = 'right'
  } else if (type === 17 || type === 18) {
    osrmType = 'fork'
    modifier = type === 17 ? 'slight left' : 'slight right'
  }

  const shapeIdx = Math.min(Math.max(0, Number(maneuver?.begin_shape_index || 0)), Math.max(0, coords.length - 1))
  const pt = coords[shapeIdx] || coords[0] || [42.8746, 74.6122]
  const streetName = Array.isArray(maneuver?.street_names) && maneuver.street_names.length > 0
    ? maneuver.street_names.join(', ')
    : ''

  return {
    name: streetName,
    instruction: maneuver?.instruction || '',
    distance: Math.round((Number(maneuver?.length) || 0) * 1000),
    duration: Math.round(Number(maneuver?.time) || 0),
    maneuver: {
      type: osrmType,
      modifier,
      location: [pt[1], pt[0]]
    }
  }
}

async function fetchOsrmStyle(url, providerName, pFrom, pTo, timeoutMs = 6500, signal = null) {
  const resp = await fetchWithAbort(
    url,
    { headers: { Accept: 'application/json' } },
    timeoutMs,
    signal,
    { providerKey: providerName, maxRetries: 1 }
  )
  if (!resp.ok) throw new Error(`${providerName} HTTP ${resp.status}`)
  const data = await resp.json()
  const route = data?.routes?.[0]
  const rawCoords = route?.geometry?.coordinates
  if (!Array.isArray(rawCoords) || rawCoords.length < 2) {
    throw new Error(`${providerName} empty geometry`)
  }
  const coords = rawCoords.map(([lon, lat]) => [lat, lon])
  const polyDist = computePolylineStats(coords).totalMeters
  const distM = Number(route.distance) || polyDist
  const durSec = Number(route.duration) || 0
  if (!validateRouteGeometry(coords, pFrom, pTo, distM, durSec || null)) {
    throw new Error(`${providerName} invalid route geometry`)
  }

  const steps = Array.isArray(route.legs)
    ? route.legs.flatMap((leg) => Array.isArray(leg.steps) ? leg.steps : [])
    : []
  return {
    provider: providerName,
    profileVerified: 'bicycle',
    coordinates: coords,
    distance: polyDist,
    duration: durSec,
    steps
  }
}

async function fetchValhallaRoute(pFrom, pTo, withSteps = false, timeoutMs = 6500, signal = null, mode = 'comfortable') {
  const modeOpts =
    mode === 'bikelanes'
      ? { cycling_speed: 17, use_roads: 0.08, use_hills: 0.25, avoid_bad_surfaces: 0.75, alley_factor: 0.5 }
      : mode === 'fast'
        ? { cycling_speed: 22, use_roads: 0.55, use_hills: 0.4, avoid_bad_surfaces: 0.25, shortest: true }
        : { cycling_speed: 18, use_roads: 0.22, use_hills: 0.3, avoid_bad_surfaces: 0.55 }

  const body = {
    locations: [
      { lat: pFrom[0], lon: pFrom[1] },
      { lat: pTo[0], lon: pTo[1] }
    ],
    costing: 'bicycle',
    costing_options: {
      bicycle: {
        bicycle_type: 'Hybrid',
        use_ferry: 0,
        maneuver_penalty: 5,
        ...modeOpts
      }
    },
    directions_options: {
      units: 'kilometers',
      language: 'ru-RU'
    },
    shape_format: 'polyline6'
  }

  const resp = await fetchWithAbort(
    'https://valhalla1.openstreetmap.de/route',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    },
    timeoutMs,
    signal,
    { providerKey: 'valhalla', maxRetries: 1 }
  )
  if (!resp.ok) throw new Error(`Valhalla HTTP ${resp.status}`)
  const data = await resp.json()
  const leg = data?.trip?.legs?.[0]
  if (!leg?.shape) throw new Error('Valhalla empty shape')
  const coords = decodePolyline6(leg.shape)
  const polyDist = computePolylineStats(coords).totalMeters
  const distM = (Number(leg.summary?.length) || 0) * 1000 || polyDist
  const durSec = Number(leg.summary?.time) || 0
  if (!validateRouteGeometry(coords, pFrom, pTo, distM, durSec || null)) {
    throw new Error('Valhalla invalid route geometry')
  }

  const steps = withSteps && Array.isArray(leg.maneuvers)
    ? leg.maneuvers.map((m) => mapValhallaManeuver(m, coords))
    : []

  return {
    provider: 'valhalla',
    profileVerified: 'bicycle',
    coordinates: coords,
    distance: polyDist,
    duration: durSec,
    steps
  }
}

async function fetchBRouterRoute(pFrom, pTo, timeoutMs = 6500, signal = null, mode = 'comfortable') {
  const profile =
    mode === 'bikelanes'
      ? 'safety'
      : mode === 'fast'
        ? 'fastbike-lowtraffic'
        : 'trekking'
  const url = `https://brouter.de/brouter?lonlats=${pFrom[1]},${pFrom[0]}|${pTo[1]},${pTo[0]}&profile=${profile}&alternativeidx=0&format=geojson`
  const resp = await fetchWithAbort(
    url,
    { headers: { Accept: 'application/json' } },
    timeoutMs,
    signal,
    { providerKey: 'brouter', maxRetries: 1 }
  )
  if (!resp.ok) throw new Error(`BRouter HTTP ${resp.status}`)
  const data = await resp.json()
  const feat = data?.features?.[0]
  const rawCoords = feat?.geometry?.coordinates
  if (!Array.isArray(rawCoords) || rawCoords.length < 2) {
    throw new Error('BRouter empty geometry')
  }
  const coords = rawCoords.map(([lon, lat]) => [lat, lon])
  const props = feat?.properties || {}
  const polyDist = computePolylineStats(coords).totalMeters
  const distM = Number(props['track-length']) || polyDist
  const durSec = Number(props['total-time']) || 0
  if (!validateRouteGeometry(coords, pFrom, pTo, distM, durSec || null)) {
    throw new Error('BRouter invalid route geometry')
  }
  return {
    provider: `brouter-${profile}`,
    profileVerified: 'bicycle',
    coordinates: coords,
    distance: polyDist,
    duration: durSec,
    steps: []
  }
}

export function scoreRouteCandidate(candidate, pFrom, pTo, { withSteps = false, mode = 'comfortable' } = {}) {
  if (!candidate || candidate.profileVerified !== 'bicycle') {
    return -Infinity
  }
  if (!validateRouteGeometry(candidate.coordinates, pFrom, pTo, candidate.distance, candidate.duration || null)) {
    return -Infinity
  }
  const directM = Math.max(20, haversineMeters(pFrom, pTo))
  const routeM = Math.max(1, Number(candidate.distance) || computePolylineStats(candidate.coordinates).totalMeters)
  const detourRatio = routeM / directM

  if (detourRatio > 3.8) return -1000

  let score = 100
  score -= Math.max(0, detourRatio - 1.15) * (mode === 'fast' ? 32 : 22)

  const km = Math.max(0.1, routeM / 1000)
  const ptsPerKm = candidate.coordinates.length / km
  score += Math.min(25, ptsPerKm * 1.4)

  if (withSteps) {
    const stepCount = Array.isArray(candidate.steps) ? candidate.steps.length : 0
    score += stepCount >= 2 ? 18 : -12
  }

  // Prefer native multi-factor bicycle routers (Valhalla & BRouter) over generic OSRM
  const prov = String(candidate.provider || '').toLowerCase()
  if (mode === 'bikelanes') {
    if (prov.includes('valhalla')) score += 18
    else if (prov.includes('brouter-safety') || prov.includes('brouter-trekking')) score += 16
    else if (prov.includes('fossgis-bike')) score += 12
  } else if (mode === 'fast') {
    if (prov.includes('fastbike') || prov.includes('valhalla')) score += 16
    score -= (routeM / 1000) * 1.5
  } else {
    if (prov.includes('valhalla')) score += 17
    else if (prov.includes('brouter')) score += 14
    else if (prov.includes('fossgis-bike')) score += 12
  }

  return score
}

async function collectBestRoute(promises, pFrom, pTo, { withSteps, mode, graceMs = 1150, signal = null }) {
  return new Promise((resolve) => {
    const valid = []
    let remaining = promises.length
    let graceTimer = null
    let settled = false

    const finish = () => {
      if (settled) return
      settled = true
      if (graceTimer) clearTimeout(graceTimer)
      if (!valid.length) {
        resolve(null)
        return
      }
      let best = valid[0]
      let bestScore = scoreRouteCandidate(best, pFrom, pTo, { withSteps, mode })
      for (let i = 1; i < valid.length; i++) {
        const s = scoreRouteCandidate(valid[i], pFrom, pTo, { withSteps, mode })
        if (s > bestScore) {
          bestScore = s
          best = valid[i]
        }
      }
      resolve(best && Number.isFinite(bestScore) && bestScore > -500 ? { ...best, mode } : null)
    }

    if (signal?.aborted) {
      finish()
      return
    }
    if (signal) {
      signal.addEventListener('abort', finish, { once: true })
    }

    for (const p of promises) {
      Promise.resolve(p)
        .then((res) => {
          if (res && validateRouteGeometry(res.coordinates, pFrom, pTo, res.distance, res.duration || null)) {
            valid.push(res)
            if (valid.length === 1 && !graceTimer) {
              graceTimer = setTimeout(finish, graceMs)
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          remaining -= 1
          if (remaining <= 0) finish()
        })
    }
  })
}

export async function fetchBestBikeRoute(
  pFrom,
  pTo,
  withSteps = false,
  timeoutMs = 6500,
  signal = null,
  mode = 'comfortable'
) {
  if (!isValidCoordPair(pFrom) || !isValidCoordPair(pTo) || signal?.aborted) return null
  const normalizedMode = normalizeRouteMode(mode)
  const dedupKey = `${pFrom[0].toFixed(5)},${pFrom[1].toFixed(5)}|${pTo[0].toFixed(5)},${pTo[1].toFixed(5)}|${withSteps ? 1 : 0}|${normalizedMode}`

  if (!signal && inFlightRequests.has(dedupKey)) {
    return inFlightRequests.get(dedupKey)
  }

  const coordsStr = `${pFrom[1]},${pFrom[0]};${pTo[1]},${pTo[0]}`
  const query = `overview=full&geometries=geojson${withSteps ? '&steps=true' : ''}`

  // Strictly verified dedicated bicycle routers only (public OSRM car-routing demo excluded)
  const runPromise = collectBestRoute(
    [
      fetchValhallaRoute(pFrom, pTo, withSteps, timeoutMs, signal, normalizedMode),
      fetchBRouterRoute(pFrom, pTo, timeoutMs, signal, normalizedMode),
      fetchOsrmStyle(
        `https://routing.openstreetmap.de/routed-bike/route/v1/bicycle/${coordsStr}?${query}`,
        'fossgis-bike',
        pFrom,
        pTo,
        timeoutMs,
        signal
      )
    ],
    pFrom,
    pTo,
    { withSteps, mode: normalizedMode, graceMs: 1150, signal }
  ).finally(() => {
    inFlightRequests.delete(dedupKey)
  })

  if (!signal) {
    inFlightRequests.set(dedupKey, runPromise)
  }
  return runPromise
}
