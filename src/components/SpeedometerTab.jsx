import {
  Gauge,
  Play,
  Square,
  RotateCcw,
  Navigation,
  Activity,
  Award,
  Timer,
  AlertTriangle,
  Wifi
} from 'lucide-react'
import { formatRideTime } from '../utils/geo.js'

export default function SpeedometerTab({
  speed,
  maxSpeed,
  tracking,
  rideSeconds,
  rideDistanceKm,
  gpsStatus = 'idle',
  gpsAccuracyM = null,
  locationError,
  stopConfirming,
  startTracking,
  handleStopClick,
  resetTrip,
  onOpenCockpit
}) {
  const avgSpeed = rideSeconds > 10 ? (rideDistanceKm / (rideSeconds / 3600)).toFixed(1) : '0.0'

  const gpsBadge =
    gpsStatus === 'good'
      ? { label: `GPS точный (${Math.round(gpsAccuracyM || 10)} м)`, cls: 'good' }
      : gpsStatus === 'weak'
        ? { label: `Слабый GPS (${Math.round(gpsAccuracyM || 60)} м)`, cls: 'weak' }
        : tracking
          ? { label: 'Поиск GPS-сигнала...', cls: 'searching' }
          : { label: 'GPS готов к поездке', cls: 'idle' }

  return (
    <div className="tab-page speedometer-page">
      <div className="vq-card speedo-hero-card">
        <div className="speedo-top-row">
          <div className="tab-title-group">
            <Gauge size={22} className="accent-icon" />
            <div>
              <h2>Велоспидометр</h2>
              <p className="muted-caption">Учёт скорости и дистанции только в реальном движении</p>
            </div>
          </div>
          <span className={`gps-status-pill ${gpsBadge.cls}`}>
            <Wifi size={14} />
            <span>{gpsBadge.label}</span>
          </span>
        </div>

        <div className="speedo-dial-wrap">
          <div className={`speedo-dial ${tracking ? 'active' : ''}`}>
            <span className="speedo-value">{speed.toFixed(1)}</span>
            <span className="speedo-unit">км/ч</span>
          </div>
        </div>

        <div className="speedo-metrics-grid">
          <div className="speedo-metric-box">
            <Navigation size={17} />
            <div>
              <span className="metric-label">Дистанция</span>
              <strong className="metric-val">{rideDistanceKm.toFixed(2)} км</strong>
            </div>
          </div>
          <div className="speedo-metric-box">
            <Timer size={17} />
            <div>
              <span className="metric-label">Время в пути</span>
              <strong className="metric-val">{formatRideTime(rideSeconds)}</strong>
            </div>
          </div>
          <div className="speedo-metric-box">
            <Activity size={17} />
            <div>
              <span className="metric-label">Средняя</span>
              <strong className="metric-val">{avgSpeed} км/ч</strong>
            </div>
          </div>
          <div className="speedo-metric-box">
            <Award size={17} />
            <div>
              <span className="metric-label">Максимум</span>
              <strong className="metric-val">{maxSpeed.toFixed(1)} км/ч</strong>
            </div>
          </div>
        </div>

        {locationError && (
          <div className="vq-alert error">
            <AlertTriangle size={16} />
            <span>{locationError}</span>
          </div>
        )}

        <div className="speedo-controls-row">
          {!tracking ? (
            <button type="button" className="vq-btn-primary speedo-main-btn" onClick={() => startTracking(false)}>
              <Play size={18} />
              <span>Начать заезд</span>
            </button>
          ) : (
            <button
              type="button"
              className={`vq-btn-danger speedo-main-btn ${stopConfirming ? 'confirming' : ''}`}
              onClick={handleStopClick}
            >
              <Square size={18} />
              <span>{stopConfirming ? 'Нажмите ещё раз для завершения' : 'Завершить и сохранить'}</span>
            </button>
          )}

          <button type="button" className="vq-btn-secondary" onClick={onOpenCockpit}>
            <Navigation size={16} />
            <span>Экран навигатора</span>
          </button>

          {!tracking && (rideSeconds > 0 || rideDistanceKm > 0) && (
            <button type="button" className="vq-btn-ghost" onClick={resetTrip}>
              <RotateCcw size={16} />
              <span>Сбросить</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
