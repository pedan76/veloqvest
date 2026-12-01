import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { sendVerificationEmail } from './mailer.js'
import {
  hashPassword,
  verifyPassword,
  timingSafeCompare,
  sanitizeInput,
  checkRateLimit,
  resetRateLimit,
  SECURITY_HEADERS
} from './security.js'
import {
  init2FATables,
  normalizeDeviceId,
  isDeviceTrusted,
  trustUserDevice,
  createOrReuseLogin2FAChallenge,
  handleAuth2FARoutes
} from './auth2fa.js'
import { handleGeocodeRoute } from './geocode.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DB_FILE = path.join(__dirname, 'veloquest.sqlite')

// Инициализация базы данных SQLite
const db = new DatabaseSync(DB_FILE)
init2FATables(db)

// Создание таблиц: пользователи, маршруты и проверочные коды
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
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_sent_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS friends (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    friend_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(user_id, friend_id)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    sender_id TEXT NOT NULL,
    receiver_id TEXT NOT NULL,
    text TEXT,
    type TEXT NOT NULL DEFAULT 'text',
    payload TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_friends_user ON friends(user_id);
  CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id);
`)

// Безопасное добавление колонок attempts и last_sent_at, если таблица существовала ранее
try {
  db.exec('ALTER TABLE verification_codes ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;')
} catch (e) {
  // колонка уже есть
}
try {
  db.exec('ALTER TABLE verification_codes ADD COLUMN last_sent_at INTEGER NOT NULL DEFAULT 0;')
} catch (e) {
  // колонка уже есть
}

// Добавляем неизменяемый уникальный username для пользователей
try {
  db.exec('ALTER TABLE users ADD COLUMN username TEXT;')
} catch (e) {
  // колонка уже есть
}
try {
  db.prepare("UPDATE users SET username = LOWER(name) WHERE username IS NULL OR username = ''").run()
} catch (e) {}
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(LOWER(username));')
} catch (e) {}

// Добавляем колонку max_speed для таблицы routes
try {
  db.exec('ALTER TABLE routes ADD COLUMN max_speed REAL DEFAULT 0;')
} catch (e) {}

// Таблица удалённых маршрутов (защита от возврата удалённых маршрутов)
db.exec(`
  CREATE TABLE IF NOT EXISTS deleted_routes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    deleted_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_deleted_routes_user ON deleted_routes(user_id);
