# VeloQuest 2.5.1 — Отчёт об исправлении багов и регрессионном контроле

**Дата:** 2026-12-06  
**Статус:** Готово к локальной проверке (`http://localhost:5173/`, `git push` и деплой на Render не выполнялись)

---

## 1. Сводные показатели

- **Подтверждено багов:** `5` (`BUG-01..BUG-05`)
- **Исправлено багов:** `5` (`BUG-01..BUG-05`)
- **Обнаружено регрессий во время исправлений:** `0`
- **Устранено регрессий:** `0`
- **Успешных автотестов (`npm test`):** `40 / 40` (`0` failed, `0` skipped, `0` cancelled, `146 820 мс`)
- **Непройденных автотестов:** `0`
- **Непроверенных сценариев (ограничения среды):**
  - Кросс-браузерная проверка в **Firefox** и **WebKit / Safari (iOS)** (локально установлен и проверен только headless Microsoft Edge на движке Chromium).
  - Подключение к внешнему облачному инстансу PostgreSQL (Neon / Supabase) по сети (выполнена интеграция на встроенном движке `@electric-sql/pglite` и локальном TLS `node:tls`).
  - Полевая уличная поездка со смартфоном и физическим GPS-приёмником (проверяется по чек-листу `FIELD_TEST_CHECKLIST.md`).

---

## 2. Детализация по каждому исправленному багу

### BUG-01 — Ложное подтверждение сохранения при конфликте ID (P0)
- **Причина:** в `src/utils/rides/rideSync.js` (`saveRideLocally`) при обнаружении существующей записи в IndexedDB с тем же `id` возвращалось `{ ok: true, verified: true, persistent: true, deduplicated: true }` без проверки совпадения содержимого; в `backend.js` (`POST /api/routes`) проверка содержимого сравнивала только допуск расстояния `0.2`, времени `2` и длину массива координат `±2`.
- **Воспроизведение:** сохранение поездки `1.0 км` и повторное сохранение с тем же `id`, но `9.0 км` (или с другими координатами на сервере).
- **До исправления:** тест `VeloQuest 2.5.1 BUG-01` падал (`Conflicting ride with same ID MUST NOT return ok: true: true !== false`).
- **Изменённые файлы:** `src/utils/rides/rideSync.js`, `backend.js`.
- **Исправление:** `saveRideLocally` сверяет содержимое через `ridesHaveSamePayload(existing.ride, norm.ride)`. При совпадении возвращает `deduplicated: true`; при расхождении не перезаписывает оригинал, сохраняет обе версии в store `conflicts` (`saveConflictRecord`) и возвращает `{ ok: false, verified: false, persistent: false, conflict: true }`. На сервере `POST /api/routes` сверяет координаты поэлементно (`<= 1e-5` град.), расстояние (`<= 0.01` км), время (`<= 1` с) и точки старта/финиша, возвращая `409 conflict_mismatch` при несовпадении.
- **После исправления:** тест `BUG-01` проходит (`198.99 мс`), mutation-тест поймал откат (`caught: true`).
- **Связанные компоненты:** `rideRepository.js`, `rideValidation.js`, `tests/v25_5000_preservation.test.mjs`, `tests/veloquest.test.mjs`.

### BUG-02 — Неполное сравнение содержимого поездки (P0)
- **Причина:** `ridesHaveSamePayload(a, b)` в `src/utils/rides/rideValidation.js` сравнивала только `distance` (`±0.1`), `time` (`±1`) и `coordinates.length`, игнорируя значения и порядок координат, GPS-метки времени, вложенные объекты и сглаживая различия до 100 м.
- **Воспроизведение:** два маршрута с одинаковыми `distance`, `time` и `coordinates.length`, но разными координатами / обратным порядком / разными `gpsPoints.ts` / разным `elevation`.
- **До исправления:** тест `VeloQuest 2.5.1 BUG-02` падал (`true !== false`).
- **Изменённые файлы:** `src/utils/rides/rideValidation.js`.
- **Исправление:** реализована каноническая сериализация `canonicalizeRidePayload(ride)` с детерминированной сортировкой ключей, точным сравнением последовательности координат (`1e-6`), `distance` (`1e-3`), `time`, GPS-меток, вложенных структур (`steps`, `elevation`, `gpsPoints`) и фильтрацией транзиентных метаданных очереди (`queuedAt`, `updatedAt`, `createdOrder`, `syncError`, `status`).
- **После исправления:** тест `BUG-02` проходит (`1.06 мс`), mutation-тест поймал откат (`caught: true`).
- **Связанные компоненты:** `saveRideLocally`, `tests/v251_bugs.test.mjs` (1 000 случайных последовательностей).

