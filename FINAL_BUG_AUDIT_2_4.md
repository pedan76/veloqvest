# VeloQuest 2.4 — Итоговый отчёт полного аудита и стабилизации

Дата: 2026-12-03  
Базовая версия: VeloQuest 2.3.1 (`bfedb0a`) → VeloQuest 2.4 (локально, без `git push` и деплоя на Render)

---

## 1. Подтверждённые и исправленные ошибки (Циклы 1–5)

| ID | Приоритет | Описание и участок кода | Первопричина | Исправление | Регрессионный тест | До / После |
| --- | --- | --- | --- | --- | --- | --- |
| **VQ-24-01** | **P0** | Потеря поездок при восстановлении `IndexedDB` (`src/utils/offlineQueue.js`: `hydrateOfflineQueueFromIdb`, `refreshLocalMirrorFromRecords`) | При сбое `IndexedDB` поездка писалась в `localStorage`; при возврате `IndexedDB` `hydrateOfflineQueueFromIdb` читала пустую `IDB` и вызывала `refreshLocalMirrorFromRecords([], ...)` — перезаписывая `localStorage` пустым `[]`. | Добавлен `recoverLocalFallbackToIdb(ownerId)`, импортирующий все валидные fallback-записи из `localStorage` в `IndexedDB` с проверкой чтения до обновления зеркала. | `tests/v24_storage_resilience.test.mjs` (`Section 3/4/5` & `Section 7`), `tests/v24_1000_preservation.test.mjs` (`vq1050_1048/1049`). | До: запись из `localStorage` затиралась; После: 100% переносится в `IDB` при восстановлении. |
| **VQ-24-02** | **P0** | Повторный импорт старых поездок `IndexedDB v2` после синхронизации (`src/utils/offlineQueue.js`: `migrateLegacyQueuesToIdb`) | `MIGRATION_DONE_PREFIX` не проверялся в начале функции и ключи в `vq_offline_store_v2` не удалялись после переноса, из-за чего удалённая/синхронизированная запись повторно импортировалась в `v3`. | В `vq_offline_store_v3` добавлены хранилища `meta` (`migration_v2_done::<user>`) и `tombstones` (`synced`/`deleted`), а мигрированные ключи в `vq_offline_store_v2` очищаются после верификации переноса. | `tests/v24_storage_resilience.test.mjs` (`old_v2_ride_1`). | До: `old_v2_ride` воскрешалась после синхронизации; После: `0` воскрешений. |
| **VQ-24-03** | **P0** | Продолжение операции после тайм-аута межвкладочной блокировки (`src/utils/offlineQueue.js`: `runWithCrossTabLock`) | При истечении 8-с цикла ожидания в fallback-режиме (без `navigator.locks`) `runWithCrossTabLock` всё равно выполняла `fn()` без блокировки. | Введён fail-closed отказ (`LockTimeoutError` / `{ lockTimeout: true }`), добавлен `AbortSignal`-таймаут для `Web Locks API` с гарантированным `clearTimeout` и heartbeat-продление аренды для длительных операций. | `tests/v24_storage_resilience.test.mjs` (`u_lock_strict` с активным lease чужой вкладки). | До: загрузка могла стартовать без блокировки; После: корректный безопасный отказ `synced: 0, lockTimeout: true`. |
| **VQ-24-04** | **P1** | Жёсткое скрытие маршрутов сверх `LIMIT 500` в `GET /api/routes` (`backend.js`) | Запрос `GET /api/routes` всегда ограничивался `LIMIT 500` без параметров пагинации, из-за чего при 501+ маршрутах старые записи не возвращались (выявлено тестом на 1 050 поездок!). | Добавлены безопасные параметры `limit` (до 5000) и `offset`, а также возврат `total` и `hasMore`. | `tests/v24_1000_preservation.test.mjs` (проверка 740 активных маршрутов одного аккаунта). | До: `vq1050_0025` отсутствовала в ответе при 740 записях; После: возвращаются все записи. |
| **VQ-24-05** | **P1** | Гонка при параллельной отправке дубля `clientMessageId` и нестрогие проверки ответов (`backend.js`: `POST /api/messages`, `src/api.js`) | Конкурентный повтор сообщения мог вызвать ошибку уникальности вместо `200 deduplicated`, а `apiUpdateProfile`/`apiSaveSettings`/`apiSendMessage`/`apiImportAccountBackup` не проверяли `persisted`/`id`. | Добавлен `ON CONFLICT DO NOTHING` + fallback select + проверка записи в `POST /api/messages`; ужесточена валидация ответов в `src/api.js`. | `tests/postgres.test.mjs`, `tests/veloquest.test.mjs`, `tests/endurance.test.mjs`. | До: отсутствие единой проверки полей в `src/api.js`; После: строгий отказ при неполном ответе. |