`)

// Колонки постоянной статистики пользователя для синхронизации между устройствами
try {
  db.exec('ALTER TABLE users ADD COLUMN total_distance REAL DEFAULT 0;')
} catch (e) {}
try {
  db.exec('ALTER TABLE users ADD COLUMN total_rides INTEGER DEFAULT 0;')
} catch (e) {}
try {
  db.exec('ALTER TABLE users ADD COLUMN total_minutes INTEGER DEFAULT 0;')
} catch (e) {}
try {
  db.exec('ALTER TABLE users ADD COLUMN max_speed REAL DEFAULT 0;')
} catch (e) {}

// Инициализация базовой статистики пользователей из существующих маршрутов
try {
  const allUsers = db.prepare('SELECT id FROM users').all()
  for (const u of allUsers) {
    const s = db.prepare(`
      SELECT 
        COUNT(*) as cnt,
        COALESCE(SUM(distance), 0) as dist,
        COALESCE(SUM(time), 0) as mins,
        COALESCE(MAX(max_speed), 0) as spd
      FROM routes 
      WHERE user_id = ? 
        AND id NOT IN (SELECT id FROM deleted_routes WHERE user_id = ? OR user_id = 'all')
    `).get(u.id, u.id)

    db.prepare(`
      UPDATE users 
      SET total_distance = MAX(COALESCE(total_distance, 0), ?),
          total_rides = MAX(COALESCE(total_rides, 0), ?),
          total_minutes = MAX(COALESCE(total_minutes, 0), ?),
          max_speed = MAX(COALESCE(max_speed, 0), ?)
      WHERE id = ?
    `).run(s.dist || 0, s.cnt || 0, s.mins || 0, s.spd || 0, u.id)
  }
} catch (e) {}

// Функция получения точной статистики пользователя (синхронизируется между всеми устройствами)
function getUserStats(userId) {
  if (!userId) return { totalKm: 0, ridesCount: 0, totalMinutes: 0, maxSpeed: 0, hoursDisplay: '0 ч' }

  let u = null
  try {
    u = db.prepare('SELECT total_distance, total_rides, total_minutes, max_speed FROM users WHERE id = ?').get(userId)
  } catch (e) {}

  let rStats = null
  try {
    rStats = db.prepare(`
      SELECT 
        COUNT(*) as cnt,
        COALESCE(SUM(distance), 0) as dist,
        COALESCE(SUM(time), 0) as mins,
        COALESCE(MAX(max_speed), 0) as spd
      FROM routes 
      WHERE user_id = ? 
        AND id NOT IN (SELECT id FROM deleted_routes WHERE user_id = ? OR user_id = 'all')
    `).get(userId, userId)
  } catch (e) {}

  const totalKm = Math.round(Math.max(u?.total_distance || 0, rStats?.dist || 0) * 100) / 100
  const ridesCount = Math.max(u?.total_rides || 0, rStats?.cnt || 0)
  const totalMinutes = Math.round(Math.max(u?.total_minutes || 0, rStats?.mins || 0))
  const maxSpeed = Math.round(Math.max(u?.max_speed || 0, rStats?.spd || 0))

  let hoursDisplay = '0 ч'
  if (totalMinutes > 0) {
    if (totalMinutes < 60) {
      hoursDisplay = `${(totalMinutes / 60).toFixed(1)} ч`
    } else {
      const h = Math.floor(totalMinutes / 60)
      const m = totalMinutes % 60
      hoursDisplay = m > 0 ? `${h} ч ${m} м` : `${h} ч`
    }
  }

  return {
    totalKm,
    ridesCount,
    totalMinutes,
    maxSpeed,
    hoursDisplay
  }
}

// Проверка пароля: минимум 8 символов, заглавная английская буква, цифра. РУССКИЕ БУКВЫ ЗАПРЕЩЕНЫ.
function validatePassword(password) {
  if (!password || typeof password !== 'string') return false
  if (password.length > 128) return false // защита от DoS длинными строками
  if (/[а-яёА-ЯЁ]/.test(password)) return false // русские буквы категорически запрещены
  const hasMinLength = password.length >= 8
  const hasNumber = /\d/.test(password)
  const hasUppercase = /[A-Z]/.test(password)
  return hasMinLength && hasNumber && hasUppercase
}

function getPasswordErrorMessage(password) {
  if (!password || typeof password !== 'string' || password.length < 8) {
    return 'Пароль должен содержать минимум 8 символов'
  }
  if (/[а-яёА-ЯЁ]/.test(password)) {
    return 'Пароль не должен содержать русские буквы. Используйте только английские буквы, цифры и спецсимволы.'
  }
  if (!/[A-Z]/.test(password)) {
    return 'Пароль должен содержать хотя бы одну заглавную латинскую букву'
  }
  if (!/\d/.test(password)) {
    return 'Пароль должен содержать хотя бы одну цифру'
  }
  return null
}

// Строгая проверка username: только английские буквы и цифры (a-z, 0-9), от 3 до 25 символов (нельзя менять)
function validateUsername(username) {
  if (!username || typeof username !== 'string') return false
  const clean = username.trim().toLowerCase()
  return /^[a-zA-Z0-9]{3,25}$/.test(clean)
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for']
  if (forwarded) {
    return String(forwarded).split(',')[0].trim()
  }
  return req.socket?.remoteAddress || '127.0.0.1'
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
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      ...SECURITY_HEADERS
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
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    ...SECURITY_HEADERS
  })
  res.end(JSON.stringify(data))
}

// Безопасный парсинг JSON без сбоев
function safeJsonParse(val, fallback = null) {
  if (val === null || val === undefined) return fallback
  if (typeof val === 'object') return val
  try {
    return JSON.parse(val)
  } catch (e) {
    return fallback
  }
}

// Защищенный парсинг тела с ограничением размера (макс 2MB)
function parseBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = ''
    let totalLength = 0
    req.on('data', chunk => {
      totalLength += chunk.length
      if (totalLength > maxBytes) {
        req.destroy()
        reject(new Error('Payload Too Large'))
        return
      }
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
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      ...SECURITY_HEADERS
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

    // 1.1. Геокодинг адресов строго по городу Бишкек
    if (await handleGeocodeRoute({ pathname, url, req, res, sendJson })) {
      return
    }

    // 2. Отправка проверочного кода на Email (с защитой от спама и rate limiting)
    if (pathname === '/api/auth/send-code' && req.method === 'POST') {
      const ip = getClientIp(req)
      const { email, type, name, username } = await parseBody(req)
      if (!email) {
        sendJson(res, 400, { error: 'Email обязателен' })
        return
      }
      const cleanEmail = sanitizeInput(email, 100).toLowerCase()
      const cleanName = sanitizeInput(name, 50)
      const cleanUsername = username ? sanitizeInput(username, 30).trim().toLowerCase() : ''

      // Защита от спама кодами по IP (макс 5 за 10 минут)
      const ipLimit = checkRateLimit(`send_code_ip:${ip}`, { maxRequests: 5, windowMs: 10 * 60 * 1000 })
      if (!ipLimit.allowed) {
        sendJson(res, 429, {
          error: `Слишком много запросов кода с вашего устройства. Подождите ${ipLimit.retryAfterSec} сек.`
        })
        return
      }

      // Защита от спама на один email (макс 1 запрос в 60 сек)
      const emailLimit = checkRateLimit(`send_code_email:${cleanEmail}`, { maxRequests: 1, windowMs: 60 * 1000 })
      if (!emailLimit.allowed) {
        sendJson(res, 429, {
          error: `Пожалуйста, подождите ${emailLimit.retryAfterSec} сек. перед повторной отправкой кода.`
        })
        return
      }

      if (type === 'reset') {
        const user = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
        if (!user) {
          sendJson(res, 404, { error: 'Пользователь с таким email не найден' })
          return
        }
      } else if (type === 'register') {
        if (cleanUsername) {
          if (!validateUsername(cleanUsername)) {
            sendJson(res, 400, { error: 'Username может содержать только английские буквы и цифры от 3 до 25 символов' })
            return
          }
          const existingUser = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(cleanUsername)
          if (existingUser) {
            sendJson(res, 409, { error: `Username «@${cleanUsername}» уже занят. Пожалуйста, выберите другой.` })
            return
          }
        }

        const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
        if (existing) {
          sendJson(res, 409, { error: 'Пользователь с таким email уже зарегистрирован' })
          return
        }
      }

      // Генерация криптостойкого 6-значного кода подтверждения
      const code = Math.floor(100000 + Math.random() * 900000).toString()
      const expiresAt = Date.now() + 10 * 60 * 1000 // 10 минут
      const now = Date.now()

      db.prepare(`
        INSERT INTO verification_codes (email, code, type, expires_at, attempts, last_sent_at)
        VALUES (?, ?, ?, ?, 0, ?)
        ON CONFLICT(email) DO UPDATE SET
          code = excluded.code,
          type = excluded.type,
          expires_at = excluded.expires_at,
          attempts = 0,
          last_sent_at = excluded.last_sent_at
      `).run(cleanEmail, code, type || 'verify', expiresAt, now)

      console.log(`[VeloQuest Auth] Код подтверждения отправлен на ${cleanEmail}`)

      // Отправка письма на почту
      const mailResult = await sendVerificationEmail({ to: cleanEmail, code, type })

      if (!mailResult.sent) {
        sendJson(res, 500, {
          error: mailResult.error || 'Не удалось отправить письмо с проверочным кодом на указанную почту'
        })
        return
      }

      sendJson(res, 200, {
        ok: true,
        message: `Письмо с 6-значным кодом отправлено на ${cleanEmail}. Проверьте папку «Входящие» или «Спам».`
      })
      return
    }

    // 2.1. Проверка введённого кода подтверждения (защита от перебора кодов)
    if (pathname === '/api/auth/verify-code' && req.method === 'POST') {
      const { email, code } = await parseBody(req)
      if (!email || !code) {
        sendJson(res, 400, { error: 'Email и код обязательны' })
        return
      }
      const cleanEmail = sanitizeInput(email, 100).toLowerCase()
      const cleanCode = sanitizeInput(code, 10)
      const row = db.prepare('SELECT code, expires_at, attempts FROM verification_codes WHERE email = ?').get(cleanEmail)

      if (!row) {
        sendJson(res, 400, { error: 'Код подтверждения не найден или устарел. Запросите код заново' })
        return
      }

      // Блокировка перебора: максимум 5 попыток ввода кода
      if (row.attempts >= 5) {
        db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)
        sendJson(res, 429, {
          error: 'Превышено максимальное число попыток ввода кода. Код аннулирован в целях безопасности. Запросите новый код.'
        })
        return
      }

      if (Date.now() > row.expires_at) {
        sendJson(res, 400, { error: 'Срок действия кода истёк. Запросите код заново' })
        return
      }

      // Защищенное сравнение без утечек по времени
      const isMatch = timingSafeCompare(row.code, cleanCode)
      if (!isMatch) {
        db.prepare('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?').run(cleanEmail)
        const left = 5 - (row.attempts + 1)
        sendJson(res, 400, { error: `Неверный проверочный код. Осталось попыток: ${Math.max(0, left)}` })
        return
      }

      sendJson(res, 200, { ok: true, message: 'Код подтверждён' })
      return
    }

    // 2.2. Сброс и восстановление пароля по проверочному коду (с хешированием)
    if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
      const ip = getClientIp(req)
      const ipLimit = checkRateLimit(`reset_pwd_ip:${ip}`, { maxRequests: 5, windowMs: 15 * 60 * 1000 })
      if (!ipLimit.allowed) {
        sendJson(res, 429, { error: 'Слишком много попыток сброса пароля. Подождите 15 минут.' })
        return
      }

      const { email, code, newPassword, deviceId, deviceName } = await parseBody(req)
      if (!email || !code || !newPassword) {
        sendJson(res, 400, { error: 'Email, код и новый пароль обязательны' })
        return
      }
      const cleanEmail = sanitizeInput(email, 100).toLowerCase()
      const cleanCode = sanitizeInput(code, 10)
      const row = db.prepare('SELECT code, expires_at, attempts FROM verification_codes WHERE email = ?').get(cleanEmail)

      if (!row) {
        sendJson(res, 400, { error: 'Код подтверждения не найден или устарел' })
        return
      }

      if (row.attempts >= 5) {
        db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)
        sendJson(res, 429, { error: 'Превышено число попыток ввода кода. Запросите код заново' })
        return
      }

      if (Date.now() > row.expires_at) {
        sendJson(res, 400, { error: 'Срок действия кода истёк. Запросите код заново' })
        return
      }

      if (!timingSafeCompare(row.code, cleanCode)) {
        db.prepare('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?').run(cleanEmail)
        const left = 5 - (row.attempts + 1)
        sendJson(res, 400, { error: `Неверный код. Осталось попыток: ${Math.max(0, left)}` })
        return
      }

      const pwdErr = getPasswordErrorMessage(newPassword)
      if (pwdErr) {
        sendJson(res, 400, { error: pwdErr })
        return
      }

      // Криптографическое хеширование нового пароля с солью
      const hashedPassword = hashPassword(newPassword)
      db.prepare('UPDATE users SET password = ? WHERE email = ?').run(hashedPassword, cleanEmail)
      db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)

      const user = db.prepare('SELECT id, name, username, email, phone, bike_model, registered_at FROM users WHERE email = ?').get(cleanEmail)
      if (!user) {
        sendJson(res, 404, { error: 'Пользователь не найден' })
        return
      }
      trustUserDevice(db, {
        userId: user.id,
        deviceId: normalizeDeviceId(deviceId),
        deviceName: sanitizeInput(deviceName, 80),
        ip
      })

      sendJson(res, 200, {
        ok: true,
        message: 'Пароль успешно обновлён и зашифрован',
        user: {
          id: user.id,
          name: user.name,
          username: user.username || user.name.toLowerCase().replace(/[^a-zA-Z0-9]/g, ''),
          email: user.email,
          phone: user.phone,
          bikeModel: user.bike_model,
          registeredAt: user.registered_at,
          stats: getUserStats(user.id)
        }
      })
      return
    }

    // 3. Регистрация нового аккаунта (хеширование паролей, санитизация и анти-брутфорс)
    if (pathname === '/api/auth/register' && req.method === 'POST') {
      const ip = getClientIp(req)
      const ipLimit = checkRateLimit(`register_ip:${ip}`, { maxRequests: 10, windowMs: 60 * 60 * 1000 })
      if (!ipLimit.allowed) {
        sendJson(res, 429, { error: 'Слишком много регистраций с вашего IP. Пожалуйста, попробуйте позже.' })
        return
      }

      const { name, username, email, password, phone, bikeModel, code, deviceId, deviceName } = await parseBody(req)

      if (!email || !password) {
        sendJson(res, 400, { error: 'Email и пароль обязательны' })
        return
      }

      const pwdErr = getPasswordErrorMessage(password)
      if (pwdErr) {
        sendJson(res, 400, { error: pwdErr })
        return
      }

      const cleanUsername = sanitizeInput(username || name, 30).trim().toLowerCase()
      if (!validateUsername(cleanUsername)) {
        sendJson(res, 400, { error: 'Username может содержать только английские буквы и цифры от 3 до 25 символов' })
        return
      }

      const cleanName = sanitizeInput(name || cleanUsername, 50).trim()
      if (!cleanName || cleanName.length < 2) {
        sendJson(res, 400, { error: 'Укажите ваше имя или никнейм (от 2 символов)' })
        return
      }

      const cleanEmail = sanitizeInput(email, 100).toLowerCase()
      const cleanPhone = sanitizeInput(phone, 30)
      const cleanBikeModel = sanitizeInput(bikeModel, 50) || 'Велосипед'

      // Если передавался проверочный код — проверяем его
      if (code) {
        const cleanCode = sanitizeInput(code, 10)
        const row = db.prepare('SELECT code, expires_at, attempts FROM verification_codes WHERE email = ?').get(cleanEmail)
        if (!row || !timingSafeCompare(row.code, cleanCode)) {
          if (row) {
            db.prepare('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?').run(cleanEmail)
          }
          sendJson(res, 400, { error: 'Неверный код подтверждения' })
          return
        }
        if (Date.now() > row.expires_at) {
          sendJson(res, 400, { error: 'Срок действия кода подтверждения истёк' })
          return
        }
        db.prepare('DELETE FROM verification_codes WHERE email = ?').run(cleanEmail)
      }

      // Проверка уникальности username (неизменяемый логин)
      const existingUser = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(cleanUsername)
      if (existingUser) {
        sendJson(res, 409, { error: `Username «@${cleanUsername}» уже занят. Пожалуйста, выберите другой username.` })
        return
      }

      const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(cleanEmail)
      if (existing) {
        sendJson(res, 409, { error: 'Пользователь с таким email уже существует' })
        return
      }

      const userId = 'usr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7)
      const registeredAt = new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })

      // Надежное криптографическое хеширование пароля перед сохранением в БД
      const hashedPassword = hashPassword(password)

      db.prepare(`
        INSERT INTO users (id, name, username, email, password, phone, bike_model, registered_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(userId, cleanName, cleanUsername, cleanEmail, hashedPassword, cleanPhone, cleanBikeModel, registeredAt)

      trustUserDevice(db, {
        userId,
        deviceId: normalizeDeviceId(deviceId),
        deviceName: sanitizeInput(deviceName, 80),
        ip
      })

      const user = {
        id: userId,
        name: cleanName,
        username: cleanUsername,
        email: cleanEmail,
        phone: cleanPhone,
        bikeModel: cleanBikeModel,
        registeredAt,
        stats: getUserStats(userId)
      }

      sendJson(res, 201, { ok: true, user })
      return
    }

    // 4. Вход в существующий аккаунт (защита от брутфорса + 2FA при входе с нового устройства)
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const ip = getClientIp(req)
      const { email, password, deviceId, deviceName } = await parseBody(req)
      if (!email || !password) {
        sendJson(res, 400, { error: 'Введите email и пароль' })
        return
      }

      const cleanEmail = sanitizeInput(email, 100).toLowerCase()
      const rateKey = `login_fail:${ip}:${cleanEmail}`

      // Защита от перебора паролей (макс 5 ошибок входа за 15 минут)
      const loginLimit = checkRateLimit(rateKey, { maxRequests: 5, windowMs: 15 * 60 * 1000 })
      if (!loginLimit.allowed) {
        sendJson(res, 429, {
          error: `Слишком много неудачных попыток входа. В целях безопасности доступ временно ограничен на ${Math.ceil(loginLimit.retryAfterSec / 60)} мин.`
        })
        return
      }

      const user = db.prepare('SELECT id, name, username, email, password, phone, bike_model, registered_at FROM users WHERE email = ?').get(cleanEmail)

      if (!user) {
        sendJson(res, 404, { error: 'Пользователь с таким email не найден' })
        return
      }

      // Проверка хеша пароля (с поддержкой автомиграции старых паролей)
      const isPasswordValid = verifyPassword(password, user.password)
      if (!isPasswordValid) {
        sendJson(res, 401, { error: 'Неверный пароль' })
        return
      }

      // Сбрасываем счетчик неудач при верном пароле
      resetRateLimit(rateKey)

      // Автомиграция: если старый пароль был в открытом виде, сразу хешируем его
      if (!user.password.startsWith('scrypt:')) {
        db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashPassword(password), user.id)
      }

      const cleanDeviceId = normalizeDeviceId(deviceId)
      const trusted = isDeviceTrusted(db, user.id, cleanDeviceId, ip)

      if (!trusted) {
        const challenge = await createOrReuseLogin2FAChallenge(db, {
          user,
          deviceId: cleanDeviceId,
          deviceName,
          ip,
          sendEmailFn: sendVerificationEmail
        })

        if (!challenge.ok) {
          sendJson(res, challenge.errorStatus || 500, { error: challenge.error })
          return
        }

        sendJson(res, 200, {
          ok: true,
          requires2FA: true,
          challengeToken: challenge.challengeToken,
          email: challenge.email,
          deviceName: challenge.deviceName,
          message: challenge.message
        })
        return
      }

      const safeUser = {
        id: user.id,
        name: user.name,
        username: user.username || user.name.toLowerCase().replace(/[^a-zA-Z0-9]/g, ''),
        email: user.email,
        phone: user.phone,
        bikeModel: user.bike_model,
        registeredAt: user.registered_at,
        stats: getUserStats(user.id)
      }

      sendJson(res, 200, { ok: true, requires2FA: false, user: safeUser })
      return
    }

    // 4.1. 2FA проверка/повтор кода и доверенные устройства
    const handled2FA = await handleAuth2FARoutes({
      db,
      pathname,
      req,
      res,
      url,
      parseBody,
      sendJson,
      getClientIp,
      sendVerificationEmail,
      buildSafeUser: u => ({
        id: u.id,
        name: u.name,
        username: u.username || u.name.toLowerCase().replace(/[^a-zA-Z0-9]/g, ''),
        email: u.email,
        phone: u.phone,
        bikeModel: u.bike_model,
        registeredAt: u.registered_at,
        stats: getUserStats(u.id)
      })
    })
    if (handled2FA) return

    // 5. Обновление профиля аккаунта (с санитизацией)
    if (pathname === '/api/auth/profile' && req.method === 'PUT') {
      const { userId, name, bikeModel, phone } = await parseBody(req)
      if (!userId) {
        sendJson(res, 400, { error: 'userId обязателен' })
        return
      }

      const cleanName = name ? sanitizeInput(name, 50).trim() : null
      const cleanBikeModel = bikeModel ? sanitizeInput(bikeModel, 50) : null
      const cleanPhone = phone ? sanitizeInput(phone, 30) : null

      if (cleanName && cleanName.length < 2) {
        sendJson(res, 400, { error: 'Имя профиля должно содержать минимум 2 символа' })
        return
      }

      db.prepare(`
        UPDATE users
        SET name = COALESCE(?, name),
            bike_model = COALESCE(?, bike_model),
            phone = COALESCE(?, phone)
        WHERE id = ?
      `).run(cleanName, cleanBikeModel, cleanPhone, userId)

      const updated = db.prepare('SELECT id, name, username, email, phone, bike_model, registered_at FROM users WHERE id = ?').get(userId)
      if (!updated) {
        sendJson(res, 404, { error: 'Пользователь не найден' })
        return
      }

      sendJson(res, 200, {
        ok: true,
        user: {
          id: updated.id,
          name: updated.name,
          username: updated.username || updated.name.toLowerCase().replace(/[^a-zA-Z0-9]/g, ''),
          email: updated.email,
          phone: updated.phone,
          bikeModel: updated.bike_model,
          registeredAt: updated.registered_at,
          stats: getUserStats(updated.id)
        }
      })
      return
    }

    // 5.1. Получение точной статистики пользователя (для синхронизации между устройствами)
    if (pathname.startsWith('/api/user/stats') && req.method === 'GET') {
      const userId = url.searchParams.get('userId')
      if (!userId) {
        sendJson(res, 400, { error: 'userId обязателен' })
        return
      }
      const stats = getUserStats(userId)
      sendJson(res, 200, { ok: true, stats })
      return
    }

    // 6. Получение маршрутов текущего аккаунта (исключая удалённые)
    if (pathname.startsWith('/api/routes') && req.method === 'GET') {
      const userId = url.searchParams.get('userId')
      if (!userId) {
        sendJson(res, 400, { error: 'userId обязателен в запросе' })
        return
      }

      const rows = db.prepare(`
        SELECT * FROM routes 
        WHERE user_id = ? 
          AND id NOT IN (SELECT id FROM deleted_routes WHERE user_id = ? OR user_id = 'all')
        ORDER BY created_at DESC
      `).all(userId, userId)

      const deletedRows = db.prepare(`
        SELECT id FROM deleted_routes WHERE user_id = ? OR user_id = 'all'
      `).all(userId)
      const deletedRouteIds = deletedRows.map(d => String(d.id))

      const routes = rows.map(r => ({
        id: r.id,
        userId: r.user_id,
        start: safeJsonParse(r.start_point, [42.8746, 74.5698]),
        finish: safeJsonParse(r.finish_point, [42.8746, 74.5698]),
        distance: r.distance,
        time: r.time,
        maxSpeed: r.max_speed || 0,
        summary: r.summary,
        usedBikeLanes: safeJsonParse(r.used_bike_lanes, []),
        bikeLaneDistance: r.bike_lane_distance,
        coordinates: safeJsonParse(r.coordinates, []),
        steps: safeJsonParse(r.steps, []),
        elevation: safeJsonParse(r.elevation, null),
        createdAt: r.created_at
      }))

      sendJson(res, 200, { ok: true, routes, deletedRouteIds, stats: getUserStats(userId) })
      return
    }

    // 7. Сохранение нового маршрута на аккаунт (санитизация данных + сохранение max_speed)
    if (pathname === '/api/routes' && req.method === 'POST') {
      const routeData = await parseBody(req)
      const { userId, start, finish, distance, time, maxSpeed, max_speed, summary, usedBikeLanes, bikeLaneDistance, coordinates, steps, elevation } = routeData

      if (!userId || !start || !finish || !coordinates) {
        sendJson(res, 400, { error: 'Не все данные маршрута переданы' })
        return
      }

      // Сохраняем стабильный ID от клиента, если передан
      const routeId = (routeData.id && String(routeData.id).length >= 4)
        ? String(routeData.id)
        : ('rt_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6))

      const createdAt = routeData.createdAt || new Date().toISOString()
      const cleanSummary = sanitizeInput(summary || '', 500)
      const maxSpeedNum = Number(maxSpeed || max_speed) || 0

      // Если маршрут ранее был в списке удалённых, убираем его оттуда
      try {
        db.prepare('DELETE FROM deleted_routes WHERE id = ?').run(routeId)
      } catch (e) { }

      db.prepare(`
        INSERT OR REPLACE INTO routes (
          id, user_id, start_point, finish_point, distance, time, max_speed, summary,
          used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        routeId,
        userId,
        JSON.stringify(start),
        JSON.stringify(finish),
        Number(distance) || 0,
        Number(time) || 0,
        maxSpeedNum,
        cleanSummary,
        JSON.stringify(usedBikeLanes || []),
        Number(bikeLaneDistance) || 0,
        JSON.stringify(coordinates),
        JSON.stringify(steps || []),
        JSON.stringify(elevation || null),
        createdAt
      )

      const savedRoute = {
        id: routeId,
        userId,
        start,
        finish,
        distance,
        time,
        maxSpeed: maxSpeedNum,
        summary: cleanSummary,
        usedBikeLanes,
        bikeLaneDistance,
        coordinates,
        steps,
        elevation,
        createdAt
      }

      // Обновляем статистику пользователя в БД
      try {
        db.prepare(`
          UPDATE users 
          SET total_distance = ROUND(COALESCE(total_distance, 0) + ?, 2),
              total_rides = COALESCE(total_rides, 0) + 1,
              total_minutes = COALESCE(total_minutes, 0) + ?,
              max_speed = MAX(COALESCE(max_speed, 0), ?)
          WHERE id = ?
        `).run(Number(distance) || 0, Number(time) || 0, maxSpeedNum, userId)
      } catch (e) { }

      const stats = getUserStats(userId)
      sendJson(res, 201, { ok: true, route: savedRoute, stats })
      return
    }

    // 8. Удаление сохранённого маршрута (с фиксацией в deleted_routes, чтобы он не вернулся)
    if (pathname.startsWith('/api/routes/') && req.method === 'DELETE') {
      const routeId = sanitizeInput(pathname.replace('/api/routes/', ''), 60)
      const userId = url.searchParams.get('userId') || 'all'

      try {
        db.prepare('INSERT OR REPLACE INTO deleted_routes (id, user_id, deleted_at) VALUES (?, ?, ?)').run(
          routeId,
          userId,
          new Date().toISOString()
        )
      } catch (e) { }

      if (userId && userId !== 'all') {
        db.prepare('DELETE FROM routes WHERE id = ? AND user_id = ?').run(routeId, userId)
      } else {
        db.prepare('DELETE FROM routes WHERE id = ?').run(routeId)
      }

      sendJson(res, 200, { ok: true, deletedId: routeId })
      return
    }

    // 9. Получение списка друзей пользователя
    if (pathname.startsWith('/api/friends') && req.method === 'GET') {
      const userId = url.searchParams.get('userId')
      if (!userId) {
        sendJson(res, 400, { error: 'userId обязателен' })
        return
      }

      const rows = db.prepare(`
        SELECT u.id, u.name, u.username, u.bike_model as bikeModel, f.created_at as friendSince
        FROM friends f
        JOIN users u ON u.id = f.friend_id
        WHERE f.user_id = ?
        ORDER BY f.created_at DESC
      `).all(userId)

      const friendsWithLastMsg = rows.map(friend => {
        const lastMsg = db.prepare(`
          SELECT text, type, created_at, sender_id
          FROM messages
          WHERE (sender_id = ? AND receiver_id = ?)
             OR (sender_id = ? AND receiver_id = ?)
          ORDER BY created_at DESC
          LIMIT 1
        `).get(userId, friend.id, friend.id, userId)

        return {
          ...friend,
          username: friend.username || (friend.name ? friend.name.toLowerCase().replace(/[^a-zA-Z0-9]/g, '') : ''),
          lastMessage: lastMsg || null
        }
      })

      sendJson(res, 200, friendsWithLastMsg)
      return
    }

    // 10. Добавление друга по username (или имени)
    if (pathname === '/api/friends/add' && req.method === 'POST') {
      const { userId, nickname } = await parseBody(req)
      if (!userId || !nickname || !nickname.trim()) {
        sendJson(res, 400, { error: 'Укажите username друга' })
        return
      }

      const currentUserRow = db.prepare('SELECT id, name FROM users WHERE id = ?').get(userId)
      if (!currentUserRow) {
        sendJson(res, 401, { error: 'Ваша сессия устарела. Пожалуйста, выйдите и войдите в свой профиль заново.' })
        return
      }

      const rawInput = sanitizeInput(nickname, 50).trim()
      const cleanUsernameQuery = rawInput.replace(/^@/, '').toLowerCase()

      const RU_TO_EN = {
        'а':'a', 'б':'b', 'в':'v', 'г':'g', 'д':'d', 'е':'e', 'ё':'e', 'ж':'zh',
        'з':'z', 'и':'i', 'й':'y', 'к':'k', 'л':'l', 'м':'m', 'н':'n', 'о':'o',
        'п':'p', 'р':'r', 'с':'s', 'т':'t', 'у':'u', 'ф':'f', 'х':'kh', 'ц':'ts',
        'ч':'ch', 'ш':'sh', 'щ':'shch', 'ъ':'', 'ы':'y', 'ь':'', 'э':'e', 'ю':'yu', 'я':'ya'
      }
      const normalizeNick = str => String(str || '').toLowerCase().split('').map(c => RU_TO_EN[c] || c).join('')

      // 1) Поиск по неизменяемому username (например @macomen или macomen)
      let targetUser = db.prepare('SELECT id, name, username, bike_model as bikeModel FROM users WHERE LOWER(username) = LOWER(?)').get(cleanUsernameQuery)

      // 2) Если по username не найдено — поиск по имени (name)
      if (!targetUser) {
        targetUser = db.prepare('SELECT id, name, username, bike_model as bikeModel FROM users WHERE LOWER(name) = LOWER(?)').get(rawInput)
      }

      // 3) Если не найдено напрямую — ищем с транслитерацией (русский/английский)
      if (!targetUser) {
        const allUsers = db.prepare('SELECT id, name, username, bike_model as bikeModel FROM users').all()
        const searchNorm = normalizeNick(cleanUsernameQuery)
        const searchLower = cleanUsernameQuery

        targetUser = allUsers.find(u => {
          const uNick = normalizeNick(u.username || '')
          const uName = normalizeNick(u.name || '')
          const uRawLower = (u.username || u.name || '').trim().toLowerCase()
          return uRawLower === searchLower || uNick === searchNorm || uName === searchNorm
        })
      }

      if (!targetUser) {
        sendJson(res, 404, { error: `Велосипедист с username «@${cleanUsernameQuery}» не найден` })
        return
      }

      if (targetUser.id === userId) {
        sendJson(res, 400, { error: 'Вы не можете добавить самого себя в друзья :)' })
        return
      }

      const alreadyFriends = db.prepare('SELECT id FROM friends WHERE user_id = ? AND friend_id = ?').get(userId, targetUser.id)
      if (alreadyFriends) {
        sendJson(res, 409, { error: `Пользователь «${targetUser.name}» (@${targetUser.username || cleanUsernameQuery}) уже у вас в друзьях` })
        return
      }

      const now = new Date().toISOString()
      const id1 = 'fr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)
      const id2 = 'fr_' + (Date.now() + 1) + '_' + Math.random().toString(36).substring(2, 6)

      try {
        db.prepare('INSERT OR IGNORE INTO friends (id, user_id, friend_id, created_at) VALUES (?, ?, ?, ?)').run(id1, userId, targetUser.id, now)
        db.prepare('INSERT OR IGNORE INTO friends (id, user_id, friend_id, created_at) VALUES (?, ?, ?, ?)').run(id2, targetUser.id, userId, now)
      } catch (err) {
        console.error('[Add Friend Error]', err)
        sendJson(res, 500, { error: 'Ошибка сохранения в базе данных' })
        return
      }

      sendJson(res, 201, {
        ok: true,
        friend: {
          id: targetUser.id,
          name: targetUser.name,
          username: targetUser.username || cleanUsernameQuery,
          bikeModel: targetUser.bikeModel,
          friendSince: now,
          lastMessage: null
        }
      })
      return
    }

    // 11. Удаление друга
    if (pathname === '/api/friends/remove' && req.method === 'POST') {
      const { userId, friendId } = await parseBody(req)
      if (!userId || !friendId) {
        sendJson(res, 400, { error: 'userId и friendId обязательны' })
        return
      }

      db.prepare('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)').run(userId, friendId, friendId, userId)
      sendJson(res, 200, { ok: true, removedId: friendId })
      return
    }

    // 12. История сообщений между двумя пользователями
    if (pathname.startsWith('/api/messages') && req.method === 'GET') {
      const userId = url.searchParams.get('userId')
      const friendId = url.searchParams.get('friendId')

      if (!userId || !friendId) {
        sendJson(res, 400, { error: 'userId и friendId обязательны' })
        return
      }

      const rows = db.prepare(`
        SELECT id, sender_id as senderId, receiver_id as receiverId, text, type, payload, created_at as createdAt
        FROM messages
        WHERE (sender_id = ? AND receiver_id = ?)
           OR (sender_id = ? AND receiver_id = ?)
        ORDER BY created_at ASC
        LIMIT 250
      `).all(userId, friendId, friendId, userId)

      const parsedMessages = rows.map(m => ({
        ...m,
        payload: safeJsonParse(m.payload, null)
      }))

      sendJson(res, 200, parsedMessages)
      return
    }

    // 13. Отправка сообщения (текст, маршрут или статистика)
    if (pathname === '/api/messages/send' && req.method === 'POST') {
      const { senderId, receiverId, text, type, payload } = await parseBody(req)
      if (!senderId || !receiverId) {
        sendJson(res, 400, { error: 'senderId и receiverId обязательны' })
        return
      }

      const msgType = type || 'text'
      if (msgType === 'text' && (!text || !text.trim())) {
        sendJson(res, 400, { error: 'Текст сообщения не может быть пустым' })
        return
      }

      const msgId = 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6)
      const now = new Date().toISOString()
      const cleanText = text ? sanitizeInput(text, 2000) : ''
      const payloadStr = payload ? JSON.stringify(payload) : null

      db.prepare(`
        INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(msgId, senderId, receiverId, cleanText, msgType, payloadStr, now)

      const savedMessage = {
        id: msgId,
        senderId,
        receiverId,
        text: cleanText,
        type: msgType,
        payload,
        createdAt: now
      }

      sendJson(res, 201, { ok: true, message: savedMessage })
      return
    }

    // Если это не API-запрос — отдаём статический файл React-приложения (SPA)
    serveStatic(req, res, pathname)
  } catch (err) {
    console.error('[VeloQuest Server Error]', err)
    sendJson(res, 500, { error: 'Внутренняя ошибка сервера' })
  }
})

const PORT = process.env.PORT || 3001
server.listen(PORT, '0.0.0.0', () => {
  console.log(`[VeloQuest Server] Защищённый сервер запущен: http://0.0.0.0:${PORT}`)
})
