import { calculateDistance } from './geo.js'

export const ROUTE_TILE_SUBDOMAINS = ['a', 'b', 'c']
export const ROUTE_TILE_IMAGE_CACHE = new Map()
export const MAX_CACHED_ROUTE_TILES = 500

export function latLonToTileXY(lat, lon, zoom) {
  const scale = 1 << zoom
  const clampedLat = Math.max(-85.0511, Math.min(85.0511, lat))
  const latRad = (clampedLat * Math.PI) / 180
  const x = Math.floor(((lon + 180) / 360) * scale)
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * scale
  )
  return [
    Math.max(0, Math.min(scale - 1, x)),
    Math.max(0, Math.min(scale - 1, y))
  ]
}

export function getOsmTileUrl(z, x, y) {
  const sub = ROUTE_TILE_SUBDOMAINS[Math.abs(x + y) % ROUTE_TILE_SUBDOMAINS.length]
  return `https://${sub}.tile.openstreetmap.org/${z}/${x}/${y}.png`
}

export function buildRouteTileQueue(coords, anchorPos = null, maxNewTiles = 120) {
  if (!Array.isArray(coords) || coords.length < 2) return []

  let anchorIdx = 0
  if (Array.isArray(anchorPos) && anchorPos.length === 2) {
    let minD = Infinity
    for (let i = 0; i < coords.length; i++) {
      const d = calculateDistance(anchorPos, coords[i])
      if (d < minD) {
        minD = d
        anchorIdx = i
      }
    }
  }

  const cumDistKm = new Array(coords.length).fill(0)
  for (let i = 1; i < coords.length; i++) {
    cumDistKm[i] = cumDistKm[i - 1] + calculateDistance(coords[i - 1], coords[i])
  }
  const anchorKm = cumDistKm[anchorIdx]

  const sampleAhead = (fromIdx, toIdx, minStepKm, limitKm) => {
    const picked = []
    let lastKm = -Infinity
    for (let i = fromIdx; i <= toIdx; i++) {
      const aheadKm = cumDistKm[i] - anchorKm
      if (aheadKm > limitKm) break
      if (cumDistKm[i] - lastKm >= minStepKm || i === fromIdx || i === toIdx) {
        picked.push(coords[i])
        lastKm = cumDistKm[i]
      }
    }
    return picked
  }

  const seenKeys = new Set()
  const queue = []

  const addAroundPoint = (pt, zoom, radius) => {
    if (!pt || queue.length >= maxNewTiles) return
    const [cx, cy] = latLonToTileXY(pt[0], pt[1], zoom)
    const scale = 1 << zoom
    for (let r = 0; r <= radius; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue
          const x = cx + dx
          const y = cy + dy
          if (x < 0 || x >= scale || y < 0 || y >= scale) continue
          const key = `${zoom}/${x}/${y}`
          if (seenKeys.has(key) || ROUTE_TILE_IMAGE_CACHE.has(key)) continue
          seenKeys.add(key)
          queue.push({ key, url: getOsmTileUrl(zoom, x, y) })
          if (queue.length >= maxNewTiles) return
        }
      }
    }
  }

  // 1. Ближайший участок впереди велосипедиста (крупный навигационный зум 17 и 18)
  const immediatePts = sampleAhead(anchorIdx, coords.length - 1, 0.16, 2.5)
  addAroundPoint(coords[anchorIdx], 18, 1)
  immediatePts.forEach(pt => addAroundPoint(pt, 18, 0))
  immediatePts.forEach(pt => addAroundPoint(pt, 17, 1))

  // 2. Коридор впереди на 8 км с буфером под поворот карты (зум 16)
  const corridorPts = sampleAhead(anchorIdx, coords.length - 1, 0.24, 8.0)
  corridorPts.forEach(pt => addAroundPoint(pt, 16, 1))

  // 3. Обзорный коридор вдоль всего маршрута и финиш (зумы 15 и 14)
  const overviewStep = Math.max(0.65, cumDistKm[coords.length - 1] / 55)
  const fullRoutePts = sampleAhead(0, coords.length - 1, overviewStep, Infinity)
  fullRoutePts.forEach(pt => addAroundPoint(pt, 15, 0))
  fullRoutePts.forEach((pt, idx) => {
    if (idx % 2 === 0 || idx === fullRoutePts.length - 1) {
      addAroundPoint(pt, 14, 1)
    }
  })
  addAroundPoint(coords[coords.length - 1], 17, 1)

  return queue
}