### BUG-03 — Обход межвкладочной блокировки при недоступности Web Locks и `localStorage` (P1)
- **Причина:** в `runWithCrossTabLock` (`src/utils/rides/rideSync.js`) при недоступности `navigator.locks` и отсутствии/ошибке `localStorage` флаг `storageAccessible` становился `false`, и функция переходила к `await fn()` вообще без блокировки.
- **Воспроизведение:** вызов `runWithCrossTabLock` или `flushOfflineRideQueue` при одновременно отключённых `Web Locks API` и `localStorage`.
- **До исправления:** тест `VeloQuest 2.5.1 BUG-03` падал (`Missing expected rejection`).
- **Изменённые файлы:** `src/utils/rides/rideRepository.js`, `src/utils/rides/rideSync.js`.
- **Исправление:** добавлена транзакционная аренда в store `meta` IndexedDB (`idbTryAcquireLease` / `idbReleaseLease` с heartbeat-продлением) как резерв при недоступности `Web Locks` и `localStorage`. Если недоступны или заняты **все** механизмы блокировки, `runWithCrossTabLock` завершается с ошибкой fail-closed (`isLockTimeout: true`, `lockUnavailable: true`) и никогда не выполняет `fn()`.
- **После исправления:** тест `BUG-03` проходит (`60.20 мс`), mutation-тест поймал откат (`caught: true`).
- **Связанные компоненты:** `tests/v24_storage_resilience.test.mjs`, `tests/v231_critical.test.mjs`.

### BUG-04 — Ложное подтверждение старого метода сохранения (P0)
- **Причина:** `enqueueOfflineRideWithStatus` в `src/utils/offlineQueue.js` запускала `void saveRideLocally(...)` и сразу синхронно возвращала `{ ok: true, verified: false }` до завершения транзакции IndexedDB (даже при отказе хранилища).
- **Воспроизведение:** вызов `enqueueOfflineRideWithStatus` при недоступной IndexedDB.
- **До исправления:** тест `VeloQuest 2.5.1 BUG-04` падал (`MUST NOT return ok: true when IndexedDB is unavailable: true !== false`).
- **Изменённые файлы:** `src/utils/offlineQueue.js`.
- **Исправление:** проверено отсутствие вызовов `enqueueOfflineRideWithStatus` и `enqueueOfflineRide` в `src/App.jsx` (приложение использует `await enqueueOfflineRideAsync`). Функция `enqueueOfflineRideWithStatus` переведена в `async` с прямым ожиданием `saveRideLocally` (успех только после подтверждённой транзакции IDB), а синхронный `enqueueOfflineRide` безопасно выведен из эксплуатации с явной ошибкой (`deprecated: true`, `storageError: true`).
- **После исправления:** тест `BUG-04` проходит (`3.65 мс`), mutation-тест поймал откат (`caught: true`).
- **Связанные компоненты:** `src/App.jsx`, `tests/veloquest.test.mjs`.

