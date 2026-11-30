import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { sendVerificationEmail } from './mailer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DB_FILE = path.join(__dirname, 'veloquest.sqlite')

// Инициализируем локальную базу данных SQLite на компьютере
const db = new DatabaseSync(DB_FILE)

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    phone TEXT,
    bike_model TEXT,
    registered_at TEXT NOT NULL
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_users_name_lower ON users(LOWER(name));

  CREATE TABLE IF NOT EXISTS routes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    start_point TEXT NOT NULL,
    finish_point TEXT NOT NULL,
    distance REAL NOT NULL,
    time INTEGER NOT NULL,
    summary TEXT,
    used_bike_lanes TEXT,
    bike_lane_distance REAL,
    coordinates TEXT NOT NULL,
    steps TEXT,
    elevation TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS verification_codes (
    email TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    type TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
`)

function validatePassword(password) {
  if (!password || typeof password !== 'string') return false
  const hasMinLength = password.length >= 8
  const hasNumber = /\d/.test(password)
  const hasUppercase = /[A-ZА-ЯЁ]/.test(password)
  return hasMinLength && hasNumber && hasUppercase
}

console.log(`[VeloQuest DB] SQLite база данных готова в файле: ${DB_FILE}`)

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {})
      } catch (e) {
        reject(e)
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*'
  })
  res.end(JSON.stringify(payload))
}

function veloquestDatabasePlugin() {
  return {
    name: 'veloquest-sqlite-plugin',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (!req.url.startsWith('/api/')) {
          return next()
        }

        const url = new URL(req.url, 'http://localhost')
        const pathname = url.pathname

        try {
          // 1. Статус базы данных
          if (pathname === '/api/status' && req.method === 'GET') {
            const usersCount = db.prepare('SELECT COUNT(*) as count FROM users').get().count
            const routesCount = db.prepare('SELECT COUNT(*) as count FROM routes').get().count
            return sendJson(res, 200, { ok: true, usersCount, routesCount, dbFile: DB_FILE })
          }

          // 2. Отправка проверочного кода на Email (Gmail)
          if (pathname === '/api/auth/send-code' && req.method === 'POST') {
            const { email, type, name } = await parseJsonBody(req)
            if (!email) {
              return sendJson(res, 400, { error: 'Email обязателен' })
            }
            const cleanEmail = email.trim().toLowerCase()

            if (type === 'reset') {
              const user = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
              if (!user) {
                return sendJson(res, 404, { error: 'Пользователь с таким email не найден' })
              }
            } else if (type === 'register') {
              if (name && name.trim()) {
                const cleanName = name.trim()
                const existingName = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?)').get(cleanName)
                if (existingName) {
                  return sendJson(res, 409, { error: `Никнейм «${cleanName}» уже занят. Пожалуйста, выберите другой никнейм.` })
                }
              }

              const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
              if (existing) {
                return sendJson(res, 409, { error: 'Пользователь с таким email уже зарегистрирован' })
              }
            }

            const code = Math.floor(100000 + Math.random() * 900000).toString()
            const expiresAt = Date.now() + 10 * 60 * 1000 // 10 минут

            db.prepare(`
              INSERT INTO verification_codes (email, code, type, expires_at)
              VALUES (?, ?, ?, ?)
              ON CONFLICT(email) DO UPDATE SET
                code = excluded.code,
                type = excluded.type,
                expires_at = excluded.expires_at
            `).run(cleanEmail, code, type || 'verify', expiresAt)

            console.log(`[VeloQuest Auth Vite] Код подтверждения для ${cleanEmail}: ${code}`)

            // Реальная отправка письма на почту через nodemailer
            const mailResult = await sendVerificationEmail({ to: cleanEmail, code, type })

            if (!mailResult.sent) {
              return sendJson(res, 500, {
                error: mailResult.error || 'Не удалось отправить письмо на почту. Проверьте настройки SMTP в файле .env'
              })
            }

            return sendJson(res, 200, {
              ok: true,
              message: `Письмо с 6-значным кодом отправлено на ${cleanEmail}. Проверьте папку «Входящие» или «Спам».`
            })
          }

          // 2.1. Проверка проверочного кода
          if (pathname === '/api/auth/verify-code' && req.method === 'POST') {
            const { email, code } = await parseJsonBody(req)
            if (!email || !code) {
              return sendJson(res, 400, { error: 'Email и код обязательны' })
            }
            const cleanEmail = email.trim().toLowerCase()
            const row = db.prepare('SELECT code, expires_at FROM verification_codes WHERE email = ?').get(cleanEmail)

            if (!row || row.code !== code.trim()) {
              return sendJson(res, 400, { error: 'Неверный код подтверждения' })
            }

            if (Date.now() > row.expires_at) {
              return sendJson(res, 400, { error: 'Срок действия кода истёк. Запросите код заново' })
            }

            return sendJson(res, 200, { ok: true, message: 'Код подтверждён' })
          }

          // 2.2. Сброс и восстановление пароля по коду
          if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
            const { email, code, newPassword } = await parseJsonBody(req)
            if (!email || !code || !newPassword) {
              return sendJson(res, 400, { error: 'Email, код и новый пароль обязательны' })
            }
            const cleanEmail = email.trim().toLowerCase()
            const row = db.prepare('SELECT code, expires_at FROM verification_codes WHERE email = ?').get(cleanEmail)

            if (!row || row.code !== code.trim()) {
              return sendJson(res, 400, { error: 'Неверный код подтверждения' })
            }

            if (Date.now() > row.expires_at) {
              return sendJson(res, 400, { error: 'Срок действия кода истёк. Запросите код заново' })
            }

            if (!validatePassword(newPassword)) {
              return sendJson(res, 400, { error: 'Пароль должен содержать минимум 8 символов, заглавную букву и цифру' })
            }

            db.prepare('UPDATE users SET password = ? WHERE email = ?').run(newPassword, cleanEmail)
            db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)

            const user = db.prepare('SELECT id, name, email, phone, bike_model, registered_at FROM users WHERE email = ?').get(cleanEmail)

            return sendJson(res, 200, {
              ok: true,
              message: 'Пароль успешно обновлён',
              user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone: user.phone,
                bikeModel: user.bike_model,
                registeredAt: user.registered_at
              }
            })
          }

          // 3. Регистрация нового аккаунта в SQLite (с валидацией пароля и кода)
          if (pathname === '/api/auth/register' && req.method === 'POST') {
            const { name, email, password, phone, bikeModel, code } = await parseJsonBody(req)
            if (!name || !email || !password) {
              return sendJson(res, 400, { error: 'Имя, email и пароль обязательны' })
            }

            if (!validatePassword(password)) {
              return sendJson(res, 400, { error: 'Пароль должен содержать минимум 8 символов, заглавную букву и цифру' })
            }

            const cleanEmail = email.trim().toLowerCase()

            if (code) {
              const row = db.prepare('SELECT code, expires_at FROM verification_codes WHERE email = ?').get(cleanEmail)
              if (!row || row.code !== code.trim()) {
                return sendJson(res, 400, { error: 'Неверный код подтверждения' })
              }
              if (Date.now() > row.expires_at) {
                return sendJson(res, 400, { error: 'Срок действия кода подтверждения истёк' })
              }
              db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)
            }

            const cleanName = name.trim()
            const existingName = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?)').get(cleanName)
            if (existingName) {
              return sendJson(res, 409, { error: `Никнейм «${cleanName}» уже занят. Пожалуйста, выберите другой никнейм.` })
            }

            const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
            if (existing) {
              return sendJson(res, 409, { error: 'Пользователь с таким email уже зарегистрирован' })
            }

            const userId = 'usr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)
            const registeredAt = new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })

            db.prepare(`
              INSERT INTO users (id, name, email, password, phone, bike_model, registered_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(userId, name.trim(), cleanEmail, password, phone?.trim() || '', bikeModel?.trim() || 'Велосипед', registeredAt)

            const user = {
              id: userId,
              name: name.trim(),
              email: cleanEmail,
              phone: phone?.trim() || '',
              bikeModel: bikeModel?.trim() || 'Велосипед',
              registeredAt
            }

            return sendJson(res, 201, { ok: true, user })
          }

          // 3. Вход в аккаунт
          if (pathname === '/api/auth/login' && req.method === 'POST') {
            const { email, password } = await parseJsonBody(req)
            if (!email || !password) {
              return sendJson(res, 400, { error: 'Введите email и пароль' })
            }

            const cleanEmail = email.trim().toLowerCase()
            const user = db.prepare('SELECT id, name, email, password, phone, bike_model, registered_at FROM users WHERE email = ?').get(cleanEmail)

            if (!user) {
              return sendJson(res, 404, { error: 'Пользователь с таким email не найден' })
            }

            if (user.password !== password) {
              return sendJson(res, 401, { error: 'Неверный пароль' })
            }

            return sendJson(res, 200, {
              ok: true,
              user: {
                id: user.id,
                name: user.name,
                email: user.email,
                phone: user.phone,
                bikeModel: user.bike_model,
                registeredAt: user.registered_at
              }
            })
          }

          // 4. Обновление профиля аккаунта
          if (pathname === '/api/auth/profile' && req.method === 'PUT') {
            const { userId, name, bikeModel, phone } = await parseJsonBody(req)
            if (!userId) {
              return sendJson(res, 400, { error: 'userId обязателен' })
            }

            if (name && name.trim()) {
              const cleanName = name.trim()
              const existingName = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?) AND id != ?').get(cleanName, userId)
              if (existingName) {
                return sendJson(res, 409, { error: `Никнейм «${cleanName}» уже занят другим велосипедистом. Пожалуйста, выберите другой.` })
              }
            }

            db.prepare(`
              UPDATE users
              SET name = COALESCE(?, name),
                  bike_model = COALESCE(?, bike_model),
                  phone = COALESCE(?, phone)
              WHERE id = ?
            `).run(name ? name.trim() : null, bikeModel ? bikeModel.trim() : null, phone ? phone.trim() : null, userId)

            const updated = db.prepare('SELECT id, name, email, phone, bike_model, registered_at FROM users WHERE id = ?').get(userId)
            return sendJson(res, 200, {
              ok: true,
              user: {
                id: updated.id,
                name: updated.name,
                email: updated.email,
                phone: updated.phone,
                bikeModel: updated.bike_model,
                registeredAt: updated.registered_at
              }
            })
          }

          // 5. Получение всех маршрутов конкретного пользователя
          if (pathname === '/api/routes' && req.method === 'GET') {
            const userId = url.searchParams.get('userId')
            if (!userId) {
              return sendJson(res, 400, { error: 'userId обязателен' })
            }

            const rows = db.prepare(`
              SELECT id, user_id, start_point, finish_point, distance, time, summary,
                     used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at
              FROM routes
              WHERE user_id = ?
              ORDER BY created_at DESC
            `).all(userId)

            const routes = rows.map(r => ({
              id: r.id,
              start: JSON.parse(r.start_point),
              finish: JSON.parse(r.finish_point),
              distance: r.distance,
              time: r.time,
              summary: r.summary || '',
              usedBikeLanes: r.used_bike_lanes ? JSON.parse(r.used_bike_lanes) : [],
              bikeLaneDistance: r.bike_lane_distance || 0,
              coordinates: JSON.parse(r.coordinates),
              steps: r.steps ? JSON.parse(r.steps) : [],
              elevation: r.elevation ? JSON.parse(r.elevation) : null,
              createdAt: r.created_at
            }))

            return sendJson(res, 200, { ok: true, routes })
          }

          // 6. Сохранение маршрута в аккаунт в базе данных
          if (pathname === '/api/routes' && req.method === 'POST') {
            const body = await parseJsonBody(req)
            const { userId, start, finish, distance, time, summary, usedBikeLanes, bikeLaneDistance, coordinates, steps, elevation } = body

            if (!userId || !start || !finish || !coordinates) {
              return sendJson(res, 400, { error: 'Не все данные маршрута переданы' })
            }

            const routeId = 'rt_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)
            const createdAt = new Date().toISOString()

            db.prepare(`
              INSERT INTO routes (
                id, user_id, start_point, finish_point, distance, time, summary,
                used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              routeId,
              userId,
              JSON.stringify(start),
              JSON.stringify(finish),
              Number(distance) || 0,
              Number(time) || 0,
              summary || '',
              JSON.stringify(usedBikeLanes || []),
              Number(bikeLaneDistance) || 0,
              JSON.stringify(coordinates),
              JSON.stringify(steps || []),
              JSON.stringify(elevation || null),
              createdAt
            )

            const saved = {
              id: routeId,
              start,
              finish,
              distance,
              time,
              summary,
              usedBikeLanes,
              bikeLaneDistance,
              coordinates,
              steps,
              elevation,
              createdAt
            }

            return sendJson(res, 201, { ok: true, route: saved })
          }

          // 7. Удаление маршрута
          if (pathname.startsWith('/api/routes/') && req.method === 'DELETE') {
            const routeId = pathname.replace('/api/routes/', '')
            db.prepare('DELETE FROM routes WHERE id = ?').run(routeId)
            return sendJson(res, 200, { ok: true, deletedId: routeId })
          }

          next()
        } catch (err) {
          console.error('[VeloQuest DB Plugin Error]', err)
          sendJson(res, 500, { error: err.message })
        }
      })
    }
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), veloquestDatabasePlugin()],
  server: {
    host: '0.0.0.0',
    port: 5173
  }
})
