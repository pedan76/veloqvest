import { fetchBestBikeRoute, normalizeRouteMode } from '../routeProviders.js'
import { calculateDistance } from './geo.js'
import { findBikeLaneWaypoints, buildBikeRouteSteps } from './bikeNetwork.js'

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
  const cleanMode = normalizeRouteMode(mode)
  const proxyUrl = `/api/route?from=${pFrom[0]},${pFrom[1]}&to=${pTo[0]},${pTo[1]}&steps=${withSteps ? '1' : '0'}&mode=${cleanMode}`
  const proxyData = await fetchJsonWithAbort(proxyUrl, 5800, signal)

  const proxyCoords = proxyData?.coordinates || proxyData?.coords
  if (proxyData?.ok && Array.isArray(proxyCoords) && proxyCoords.length > 1) {
    return {
      coords: proxyCoords,
      steps: proxyData.steps || [],
      summary: proxyData.summary || '',
      provider: proxyData.provider || 'proxy',
      mode: proxyData.mode || cleanMode
    }
  }

  const direct = await fetchBestBikeRoute(pFrom, pTo, withSteps, 6800, signal, cleanMode)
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
    provider: direct.provider || 'osm-bike',
    mode: direct.mode || cleanMode
  }
}

/**
 * Calculates a single bicycle route leg combining Bishkek's official BIKE_LANES
 * (pixel-perfect overlay) with bicycle-only approach & exit street connectors.
 * Never returns an artificial straight line across city blocks on routing failure.
 */
export async function calculateBikeRouteLeg(pFrom, pTo, { signal = null, mode = 'comfortable' } = {}) {
  const cleanMode = normalizeRouteMode(mode)
  const bikeResult = findBikeLaneWaypoints(pFrom, pTo)

  if (bikeResult.bikePoints && bikeResult.bikePoints.length > 0) {
    const entryPoint = bikeResult.bikePoints[0].coord
    const exitPoint = bikeResult.bikePoints[bikeResult.bikePoints.length - 1].coord

    const distToEntry = calculateDistance(pFrom, entryPoint)
    const distFromExit = calculateDistance(exitPoint, pTo)

    const [appRoute, exitRoute] = await Promise.all([
      distToEntry > 0.04 ? fetchBikeOsrmRoute(pFrom, entryPoint, false, signal, cleanMode) : Promise.resolve(null),
      distFromExit > 0.04 ? fetchBikeOsrmRoute(exitPoint, pTo, false, signal, cleanMode) : Promise.resolve(null)
    ])

    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }

    // Reject straight-line gaps > 120m if connector routers failed; fallback cleanly to full bike route
    const approachFailed = distToEntry > 0.12 && !appRoute
    const exitFailed = distFromExit > 0.12 && !exitRoute

    if (!approachFailed && !exitFailed) {
      const approachCoords = distToEntry > 0.04
        ? (appRoute ? appRoute.coords : [pFrom, entryPoint])
        : [pFrom]
      const exitCoords = distFromExit > 0.04
        ? (exitRoute ? exitRoute.coords : [exitPoint, pTo])
        : [pTo]

      let trimmedApproach = approachCoords
      let startBikeIdx = 0
      if (trimmedApproach.length > 1 && bikeResult.bikePoints.length > 2) {
        for (let aIdx = 1; aIdx < trimmedApproach.length; aIdx++) {
          let hitIdx = -1
          let hitDist = 0.025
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
          let hitDist = 0.025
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
        if (cleanCoords.length === 0) {
          cleanCoords.push(pt)
        } else {
          const last = cleanCoords[cleanCoords.length - 1]
          if (calculateDistance(last, pt) > 0.003) {
            cleanCoords.push(pt)
          }
        }
      }

      let actualBikeLaneDist = 0
      for (let i = 0; i < activeBikePoints.length - 1; i++) {
        actualBikeLaneDist += calculateDistance(activeBikePoints[i].coord, activeBikePoints[i + 1].coord)
      }
      const activeUsedLanes = [...new Set(activeBikePoints.map((p) => p.laneName))]
      const steps = buildBikeRouteSteps(pFrom, pTo, activeBikePoints)

      return {
        coords: cleanCoords,
        steps,
        usedLanes: activeUsedLanes,
        bikeLaneDist: Number(actualBikeLaneDist.toFixed(2)),
        summary: activeUsedLanes.join(' → '),
        provider: 'bike-lanes'
      }
    }
  }

  const directRoute = await fetchBikeOsrmRoute(pFrom, pTo, true, signal, cleanMode)
  if (!directRoute || !Array.isArray(directRoute.coords) || directRoute.coords.length < 2) {
    throw new Error('Маршрут не найден')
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
