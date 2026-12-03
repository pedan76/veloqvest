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
  Wifi,
  WifiOff,
  PauseCircle
} from 'lucide-react'
import { formatRideTime } from '../utils/geo.js'

export default function SpeedometerTab({
  speed,
  maxSpeed,
  tracking,
  rideSeconds,
  movingSeconds = 0,
  pausedSeconds = 0,
  rideDistanceKm,
  gpsStatus = 'idle',
  gpsAccuracyM = null,
  isOnline = true,
  locationError,
  stopConfirming,
  startTracking,
  handleStopClick,
  resetTrip,
  onOpenCockpit
}) {
  const effectiveMoveSec = movingSeconds > 0 ? movingSeconds : (rideSeconds > 0 ? rideSeconds : 0)
  const avgSpeed = effectiveMoveSec > 5 && rideDistanceKm > 0
    ? (rideDistanceKm / (effectiveMoveSec / 3600)).toFixed(1)
    : '0.0'

  const gpsBadge =
    gpsStatus === 'good'
      ? { label: `GPS точный (${Math.round(gpsAccuracyM || 10)} м)`, cls: 'good' }
      : gpsStatus === 'weak'
        ? { label: `Слабый GPS (${Math.round(gpsAccuracyM || 60)} м)`, cls: 'weak' }
        : gpsStatus === 'none'
          ? { label: 'Сигнал GPS потерян', cls: 'weak' }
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
              <p className="muted-caption">Учёт расстояния и скорости только при реальном движении (без дрейфа на остановках)</p>
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
            <span className={`gps-status-pill ${isOnline ? 'good' : 'weak'}`}>
              {isOnline ? <Wifi size={14} /> : <WifiOff size={14} />}
              <span>{isOnline ? 'Сеть OK' : 'Офлайн (запись локально)'}</span>
            </span>
            <span className={`gps-status-pill ${gpsBadge.cls}`}>
              <Navigation size={14} />
              <span>{gpsBadge.label}</span>
            </span>
          </div>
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
              <span className="metric-label">В движении / всего</span>
              <strong className="metric-val">
                {formatRideTime(movingSeconds || rideSeconds)} / {formatRideTime(rideSeconds)}
              </strong>
            </div>
          </div>
          <div className="speedo-metric-box">
            <PauseCircle size={17} />
            <div>
              <span className="metric-label">Остановки</span>
              <strong className="metric-val">{formatRideTime(pausedSeconds)}</strong>
            </div>
          </div>
          <div className="speedo-metric-box">
            <Activity size={17} />
            <div>
              <span className="metric-label">Средняя (движ.)</span>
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

        <p className="muted-caption" style={{ marginBottom: 14 }}>
          Примечание: при сворачивании браузера или блокировке экрана мобильная ОС может приостанавливать фоновый GPS. Для непрерывной записи держите экран активным.
        </p>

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
