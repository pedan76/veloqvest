import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { sendVerificationEmail } from './mailer.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DB_FILE = path.join(__dirname, 'veloquest.sqlite')

// Инициализация базы данных SQLite
const db = new DatabaseSync(DB_FILE)

// Создание таблиц: пользователи и маршруты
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

console.log(`[VeloQuest DB] SQLite база данных готова: ${DB_FILE}`)

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webp': 'image/webp'
}

function serveStatic(req, res, pathname) {
  const distDir = path.join(__dirname, 'dist')
  if (!fs.existsSync(distDir)) {
    sendJson(res, 404, { error: 'dist/ не найден. Сначала выполните npm run build' })
    return
  }

  let safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '')
  let filePath = path.join(distDir, safePath === '/' ? 'index.html' : safePath)

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(distDir, 'index.html')
  }

  const ext = path.extname(filePath).toLowerCase()
  const contentType = MIME_TYPES[ext] || 'application/octet-stream'

  try {
    const content = fs.readFileSync(filePath)
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable'
    })
    res.end(content)
  } catch (e) {
    sendJson(res, 500, { error: 'Error reading file' })
  }
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  })
  res.end(JSON.stringify(data))
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', chunk => {
      body += chunk
    })
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch (e) {
        reject(e)
      }
    })
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    })
    res.end()
    return
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost:3001'}`)
  const pathname = url.pathname

  try {
    // 1. Статус базы данных
    if (pathname === '/api/status' && req.method === 'GET') {
      const usersCount = db.prepare('SELECT COUNT(*) as count FROM users').get().count
      const routesCount = db.prepare('SELECT COUNT(*) as count FROM routes').get().count
      sendJson(res, 200, { ok: true, usersCount, routesCount, dbFile: DB_FILE })
      return
    }

    // 2. Отправка проверочного кода на Email (Gmail)
    if (pathname === '/api/auth/send-code' && req.method === 'POST') {
      const { email, type, name } = await parseBody(req)
      if (!email) {
        sendJson(res, 400, { error: 'Email обязателен' })
        return
      }
      const cleanEmail = email.trim().toLowerCase()

      if (type === 'reset') {
        const user = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
        if (!user) {
          sendJson(res, 404, { error: 'Пользователь с таким email не найден' })
          return
        }
      } else if (type === 'register') {
        if (name && name.trim()) {
          const cleanName = name.trim()
          const existingName = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?)').get(cleanName)
          if (existingName) {
            sendJson(res, 409, { error: `Никнейм «${cleanName}» уже занят. Пожалуйста, выберите другой никнейм.` })
            return
          }
        }

        const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
        if (existing) {
          sendJson(res, 409, { error: 'Пользователь с таким email уже зарегистрирован' })
          return
        }
      }

      // Генерация 6-значного кода подтверждения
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

      console.log(`[VeloQuest Auth] Код подтверждения для ${cleanEmail}: ${code}`)

      // Реальная отправка письма на почту через nodemailer
      const mailResult = await sendVerificationEmail({ to: cleanEmail, code, type })

      if (!mailResult.sent) {
        sendJson(res, 500, {
          error: mailResult.error || 'Не удалось отправить письмо на почту. Проверьте настройки SMTP в файле .env'
        })
        return
      }

      sendJson(res, 200, {
        ok: true,
        message: `Письмо с 6-значным кодом отправлено на ${cleanEmail}. Проверьте папку «Входящие» или «Спам».`
      })
      return
    }

    // 2.1. Проверка введённого кода подтверждения
    if (pathname === '/api/auth/verify-code' && req.method === 'POST') {
      const { email, code } = await parseBody(req)
      if (!email || !code) {
        sendJson(res, 400, { error: 'Email и код обязательны' })
        return
      }
      const cleanEmail = email.trim().toLowerCase()
      const row = db.prepare('SELECT code, expires_at FROM verification_codes WHERE email = ?').get(cleanEmail)

      if (!row || row.code !== code.trim()) {
        sendJson(res, 400, { error: 'Неверный код подтверждения' })
        return
      }

      if (Date.now() > row.expires_at) {
        sendJson(res, 400, { error: 'Срок действия кода истёк. Запросите код заново' })
        return
      }

      sendJson(res, 200, { ok: true, message: 'Код подтверждён' })
      return
    }

    // 2.2. Сброс и восстановление пароля по проверочному коду
    if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
      const { email, code, newPassword } = await parseBody(req)
      if (!email || !code || !newPassword) {
        sendJson(res, 400, { error: 'Email, код и новый пароль обязательны' })
        return
      }
      const cleanEmail = email.trim().toLowerCase()
      const row = db.prepare('SELECT code, expires_at FROM verification_codes WHERE email = ?').get(cleanEmail)

      if (!row || row.code !== code.trim()) {
        sendJson(res, 400, { error: 'Неверный код подтверждения' })
        return
      }

      if (Date.now() > row.expires_at) {
        sendJson(res, 400, { error: 'Срок действия кода истёк. Запросите код заново' })
        return
      }

      if (!validatePassword(newPassword)) {
        sendJson(res, 400, { error: 'Пароль должен содержать минимум 8 символов, заглавную букву и цифру' })
        return
      }

      db.prepare('UPDATE users SET password = ? WHERE email = ?').run(newPassword, cleanEmail)
      db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)

      const user = db.prepare('SELECT id, name, email, phone, bike_model, registered_at FROM users WHERE email = ?').get(cleanEmail)

      sendJson(res, 200, {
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
      return
    }

    // 3. Регистрация нового аккаунта (с двухэтапной проверкой и строгим паролем)
    if (pathname === '/api/auth/register' && req.method === 'POST') {
      const { name, email, password, phone, bikeModel, code } = await parseBody(req)

      if (!name || !email || !password) {
        sendJson(res, 400, { error: 'Имя, email и пароль обязательны' })
        return
      }

      if (!validatePassword(password)) {
        sendJson(res, 400, { error: 'Пароль должен содержать минимум 8 символов, заглавную букву и цифру' })
        return
      }

      const cleanEmail = email.trim().toLowerCase()

      // Если передавался проверочный код — проверяем его
      if (code) {
        const row = db.prepare('SELECT code, expires_at FROM verification_codes WHERE email = ?').get(cleanEmail)
        if (!row || row.code !== code.trim()) {
          sendJson(res, 400, { error: 'Неверный код подтверждения' })
          return
        }
        if (Date.now() > row.expires_at) {
          sendJson(res, 400, { error: 'Срок действия кода подтверждения истёк' })
          return
        }
        db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)
      }

      const cleanName = name.trim()
      const existingName = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?)').get(cleanName)
      if (existingName) {
        sendJson(res, 409, { error: `Никнейм «${cleanName}» уже занят. Пожалуйста, выберите другой никнейм.` })
        return
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
      if (existing) {
        sendJson(res, 409, { error: 'Пользователь с таким email уже существует' })
        return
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

      sendJson(res, 201, { ok: true, user })
      return
    }

    // 3. Вход в существующий аккаунт
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const { email, password } = await parseBody(req)
      if (!email || !password) {
        sendJson(res, 400, { error: 'Введите email и пароль' })
        return
      }

      const cleanEmail = email.trim().toLowerCase()
      const user = db.prepare('SELECT id, name, email, password, phone, bike_model, registered_at FROM users WHERE email = ?').get(cleanEmail)

      if (!user) {
        sendJson(res, 404, { error: 'Пользователь с таким email не найден' })
        return
      }

      if (user.password !== password) {
        sendJson(res, 401, { error: 'Неверный пароль' })
        return
      }

      const safeUser = {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        bikeModel: user.bike_model,
        registeredAt: user.registered_at
      }

      sendJson(res, 200, { ok: true, user: safeUser })
      return
    }

    // 4. Обновление профиля аккаунта
    if (pathname === '/api/auth/profile' && req.method === 'PUT') {
      const { userId, name, bikeModel, phone } = await parseBody(req)
      if (!userId) {
        sendJson(res, 400, { error: 'userId обязателен' })
        return
      }

      if (name && name.trim()) {
        const cleanName = name.trim()
        const existingName = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?) AND id != ?').get(cleanName, userId)
        if (existingName) {
          sendJson(res, 409, { error: `Никнейм «${cleanName}» уже занят другим велосипедистом. Пожалуйста, выберите другой.` })
          return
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
      if (!updated) {
        sendJson(res, 404, { error: 'Пользователь не найден' })
        return
      }

      sendJson(res, 200, {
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
      return
    }

    // 5. Получение маршрутов текущего аккаунта
    if (pathname.startsWith('/api/routes') && req.method === 'GET') {
      const userId = url.searchParams.get('userId')
      if (!userId) {
        sendJson(res, 400, { error: 'userId обязателен в запросе' })
        return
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

      sendJson(res, 200, { ok: true, routes })
      return
    }

    // 6. Сохранение нового маршрута на аккаунт
    if (pathname === '/api/routes' && req.method === 'POST') {
      const routeData = await parseBody(req)
      const { userId, start, finish, distance, time, summary, usedBikeLanes, bikeLaneDistance, coordinates, steps, elevation } = routeData

      if (!userId || !start || !finish || !coordinates) {
        sendJson(res, 400, { error: 'Не все данные маршрута переданы' })
        return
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

      const savedRoute = {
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

      sendJson(res, 201, { ok: true, route: savedRoute })
      return
    }

    // 7. Удаление сохранённого маршрута
    if (pathname.startsWith('/api/routes/') && req.method === 'DELETE') {
      const routeId = pathname.replace('/api/routes/', '')
      db.prepare('DELETE FROM routes WHERE id = ?').run(routeId)
      sendJson(res, 200, { ok: true, deletedId: routeId })
      return
    }

    // Если это не API-запрос — отдаём статический файл React-приложения (SPA)
    serveStatic(req, res, pathname)
  } catch (err) {
    console.error('[VeloQuest Server Error]', err)
    sendJson(res, 500, { error: 'Internal Server Error', message: err.message })
  }
})

const PORT = process.env.PORT || 3001
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[VeloQuest Server] Сервер базы данных и сайта запущен: http://0.0.0.0:${PORT}`)
})
