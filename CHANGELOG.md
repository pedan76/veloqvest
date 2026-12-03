# VeloQuest — Журнал изменений (CHANGELOG)

## [2.2.0] — 2026-12-03

### Исправления критических багов и стабильность
- **Атомарная офлайн-очередь (`src/utils/offlineQueue.js`):** устранена потеря заездов, добавленных во время активной синхронизации; добавлены single-flight локи, изоляция по `userId`, IndexedDB-резерв, сжатие при `QuotaExceededError` и серверная идемпотентность `POST /api/routes` (`200 deduplicated` / `409`) в `backend.js`.
- **GPS-фильтрация (`src/utils/gpsFilter.js`, `src/App.jsx`):** исправлено распознавание движения (`~16 км/ч` и диапазон `3–60 км/ч`) при отсутствии `coords.speed` за счёт удержания якоря (`advanceAnchor`), добавлены защита от устаревших меток и сброс якоря после длительной потери сигнала (`> 45 с`).
- **Геометрия маршрутов и велопрофили (`src/routeProviders.js`, `src/utils/routing.js`, `security.js`):** удалён публичный демо-сервер `router.project-osrm.org` (маршрутизировавший по автомобильному профилю `car`); оставлены только подтверждённые велопровайдеры (**Valhalla `bicycle`**, **BRouter**, **FOSSGIS `routed-bike`**). В `validateRouteGeometry` отклоняются повторяющиеся точки, нулевая фактическая длина, скачки `> 1200 м`, неверная длительность и отклонение начала/конца `> 90–220 м` (вместо 650 м). Добавлена диагностика провайдера в интерфейсе и честная пометка коротких пеших подходов.
- **PWA-жизненный цикл (`public/sw.js` `vq-static-v4`, `src/main.jsx`, `src/App.jsx`):** удалён принудительный `skipWaiting()` в `install`; приложение обновляется только по подтверждению пользователя и никогда во время активного заезда.
- **Leaflet (`src/components/MapViewport.jsx`):** добавлен `safelyQuiesceMapOnUnmount`, исключивший исключение `_leaflet_pos` при выходе из кокпита во время анимации зума.

### Хранение, безопасность и полировка UI/UX
- Добавлены индексы SQLite `idx_routes_user_created` и `idx_messages_receiver_pair`, обновлён `render.yaml` (`healthCheckPath: /api/ready`), `.env.example` и добавлена инструкция [`DATABASE_STORAGE_GUIDE.md`](DATABASE_STORAGE_GUIDE.md) для безопасной миграции в Neon/Supabase.
- Расширена очистка приватного кэша в `handleLogout` (`veloquest_deleted_routes`, гостевая очередь).
- Улучшена доступность и полировка [`designSystem.css`](src/designSystem.css) & [`App.jsx`](src/App.jsx): пропорциональный переключатель профилей без обрезания слов, тап-зоны `>= 44 px`, `:focus-visible`, `prefers-reduced-motion`, табличные цифры и **ETA (прибытие)** в кокпите, компактная пропускаемая подсказка при первом посещении.
- Добавлены регрессионные тесты в `tests/veloquest.test.mjs` (`13/13`), чек-лист реальных испытаний [`FIELD_TEST_CHECKLIST.md`](FIELD_TEST_CHECKLIST.md) и итоговый отчёт [`RELEASE_2_2_REPORT.md`](RELEASE_2_2_REPORT.md).

## [2.1.0] — 2026-12-03

### Надёжность хранения данных и серверная устойчивость
- Добавлены проверяемые резервные копии SQLite (`dbBackup.js`: `VACUUM INTO`, `PRAGMA integrity_check`, `SHA-256`, до 7 снимков и восстановление `restoreVerifiedBackup`).
- Все составные операции записи переведены на `runInTransaction` (`BEGIN IMMEDIATE` с повторами при `SQLITE_BUSY`) и преобразованием блокировок БД в HTTP `503`.
- Добавлены пробы `/api/health` и `/api/ready`, структурированное JSON-логирование с маскированием секретов (`logger.js`) и асинхронный `scrypt` (`hashPasswordAsync` / `verifyPasswordAsync` в `security.js`).
- Обновлён клиентский экспорт/импорт резервных копий до формата **v2.1** (настройки, статистика, маршруты, друзья, сообщения), добавлена точка синхронизации настроек `PUT /api/account/settings`.
- Подготовлен автономный скрипт генерации миграции в PostgreSQL [`scripts/migrate-sqlite-to-pg.mjs`](scripts/migrate-sqlite-to-pg.mjs).
- В `server.js` настроены `requestTimeout`, `keepAliveTimeout`, `headersTimeout`, таймаут graceful shutdown и обработчики `unhandledRejection` / `uncaughtException`.

### Велосипедная маршрутизация и политика OpenStreetMap
- Порог прямого стыка с велодорожкой в `src/utils/routing.js` снижен со `120 м` до **25 м**; при сбое подхода выполняется расчёт полноценного веломаршрута без прямых линий через кварталы.
- В `src/routeProviders.js` добавлены `validateRouteGeometry`, `use_ferry: 0` для Valhalla, endpoint `routed-bike/route/v1/bicycle/`, дедупликация параллельных запросов, обработка `429 Retry-After` и контролируемый retry на 5xx.
- Удалён массовый фоновый загрузчик тайлов (`src/utils/tileCache.js`, `src/App.jsx`), возвращена видимая атрибуция OSM (`src/index.css`), добавлен переключатель источника карты и автоматический fallback на **CyclOSM (Велокарта)**.

### GPS, сеть, социальное согласие и PWA
- Добавлен чистый фильтр координат `src/utils/gpsFilter.js` (отсечение точности `> 140 м`, скачков `> 75 км/ч`, дрейфа на остановках и сглаживание скорости по 3 замерам), раздельный учёт времени в движении и пауз, и предупреждение об ограничении фонового GPS.
- Внедрена модель согласия для дружбы (`pending` / `/api/friends/accept` / `/api/friends/reject` / `DELETE /api/friends/request/:targetId`) в `backend.js`, `src/api.js`, `src/components/FriendsChatSection.jsx`.
- Добавлена серверная дедупликация сообщений по `clientMessageId` и кнопка повтора в интерфейсе при сбое отправки.
- Добавлена офлайн-очередь сохранения заездов (`src/utils/offlineQueue.js`) с автосинхронизацией при появлении сети и сетевые таймауты/retry в `src/api.js`.
- Обновлён Service Worker (`public/sw.js` `vq-static-v3`) и добавлено уведомление о новой версии приложения (`src/main.jsx`, `src/App.jsx`).
- Расширены автотесты (`tests/veloquest.test.mjs`, 9 кейсов) и добавлен стенд нагрузочного тестирования `tests/load-benchmark.mjs` (`10/25/50/100` виртуальных пользователей).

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
