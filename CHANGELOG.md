# VeloQuest — Журнал изменений (CHANGELOG)

## [2.5.1] — 2026-12-06

### Исправление оставшихся багов и регрессионный контроль
- **BUG-01 (`src/utils/rides/rideSync.js`, `backend.js`):** при сохранении записи с уже существующим `id` выполняется сверка содержимого; при несовпадении поездка не перезаписывается и не подтверждается, а конфликт сохраняется в store `conflicts` (и возвращается `409 conflict_mismatch` на сервере).
- **BUG-02 (`src/utils/rides/rideValidation.js`):** `ridesHaveSamePayload` переведена на каноническое сравнение координат и их последовательности, расстояния (`1e-3`), длительности, GPS-меток времени, вложенных структур и порядка ключей JSON.
- **BUG-03 (`src/utils/rides/rideRepository.js`, `src/utils/rides/rideSync.js`):** при одновременной недоступности `Web Locks API` и `localStorage` используется транзакционная аренда в store `meta` IndexedDB (`idbTryAcquireLease` / `idbReleaseLease`), а при отказе всех механизмов блокировки операция завершается fail-closed без выполнения в обход замка.
- **BUG-04 (`src/utils/offlineQueue.js`):** `enqueueOfflineRideWithStatus` переведена в подтверждённый `async` режим (успех только после завершения транзакции IndexedDB), синхронный `enqueueOfflineRide` выведен из эксплуатации.
- **BUG-05 (`src/api.js`):** снято ограничение `maxRoutes = 5000` в `apiGetRoutes` — проверена полная пагинированная загрузка истории до `10 000` записей.
- **Отчёт и тесты:** добавлен набор `tests/v251_bugs.test.mjs` (5 баг-тестов, 1 000 случайных последовательностей против независимой эталонной модели, подтверждено mutation-тестированием) и отчёт [`BUG_FIX_REPORT_2_5_1.md`](BUG_FIX_REPORT_2_5_1.md).

## [2.5.0] — 2026-12-06

### Переработка архитектуры хранения и синхронизации поездок
- **Модульная архитектура вместо монолитного `offlineQueue.js` (`src/utils/rides/*`, `src/utils/offlineQueue.js`):** логика разделена на независимые модули: `rideState.js` (конечный автомат состояний `active/pending/syncing/synced/quarantined/deleted`), `rideValidation.js`, `rideRepository.js` (единый локальный источник IndexedDB v3 без постоянного зеркала `localStorage`), `rideMigration.js`, `rideSync.js` и `rideExport.js` с сохранением совместимого фасада `src/utils/offlineQueue.js`.
- **Исправлены все 5 багов версии 2.4 (`BUG-01..BUG-05`):**
  - `BUG-01`: устранена потеря поездок, сохранённых при временном отказе IndexedDB, во время восстановления и миграции.
  - `BUG-02`: строгое различение статусов чтения старых хранилищ (`empty | ok | unavailable | read_error | corrupted`) — миграция не завершается при временной ошибке чтения.
  - `BUG-03`: добавлен `markRideSyncedExternal` с записью `tombstone` при прямом сохранении на сервер во время отказа IDB, что исключает воскрешение уже синхронизированных поездок.
  - `BUG-04`: карантинные записи, созданные при отказе IDB, сохраняют статус `quarantined`, причину, код и время ошибки и не возвращаются в `pending` при восстановлении IDB.
  - `BUG-05`: реализована клиентская пагинация `apiGetRoutes` / `apiGetRoutesPage` (`src/api.js`) с дедупликацией и защитой от перезаписи истории устаревшими запросами в `src/App.jsx`.
- **Проверка надёжности:** добавлены `tests/v25_architecture.test.mjs` (машина состояний, `BUG-01..BUG-05`, 1 000 property-based последовательностей) и `tests/v25_5000_preservation.test.mjs` (5 000 уникальных поездок на 4 аккаунтах), а также отчёт [`STORAGE_ARCHITECTURE_2_5.md`](STORAGE_ARCHITECTURE_2_5.md).

## [2.4.0] — 2026-12-03

