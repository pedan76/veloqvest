// Геокодинг адресов строго по городу Бишкек (через сервер с кэшированием и User-Agent)

export const BISHKEK_BOUNDS = {
  minLat: 42.74,
  maxLat: 42.97,
  minLon: 74.43,
  maxLon: 74.74
}

const geocodeCache = new Map()
const routeCache = new Map()
const CACHE_TTL_MS = 10 * 60 * 1000

export function isInsideBishkek(lat, lon, addr = null) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false
  if (lat < BISHKEK_BOUNDS.minLat || lat > BISHKEK_BOUNDS.maxLat) return false
  if (lon < BISHKEK_BOUNDS.minLon || lon > BISHKEK_BOUNDS.maxLon) return false

  if (addr) {
    const cityVal = String(addr.city || addr.town || '').toLowerCase()
    if (cityVal && !cityVal.includes('бишкек') && !cityVal.includes('bishkek')) {
      return false
    }
  }
  return true
}

function formatNominatimResult(item) {
  const addr = item.address || {}
  const road = addr.road || addr.pedestrian || addr.footway || addr.path || addr.residential || addr.neighbourhood || ''
  const house = addr.house_number || ''
  const name = item.name && item.name !== road ? item.name : ''

  let title = ''
  if (name && road && house) {
    title = `${name} · ${road}, ${house}`
  } else if (road && house) {
    title = `${road}, ${house}`
  } else if (name && road) {
    title = `${name} · ${road}`
  } else if (name) {
    title = name
  } else if (road) {
    title = road
  } else {
    title = String(item.display_name || '').split(',').slice(0, 2).join(', ').trim()
  }

  const areaParts = []
  const district = addr.suburb || addr.quarter || addr.city_district || ''
  if (district && !title.toLowerCase().includes(district.toLowerCase())) {
    areaParts.push(district)
  }
  areaParts.push('Бишкек')

  return {
    id: `osm_${item.place_id}`,
    title,
    subtitle: areaParts.join(' · '),
    coords: [parseFloat(item.lat), parseFloat(item.lon)]
  }
}

function formatPhotonResult(feature, idx) {
  const props = feature.properties || {}
  const coords = feature.geometry?.coordinates || []
  const lon = Number(coords[0])
  const lat = Number(coords[1])

  const city = String(props.city || props.county || '').toLowerCase()
  if (city && !city.includes('бишкек') && !city.includes('bishkek')) {
    return null
  }
  if (!isInsideBishkek(lat, lon)) return null

  const road = props.street || ''
  const house = props.housenumber || ''
  const name = props.name && props.name !== road ? props.name : ''

  let title = ''
  if (name && road && house) {
    title = `${name} · ${road}, ${house}`
  } else if (road && house) {
    title = `${road}, ${house}`
  } else if (name && road) {
    title = `${name} · ${road}`
  } else if (name) {
    title = name
  } else if (road) {
    title = road
  } else {
    return null
  }

  const district = props.district || ''
  const subtitle = district && !title.toLowerCase().includes(district.toLowerCase())
    ? `${district} · Бишкек`
    : 'Бишкек'

  return {
    id: `ph_${props.osm_id || idx}_${lat.toFixed(4)}`,
    title,
    subtitle,
    coords: [lat, lon]
  }
}

async function queryNominatim(qStr) {
  const params = new URLSearchParams({
    format: 'jsonv2',
    addressdetails: '1',
    'accept-language': 'ru',
    countrycodes: 'kg',
    bounded: '1',
    viewbox: `${BISHKEK_BOUNDS.minLon},${BISHKEK_BOUNDS.maxLat},${BISHKEK_BOUNDS.maxLon},${BISHKEK_BOUNDS.minLat}`,
    limit: '8',
    q: qStr
  })

  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'VeloQuestBishkek/1.0 (https://github.com/pedan76/veloqvest)'
    }
  })

  if (!res.ok) return []
  const data = await res.json()
  if (!Array.isArray(data)) return []

  return data
    .filter(item => isInsideBishkek(parseFloat(item.lat), parseFloat(item.lon), item.address))
    .map(formatNominatimResult)
}

async function queryPhoton(qStr) {
  const params = new URLSearchParams({
    q: qStr,
    lat: '42.8746',
    lon: '74.5698',
    limit: '8'
  })
  const res = await fetch(`https://photon.komoot.io/api/?${params.toString()}`, {
    headers: {
      'Accept': 'application/json',
      'User-Agent': 'VeloQuestBishkek/1.0'
    }
  })
  if (!res.ok) return []
  const data = await res.json()
  if (!data || !Array.isArray(data.features)) return []
  return data.features.map(formatPhotonResult).filter(Boolean)
}

