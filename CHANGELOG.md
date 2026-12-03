# VeloQuest 2.0 — Журнал изменений (CHANGELOG)

## [2.0.0] — 2026-12-03

### Безопасность
- Введена полноценная серверная аутентификация через таблицу `sessions` (SHA-256 хеши) и `HttpOnly; SameSite=Lax` HMAC-подписанную cookie `vq_session` (`backend.js`, `security.js`, `src/api.js`).
- Полностью устранены уязвимости IDOR во всех приватных эндпоинтах (`/api/auth/me`, `/api/auth/profile`, `/api/user/stats`, `/api/routes*`, `/api/auth/devices*`, `/api/friends*`, `/api/messages*`): идентификатор пользователя берётся исключительно из серверной сессии; удалена лазейка `userId=all`.
- Усилена защита 2FA и регистрации: коды генерируются через `crypto.randomInt`, подтверждение кода email обязательно при регистрации, доверенное устройство проверяется только через серверную подписанную `HttpOnly` cookie `vq_device` + запись в `trusted_devices` (`auth2fa.js`).
- Удалён захардкоженный личный email-адрес из `mailer.js`, добавлено HTML-экранирование шаблонов писем.
- Добавлены строгий CORS, проверка CSRF (`Origin`/`Referer`), `Content-Security-Policy`, `Cross-Origin-Opener-Policy`, `Permissions-Policy`, лимиты размера тела запроса и rate limiting для `/api/auth/*`, `/api/geocode`, `/api/route`, `/api/friends/*`, `/api/messages/*`.
- Скрыты внутренние пути БД и счётчики из `/api/status`.
- Настроены `.gitignore` (`*.sqlite*`, `.env*`, `.backups/`) и `.env.example`; `veloquest.sqlite` выведен из индекса отслеживания Git без удаления пользовательских данных.

### Архитектура и база данных
- Объединена вся логика БД и API из `server.js` и `vite.config.js` в общий модуль `backend.js`.
- Добавлена поддержка `DB_PATH` / Render Persistent Disk (`/var/data`), автоматических локальных бэкапов SQLite (`VACUUM INTO`, до 5 снимков) и пользовательского резервного копирования/восстановления маршрутов в JSON (`/api/account/export`, `/api/account/import`).
- Обновлён `render.yaml` (`healthCheckPath: /api/status` и инструкции по диску).
- Декомпозирован `src/App.jsx` (7213 → ~3870 строк) с выделением:
  - данных: `src/data/constants.js`, `src/data/bishkekPlaces.js`, `src/data/bikeLanes.js`
  - утилит: `src/utils/geo.js`, `src/utils/bikeNetwork.js`, `src/utils/elevation.js`, `src/utils/routing.js`, `src/utils/tileCache.js`, `src/utils/geocodeClient.js`
  - хуков и компонентов: `src/hooks/useTheme.js`, `src/components/MapViewport.jsx`, `src/components/ElevationProfileChart.jsx`, `src/components/PasswordChecklist.jsx`, `src/components/StepIcon.jsx`, `src/components/FriendsChatSection.jsx`
  - ленивых вкладок (`React.lazy`): `SpeedometerTab.jsx`, `RoutesTab.jsx`, `ProfileTab.jsx`.
- Удалён неиспользуемый шаблон `src/App.css`.

### Веломаршрутизация и навигация
- Полностью исключён пешеходный профиль `routed-foot` из `src/routeProviders.js`.
- Добавлена скоринговая функция выбора лучшего веломаршрута (`scoreRouteCandidate` + окно сбора `1150 мс`) и 3 режима поездки (`Велодорожки`, `Комфортный`, `Быстрый`).
- Внедрён сквозной `AbortController` против перезаписи нового маршрута старыми ответами.
- Убрана отрисовка фиктивной прямой линии поверх зданий при сбое провайдеров маршрутизации; добавлена карточка ошибки с кнопкой «Повторить расчёт».
- Заменён фиксированный расчёт скорости 15 км/ч на модель `estimateBikeDurationMinutes()`, учитывающую реальный уклон рельефа и долю велодорожек.
- Исправлен маппинг поля `coordinates` в ответе `/api/route`.
- Добавлены индикатор точности GPS, отображение оставшегося расстояния в навигационном HUD и автоматическое перестроение маршрута при сходе с трека (`> 55 м`).

### Интерфейс, дизайн-система и социальные функции
- Внедрена единая дизайн-система `src/designSystem.css` (палитра `#FFC72C`, `#222024`, `#F4F5F7`, `#FFFFFF`, скругления, фокус-состояния, `>= 40–44px` кликабельные элементы).
- Реализованы Светлая и Тёмная темы (с переключателем в шапке и профиле и адаптацией карты/графика высот).
- Обновлена левая панель на десктопе (режимы маршрута, поиск, итог поездки без пустой вертикальной рамки), убрано дублирование кнопки спидометра в шапке.
- Восстановлен раздел «Друзья и велочат» внутри профиля (`FriendsChatSection.jsx`), исправлена пагинация сообщений (`ORDER BY created_at DESC` — сначала новейшие), добавлена подгрузка ранней истории и отправка карточек маршрута/статистики.
- Удалены все упоминания `MapMagic` из `src/index.css`.

### Доступность, PWA и тесты
- Исправлен `index.html` (`lang="ru"`, снят запрет масштабирования `maximum-scale=1.0, user-scalable=no`).
- Добавлены `public/manifest.webmanifest`, `public/offline.html`, статический кэш-воркер `public/sw.js` (без кэширования `/api/*`), регистрация SW в `src/main.jsx`, новый брендированный логотип `favicon.svg` и иконки `icon-192.png` / `icon-512.png`.
- Добавлен автотест-комплект `tests/veloquest.test.mjs` (`npm test`).
