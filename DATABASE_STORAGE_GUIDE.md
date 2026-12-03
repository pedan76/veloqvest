# Постоянное хранение базы данных для VeloQuest (Render + PostgreSQL)

Этот документ описывает ограничения бесплатного диска Render, сравнение бесплатных тарифов PostgreSQL и пошаговый план безопасного перехода на постоянную БД без потери аккаунтов, маршрутов, заездов, друзей и настроек.

> **Важно:** Не подключайте облачную БД и не переносите реальные пользовательские данные без отдельной проверки резервных копий и явного решения владельца проекта.

---

## 1. Сравнение вариантов хранения и актуальных условий бесплатных тарифов

| Вариант | Объём хранилища | Лимиты подключений | Неактивность и срок хранения | Резервное копирование | Ограничения Free-тарифа |
| --- | --- | --- | --- | --- | --- |
| **Render Free Web Service + локальный `veloquest.sqlite`** | Эфемерный контейнер | Нет сетевого лимита (внутрипроцессный `node:sqlite`) | **Данные очищаются при каждом деплое/перезапуске** | Только локальные снимки `.backups/` до перезапуска | **Не подходит для постоянного хранения в продакшене** |
| **Neon PostgreSQL (Free)** | До `0.5–1 GB` на проект | Поллинг/пул до ~100 виртуальных подключений через pooler | Scale-to-zero после 5 мин простоя (холодный старт ~0.5–1.5 с); данные хранятся постоянно | История точек восстановления (PITR) ~24 ч на Free | Ограниченные CU-hours (`100 CU-hours`/мес) и ветки |
| **Supabase PostgreSQL (Free)** | До `500 MB` БД | Ограниченное прямое кол-во + пулер PgBouncer (`~60–200` клиентских) | **Автопауза через 7 дней без запросов** (данные не удаляются, но требуют ручного запуска) | На Free автоматических ежедневных бэкапов нет (только ручной `pg_dump` / экспорт) | 2 активных Free-проекта, `5 GB` egress/мес |
| **Render Managed PostgreSQL (Free)** | `256 MB` – `1 GB` | Зависит от тарифа | **Срок жизни Free PostgreSQL на Render — 30 дней**, затем БД отключается | Ручной экспорт `pg_dump` | **Ограничен по времени (30 дней)** — для долгого проекта лучше Neon или Supabase |
| **Render Persistent Disk** | Платно (нет на Free) | Локальный диск | Постоянно (`/var/data/veloquest.sqlite`) | Встроенные снимки `dbBackup.js` + снапшоты Render | Требует платного инстанса Starter+ |

**Рекомендация для Free-продакшена:** **Neon PostgreSQL (Free)** с пулом соединений (`?sslmode=verify-full`) и регулярными экспорт-бэкапами JSON/`pg_dump`.

---

## 2. Необходимые переменные окружения на Render

Добавьте в Dashboard сервиса Render (`Environment -> Environment Variables`):

- `DATABASE_URL` — строка подключения PostgreSQL с проверкой TLS, например:
  `postgres://USER:PASSWORD@ep-xxx.region.aws.neon.tech/veloqvest?sslmode=verify-full`
- `SESSION_SECRET` — случайная криптографическая строка длиной от 32–64 символов.
- `NODE_ENV=production` — включает строгую проверку TLS (`rejectUnauthorized: true`, запрет `sslmode=no-verify` и небезопасного сброса проверки сертификатов).
- `PG_SSL_CA_PATH` *(опционально)* или `PG_SSL_CA` *(опционально)* — если ваш провайдер PostgreSQL использует нестандартный приватный корневой CA-сертификат.
- `PG_CONNECT_TIMEOUT_MS=8000` и `PG_QUERY_TIMEOUT_MS=15000` — защитные таймауты подключения и SQL-запросов.
- Ключи почты (`BREVO_API_KEY` или `RESEND_API_KEY`) и `ALLOWED_ORIGIN`.

> При заданном `DATABASE_URL` модуль [`dbAdapter.js`](dbAdapter.js) **никогда** не откатывается тихо на локальный SQLite. Если облачная БД недоступна, `/api/ready` возвращает HTTP `503`.