### Полный аудит багов и стабилизация сохранности данных
- **Восстановление после сбоя IndexedDB (`src/utils/offlineQueue.js`):** добавлен механизм `recoverLocalFallbackToIdb` — при возврате доступности IndexedDB все поездки и записи карантина, сохранённые в `localStorage` во время сбоя, импортируются в IndexedDB с проверкой чтения до обновления локального зеркала (устранено обнуление очереди `localStorage` пустым снимком IndexedDB).
- **Исключён повторный импорт старых поездок v2 (`src/utils/offlineQueue.js`):** добавлены таблица завершённой миграции `meta` (`migration_v2_done::<user>`) и хранилище tombstones (`tombstones`) в `vq_offline_store_v3`, а также очистка перенесённых ключей в `vq_offline_store_v2` — синхронизированные и удалённые поездки больше не воскрешаются при последующих гидратациях.
- **Безопасная межвкладочная блокировка (`src/utils/offlineQueue.js`):** `runWithCrossTabLock` переведена на режим fail-closed (`LockTimeoutError` при истечении ожидания), добавлены `AbortController`-таймаут для `Web Locks API` и продление heartbeat-аренды (lease renewal) для длительных синхронизаций в браузерах без Web Locks.
- **Серверная пагинация и идемпотентность сообщений (`backend.js`, `src/api.js`):** в `GET /api/routes` добавлена безопасная пагинация (`limit`, `offset`, `total`, `hasMore`, устранено скрытие маршрутов сверх жёсткого `LIMIT 500`); в `POST /api/messages` добавлены `ON CONFLICT DO NOTHING` и верификация записи; усилены проверки ответов в `apiUpdateProfile`, `apiSaveSettings`, `apiSendMessage` и `apiImportAccountBackup`.
- **Расширенное тестирование 2.4:** добавлены матрица 18 комбинаций сбоев хранилища и seeded property-based тесты (`tests/v24_storage_resilience.test.mjs`), комплексный тест сохранности **1 050 уникальных поездок** на 3 аккаунтах (`tests/v24_1000_preservation.test.mjs`) и обновлён отчёт [`FINAL_BUG_AUDIT_2_4.md`](FINAL_BUG_AUDIT_2_4.md).

## [2.3.1] — 2026-12-03

### Исправления критических багов P0/P1
- **P0 — Межвкладочная атомарность офлайн-очереди (`src/utils/offlineQueue.js`):** переход на по-записное хранение в IndexedDB (`vq_offline_store_v3`, хранилище `rides`, ключ `ownerId::rideId`) с транзакционной проверкой записи и чтения. Одновременная запись из нескольких вкладок больше не перезаписывает чужие поездки; синхронизация координируется через `Web Locks API` с fallback на CAS-lease блокировку в `localStorage`. Добавлена возобновляемая и идемпотентная миграция из устаревших ключей `localStorage` с удалением старых ключей строго после верификации переноса.
- **P0 — Атомарный перенос в карантин (`src/utils/offlineQueue.js`):** перевод сбойных поездок в карантин (`status = 'quarantined'`) выполняется внутри одной транзакции IndexedDB (а в fallback-режиме — строго после подтверждённой записи в карантин). При ошибке записи, переполнении или прерывании исходная поездка гарантированно остаётся в основной очереди; добавлен безопасный повтор `retryQuarantinedRide`.
- **P0 — Строгий контракт подтверждения синхронизации (`src/utils/offlineQueue.js`, `backend.js`, `src/api.js`, `src/App.jsx`):** удалена лазейка `resp === undefined`; ответы `skipped: true`, `undefined`, `null`, `200` без `persisted: true`, несовпадение `routeId` и неизвестные статусы больше не удаляют локальную поездку. Серверный `POST /api/routes` возвращает `status` (`saved` / `already_saved`), `persisted: true` и `routeId` строго после `INSERT` + проверки чтения внутри транзакции, определяет владельца только по `session.user.id`, сверяет содержимое при повторной отправке и возвращает `409 deleted_conflict` (`persisted: false`) вместо фиктивного `200 { ok: true, skipped: true }`.
- **P1 — Безопасность TLS для PostgreSQL (`dbAdapter.js`):** проверка сертификата удалённого сервера (`rejectUnauthorized: true`) включена по умолчанию; добавлена поддержка пользовательского CA (`PG_SSL_CA`, `PG_SSL_CA_PATH`, `sslrootcert`), очистка конфликтующих query-параметров (`buildSafePgConnectionString`), таймауты подключения и запросов, маскирование паролей/строк подключения в логах и строгий запрет `rejectUnauthorized: false` / `sslmode=no-verify` в `production`.
- **Аудит остальных операций сохранения (`src/App.jsx`):** `deleteSavedRoute` больше не затирает кэш гостя при удалении маршрута авторизованного пользователя; `loadUserRoutes` сохраняет отображение ожидающих синхронизации оффлайн-поездок; усилена проверка `Array.isArray` и строгий валидатор сохранения в `saveRoute` и `finishAndSaveRide`.