export async function searchBishkekAddressesServer(query) {
  const cleanQ = String(query || '').trim().slice(0, 120)
  if (cleanQ.length < 2) return []

  const cacheKey = cleanQ.toLowerCase()
  const cached = geocodeCache.get(cacheKey)
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.results
  }

  let results = []
  try {
    results = await queryNominatim(cleanQ)
    if (results.length === 0 && !cacheKey.includes('бишкек')) {
      results = await queryNominatim(`${cleanQ}, Бишкек`)
    }
  } catch {
    results = []
  }

  if (results.length === 0) {
    try {
      results = await queryPhoton(cacheKey.includes('бишкек') ? cleanQ : `${cleanQ}, Бишкек`)
    } catch {
      results = []
    }
  }

  // Дедупликация
  const seen = new Set()
  const deduped = []
  for (const item of results) {
    const key = `${item.title.toLowerCase()}|${item.coords[0].toFixed(4)},${item.coords[1].toFixed(4)}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(item)
    }
    if (deduped.length >= 8) break
  }

  if (geocodeCache.size >= 200) {
    const oldestKey = geocodeCache.keys().next().value
    if (oldestKey) geocodeCache.delete(oldestKey)
  }
  geocodeCache.set(cacheKey, { ts: Date.now(), results: deduped })

  return deduped
}

function parseCoordPair(raw) {
  const parts = String(raw || '').split(',').map(Number)
  if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return null
  return parts
}

async function fetchRouteWithTimeout(url, timeoutMs = 7000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'VeloQuest-Bishkek/1.0',
        Accept: 'application/json'
      }
    })
    if (!res.ok) return null
    const data = await res.json()
    if (data.routes && data.routes[0]?.geometry?.coordinates?.length > 1) {
      const route = data.routes[0]
      return {
        coords: route.geometry.coordinates.map(([lon, lat]) => [lat, lon]),
        steps: route.legs ? route.legs.flatMap(l => l.steps || []) : [],
        summary: route.legs ? route.legs.map(l => l.summary).filter(Boolean).join(', ') : ''
      }
    }
    return null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function searchBikeRouteServer(fromCoord, toCoord, withSteps = false) {
  const key = `${fromCoord[0].toFixed(5)},${fromCoord[1].toFixed(5)}|${toCoord[0].toFixed(5)},${toCoord[1].toFixed(5)}|${withSteps ? 1 : 0}`
  const cached = routeCache.get(key)
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.route
  }

  const coordsStr = `${fromCoord[1]},${fromCoord[0]};${toCoord[1]},${toCoord[0]}`
  const query = `overview=full&geometries=geojson${withSteps ? '&steps=true' : ''}`
  const endpoints = [
    `https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coordsStr}?${query}`,
    `https://routing.openstreetmap.de/routed-foot/route/v1/driving/${coordsStr}?${query}`,
    `https://router.project-osrm.org/route/v1/bicycle/${coordsStr}?${query}`
  ]

  let found = null
  for (const endpoint of endpoints) {
    found = await fetchRouteWithTimeout(endpoint, 7000)
    if (found) break
  }

  if (found) {
    if (routeCache.size >= 200) {
      const oldestKey = routeCache.keys().next().value
      if (oldestKey) routeCache.delete(oldestKey)
    }
    routeCache.set(key, { ts: Date.now(), route: found })
  }
  return found
}

export async function handleGeocodeRoute({ pathname, url, req, res, sendJson }) {
  if (pathname === '/api/geocode' && req.method === 'GET') {
    const q = url.searchParams.get('q') || ''
    const results = await searchBishkekAddressesServer(q)
    sendJson(res, 200, { ok: true, results })
    return true
  }

  if (pathname === '/api/route' && req.method === 'GET') {
    const fromCoord = parseCoordPair(url.searchParams.get('from'))
    const toCoord = parseCoordPair(url.searchParams.get('to'))
    const withSteps = url.searchParams.get('steps') === '1' || url.searchParams.get('steps') === 'true'
    if (!fromCoord || !toCoord) {
      sendJson(res, 400, { ok: false, error: 'Invalid coordinates' })
      return true
    }
    const route = await searchBikeRouteServer(fromCoord, toCoord, withSteps)
    if (!route) {
      sendJson(res, 502, { ok: false, error: 'Routing providers unavailable' })
      return true
    }
    sendJson(res, 200, { ok: true, ...route })
    return true
  }

  return false
}
