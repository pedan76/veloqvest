import { useState } from 'react'
import L from 'leaflet'
import { Marker, Tooltip } from 'react-leaflet'
import { Activity, TrendingUp, TrendingDown } from 'lucide-react'

export const elevHoverIcon = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin elev-pulse">⛰️</div>',
  iconSize: [32, 32],
  iconAnchor: [16, 16]
})

export function ElevationProfileChart({
  elevation,
  hoveredPoint,
  onHoverPoint
}) {
  if (!elevation || !elevation.profile || elevation.profile.length < 2) return null

  const profile = elevation.profile
  const width = 500
  const height = 110
  const padding = { top: 12, bottom: 22, left: 38, right: 14 }
  const plotW = width - padding.left - padding.right
  const plotH = height - padding.top - padding.bottom

  const maxDist = profile[profile.length - 1].dist || 1
  const minE = Math.floor(elevation.minElev / 10) * 10
  const maxE = Math.ceil(elevation.maxElev / 10) * 10
  const spanE = Math.max(20, maxE - minE)

  const points = profile.map(p => {
    const x = padding.left + (p.dist / maxDist) * plotW
    const y = padding.top + plotH - ((p.elev - minE) / spanE) * plotH
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })

  const lineD = `M ${points.join(' L ')}`
  const areaD = `${lineD} L ${padding.left + plotW},${height - padding.bottom} L ${padding.left},${height - padding.bottom} Z`

  function handleMouseMove(e) {
    const rect = e.currentTarget.getBoundingClientRect()
    const mouseX = e.clientX - rect.left
    const svgX = (mouseX / rect.width) * width
    if (svgX < padding.left || svgX > padding.left + plotW) return

    const pct = (svgX - padding.left) / plotW
    const targetDist = pct * maxDist

    let closest = profile[0]
    let minDiff = Infinity
    for (const pt of profile) {
      const diff = Math.abs(pt.dist - targetDist)
      if (diff < minDiff) {
        minDiff = diff
        closest = pt
      }
    }
    onHoverPoint(closest)
  }

  let hoverSvgX = null
  let hoverSvgY = null
  if (hoveredPoint) {
    hoverSvgX = padding.left + (hoveredPoint.dist / maxDist) * plotW
    hoverSvgY = padding.top + plotH - ((hoveredPoint.elev - minE) / spanE) * plotH
  }

  return (
    <div className="elevation-chart-container">
      <div className="elevation-chart-header">
        <div className="elev-chart-title">
          <Activity size={14} />
          <strong>Профиль высот маршрута</strong>
        </div>
        <div className="elev-chart-badges">
          <span className="gain-tag"><TrendingUp size={12} /> +{elevation.ascent} м</span>
          <span className="loss-tag"><TrendingDown size={12} /> -{elevation.descent} м</span>
        </div>
      </div>

      <div className="elevation-svg-wrapper">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="elevation-svg"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => onHoverPoint(null)}
        >
          <defs>
            <linearGradient id="elevAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#10b981" stopOpacity="0.4" />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0.04" />
            </linearGradient>
          </defs>

          {/* Линии сетки */}
          <line
            x1={padding.left}
            y1={padding.top}
            x2={padding.left + plotW}
            y2={padding.top}
            stroke="#e2e8f0"
            strokeDasharray="3 3"
          />
          <line
            x1={padding.left}
            y1={height - padding.bottom}
            x2={padding.left + plotW}
            y2={height - padding.bottom}
            stroke="#cbd5e1"
          />

          {/* Подписи высоты по Y */}
          <text x={padding.left - 6} y={padding.top + 4} textAnchor="end" fontSize="9" fill="#94a3b8" fontWeight="700">
            {maxE}м
          </text>
          <text x={padding.left - 6} y={height - padding.bottom} textAnchor="end" fontSize="9" fill="#94a3b8" fontWeight="700">
            {minE}м
          </text>

          {/* Заливка области */}
          <path d={areaD} fill="url(#elevAreaGrad)" />

          {/* Линия рельефа */}
          <path
            d={lineD}
            fill="none"
            stroke="#059669"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Подписи дистанции по X */}
          <text x={padding.left} y={height - 6} fontSize="9" fill="#94a3b8" fontWeight="600">
            0 км
          </text>
          <text x={padding.left + plotW / 2} y={height - 6} textAnchor="middle" fontSize="9" fill="#94a3b8" fontWeight="600">
            {(maxDist / 2).toFixed(1)} км
          </text>
          <text x={padding.left + plotW} y={height - 6} textAnchor="end" fontSize="9" fill="#94a3b8" fontWeight="600">
            {maxDist.toFixed(1)} км
          </text>

          {/* Курсор при наведении */}
          {hoverSvgX !== null && (
            <>
              <line
                x1={hoverSvgX}
                y1={padding.top}
                x2={hoverSvgX}
                y2={height - padding.bottom}
                stroke="#0f172a"
                strokeWidth="1.5"
                strokeDasharray="2 2"
              />
              <circle
                cx={hoverSvgX}
                cy={hoverSvgY}
                r="4.5"
                fill="#ffc72c"
                stroke="#18181b"
                strokeWidth="2"
              />
            </>
          )}
        </svg>

        {/* Интерактивная подсказка */}
        {hoveredPoint && (
          <div className="elevation-tooltip-floating">
            <span className="tooltip-elev">⛰️ <strong>{hoveredPoint.elev} м</strong></span>
            <span className="tooltip-dist">📏 {hoveredPoint.dist} км · {hoveredPoint.street}</span>
            {hoveredPoint.grade !== 0 && (
              <span className={`tooltip-grade ${hoveredPoint.grade > 0 ? 'climb' : 'descent'}`}>
                {hoveredPoint.grade > 0 ? `🔺 +${hoveredPoint.grade}% подъём` : `🔻 ${hoveredPoint.grade}% спуск`}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

