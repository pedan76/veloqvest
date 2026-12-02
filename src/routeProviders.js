// Параллельный мульти-провайдерный веломаршрутизатор OSM (работает и на сервере, и в браузере)

export function decodePolyline6(str) {
  const coords = []
  if (!str || typeof str !== 'string') return coords
  let index = 0
  let lat = 0
  let lon = 0
  while (index < str.length) {
    let shift = 0
    let result = 0
    let byte = 0
    do {
      byte = str.charCodeAt(index++) - 63
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20 && index < str.length)
    lat += (result & 1) ? ~(result >> 1) : (result >> 1)

    shift = 0
    result = 0
    do {
      byte = str.charCodeAt(index++) - 63
      result |= (byte & 0x1f) << shift
      shift += 5
    } while (byte >= 0x20 && index < str.length)
    lon += (result & 1) ? ~(result >> 1) : (result >> 1)

    coords.push([lat * 1e-6, lon * 1e-6])
  }
  return coords
}

export async function fetchWithAbort(url, options = {}, timeoutMs = 6500) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

function mapValhallaManeuver(maneuver, coords) {
  const mType = maneuver?.type
  const idx = Math.max(0, Math.min(coords.length - 1, maneuver?.begin_shape_index || 0))
  const pt = coords[idx] || coords[0]
  const location = pt ? [pt[1], pt[0]] : undefined

  let type = 'turn'
  let modifier = 'straight'

  if (mType === 1 || mType === 2 || mType === 3) {
    type = 'depart'
    modifier = 'straight'
  } else if (mType === 4 || mType === 5 || mType === 6) {
    type = 'arrive'
    modifier = ''
  } else if (mType === 26 || mType === 27) {
    type = 'roundabout'
    modifier = 'right'
  } else if (mType === 9) {
    modifier = 'sharp right'
  } else if (mType === 10) {
    modifier = 'right'
  } else if (mType === 11) {
    modifier = 'slight right'
  } else if (mType === 14) {
    modifier = 'slight left'
  } else if (mType === 15) {
    modifier = 'left'
  } else if (mType === 16) {
    modifier = 'sharp left'
  } else if (mType === 12 || mType === 13) {
    modifier = 'uturn'
  } else {
    type = 'continue'
    modifier = 'straight'
  }

  return {
    instruction: maneuver?.instruction || '',
    name: Array.isArray(maneuver?.street_names) ? maneuver.street_names.join(', ') : '',
    distance: Math.round((maneuver?.length || 0) * 1000),
    maneuver: { type, modifier, location }
  }
}

async function fetchOsrmStyle(url, timeoutMs = 6500) {
  try {
    const res = await fetchWithAbort(url, { headers: { Accept: 'application/json' } }, timeoutMs)
    if (!res.ok) return null
    const data = await res.json()
    const route = data.routes?.[0]
    if (!route?.geometry?.coordinates || route.geometry.coordinates.length < 2) return null
    return {
      coords: route.geometry.coordinates.map(([lon, lat]) => [lat, lon]),
      steps: route.legs ? route.legs.flatMap(l => l.steps || []) : [],
      summary: route.legs ? route.legs.map(l => l.summary).filter(Boolean).join(', ') : ''
    }
  } catch {
    return null
  }
}

async function fetchValhallaRoute(pFrom, pTo, withSteps = false, timeoutMs = 6500) {
  try {
    const res = await fetchWithAbort(
      'https://valhalla1.openstreetmap.de/route',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          locations: [
            { lat: pFrom[0], lon: pFrom[1] },
            { lat: pTo[0], lon: pTo[1] }
          ],
          costing: 'bicycle',
          directions_options: { units: 'kilometers', language: 'ru' }
        })
      },
      timeoutMs
    )
    if (!res.ok) return null
    const data = await res.json()
    const leg = data.trip?.legs?.[0]
    if (!leg?.shape) return null
    const coords = decodePolyline6(leg.shape)
    if (coords.length < 2) return null

    const maneuvers = Array.isArray(leg.maneuvers) ? leg.maneuvers : []
    const steps = withSteps ? maneuvers.map(m => mapValhallaManeuver(m, coords)) : []
    const streets = []
    for (const m of maneuvers) {
      if (Array.isArray(m.street_names)) {
        for (const s of m.street_names) {
          if (s && !streets.includes(s)) streets.push(s)
        }
      }
    }
    return {
      coords,
      steps,
      summary: streets.slice(0, 3).join(', ')
    }
  } catch {
    return null
  }
}

async function fetchBRouterRoute(pFrom, pTo, timeoutMs = 6500) {
  try {
    const url = `https://brouter.de/brouter?lonlats=${pFrom[1]},${pFrom[0]}|${pTo[1]},${pTo[0]}&profile=trekking&alternativeidx=0&format=geojson`
    const res = await fetchWithAbort(url, { headers: { Accept: 'application/json' } }, timeoutMs)
    if (!res.ok) return null
    const data = await res.json()
    const rawCoords = data.features?.[0]?.geometry?.coordinates
    if (!Array.isArray(rawCoords) || rawCoords.length < 2) return null
    const coords = rawCoords.map(([lon, lat]) => [lat, lon])
    return {
      coords,
      steps: [
        {
          instruction: 'Движение по веломаршруту',
          name: 'велопуть',
          distance: Number(data.features?.[0]?.properties?.['track-length'] || 0),
          maneuver: { type: 'depart', modifier: 'straight', location: [pFrom[1], pFrom[0]] }
        },
        {
          instruction: 'Прибытие в пункт назначения',
          name: 'финиш',
          distance: 0,
          maneuver: { type: 'arrive', modifier: '', location: [pTo[1], pTo[0]] }
        }
      ],
      summary: 'Велосипедный маршрут OSM'
    }
  } catch {
    return null
  }
}

function raceFirstValid(promises) {
  return new Promise(resolve => {
    let remaining = promises.length
    if (remaining === 0) return resolve(null)
    let settled = false
    for (const p of promises) {
      Promise.resolve(p)
        .then(val => {
          if (!settled && val && Array.isArray(val.coords) && val.coords.length >= 2) {
            settled = true
            resolve(val)
          }
        })
        .catch(() => {})
        .finally(() => {
          remaining -= 1
          if (!settled && remaining === 0) resolve(null)
        })
    }
  })
}

export async function fetchBestBikeRoute(pFrom, pTo, withSteps = false, timeoutMs = 6500) {
  const coordsStr = `${pFrom[1]},${pFrom[0]};${pTo[1]},${pTo[0]}`
  const query = `overview=full&geometries=geojson${withSteps ? '&steps=true' : ''}`

  // Параллельно опрашиваем независимые OSM-маршрутизаторы: отвечает первый успешный за ~300-700 мс
  return raceFirstValid([
    fetchValhallaRoute(pFrom, pTo, withSteps, timeoutMs),
    fetchOsrmStyle(`https://routing.openstreetmap.de/routed-bike/route/v1/driving/${coordsStr}?${query}`, timeoutMs),
    fetchOsrmStyle(`https://routing.openstreetmap.de/routed-foot/route/v1/driving/${coordsStr}?${query}`, timeoutMs),
    fetchOsrmStyle(`https://router.project-osrm.org/route/v1/bicycle/${coordsStr}?${query}`, timeoutMs),
    fetchBRouterRoute(pFrom, pTo, timeoutMs)
  ])
}
