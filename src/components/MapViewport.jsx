import { useEffect, useRef, useState } from 'react'
import { useMap, useMapEvents } from 'react-leaflet'
import L from 'leaflet'

export const markerIcons = {
  park: '🌳',
  place: '📍',
  bike: '🚲',
  danger: '⚠️',
  flag: '🇰🇬'
}

export function makeIcon(type, customIcon) {
  return L.divIcon({
    className: 'custom-marker',
    html: `<div class="map-pin ${type}">${customIcon || markerIcons[type] || type}</div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18]
  })
}

export const startIcon = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin start">A</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

export const midIcon = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin mid">Б</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

export const finishIconB = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin finish">Б</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

export const finishIconC = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin finish">В</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

export const finishIcon = finishIconB

export const myLocationIcon = L.divIcon({
  className: 'custom-marker',
  html: `
    <div class="my-location">
      <div class="my-location-dot"></div>
    </div>
  `,
  iconSize: [28, 28],
  iconAnchor: [14, 14]
})

export function MapClick({ onPick }) {
  const map = useMap()
  useMapEvents({
    click(event) {
      const container = map.getContainer()
      const deg = Number(container?.parentElement?.dataset?.rotationDeg || 0)
      if (Math.abs(deg % 360) >= 0.01 && event.originalEvent && container) {
        const rect = container.getBoundingClientRect()
        const cx = (rect.left + rect.right) / 2
        const cy = (rect.top + rect.bottom) / 2
        const dx = event.originalEvent.clientX - cx
        const dy = event.originalEvent.clientY - cy
        const rad = (-deg * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
        const pt = new L.Point(
          container.clientWidth / 2 + (dx * cos - dy * sin),
          container.clientHeight / 2 + (dx * sin + dy * cos)
        )
        const latlng = map.containerPointToLatLng(pt)
        onPick([latlng.lat, latlng.lng])
        return
      }
      onPick([event.latlng.lat, event.latlng.lng])
    }
  })

  return null
}


export function fitMapToRouteBounds(map, coordinates, fitPad = 50, animate = true) {
  if (!map || !map._loaded || !map._mapPane || !Array.isArray(coordinates) || coordinates.length < 2) return
  try {
    map.invalidateSize({ animate: false, pan: false })
    const mapSize = map.getSize()
    const minDim = Math.min(mapSize.x || 320, mapSize.y || 320)
    const safePad = Math.max(24, Math.min(fitPad, Math.floor(minDim * 0.25)))
    const bounds = L.latLngBounds(coordinates)
    if (!bounds.isValid()) return
    const rawZoom = map.getBoundsZoom(bounds, false, L.point(safePad * 2, safePad * 2))
    const safeZoom = Number.isFinite(rawZoom) ? Math.max(11, Math.min(16, rawZoom)) : 14
    map.setView(bounds.getCenter(), safeZoom, { animate })
  } catch { }
}

function safelyQuiesceMapOnUnmount(map) {
  if (!map) return
  try {
    map.stop()
    map._zoomAnimated = false
    map._animatingZoom = false
  } catch { }
}

export function MapRotationController({ stageSize }) {
  const map = useMap()

  useEffect(() => {
    try {
      map.invalidateSize({ animate: false, pan: false })
    } catch { }
    const timer = setTimeout(() => {
      try {
        map.invalidateSize({ animate: false, pan: false })
      } catch { }
    }, 60)
    return () => clearTimeout(timer)
  }, [stageSize, map])

  useEffect(() => {
    const container = map.getContainer()
    const draggable = map.dragging && map.dragging._draggable
    if (!draggable) return

    const onPreDrag = () => {
      const deg = Number(container?.parentElement?.dataset?.rotationDeg || 0)
      if (Math.abs(deg % 360) < 0.01) return
      const scaleX = draggable._parentScale?.x || 1
      const scaleY = draggable._parentScale?.y || 1
      const screenDx = (draggable._newPos.x - draggable._startPos.x) * scaleX
      const screenDy = (draggable._newPos.y - draggable._startPos.y) * scaleY
      const rad = (-deg * Math.PI) / 180
      const cos = Math.cos(rad)
      const sin = Math.sin(rad)
      draggable._newPos.x = draggable._startPos.x + (screenDx * cos - screenDy * sin)
      draggable._newPos.y = draggable._startPos.y + (screenDx * sin + screenDy * cos)
    }

    draggable.on('predrag', onPreDrag)
    return () => {
      draggable.off('predrag', onPreDrag)
    }
  }, [map])

  return null
}

export function RotatedMapViewport({ bearingDeg, className = '', children }) {
  const viewportRef = useRef(null)
  const stageRef = useRef(null)
  const continuousAngleRef = useRef(0)
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const updateSize = () => {
      setBoxSize(prev =>
        prev.width === el.clientWidth && prev.height === el.clientHeight
          ? prev
          : { width: el.clientWidth, height: el.clientHeight }
      )
    }
    updateSize()
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(updateSize)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', updateSize)
    return () => window.removeEventListener('resize', updateSize)
  }, [])

  const isRotated = bearingDeg !== null && bearingDeg !== undefined
  const stageSize = isRotated && boxSize.width > 0 && boxSize.height > 0
    ? Math.ceil(Math.hypot(boxSize.width, boxSize.height)) + 24
    : 0
  const fitPad = stageSize > 0
    ? Math.max(44, Math.round((stageSize - Math.min(boxSize.width, boxSize.height)) / 2) + 32)
    : 50

  useEffect(() => {
    const targetCss = isRotated ? -bearingDeg : 0
    const rawDiff = targetCss - continuousAngleRef.current
    const delta = ((((rawDiff % 360) + 360) % 360) + 180) % 360 - 180
    const nextAngle = continuousAngleRef.current + delta
    continuousAngleRef.current = nextAngle

    const stageEl = stageRef.current
    if (stageEl) {
      stageEl.dataset.rotationDeg = nextAngle.toFixed(1)
      stageEl.style.transform = `translate(-50%, -50%) rotate(${nextAngle.toFixed(1)}deg)`
      stageEl.style.setProperty('--map-counter-rotation', `${(-nextAngle).toFixed(1)}deg`)
    }
  }, [bearingDeg, isRotated])

  const stageStyle = stageSize > 0
    ? { width: `${stageSize}px`, height: `${stageSize}px` }
    : { width: '100%', height: '100%' }

  return (
    <div ref={viewportRef} className={`map-rotator-viewport ${className}`}>
      <div ref={stageRef} className="map-rotator-stage" style={stageStyle}>
        {typeof children === 'function'
          ? children({ stageSize, fitPad })
          : children}
      </div>
    </div>
  )
}

export function MapCenter({ position, trigger, followActive = false, hasRoute = false }) {
  const map = useMap()
  const prevTriggerRef = useRef(trigger)
  const prevFollowRef = useRef(followActive)
  const didInitialCenterRef = useRef(false)
  const userDraggedRef = useRef(false)

  useEffect(() => {
    const onDragStart = () => {
      userDraggedRef.current = true
    }
    map.on('dragstart', onDragStart)
    return () => {
      map.off('dragstart', onDragStart)
      safelyQuiesceMapOnUnmount(map)
    }
  }, [map])

  useEffect(() => {
    if (!map || !map._loaded || !map._mapPane) return
    const followJustStarted = followActive && !prevFollowRef.current
    prevFollowRef.current = followActive

    if (!position) return

    const triggerChanged = trigger !== prevTriggerRef.current
    prevTriggerRef.current = trigger

    if (triggerChanged && trigger > 0) {
      userDraggedRef.current = false
      didInitialCenterRef.current = true
      map.stop()
      map.flyTo(position, Math.max(map.getZoom(), 18), { duration: 0.65, easeLinearity: 0.35 })
      return
    }

    if (followJustStarted) {
      userDraggedRef.current = false
      didInitialCenterRef.current = true
      map.stop()
      map.flyTo(position, Math.max(map.getZoom(), 17), { duration: 0.65, easeLinearity: 0.35 })
      return
    }

    if (!didInitialCenterRef.current) {
      didInitialCenterRef.current = true
      if (!hasRoute || followActive) {
        map.setView(position, Math.max(map.getZoom(), followActive ? 17 : 16), { animate: false })
      }
      return
    }

    if (followActive && !userDraggedRef.current) {
      const targetZoom = map.getZoom() < 16 ? 17 : map.getZoom()
      if (targetZoom !== map.getZoom()) {
        map.setView(position, targetZoom, { animate: true })
      } else {
        map.panTo(position, { animate: true, duration: 0.4 })
      }
    }
  }, [position, trigger, followActive, hasRoute, map])

  return null
}

export function MapRouteFit({ coordinates, suppressUntilRef, fitPad = 50, disabled = false }) {
  const map = useMap()
  const prevKeyRef = useRef('')
  const fitPadRef = useRef(fitPad)

  useEffect(() => {
    fitPadRef.current = fitPad
  }, [fitPad])

  useEffect(() => {
    if (disabled) return
    if (coordinates && coordinates.length > 1) {
      const first = coordinates[0]
      const last = coordinates[coordinates.length - 1]
      const routeKey = `${coordinates.length}:${first?.[0]},${first?.[1]}:${last?.[0]},${last?.[1]}`
      if (routeKey === prevKeyRef.current) return
      prevKeyRef.current = routeKey
      if (suppressUntilRef?.current && Date.now() < suppressUntilRef.current) {
        return
      }
      fitMapToRouteBounds(map, coordinates, fitPadRef.current, true)
    } else {
      prevKeyRef.current = ''
    }
  }, [coordinates, map, suppressUntilRef, disabled])

  return null
}

export function MapController({ mapRef, expanded }) {
  const map = useMap()

  useEffect(() => {
    mapRef.current = map
    return () => {
      safelyQuiesceMapOnUnmount(map)
      if (mapRef.current === map) {
        mapRef.current = null
      }
    }
  }, [map, mapRef])

  useEffect(() => {
    let visTimer = null
    const syncSize = () => {
      try {
        if (map && map._loaded && map._mapPane) {
          map.invalidateSize({ animate: false })
        }
      } catch {}
    }

    const timer = setTimeout(syncSize, 80)
    const onResize = () => syncSize()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        clearTimeout(visTimer)
        visTimer = setTimeout(syncSize, 120)
      }
    }

    window.addEventListener('resize', onResize, { passive: true })
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      clearTimeout(timer)
      clearTimeout(visTimer)
      window.removeEventListener('resize', onResize)
      document.removeEventListener('visibilitychange', onVisibility)
      safelyQuiesceMapOnUnmount(map)
    }
  }, [expanded, map])

  return null
}