---

## 2. Итоговая статистика и проверки (Циклы 1–5)

- **Выявлено и подтверждено новых багов в 2.4:** `5` (`3` P0, `2` P1) — **все `5` исправлены** и покрыты регрессионными тестами.
- **Проверены и сохранены исправления версий 2.0–2.3.1:** `tests/veloquest.test.mjs`, `tests/postgres.test.mjs`, `tests/endurance.test.mjs`, `tests/v231_critical.test.mjs`, `tests/v231_500_preservation.test.mjs`.
- **Комплексная сохранность данных (`tests/v24_1000_preservation.test.mjs`):**
  - Создано уникальных поездок: **`1 050`** (3 аккаунта, 2 вкладки, сбой и восстановление `IndexedDB`, переполнение `localStorage`, миграция legacy, `429`/`503`/`422`/`401`, перезапуск приложения, явное удаление 25 поездок).
  - Потеряно поездок: **`0`**.
  - Серверных дубликатов: **`0`**.
  - Ложных подтверждений сохранения: **`0`**.
  - Смешивания данных аккаунтов: **`0`**.
- **Property-based хаос-тестирование (`tests/v24_storage_resilience.test.mjs`):** 3 фиксированных seed (`20261203`, `424242`, `99991`, по 65 случайных шагов с отказами IDB/LS/сети) + 100 проверок GPS `0..60 км/ч` — **`0` потерь**.
- **Нагрузочное тестирование (`npm run test:load`):**
  - `10` VU: `70` req, `0%` ошибок, `103.1 RPS`, `routesPost p95 = 14.54 ms`.
  - `25` VU: `173` req, `0%` ошибок, `110.9 RPS`, `routesPost p95 = 10.74 ms`.
  - `50` VU: `350` req, `0%` ошибок, `129.5 RPS`, `routesPost p95 = 17.32 ms`.
  - `100` VU: `700` req, `0%` ошибок, `151.3 RPS`, `routesPost p95 = 10.64 ms`.
- **PostgreSQL и TLS:** проверено на встроенном движке `@electric-sql/pglite` (WASM Postgres) и реальном X.509 TLS-рукопожатии (`node:tls`), включая проверку отказа отката на SQLite (`503` на `/api/ready`).
- **Браузерная матрица и ограничения:**
  - Проверено в **headless Microsoft Edge (Chromium)**: single-tab UI/routing/dark-light/10 разрешений `320..1920 px` + 2-вкладочная одновременная запись в реальную `IndexedDB` (`0` ошибок консоли и `0 px` горизонтального переполнения).
  - **Недоступны в локальной среде Windows:** отдельные браузерные движки **Firefox** и **WebKit / реальный Safari на iOS**, внешний облачный сервер PostgreSQL (Neon/Supabase) с реальным `DATABASE_URL` и физические уличные тесты GPS на смартфоне.

---

## 3. Условия перед полноценным публичным запуском

Нельзя считать проект полностью готовым к масштабному публичному запуску, пока не выполнены следующие инфраструктурные и полевые шаги:
1. Подключение и проверка реального облачного экземпляра PostgreSQL (`DATABASE_URL` с `sslmode=verify-full` на Neon/Supabase) на Render и проверка `/api/ready → 200` с `dialect: "postgres"` после повторного развёртывания.
2. Полевое уличное тестирование на реальных смартфонах (Android Chrome и iOS Safari) по чек-листу [`FIELD_TEST_CHECKLIST.md`](FIELD_TEST_CHECKLIST.md).
3. Настройка реального почтового провайдера (`BREVO_API_KEY` или `RESEND_API_KEY`) и криптографически стойкого `SESSION_SECRET` на Render.
