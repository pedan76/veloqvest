import { BIKE_LANES } from '../data/bikeLanes.js'
import { calculateDistance, toLocalKmXY, pointToSegmentMetricsKm, segmentsIntersectKm } from './geo.js'

export function findBikeLaneWaypoints(start, finish) {
  if (!start || !finish) return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  const directDist = calculateDistance(start, finish)
  if (directDist < 0.35) return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }

  const cosLat = Math.cos(((start[0] + finish[0]) * 0.5 * Math.PI) / 180)
  const [, dLatKm] = toLocalKmXY(finish, start, cosLat)
  const [dLonKm] = toLocalKmXY(finish, start, cosLat)
  const manhattanDist = Math.abs(dLatKm) + Math.abs(dLonKm)
  const gridRefDist = Math.max(directDist, manhattanDist)
  const directGridBaseline = Math.max(directDist, manhattanDist * 0.88)

  // Проверяем, пересекает ли прямой коридор А-Б велодорожки или проходит рядом с ними
  let corridorIntersects = false
  let minCorridorDist = Infinity
  for (const lane of BIKE_LANES) {
    const coords = lane.coordinates
    for (let i = 0; i < coords.length - 1; i++) {
      const p1 = coords[i]
      const p2 = coords[i + 1]
      if (!corridorIntersects && segmentsIntersectKm(start, finish, p1, p2, start, cosLat)) {
        corridorIntersects = true
        minCorridorDist = 0
        break
      }
      const d = Math.min(
        pointToSegmentMetricsKm(p1, start, finish).distKm,
        pointToSegmentMetricsKm(p2, start, finish).distKm,
        pointToSegmentMetricsKm(start, p1, p2).distKm,
        pointToSegmentMetricsKm(finish, p1, p2).distKm
      )
      if (d < minCorridorDist) minCorridorDist = d
    }
    if (corridorIntersects) break
  }

  // Если весь маршрут далеко в стороне от велодорожек (> 650 м) и не пересекает их — не делаем крюк
  if (!corridorIntersects && minCorridorDist > 0.65) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const nodes = []
  const adj = []

  BIKE_LANES.forEach(lane => {
    let prevIdx = null
    lane.coordinates.forEach(pt => {
      const idx = nodes.length
      nodes.push({ coord: pt, laneId: lane.id, laneName: lane.name })
      adj.push([])
      if (prevIdx !== null) {
        const d = calculateDistance(nodes[prevIdx].coord, pt)
        // Небольшой приоритет велодорожкам (0.72), только когда они действительно по пути
        adj[prevIdx].push({ to: idx, weight: d * 0.72, d })
        adj[idx].push({ to: prevIdx, weight: d * 0.72, d })
      }
      prevIdx = idx
    })
  })

  // Пересадки между пересекающимися велодорожками строго на перекрёстках (без среза углов через дома)
  const lanePairBest = new Map()
  const connectedCrossings = new Set()
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (nodes[i].laneId === nodes[j].laneId) continue
      const d = calculateDistance(nodes[i].coord, nodes[j].coord)
      if (d > 0.12) continue
      const pairKey = nodes[i].laneId < nodes[j].laneId
        ? `${nodes[i].laneId}|${nodes[j].laneId}`
        : `${nodes[j].laneId}|${nodes[i].laneId}`
      if (d <= 0.032) {
        adj[i].push({ to: j, weight: d + 0.02, d })
        adj[j].push({ to: i, weight: d + 0.02, d })
        connectedCrossings.add(pairKey)
      } else {
        const prevBest = lanePairBest.get(pairKey)
        if (!prevBest || d < prevBest.d) {
          lanePairBest.set(pairKey, { i, j, d })
        }
      }
    }
  }
  for (const [pairKey, { i, j, d }] of lanePairBest.entries()) {
    if (!connectedCrossings.has(pairKey)) {
      adj[i].push({ to: j, weight: d + 0.025, d })
      adj[j].push({ to: i, weight: d + 0.025, d })
    }
  }

  const S = nodes.length
  nodes.push({ coord: start, laneId: 'start', laneName: 'Старт — тротуар' })
  adj.push([])

  const F = nodes.length
  nodes.push({ coord: finish, laneId: 'finish', laneName: 'Финиш — тротуар' })
  adj.push([])

  // Прямой путь А -> Б по тротуарам без искусственного завышения цены
  adj[S].push({ to: F, weight: directGridBaseline * 1.12, d: directDist })

  // Подключение к велодорожкам только по направлению маршрута, без увода назад/в сторону
  const maxApproachDist = corridorIntersects
    ? Math.max(0.55, directDist * 0.85)
    : Math.min(1.5, Math.max(0.45, directDist * 0.55))

  for (let i = 0; i < S; i++) {
    const proj = pointToSegmentMetricsKm(nodes[i].coord, start, finish)
    const dS = calculateDistance(start, nodes[i].coord)
    if (dS <= maxApproachDist && (proj.t >= -0.15 || dS <= 0.35)) {
      adj[S].push({ to: i, weight: dS + 0.12, d: dS })
    }
    const dF = calculateDistance(nodes[i].coord, finish)
    if (dF <= maxApproachDist && (proj.t <= 1.15 || dF <= 0.35)) {
      adj[i].push({ to: F, weight: dF + 0.12, d: dF })
    }
  }

  // Поиск оптимального пути по графу (Дейкстра)
  const dist = new Array(nodes.length).fill(Infinity)
  const prev = new Array(nodes.length).fill(null)
  const visited = new Array(nodes.length).fill(false)
  dist[S] = 0

  for (let iter = 0; iter < nodes.length; iter++) {
    let u = -1
    let minD = Infinity
    for (let i = 0; i < nodes.length; i++) {
      if (!visited[i] && dist[i] < minD) {
        minD = dist[i]
        u = i
      }
    }
    if (u === -1 || u === F) break
    visited[u] = true

    for (const edge of adj[u]) {
      if (dist[u] + edge.weight < dist[edge.to]) {
        dist[edge.to] = dist[u] + edge.weight
        prev[edge.to] = u
      }
    }
  }

  const path = []
  let curr = F
  while (curr !== null) {
    path.unshift(curr)
    curr = prev[curr]
  }

  // Если путь прямой (без велодорожек)
  if (path.length <= 2) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const bikePoints = path
    .map(idx => nodes[idx])
    .filter(p => p.laneId !== 'start' && p.laneId !== 'finish')

  // Минимум 2 точки на велодорожке, чтобы не заезжать ради одного перекрёстка
  if (bikePoints.length < 2) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  // Расчет километража на велодорожках и длины подходов
  let bikeLaneDist = 0
  for (let i = 0; i < bikePoints.length - 1; i++) {
    bikeLaneDist += calculateDistance(bikePoints[i].coord, bikePoints[i + 1].coord)
  }

  const approachDist = calculateDistance(start, bikePoints[0].coord)
  const exitDist = calculateDistance(bikePoints[bikePoints.length - 1].coord, finish)
  const totalGraphDist = approachDist + bikeLaneDist + exitDist

  // Отсекаем случайные короткие касания (< 200 м) и чрезмерные крюки
  if (bikeLaneDist < 0.2) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const maxAllowedDist = corridorIntersects
    ? gridRefDist * 1.25 + 0.25
    : gridRefDist * 1.18 + 0.15

  if (totalGraphDist > maxAllowedDist) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  if (!corridorIntersects && bikeLaneDist < (approachDist + exitDist) * 0.45) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const usedLanes = [...new Set(bikePoints.map(p => p.laneName))]

  // Выбор ключевых контрольных точек для OSRM
  const rawWaypoints = []
  rawWaypoints.push(bikePoints[0].coord)

  let lastLane = bikePoints[0].laneId
  for (let i = 1; i < bikePoints.length - 1; i++) {
    if (bikePoints[i].laneId !== lastLane) {
      rawWaypoints.push(bikePoints[i].coord)
      lastLane = bikePoints[i].laneId
    } else if (i % 3 === 0) {
      rawWaypoints.push(bikePoints[i].coord)
    }
  }

  if (bikePoints.length > 1) {
    rawWaypoints.push(bikePoints[bikePoints.length - 1].coord)
  }

  // Удаление дубликатов и слишком близких точек (< 50м)
  const waypoints = []
  for (const pt of rawWaypoints) {
    if (waypoints.length === 0) {
      waypoints.push(pt)
    } else {
      const last = waypoints[waypoints.length - 1]
      if (calculateDistance(last, pt) > 0.05) {
        waypoints.push(pt)
      }
    }
  }

  return {
    waypoints,
    bikePoints,
    usedLanes,
    bikeLaneDist: Number(bikeLaneDist.toFixed(2))
  }
}