### Регрессия и сохранность 520 поездок
- Добавлены наборы автотестов: `tests/v231_critical.test.mjs` (10 кейсов межвкладочности/миграции, 8 кейсов карантина, все 14 сценариев контракта синхронизации), `tests/v231_500_preservation.test.mjs` (комплексный прогон 520 уникальных поездок с отказами и переключением аккаунтов), расширен `tests/postgres.test.mjs` проверкой X.509 TLS-рукопожатий и восстановления пула, а также проведён реальный 2-вкладочный тест в headless Edge CDP.

## [2.3.0] — 2026-12-03

### Исправления критических багов сохранения и офлайн-очереди
- **Устранена потеря поездок при переполнении очереди (`src/utils/offlineQueue.js`):** снято ограничение `MAX_QUEUED_RIDES = 50` (очередь сохраняет `50`, `51`, `100`, `500+` поездок без отбрасывания старых записей), подключена двойная запись (`IndexedDB` `vq_offline_store_v2` + `localStorage`), межвкладочная блокировка (`navigator.locks` + `BroadcastChannel`), очистка устаревшего зеркала `localStorage` при превышении квоты, чтобы уже синхронизированные поездки не воскресали при последующем чтении.
- **Убраны ложные подтверждения сохранения (`src/utils/offlineQueue.js`, `src/App.jsx`):** `enqueueOfflineRideAsync` и `enqueueOfflineRide` возвращают явную верификацию записи (`ok`, `verified`) или бросают ошибку; активная поездка `veloquest_active_ride` удаляется только после подтверждённого сохранения; при полном отказе сервера и локальной памяти открывается fallback-окно с экспортом JSON и повтором.
- **Строгая обработка HTTP-ответов (`src/api.js`, `src/utils/offlineQueue.js`, `backend.js`):** `requestApi` отклоняет пустые ответы `200`/`201` и HTML-заглушки прокси; добавлен эндпоинт `GET /api/routes/:id`. При синхронизации очереди `401`/`403` приостанавливают очередь без потери данных, `409` проверяется по владению через `GET /api/routes/:id`, ошибки валидации/размера (`400`, `413`, `422`) переводятся в карантин с текстом причины, а временные сбои (`404`, `408`, `429`, `5xx`, сеть, таймаут) безопасно сохраняются для повтора.
- **Стабильность интерфейса (`src/components/FriendsChatSection.jsx`, `src/App.jsx`, `src/index.css`):** защищена подгрузка сообщений от гонки при быстром переключении друзей (`activeFriendIdRef`), добавлена проверка `Array.isArray` для локальных списков маршрутов и исправлена вёрстка левой панели в альбомной ориентации на мобильных (`844×390`).

### Полноценная поддержка PostgreSQL во время выполнения (`DATABASE_URL`)
- **Единый асинхронный адаптер БД (`dbAdapter.js`):** поддержка `DATABASE_URL` (`pg.Pool` с TLS-автоопределением, конвертацией `? → $1..$n`, `BIGINT`-парсером и повторами при `40001`/`40P01`) и локального `node:sqlite` (`transaction` с `BEGIN IMMEDIATE`).
- **Переведены модули сервера (`backend.js`, `auth2fa.js`, `server.js`, `vite.config.js`):** устранены SQLite-специфичные конструкции (`rowid`, `INSERT OR REPLACE`/`IGNORE`), прокинут инъектируемый `sendMail` в 2FA, обеспечен корректный асинхронный shutdown и отказ в тихом откате на SQLite при недоступном PostgreSQL (`/api/ready` → `503`).
- **Миграция данных (`scripts/migrate-sqlite-to-pg.mjs`):** расширен генератор DDL (`deleted_routes`, `trusted_devices`, `app_settings`) и добавлена функция `migrateSqliteToPgAdapter` для прямого идемпотентного переноса с проверкой количества строк.

### Переносимость тестов, стресс-устойчивость и регрессия
- Убраны абсолютные пути `d:/Desktop/veloqvest/` из `tests/veloquest.test.mjs`; тесты выполняются из любой рабочей директории.
- Добавлены регрессионные и нагрузочные наборы: `tests/veloquest.test.mjs` (16 кейсов), `tests/postgres.test.mjs` (3 интеграционных кейса на реальном движке PostgreSQL `@electric-sql/pglite`), `tests/endurance.test.mjs` (120 циклов маршрутов, 40 burst-сообщений, 100 параллельных записей очереди и контроль памяти).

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
