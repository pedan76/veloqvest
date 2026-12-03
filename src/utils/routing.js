import { fetchBestBikeRoute, isValidCoordPair, normalizeRouteMode } from '../routeProviders.js'
import { calculateDistance } from './geo.js'
import { findBikeLaneWaypoints, buildBikeRouteSteps } from './bikeNetwork.js'

const MAX_DIRECT_SNAP_KM = 0.025 // Strict 25 m snap threshold (never draws straight lines across blocks)

async function fetchJsonWithAbort(url, timeoutMs = 6000, externalSignal = null) {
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
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) return null
    return await res.json()
  } catch (err) {
    if (err?.name === 'AbortError' && externalSignal?.aborted) {
      throw err
    }
    return null
  } finally {
    clearTimeout(timer)
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort)
    }
  }
}

export async function fetchBikeOsrmRoute(
  pFrom,
  pTo,
  withSteps = false,
  signal = null,
  mode = 'comfortable'
) {
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  if (!isValidCoordPair(pFrom) || !isValidCoordPair(pTo)) {
    throw new Error('Некорректные координаты маршрута')
  }

  const cleanMode = normalizeRouteMode(mode)
  const proxyUrl = `/api/route?from=${pFrom[0]},${pFrom[1]}&to=${pTo[0]},${pTo[1]}&steps=${withSteps ? '1' : '0'}&mode=${cleanMode}`
  const proxyData = await fetchJsonWithAbort(proxyUrl, 6000, signal)

  const proxyCoords = proxyData?.coordinates || proxyData?.coords
  if (proxyData?.ok && Array.isArray(proxyCoords) && proxyCoords.length >= 2) {
    return {
      coords: proxyCoords,
      steps: proxyData.steps || [],
      summary: proxyData.summary || '',
      provider: proxyData.provider || 'proxy',
      mode: proxyData.mode || cleanMode
    }
  }

  const direct = await fetchBestBikeRoute(pFrom, pTo, withSteps, 7000, signal, cleanMode)
  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError')
  }
  if (!direct || !Array.isArray(direct.coordinates) || direct.coordinates.length < 2) {
    return null
  }
  return {
    coords: direct.coordinates,
    steps: direct.steps || [],
    summary: direct.summary || '',
    provider: direct.provider || 'bike-router',
    mode: direct.mode || cleanMode
  }
}

/**
 * Calculates a single bicycle route leg combining Bishkek's official BIKE_LANES
 * (pixel-perfect overlay) with bicycle-only approach & exit street connectors.
 * Eliminates straight-line cuts > 25m across buildings on connector failure.
 */