// Построение детальных пошаговых инструкций по велодорожкам
export function buildBikeRouteSteps(start, finish, bikePoints) {
  if (!bikePoints || bikePoints.length === 0) return []
  const steps = []
  const entry = bikePoints[0]
  const exit = bikePoints[bikePoints.length - 1]

  const distToEntry = calculateDistance(start, entry.coord) * 1000
  if (distToEntry > 40) {
    steps.push({
      instruction: `Старт: движение по тротуару к велодорожке ${entry.laneName}`,
      name: entry.laneName,
      distance: distToEntry,
      maneuver: { type: 'depart', modifier: 'straight', location: [start[1], start[0]] },
      isBike: false
    })
  }

  steps.push({
    instruction: `Выезд на велодорожку ${entry.laneName}`,
    name: entry.laneName,
    distance: 25,
    maneuver: { type: 'turn', modifier: 'slight right', location: [entry.coord[1], entry.coord[0]] },
    isBike: true
  })

  let curLane = entry.laneId
  let curLaneName = entry.laneName
  let curStartCoord = entry.coord
  let curDist = 0

  for (let i = 0; i < bikePoints.length - 1; i++) {
    const d = calculateDistance(bikePoints[i].coord, bikePoints[i + 1].coord) * 1000
    if (bikePoints[i + 1].laneId !== curLane) {
      if (curDist > 0) {
        steps.push({
          instruction: `Движение прямо по велодорожке ${curLaneName}`,
          name: curLaneName,
          distance: curDist,
          maneuver: { type: 'continue', modifier: 'straight', location: [curStartCoord[1], curStartCoord[0]] },
          isBike: true
        })
      }
      const turnCoord = bikePoints[i + 1].coord
      steps.push({
        instruction: `Поворот на велодорожку ${bikePoints[i + 1].laneName}`,
        name: bikePoints[i + 1].laneName,
        distance: d,
        maneuver: { type: 'turn', modifier: 'right', location: [turnCoord[1], turnCoord[0]] },
        isBike: true
      })
      curLane = bikePoints[i + 1].laneId
      curLaneName = bikePoints[i + 1].laneName
      curStartCoord = turnCoord
      curDist = 0
    } else {
      curDist += d
    }
  }

  if (curDist > 0) {
    steps.push({
      instruction: `Движение прямо по велодорожке ${curLaneName}`,
      name: curLaneName,
      distance: curDist,
      maneuver: { type: 'continue', modifier: 'straight', location: [curStartCoord[1], curStartCoord[0]] },
      isBike: true
    })
  }

  const distFromExit = calculateDistance(exit.coord, finish) * 1000
  if (distFromExit > 40) {
    steps.push({
      instruction: 'Съезд с велодорожки на безопасный тротуар',
      name: 'тротуар',
      distance: distFromExit,
      maneuver: { type: 'turn', modifier: 'slight right', location: [exit.coord[1], exit.coord[0]] },
      isBike: false
    })
  }

  steps.push({
    instruction: 'Прибытие в пункт назначения',
    name: 'финиш',
    distance: 0,
    maneuver: { type: 'arrive', modifier: '', location: [finish[1], finish[0]] },
    isBike: false
  })

  return steps
}


export function getStreetForCoord(coord) {
  if (!coord) return 'тротуар'
  let closestName = 'городской тротуар'
  let minDist = Infinity
  for (const lane of BIKE_LANES) {
    for (const pt of lane.coordinates) {
      const d = calculateDistance(coord, pt)
      if (d < minDist) {
        minDist = d
        closestName = lane.name
      }
    }
  }
  return minDist <= 0.35 ? closestName : 'тротуар'
}