---

## 3. Безопасная пошаговая миграция SQLite → PostgreSQL

1. **Обязательное резервное копирование перед началом:**
   - Скопируйте рабочий файл [`veloquest.sqlite`](veloquest.sqlite) на диск отдельно (например, `veloquest.sqlite.pre-migration.bak`).
   - В приложении (вкладка Профиль) скачайте JSON-бэкап аккаунта (`Экспорт резервной копии`), либо используйте API `/api/account/export`.
   - Проверьте целостность SQLite (`PRAGMA integrity_check` через `verifySqliteIntegrity`).

2. **Генерация SQL-миграции (офлайн, в режиме `readOnly`):**
   ```bash
   node scripts/migrate-sqlite-to-pg.mjs ./veloquest.sqlite ./.backups/veloquest-pg-migration.sql
   ```
   Скрипт создаст полную схему таблиц (`users`, `routes`, `friends`, `messages`, `deleted_routes`, `trusted_devices`, `app_settings`), индексы и идемпотентные вставки `INSERT ... ON CONFLICT DO NOTHING`.

3. **Применение миграции в облачной PostgreSQL:**
   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f ./.backups/veloquest-pg-migration.sql
   ```
   *(Либо выполните файл в Neon / Supabase SQL Editor).*

4. **Сверка перенесённых данных ДО переключения продакшена:**
   ```sql
   SELECT 'users' AS tbl, COUNT(*) FROM users
   UNION ALL SELECT 'routes', COUNT(*) FROM routes
   UNION ALL SELECT 'friends', COUNT(*) FROM friends
   UNION ALL SELECT 'messages', COUNT(*) FROM messages;
   ```
   Сравните количество записей с выводом скрипта `migrate-sqlite-to-pg.mjs` и убедитесь, что пароли (`scrypt`), маршруты и связи совпадают.

5. **Подключение `DATABASE_URL` на Render:**
   Добавьте `DATABASE_URL`, `NODE_ENV=production` и `SESSION_SECRET` в Render → сервис перезапустится и подключится к PostgreSQL.

---

## 4. Резервное копирование и восстановление PostgreSQL

- **Логический бэкап (регулярно):**
  ```bash
  pg_dump "$DATABASE_URL" --no-owner --no-acl -Fc -f veloquest-pg-$(date +%Y%m%d).dump
  ```
- **Восстановление из дампа в чистую БД:**
  ```bash
  pg_restore --clean --if-exists --no-owner --no-acl -d "$DATABASE_URL" veloquest-pg-YYYYMMDD.dump
  ```
- **Локальная SQLite (`dev`):** снимки автоматически сохраняются в `.backups/veloquest-*.sqlite` с контрольной суммой `.sha256` через [`dbBackup.js`](dbBackup.js); восстановление — `restoreVerifiedBackup(...)`.

---

## 5. План отката при неудачной миграции

Если после переключения на `DATABASE_URL` обнаружены ошибки схемы, потеря строк или проблемы доступа:
1. В панели Render временно удалите/отключите `DATABASE_URL` или откатите деплой (`Rollback`) на предыдущий рабочий релиз.
2. Не удаляйте исходный локальный файл `veloquest.sqlite.pre-migration.bak` и JSON-бэкапы — пока исходный SQLite не перезаписан, данные на 100% обратимы.
3. Исправьте расхождение в отдельной тестовой PostgreSQL-базе и повторите миграцию (скрипт идемпотентен за счёт `ON CONFLICT DO NOTHING`).

---

## 6. Проверка сохранности данных после повторного развёртывания Render

После каждого redeploy / `Manual Deploy` на Render выполните:
1. `GET https://veloqvest.onrender.com/api/ready` → ожидается HTTP `200` и `{"ok": true, "dbReady": true, "dialect": "postgres"}`.
2. Войдите в тестовый или пользовательский аккаунт, откройте «Маршруты», проверьте наличие старых маршрутов и статистики.
3. Сохраните тестовый маршрут и обновите страницу / перезапустите сервис на Render ещё раз (`Manual Deploy` → `Clear build cache & deploy`) → убедитесь, что маршрут и счётчики остались без изменений.