export async function calculateBikeRouteLeg(pFrom, pTo, { signal = null, mode = 'comfortable' } = {}) {
  if (!isValidCoordPair(pFrom) || !isValidCoordPair(pTo)) {
    throw new Error('Некорректные координаты точек маршрута')
  }
  const cleanMode = normalizeRouteMode(mode)
  const totalDirectKm = calculateDistance(pFrom, pTo)
  if (totalDirectKm < 0.015) {
    throw new Error('Точки старта и финиша совпадают')
  }

  const bikeResult = findBikeLaneWaypoints(pFrom, pTo)

  if (bikeResult.bikePoints && bikeResult.bikePoints.length > 0) {
    const entryPoint = bikeResult.bikePoints[0].coord
    const exitPoint = bikeResult.bikePoints[bikeResult.bikePoints.length - 1].coord

    const distToEntry = calculateDistance(pFrom, entryPoint)
    const distFromExit = calculateDistance(exitPoint, pTo)

    const [appRoute, exitRoute] = await Promise.all([
      distToEntry > MAX_DIRECT_SNAP_KM
        ? fetchBikeOsrmRoute(pFrom, entryPoint, false, signal, cleanMode)
        : Promise.resolve(null),
      distFromExit > MAX_DIRECT_SNAP_KM
        ? fetchBikeOsrmRoute(exitPoint, pTo, false, signal, cleanMode)
        : Promise.resolve(null)
    ])

    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }

    // Reject ANY straight-line gap > 25 m; fall back cleanly to full end-to-end bicycle route
    const approachFailed = distToEntry > MAX_DIRECT_SNAP_KM && (!appRoute || !Array.isArray(appRoute.coords) || appRoute.coords.length < 2)
    const exitFailed = distFromExit > MAX_DIRECT_SNAP_KM && (!exitRoute || !Array.isArray(exitRoute.coords) || exitRoute.coords.length < 2)

    if (!approachFailed && !exitFailed) {
      const approachCoords = distToEntry > MAX_DIRECT_SNAP_KM ? appRoute.coords : [pFrom]
      const exitCoords = distFromExit > MAX_DIRECT_SNAP_KM ? exitRoute.coords : [pTo]

      let trimmedApproach = approachCoords
      let startBikeIdx = 0
      if (trimmedApproach.length > 1 && bikeResult.bikePoints.length > 2) {
        for (let aIdx = 1; aIdx < trimmedApproach.length; aIdx++) {
          let hitIdx = -1
          let hitDist = MAX_DIRECT_SNAP_KM
          for (let bIdx = 0; bIdx < bikeResult.bikePoints.length - 1; bIdx++) {
            const d = calculateDistance(trimmedApproach[aIdx], bikeResult.bikePoints[bIdx].coord)
            if (d < hitDist) {
              hitDist = d
              hitIdx = bIdx
            }
          }
          if (hitIdx > 0) {
            trimmedApproach = trimmedApproach.slice(0, aIdx + 1)
            startBikeIdx = hitIdx
            break
          }
        }
      }

      let trimmedExit = exitCoords
      let endBikeIdx = bikeResult.bikePoints.length - 1
      if (trimmedExit.length > 1 && endBikeIdx - startBikeIdx > 1) {
        for (let eIdx = trimmedExit.length - 2; eIdx >= 0; eIdx--) {
          let hitIdx = -1
          let hitDist = MAX_DIRECT_SNAP_KM
          for (let bIdx = startBikeIdx + 1; bIdx <= endBikeIdx; bIdx++) {
            const d = calculateDistance(trimmedExit[eIdx], bikeResult.bikePoints[bIdx].coord)
            if (d < hitDist) {
              hitDist = d
              hitIdx = bIdx
            }
          }
          if (hitIdx !== -1 && hitIdx < endBikeIdx) {
            trimmedExit = trimmedExit.slice(eIdx)
            endBikeIdx = hitIdx
            break
          }
        }
      }

      const activeBikePoints = bikeResult.bikePoints.slice(startBikeIdx, endBikeIdx + 1)
      const exactBikeCoords = activeBikePoints.map((p) => p.coord)
      const merged = [...trimmedApproach, ...exactBikeCoords, ...trimmedExit]
      const cleanCoords = []
      for (const pt of merged) {
        if (!isValidCoordPair(pt)) continue
        if (cleanCoords.length === 0) {
          cleanCoords.push(pt)
        } else {
          const last = cleanCoords[cleanCoords.length - 1]
          if (calculateDistance(last, pt) > 0.003) {
            cleanCoords.push(pt)
          }
        }
      }

      if (cleanCoords.length >= 2) {
        let actualBikeLaneDist = 0
        for (let i = 0; i < activeBikePoints.length - 1; i++) {
          actualBikeLaneDist += calculateDistance(activeBikePoints[i].coord, activeBikePoints[i + 1].coord)
        }
        const activeUsedLanes = [...new Set(activeBikePoints.map((p) => p.laneName))]
        const steps = buildBikeRouteSteps(pFrom, pTo, activeBikePoints)
        const providersUsed = [
          'bike-lanes',
          appRoute?.provider,
          exitRoute?.provider
        ].filter(Boolean)

        if (steps.length > 0 && distToEntry > MAX_DIRECT_SNAP_KM) {
          steps[0] = {
            ...steps[0],
            instruction: `Велоподход (${Math.round(distToEntry * 1000)} м — при необходимости пройдите пешком по тротуару) к: ${activeBikePoints[0]?.laneName || 'велодорожке'}`,
            isUnverifiedConnector: true
          }
        }
        if (steps.length > 1 && distFromExit > MAX_DIRECT_SNAP_KM) {
          const lastIdx = steps.length - 1
          steps[lastIdx] = {
            ...steps[lastIdx],
            instruction: `Съезд с велодорожки к финишу (${Math.round(distFromExit * 1000)} м — ведите/пройдите аккуратно по тротуару)`,
            isUnverifiedConnector: true
          }
        }

        return {
          coords: cleanCoords,
          steps,
          usedLanes: activeUsedLanes,
          bikeLaneDist: Number(actualBikeLaneDist.toFixed(2)),
          summary: activeUsedLanes.join(' → '),
          provider: providersUsed.join(' + ')
        }
      }
    }
  }

  const directRoute = await fetchBikeOsrmRoute(pFrom, pTo, true, signal, cleanMode)
  if (!directRoute || !Array.isArray(directRoute.coords) || directRoute.coords.length < 2) {
    throw new Error('Велосипедный маршрут не найден')
  }

  return {
    coords: directRoute.coords,
    steps: directRoute.steps,
    usedLanes: [],
    bikeLaneDist: 0,
    summary: directRoute.summary || 'Веломаршрут по улицам Бишкека',
    provider: directRoute.provider
  }
}
