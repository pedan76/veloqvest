import { Route, MapPin, Clock, Trash2, Navigation, ArrowUpRight, Bookmark } from 'lucide-react'

export default function RoutesTab({
  savedRoutes = [],
  onOpenRoute,
  onDeleteRoute,
  onSwitchToMap,
  popularRoutes = [],
  onSelectPopularRoute
}) {
  return (
    <div className="tab-page routes-page">
      <div className="vq-card">
        <div className="tab-card-header">
          <div className="tab-title-group">
            <Bookmark size={21} className="accent-icon" />
            <div>
              <h2>Мои маршруты и заезды</h2>
              <p className="muted-caption">
                {savedRoutes.length > 0
                  ? `Сохранено в профиле: ${savedRoutes.length}`
                  : 'Пока нет сохранённых маршрутов'}
              </p>
            </div>
          </div>
          <button type="button" className="vq-btn-primary" onClick={onSwitchToMap}>
            <MapPin size={16} />
            <span>Построить новый</span>
          </button>
        </div>

        {savedRoutes.length === 0 ? (
          <div className="empty-state-box">
            <Route size={34} />
            <h3>Список маршрутов пуст</h3>
            <p>Постройте безопасный путь на карте или запишите велопрогулку через спидометр — она появится здесь автоматически.</p>
            <button type="button" className="vq-btn-secondary" onClick={onSwitchToMap}>
              Открыть карту Бишкека
            </button>
          </div>
        ) : (
          <div className="saved-routes-grid">
            {savedRoutes.map((route) => {
              const isTrack = String(route.summary || '').startsWith('Заезд (')
              return (
                <article key={route.id} className="saved-route-card">
                  <div className="saved-route-top">
                    <span className={`route-type-badge ${isTrack ? 'ride' : 'plan'}`}>
                      {isTrack ? 'Записанный заезд' : 'План маршрута'}
                    </span>
                    <span className="saved-route-date">
                      {route.createdAt ? new Date(route.createdAt).toLocaleDateString('ru-RU') : ''}
                    </span>
                  </div>

                  <h3 className="saved-route-title">
                    {route.summary && route.summary.length > 0
                      ? route.summary
                      : `${route.startPoint || 'Точка А'} → ${route.finishPoint || 'Точка Б'}`}
                  </h3>

                  <div className="saved-route-stats">
                    <span><Navigation size={14} /> {Number(route.distance || 0).toFixed(2)} км</span>
                    <span><Clock size={14} /> {route.time || 0} мин</span>
                    {route.bikeLaneDistance > 0 && (
                      <span className="lane-pill">Велодорожки: {Number(route.bikeLaneDistance).toFixed(1)} км</span>
                    )}
                    {route.elevation?.ascent > 0 && (
                      <span className="elev-pill">+{route.elevation.ascent} м</span>
                    )}
                  </div>

                  <div className="saved-route-actions">
                    <button
                      type="button"
                      className="vq-btn-primary"
                      onClick={() => onOpenRoute(route)}
                    >
                      <ArrowUpRight size={15} />
                      <span>Открыть на карте</span>
                    </button>
                    <button
                      type="button"
                      className="vq-btn-ghost danger-text"
                      onClick={() => onDeleteRoute(route.id)}
                      aria-label="Удалить маршрут"
                      title="Удалить маршрут"
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </div>

      {popularRoutes.length > 0 && (
        <div className="vq-card">
          <div className="tab-card-header">
            <div className="tab-title-group">
              <Navigation size={20} className="accent-icon" />
              <div>
                <h3>Популярные направления Бишкека</h3>
                <p className="muted-caption">Нажмите «Поехать», чтобы проложить путь от вашей точки</p>
              </div>
            </div>
          </div>
          <div className="popular-grid compact">
            {popularRoutes.map((item) => (
              <div key={item.id} className="popular-mini-card">
                <div>
                  <strong>{item.title || item.name}</strong>
                  <p className="muted-caption">{item.badge || item.desc} · {item.elevationGain || item.elevGain}</p>
                </div>
                <button
                  type="button"
                  className="vq-btn-secondary"
                  onClick={() => onSelectPopularRoute(item.coords || item.finish, item.title || item.name)}
                >
                  Поехать
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