### BUG-05 — Ограничение клиентской истории 5000 записями (P2)
- **Причина:** в `src/api.js` функция `apiGetRoutes` имела параметр по умолчанию `maxRoutes = 5000`, обрывая загрузку истории на 5 000 записях при наличии `5 001` или `10 000` поездок.
- **Воспроизведение:** загрузка истории через `apiGetRoutes()` с набором данных из `5 001` и `10 000` маршрутов.
- **До исправления:** тест `VeloQuest 2.5.1 BUG-05` падал (`Expected full 5001 routes: 5000 !== 5001`).
- **Изменённые файлы:** `src/api.js`.
- **Исправление:** снято жёсткое ограничение `maxRoutes = 5000` (установлено `maxRoutes = Infinity` с защитным пределом страниц `maxPages = 5000` при `pageSize = 200`). При открытии вкладки «Профиль» в `src/App.jsx` история маршрутов не загружается — используется серверная статистика `/api/user/stats`.
- **После исправления:** тест `BUG-05` проходит для `0, 1, 499, 500, 501, 1000, 5000, 5001, 10000` маршрутов (`222.42 мс`), mutation-тест поймал откат (`caught: true`).
- **Оставшееся ограничение:** при объёме истории свыше нескольких тысяч записей клиент загружает страницы последовательно в память вкладки при открытии вкладки «Маршруты»; ленивый виртуальный скроллинг UI не добавлялся, чтобы не менять дизайн и не рисковать стабильностью.

---

## 3. Результаты проверок

### 3.1 Полный набор автотестов (`npm test`)
Команда: `node --test tests/*.test.mjs`  
Результат: **40 / 40 passed, 0 failed, 0 skipped, 0 cancelled** (`146 820.18 мс`).

### 3.2 Независимая эталонная модель и 1 000 случайных последовательностей (`tests/v251_bugs.test.mjs` + `tests/v25_architecture.test.mjs`)
- Независимый компаратор `independentDeepPayloadEqual` и независимая таблица состояний в `tests/v251_bugs.test.mjs` прогнаны по **1 000** случайных последовательностей (включая конфликты ID с разным расстоянием и координатами, отказы IDB, `422`/`500`, удаления): **1 000 / 1 000 pass** (`8 208.72 мс`).
- Плюс **1 000** последовательностей в `tests/v25_architecture.test.mjs`: **1 000 / 1 000 pass** (`33 058.63 мс`).

### 3.3 Mutation testing (`BUG-01..BUG-05`)
В изолированной временной копии поочерёдно возвращалось прежнее ошибочное поведение каждого из 5 багов:
`[{"name":"BUG-01","caught":true},{"name":"BUG-02","caught":true},{"name":"BUG-03","caught":true},{"name":"BUG-04","caught":true},{"name":"BUG-05","caught":true}]` — **5 / 5** мутаций обнаружены.

### 3.4 Проверка 5 000 поездок (`tests/v25_5000_preservation.test.mjs`)
- **5 000** уникальных поездок, 4 аккаунта, 2 вкладки, отказы IDB, миграция, `503`/`401`, удаления и полная пагинированная проверка: **pass** (`0` потерянных, `0` дубликатов, `0` ложных подтверждений, `0` смешивания аккаунтов).

### 3.5 PostgreSQL / TLS (`tests/postgres.test.mjs`)
- **4 / 4 pass**: полный API на `@electric-sql/pglite`, идемпотентная миграция SQLite→PostgreSQL, честный `503` на `/api/ready` без отката на SQLite при недоступном `DATABASE_URL`, TLS `rejectUnauthorized: true` и пользовательский CA.

### 3.6 Браузерное тестирование на `http://localhost:5173/` (headless Edge Chromium)
- **Межвкладочное (`multitab_verify_231.mjs`):** `ok: true`, `concurrentRes: { resA: true, resB: true }`, `afterReload: { pendingCount: 40, quarCount: 1, hasTabBClose: true, migCount: 1 }`, `consoleErrors: []`, `pageErrors: []`.
- **UI/E2E и адаптивность (`e2e_verify.mjs`):** `ok: true`, построение маршрута, слои, тёмная тема, профиль, `overflowPx: 0` на всех `10` вьюпортах (`320×568` .. `1920×1080`), `55` записей в IndexedDB v3, `consoleErrors: []`, `pageErrors: []`.
