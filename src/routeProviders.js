/**
 * Bicycle routing providers & quality-based selector for VeloQuest.
 * Strictly bicycle profiles — pedestrian/car-only profiles are never used as bike routes.
 */

const VALID_MODES = new Set(['bikelanes', 'comfortable', 'fast'])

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

export async function fetchWithAbort(url, options = {}, timeoutMs = 6500, externalSignal = null) {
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
    return await fetch(url, {
      ...options,
      signal: controller.signal
    })
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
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

function computePolylineMeters(coords) {
  let total = 0
  for (let i = 1; i < coords.length; i++) {
    total += haversineMeters(coords[i - 1], coords[i])
  }
  return total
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

async function fetchOsrmStyle(url, providerName, timeoutMs = 6500, signal = null) {
  const resp = await fetchWithAbort(url, { headers: { Accept: 'application/json' } }, timeoutMs, signal)
  if (!resp.ok) throw new Error(`${providerName} HTTP ${resp.status}`)
  const data = await resp.json()
  const route = data?.routes?.[0]
  if (!route?.geometry?.coordinates || route.geometry.coordinates.length < 2) {
    throw new Error(`${providerName} empty geometry`)
  }
  const coords = route.geometry.coordinates.map(([lon, lat]) => [lat, lon])
  const steps = Array.isArray(route.legs)
    ? route.legs.flatMap((leg) => Array.isArray(leg.steps) ? leg.steps : [])
    : []
  return {
    provider: providerName,
    coordinates: coords,
    distance: Number(route.distance) || computePolylineMeters(coords),
    duration: Number(route.duration) || 0,
    steps
  }
}

async function fetchValhallaRoute(pFrom, pTo, withSteps = false, timeoutMs = 6500, signal = null, mode = 'comfortable') {
  const modeOpts =
    mode === 'bikelanes'
      ? { cycling_speed: 17, use_roads: 0.1, use_hills: 0.25, avoid_bad_surfaces: 0.7 }
      : mode === 'fast'
        ? { cycling_speed: 22, use_roads: 0.55, use_hills: 0.4, avoid_bad_surfaces: 0.25 }
        : { cycling_speed: 18, use_roads: 0.25, use_hills: 0.3, avoid_bad_surfaces: 0.5 }

  const body = {
    locations: [
      { lat: pFrom[0], lon: pFrom[1] },
      { lat: pTo[0], lon: pTo[1] }
    ],
    costing: 'bicycle',
    costing_options: {
      bicycle: {
        bicycle_type: 'Hybrid',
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
    signal
  )
  if (!resp.ok) throw new Error(`Valhalla HTTP ${resp.status}`)
  const data = await resp.json()
  const leg = data?.trip?.legs?.[0]
  if (!leg?.shape) throw new Error('Valhalla empty shape')
  const coords = decodePolyline6(leg.shape)
  if (coords.length < 2) throw new Error('Valhalla insufficient points')
  const steps = withSteps && Array.isArray(leg.maneuvers)
    ? leg.maneuvers.map((m) => mapValhallaManeuver(m, coords))
    : []

  return {
    provider: 'valhalla',
    coordinates: coords,
    distance: (Number(leg.summary?.length) || 0) * 1000 || computePolylineMeters(coords),
    duration: Number(leg.summary?.time) || 0,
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
  const resp = await fetchWithAbort(url, { headers: { Accept: 'application/json' } }, timeoutMs, signal)
  if (!resp.ok) throw new Error(`BRouter HTTP ${resp.status}`)
  const data = await resp.json()
  const feat = data?.features?.[0]
  const rawCoords = feat?.geometry?.coordinates
  if (!Array.isArray(rawCoords) || rawCoords.length < 2) {
    throw new Error('BRouter empty geometry')
  }
  const coords = rawCoords.map(([lon, lat]) => [lat, lon])
  const props = feat?.properties || {}
  return {
    provider: `brouter-${profile}`,
    coordinates: coords,
    distance: Number(props['track-length']) || computePolylineMeters(coords),
    duration: Number(props['total-time']) || 0,
    steps: []
  }
}

/**
 * Scores a bike route candidate for geometry richness, detour sanity, steps availability,
 * and mode suitability so callers don't blindly pick the fastest bad response.
 */
export function scoreRouteCandidate(candidate, pFrom, pTo, { withSteps = false, mode = 'comfortable' } = {}) {
  if (!candidate || !Array.isArray(candidate.coordinates) || candidate.coordinates.length < 2) {
    return -Infinity
  }
  const directM = Math.max(20, haversineMeters(pFrom, pTo))
  const routeM = Math.max(1, Number(candidate.distance) || computePolylineMeters(candidate.coordinates))
  const detourRatio = routeM / directM

  // Reject impossible detours or straight-line 2-point stubs over long distances
  if (detourRatio > 4.2) return -1000
  if (candidate.coordinates.length === 2 && directM > 250) return -800

  let score = 100
  // Prefer compact sensible bike paths without excessive detour
  score -= Math.max(0, detourRatio - 1.15) * (mode === 'fast' ? 32 : 22)

  // Geometry richness (real roads/turns vs coarse skeleton)
  const km = Math.max(0.1, routeM / 1000)
  const ptsPerKm = candidate.coordinates.length / km
  score += Math.min(25, ptsPerKm * 1.4)

  // Prefer turn-by-turn steps when navigation steps requested
  if (withSteps) {
    const stepCount = Array.isArray(candidate.steps) ? candidate.steps.length : 0
    score += stepCount >= 2 ? 18 : -12
  }

  // Provider/profile alignment with requested bike mode
  const prov = String(candidate.provider || '').toLowerCase()
  if (mode === 'bikelanes') {
    if (prov.includes('valhalla')) score += 16
    else if (prov.includes('brouter-safety') || prov.includes('brouter-trekking')) score += 14
    else if (prov.includes('osrm-bike-de')) score += 12
  } else if (mode === 'fast') {
    if (prov.includes('fastbike') || prov.includes('valhalla')) score += 14
    score -= (routeM / 1000) * 1.5
  } else {
    if (prov.includes('valhalla')) score += 15
    else if (prov.includes('osrm-bike-de')) score += 13
    else if (prov.includes('brouter')) score += 11
  }

  return score
}

/**
 * Waits for all providers up to a short quality grace window after the first valid result arrives,
 * returning the highest-scoring legitimate bicycle route (never pedestrian or car-only).
 */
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
      resolve(best ? { ...best, mode } : null)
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
          if (res && Array.isArray(res.coordinates) && res.coordinates.length >= 2) {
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
  if (!Array.isArray(pFrom) || !Array.isArray(pTo) || signal?.aborted) return null
  const normalizedMode = normalizeRouteMode(mode)
  const coordsStr = `${pFrom[1]},${pFrom[0]};${pTo[1]},${pTo[0]}`
  const query = `overview=full&geometries=geojson${withSteps ? '&steps=true' : ''}`

  // Strictly bicycle providers — never routed-foot or car-only profiles
  return collectBestRoute(
    [
      fetchValhallaRoute(pFrom, pTo, withSteps, timeoutMs, signal, normalizedMode),
      fetchOsrmStyle(
        `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coordsStr}?${query}`,
        'osrm-bike-de',
        timeoutMs,
        signal
      ),
      fetchOsrmStyle(
        `https://router.project-osrm.org/route/v1/bicycle/${coordsStr}?${query}`,
        'osrm-bicycle',
        timeoutMs,
        signal
      ),
      fetchBRouterRoute(pFrom, pTo, timeoutMs, signal, normalizedMode)
    ],
    pFrom,
    pTo,
    { withSteps, mode: normalizedMode, graceMs: 1100, signal }
  )
}
