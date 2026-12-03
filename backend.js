import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import {
  hashPasswordAsync,
  verifyPasswordAsync,
  needsPasswordRehash,
  timingSafeCompare,
  sanitizeInput,
  normalizeEmail,
  isValidEmail,
  generateSecureCode,
  generateSessionToken,
  hashToken,
  signValue,
  verifySignedValue,
  parseCookies,
  serializeCookie,
  isSecureRequest,
  getClientIp,
  getAllowedOrigins,
  createRateLimiter,
  SECURITY_HEADERS,
  API_CSP
} from './security.js'
import { sendVerificationEmail } from './mailer.js'
import {
  init2FATables,
  isDeviceTrusted,
  trustUserDevice,
  createOrReuseLogin2FAChallenge,
  handleAuth2FARoutes
} from './auth2fa.js'
import { handleGeocodeRoute } from './geocode.js'
import { createVerifiedBackup, verifySqliteIntegrity } from './dbBackup.js'
import { logStructured } from './logger.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const SESSION_COOKIE = 'vq_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const CODE_TTL_MS = 10 * 60 * 1000
const CODE_RESEND_COOLDOWN_MS = 45 * 1000
const MAX_CODE_ATTEMPTS = 5
const DEFAULT_BODY_LIMIT = 64 * 1024
const LARGE_BODY_LIMIT = 2 * 1024 * 1024

export function resolveDatabasePath(explicitPath = '') {
  if (explicitPath) return explicitPath
  if (process.env.DB_PATH) return process.env.DB_PATH
  const renderDiskDir = process.env.RENDER_DISK_PATH || '/var/data'
  if (process.platform !== 'win32' && fs.existsSync(renderDiskDir)) {
    try {
      fs.accessSync(renderDiskDir, fs.constants.W_OK)
      return path.join(renderDiskDir, 'veloquest.sqlite')
    } catch {
      // Fall through to local file path
    }
  }
  return path.join(__dirname, 'veloquest.sqlite')
}

function safeJsonParse(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function sanitizeUser(user) {
  if (!user) return null
  const settings = safeJsonParse(user.settings_json, { theme: 'light', routeMode: 'comfortable' })
  return {
    id: user.id,
    name: user.name,
    username: user.username || user.name,
    email: user.email,
    phone: user.phone || '',
    bikeModel: user.bike_model || '',
    settings: {
      theme: settings?.theme === 'dark' ? 'dark' : 'light',
      routeMode: ['bikelanes', 'comfortable', 'fast'].includes(settings?.routeMode) ? settings.routeMode : 'comfortable'
    },
    registeredAt: user.registered_at
  }
}

function sanitizePublicFriend(row) {
  return {
    id: row.id,
    name: row.name,
    username: row.username || row.name,
    bikeModel: row.bike_model || '',
    total_distance: Number(row.total_distance) || 0,
    total_rides: Number(row.total_rides) || 0,
    total_minutes: Number(row.total_minutes) || 0,
    max_speed: Number(row.max_speed) || 0
  }
}

function validateCoordinatesArray(coords) {
  if (!Array.isArray(coords) || coords.length < 2 || coords.length > 25000) return null
  const normalized = []
  for (const pt of coords) {
    if (!Array.isArray(pt) || pt.length < 2) return null
    const lat = Number(pt[0])
    const lon = Number(pt[1])
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      return null
    }
    normalized.push([lat, lon])
  }
  return normalized
}

function validateMessagePayload(type, rawPayload) {
  if (type === 'text') return null
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) return null

  if (type === 'route') {
    const startPoint = sanitizeInput(String(rawPayload.startPoint || rawPayload.start || ''), 160)
    const finishPoint = sanitizeInput(String(rawPayload.finishPoint || rawPayload.finish || ''), 160)
    const distance = Math.max(0, Math.min(1000, Number(rawPayload.distance) || 0))
    const time = Math.max(0, Math.min(10000, Math.round(Number(rawPayload.time) || 0)))
    const summary = sanitizeInput(String(rawPayload.summary || ''), 200)
    return { startPoint, finishPoint, distance, time, summary }
  }

  if (type === 'stats') {
    return {
      total_distance: Math.max(0, Math.min(500000, Number(rawPayload.total_distance) || 0)),
      total_rides: Math.max(0, Math.min(100000, Math.round(Number(rawPayload.total_rides) || 0))),
      total_minutes: Math.max(0, Math.min(10000000, Math.round(Number(rawPayload.total_minutes) || 0))),
      max_speed: Math.max(0, Math.min(150, Number(rawPayload.max_speed) || 0))
    }
  }
  return null
}

function initDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
  }
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      phone TEXT,
      bike_model TEXT,
      registered_at TEXT NOT NULL,
      username TEXT,
      total_distance REAL DEFAULT 0,
      total_rides INTEGER DEFAULT 0,
      total_minutes INTEGER DEFAULT 0,
      max_speed REAL DEFAULT 0
    );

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
      max_speed REAL DEFAULT 0,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS verification_codes (
      email TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      type TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_sent_at INTEGER NOT NULL DEFAULT 0,
      verified INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS friends (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      friend_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, friend_id),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(friend_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      sender_id TEXT NOT NULL,
      receiver_id TEXT NOT NULL,
      text TEXT,
      type TEXT NOT NULL DEFAULT 'text',
      payload TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(sender_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY(receiver_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS deleted_routes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT,
      device_name TEXT,
      ip TEXT,
      created_at TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)

  // Safe additive column migrations for existing databases
  const safeAlters = [
    'ALTER TABLE users ADD COLUMN username TEXT',
    'ALTER TABLE users ADD COLUMN settings_json TEXT',
    'ALTER TABLE users ADD COLUMN total_distance REAL DEFAULT 0',
    'ALTER TABLE users ADD COLUMN total_rides INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN total_minutes INTEGER DEFAULT 0',
    'ALTER TABLE users ADD COLUMN max_speed REAL DEFAULT 0',
    'ALTER TABLE routes ADD COLUMN max_speed REAL DEFAULT 0',
    'ALTER TABLE verification_codes ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE verification_codes ADD COLUMN last_sent_at INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE verification_codes ADD COLUMN verified INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE friends ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted'",
    'ALTER TABLE friends ADD COLUMN initiator_id TEXT',
    'ALTER TABLE messages ADD COLUMN client_msg_id TEXT'
  ]
  for (const sql of safeAlters) {
    try {
      db.exec(sql)
    } catch {
      // Column already exists
    }
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_name_lower ON users(LOWER(name));
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(LOWER(username));
    CREATE INDEX IF NOT EXISTS idx_routes_user_created ON routes(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_friends_user ON friends(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_friends_target ON friends(friend_id, status);
    CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_messages_receiver_pair ON messages(receiver_id, sender_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_dedup ON messages(sender_id, client_msg_id) WHERE client_msg_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_deleted_routes_user ON deleted_routes(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
  `)

  init2FATables(db)
  return db
}

function getOrCreateSessionSecret(db) {
  const envSecret = String(process.env.SESSION_SECRET || '').trim()
  if (envSecret && envSecret.length >= 24 && !envSecret.startsWith('change-this-to')) {
    return envSecret
  }
  const existing = db.prepare("SELECT value FROM app_settings WHERE key = 'session_secret'").get()
  if (existing?.value && existing.value.length >= 32) {
    return existing.value
  }
  const generated = generateSessionToken(48)
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('session_secret', ?)").run(generated)
  return generated
}

export function createDatabaseBackup(db, dbPath, backupDir = '') {
  return createVerifiedBackup(db, dbPath, backupDir)
}

export function createVeloquestBackend(options = {}) {
  const dbPath = resolveDatabasePath(options.dbPath)
  const db = initDatabase(dbPath)
  const sessionSecret = getOrCreateSessionSecret(db)
  const sendMail = options.sendMail || sendVerificationEmail
  const isDev = Boolean(options.isDev)
  const { checkRateLimit, resetRateLimit } = createRateLimiter()
  let backupTimer = null

  function runInTransaction(fn) {
    let attempts = 0
    while (true) {
      try {
        db.exec('BEGIN IMMEDIATE')
        try {
          const result = fn()
          db.exec('COMMIT')
          return result
        } catch (innerErr) {
          try {
            db.exec('ROLLBACK')
          } catch {}
          throw innerErr
        }
      } catch (err) {
        if ((err?.code === 'SQLITE_BUSY' || /database is locked/i.test(err?.message || '')) && attempts < 3) {
          attempts += 1
          continue
        }
        throw err
      }
    }
  }

  if (options.autoBackup !== false && dbPath !== ':memory:') {
    const resolvedBackupDir = path.resolve(
      options.backupDir || process.env.BACKUP_DIR || path.join(path.dirname(path.resolve(dbPath)), '.backups')
    )
    let shouldBackup = true
    try {
      if (fs.existsSync(resolvedBackupDir)) {
        const latest = fs.readdirSync(resolvedBackupDir).filter((f) => f.endsWith('.sqlite')).sort().pop()
        if (latest) {
          const stat = fs.statSync(path.join(resolvedBackupDir, latest))
          if (Date.now() - stat.mtimeMs < 6 * 60 * 60 * 1000) shouldBackup = false
        }
      }
    } catch {}
    if (shouldBackup) createVerifiedBackup(db, dbPath, resolvedBackupDir)

    backupTimer = setInterval(() => {
      createVerifiedBackup(db, dbPath, resolvedBackupDir)
    }, 6 * 60 * 60 * 1000)
    if (typeof backupTimer.unref === 'function') backupTimer.unref()
  }

  function syncUserStatsFromRides(userId) {
    const agg = db
      .prepare(
        `SELECT
           COUNT(*) as rides,
           COALESCE(SUM(distance), 0) as dist,
           COALESCE(SUM(time), 0) as mins,
           COALESCE(MAX(max_speed), 0) as top_speed
         FROM routes
         WHERE user_id = ? AND (id LIKE 'ride_%' OR summary LIKE 'Заезд%')`
      )
      .get(userId)

    const rides = Number(agg?.rides) || 0
    const dist = Math.round((Number(agg?.dist) || 0) * 100) / 100
    const mins = Math.round(Number(agg?.mins) || 0)
    const maxSpeed = Math.round((Number(agg?.top_speed) || 0) * 10) / 10

    db.prepare(
      'UPDATE users SET total_distance = ?, total_rides = ?, total_minutes = ?, max_speed = ? WHERE id = ?'
    ).run(dist, rides, mins, maxSpeed, userId)
  }

  function getUserStats(userId) {
    const row = db
      .prepare('SELECT total_distance, total_rides, total_minutes, max_speed FROM users WHERE id = ?')
      .get(userId)
    return {
      total_distance: Number(row?.total_distance) || 0,
      total_rides: Number(row?.total_rides) || 0,
      total_minutes: Number(row?.total_minutes) || 0,
      max_speed: Number(row?.max_speed) || 0
    }
  }

  function buildCorsHeaders(req) {
    const origin = String(req?.headers?.origin || '').trim()
    const headers = {}
    if (origin && getAllowedOrigins(req).has(origin)) {
      headers['Access-Control-Allow-Origin'] = origin
      headers['Access-Control-Allow-Credentials'] = 'true'
      headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, DELETE, OPTIONS'
      headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Requested-With, X-Device-Id, X-Device-Name'
      headers['Vary'] = 'Origin'
    }
    return headers
  }

  function sendJson(res, statusCode, data, extraHeaders = {}, req = null) {
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': API_CSP,
      ...SECURITY_HEADERS,
      ...buildCorsHeaders(req),
      ...extraHeaders
    }
    res.writeHead(statusCode, headers)
    res.end(JSON.stringify(data))
  }

  function parseBody(req, maxBytes = DEFAULT_BODY_LIMIT) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      req.on('data', (chunk) => {
        total += chunk.length
        if (total > maxBytes) {
          req.destroy()
          const err = new Error('Payload too large')
          err.statusCode = 413
          reject(err)
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (!chunks.length) return resolve({})
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8'))
          resolve(parsed && typeof parsed === 'object' ? parsed : {})
        } catch {
          const err = new Error('Invalid JSON body')
          err.statusCode = 400
          reject(err)
        }
      })
      req.on('error', reject)
    })
  }

  function issueSession(req, user, { deviceId = '', deviceName = '', extraCookies = [] } = {}) {
    const nowMs = Date.now()
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowMs)

    const rawToken = generateSessionToken(32)
    const tokenHash = hashToken(rawToken)
    const nowIso = new Date(nowMs).toISOString()
    const expiresAt = nowMs + SESSION_TTL_MS

    db.prepare(
      'INSERT INTO sessions (token_hash, user_id, device_id, device_name, ip, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(
      tokenHash,
      user.id,
      String(deviceId || '').slice(0, 128),
      sanitizeInput(deviceName || '', 120),
      getClientIp(req),
      nowIso,
      expiresAt,
      nowIso
    )

    const signedSession = signValue(rawToken, sessionSecret)
    const sessionCookie = serializeCookie(SESSION_COOKIE, signedSession, {
      maxAge: Math.floor(SESSION_TTL_MS / 1000),
      httpOnly: true,
      sameSite: 'Lax',
      secure: isSecureRequest(req)
    })
    return {
      rawToken,
      setCookies: [sessionCookie, ...extraCookies]
    }
  }

  function getSession(req) {
    let rawToken = null
    const authHeader = String(req.headers.authorization || '')
    if (authHeader.startsWith('Bearer ')) {
      const candidate = authHeader.slice(7).trim()
      rawToken = verifySignedValue(candidate, sessionSecret) || candidate
    } else {
      const cookies = parseCookies(req)
      if (cookies[SESSION_COOKIE]) {
        rawToken = verifySignedValue(cookies[SESSION_COOKIE], sessionSecret)
      }
    }
    if (!rawToken) return null

    const tokenHash = hashToken(rawToken)
    const row = db
      .prepare('SELECT s.token_hash, s.expires_at, s.last_seen_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?')
      .get(tokenHash)

    if (!row || Date.now() > Number(row.expires_at)) {
      if (row) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
      return null
    }

    const lastSeenMs = Date.parse(row.last_seen_at || '') || 0
    if (Date.now() - lastSeenMs > 5 * 60 * 1000) {
      db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?').run(new Date().toISOString(), tokenHash)
    }
    return { tokenHash, user: row }
  }

  function requireAuth(req, res) {
    const session = getSession(req)
    if (!session) {
      sendJson(res, 401, { error: 'Требуется авторизация.' }, {}, req)
      return null
    }
    return session
  }

  function areMutualFriends(userA, userB) {
    if (!userA || !userB || userA === userB) return false
    const fwd = db
      .prepare("SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ? AND (status = 'accepted' OR status IS NULL)")
      .get(userA, userB)
    const rev = db
      .prepare("SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ? AND (status = 'accepted' OR status IS NULL)")
      .get(userB, userA)
    return Boolean(fwd && rev)
  }

  function isCsrfOriginValid(req) {
    const method = String(req.method || 'GET').toUpperCase()
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true

    const allowed = getAllowedOrigins(req)
    const origin = String(req.headers.origin || '').trim()
    if (origin) return allowed.has(origin)

    const referer = String(req.headers.referer || '').trim()
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin
        return allowed.has(refOrigin)
      } catch {
        return false
      }
    }
    return true
  }

  function parseEndpointCoord(raw, fallbackCoord = null) {
    const parsed = safeJsonParse(raw, null)
    if (Array.isArray(parsed) && parsed.length >= 2 && Number.isFinite(Number(parsed[0])) && Number.isFinite(Number(parsed[1]))) {
      return [Number(parsed[0]), Number(parsed[1])]
    }
    return fallbackCoord
  }

  function formatRouteRow(r) {
    const coords = safeJsonParse(r.coordinates, [])
    const startCoord = parseEndpointCoord(r.start_point, coords[0] || null)
    const finishCoord = parseEndpointCoord(r.finish_point, coords[coords.length - 1] || null)
    const startPointLabel = String(r.start_point || '').trim().startsWith('[')
      ? 'Точка А'
      : (r.start_point || 'Точка А')
    const finishPointLabel = String(r.finish_point || '').trim().startsWith('[')
      ? 'Точка Б'
      : (r.finish_point || 'Точка Б')

    return {
      id: r.id,
      userId: r.user_id,
      start: startCoord,
      finish: finishCoord,
      startPoint: startPointLabel,
      finishPoint: finishPointLabel,
      distance: Number(r.distance) || 0,
      time: Number(r.time) || 0,
      summary: r.summary || '',
      usedBikeLanes: safeJsonParse(r.used_bike_lanes, []),
      bikeLaneDistance: Number(r.bike_lane_distance) || 0,
      coordinates: coords,
      steps: safeJsonParse(r.steps, []),
      elevation: safeJsonParse(r.elevation, null),
      maxSpeed: Number(r.max_speed) || 0,
      createdAt: r.created_at
    }
  }

  async function handleApiRequest(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (!pathname.startsWith('/api')) return false

    const ip = getClientIp(req)
    const jsonSend = (r, status, payload, extraHeaders = {}) => sendJson(r, status, payload, extraHeaders, req)

    if (req.method === 'OPTIONS') {
      const cors = buildCorsHeaders(req)
      if (!cors['Access-Control-Allow-Origin'] && req.headers.origin) {
        res.writeHead(403, SECURITY_HEADERS)
        res.end()
        return true
      }
      res.writeHead(204, { ...SECURITY_HEADERS, ...cors })
      res.end()
      return true
    }

    if (!isCsrfOriginValid(req)) {
      jsonSend(res, 403, { error: 'Запрос отклонён политикой безопасности источника (CSRF).' })
      return true
    }

    try {
      // Delegate geocode & routing proxy endpoints
      if (await handleGeocodeRoute({ pathname, url, req, res, sendJson: jsonSend, checkRateLimit, ip })) {
        return true
      }

      // Delegate 2FA & trusted device management
      if (
        await handleAuth2FARoutes({
          pathname,
          req,
          res,
          db,
          ip,
          secret: sessionSecret,
          parseBody,
          sendJson: jsonSend,
          requireAuth,
          sanitizeUser,
          issueSession,
          syncUserStatsFromRides,
          getUserStats
        })
      ) {
        return true
      }

      // GET /api/status — fast sanitized liveness check
      if (pathname === '/api/status' && req.method === 'GET') {
        jsonSend(res, 200, {
          ok: true,
          service: 'VeloQuest API',
          timestamp: new Date().toISOString()
        })
        return true
      }

      // GET /api/health and /api/ready — DB readiness probe without leaking FS paths
      if ((pathname === '/api/health' || pathname === '/api/ready') && req.method === 'GET') {
        try {
          const probe = db.prepare('SELECT 1 as ok').get()
          const tableCheck = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get()
          const ready = Boolean(probe?.ok === 1 && tableCheck)
          if (!ready) {
            jsonSend(res, 503, { ok: false, dbReady: false, error: 'База данных не готова.' })
            return true
          }
          jsonSend(res, 200, {
            ok: true,
            dbReady: true,
            service: 'VeloQuest API',
            timestamp: new Date().toISOString()
          })
          return true
        } catch (err) {
          logStructured('error', 'db_readiness_failed', { error: err.message })
          jsonSend(res, 503, { ok: false, dbReady: false, error: 'База данных временно недоступна.' })
          return true
        }
      }

      // POST /api/auth/send-code
      if (pathname === '/api/auth/send-code' && req.method === 'POST') {
        const rlIp = checkRateLimit(`send_code_ip:${ip}`, 8, 10 * 60 * 1000)
        if (!rlIp.allowed) {
          jsonSend(res, 429, { error: `Слишком много запросов. Подождите ${rlIp.retryAfterSec} сек.` })
          return true
        }

        const body = await parseBody(req)
        const email = normalizeEmail(body.email)
        const type = body.type === 'reset' ? 'reset' : 'register'
        const name = sanitizeInput(body.name || '', 80)
        const username = sanitizeInput(body.username || '', 40)

        if (!isValidEmail(email)) {
          jsonSend(res, 400, { error: 'Укажите корректный email.' })
          return true
        }

        const rlEmail = checkRateLimit(`send_code_em:${email}`, 4, 10 * 60 * 1000)
        if (!rlEmail.allowed) {
          jsonSend(res, 429, { error: `Повторная отправка доступна через ${rlEmail.retryAfterSec} сек.` })
          return true
        }

        const existingEmail = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(email)
        if (type === 'register' && existingEmail) {
          jsonSend(res, 409, { error: 'Пользователь с таким email уже зарегистрирован.' })
          return true
        }
        if (type === 'reset' && !existingEmail) {
          jsonSend(res, 404, { error: 'Пользователь с таким email не найден.' })
          return true
        }

        if (type === 'register' && (name || username)) {
          if (name) {
            const dupName = db.prepare('SELECT id FROM users WHERE LOWER(name) = ?').get(name.toLowerCase())
            if (dupName) {
              jsonSend(res, 409, { error: 'Это имя пользователя уже занято.' })
              return true
            }
          }
          if (username) {
            const dupNick = db.prepare('SELECT id FROM users WHERE LOWER(username) = ? OR LOWER(name) = ?').get(username.toLowerCase(), username.toLowerCase())
            if (dupNick) {
              jsonSend(res, 409, { error: 'Этот никнейм уже занят.' })
              return true
            }
          }
        }

        const now = Date.now()
        const prev = db.prepare('SELECT last_sent_at FROM verification_codes WHERE email = ?').get(email)
        if (prev && now - Number(prev.last_sent_at || 0) < CODE_RESEND_COOLDOWN_MS) {
          const waitSec = Math.ceil((CODE_RESEND_COOLDOWN_MS - (now - Number(prev.last_sent_at || 0))) / 1000)
          jsonSend(res, 429, { error: `Подождите ${waitSec} сек. перед новой отправкой кода.` })
          return true
        }

        const code = generateSecureCode(6)
        const mailRes = await sendMail({
          to: email,
          code,
          type,
          name
        })
        if (!mailRes.sent) {
          jsonSend(res, 503, { error: mailRes.error || 'Не удалось отправить письмо с кодом.' })
          return true
        }

        db.prepare(
          `INSERT INTO verification_codes (email, code, type, expires_at, attempts, last_sent_at, verified)
           VALUES (?, ?, ?, ?, 0, ?, 0)
           ON CONFLICT(email) DO UPDATE SET
             code = excluded.code,
             type = excluded.type,
             expires_at = excluded.expires_at,
             attempts = 0,
             last_sent_at = excluded.last_sent_at,
             verified = 0`
        ).run(email, code, type, now + CODE_TTL_MS, now)

        jsonSend(res, 200, { ok: true, message: 'Код отправлен на email.' })
        return true
      }

      // POST /api/auth/verify-code
      if (pathname === '/api/auth/verify-code' && req.method === 'POST') {
        const rl = checkRateLimit(`verify_code:${ip}`, 15, 10 * 60 * 1000)
        if (!rl.allowed) {
          jsonSend(res, 429, { error: `Слишком много попыток. Подождите ${rl.retryAfterSec} сек.` })
          return true
        }

        const body = await parseBody(req)
        const email = normalizeEmail(body.email)
        const code = String(body.code || '').trim()
        if (!isValidEmail(email) || !code) {
          jsonSend(res, 400, { error: 'Укажите email и код подтверждения.' })
          return true
        }

        const row = db.prepare('SELECT * FROM verification_codes WHERE email = ?').get(email)
        if (!row) {
          jsonSend(res, 400, { error: 'Код не найден. Запросите новый код.' })
          return true
        }
        if (Date.now() > Number(row.expires_at)) {
          db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          jsonSend(res, 400, { error: 'Срок действия кода истёк.' })
          return true
        }
        if (Number(row.attempts || 0) >= MAX_CODE_ATTEMPTS) {
          db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          jsonSend(res, 429, { error: 'Превышено количество неверных попыток.' })
          return true
        }
        if (!timingSafeCompare(row.code, code)) {
          db.prepare('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?').run(email)
          jsonSend(res, 400, { error: 'Неверный код подтверждения.' })
          return true
        }

        db.prepare('UPDATE verification_codes SET verified = 1, expires_at = ? WHERE email = ?')
          .run(Date.now() + 15 * 60 * 1000, email)
        resetRateLimit(`verify_code:${ip}`)
        jsonSend(res, 200, { ok: true })
        return true
      }

      // POST /api/auth/register — mandatory email verification enforced server-side
      if (pathname === '/api/auth/register' && req.method === 'POST') {
        const rl = checkRateLimit(`register:${ip}`, 8, 15 * 60 * 1000)
        if (!rl.allowed) {
          jsonSend(res, 429, { error: `Слишком много попыток регистрации. Подождите ${rl.retryAfterSec} сек.` })
          return true
        }

        const body = await parseBody(req)
        const name = sanitizeInput(body.name || '', 80)
        const rawUsername = sanitizeInput(body.username || body.name || '', 40)
        const username = rawUsername.replace(/\s+/g, '_')
        const email = normalizeEmail(body.email)
        const password = String(body.password || '')
        const phone = sanitizeInput(body.phone || '', 40)
        const bikeModel = sanitizeInput(body.bikeModel || '', 120)
        const code = String(body.code || '').trim()

        if (!name || name.length < 2) {
          jsonSend(res, 400, { error: 'Имя должно содержать минимум 2 символа.' })
          return true
        }
        if (!isValidEmail(email)) {
          jsonSend(res, 400, { error: 'Укажите корректный email.' })
          return true
        }
        if (password.length < 8) {
          jsonSend(res, 400, { error: 'Пароль должен содержать минимум 8 символов.' })
          return true
        }
        if (!code) {
          jsonSend(res, 400, { error: 'Для регистрации необходим код подтверждения с email.' })
          return true
        }

        const codeRow = db.prepare('SELECT * FROM verification_codes WHERE email = ? AND type = ?').get(email, 'register')
        if (!codeRow || Date.now() > Number(codeRow.expires_at)) {
          if (codeRow) db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          jsonSend(res, 400, { error: 'Код подтверждения истёк или не был запрошен.' })
          return true
        }
        if (Number(codeRow.attempts || 0) >= MAX_CODE_ATTEMPTS) {
          db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          jsonSend(res, 429, { error: 'Превышено число попыток ввода кода.' })
          return true
        }
        if (!timingSafeCompare(codeRow.code, code)) {
          db.prepare('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?').run(email)
          jsonSend(res, 400, { error: 'Неверный код подтверждения email.' })
          return true
        }

        const existingEmail = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(email)
        if (existingEmail) {
          jsonSend(res, 409, { error: 'Пользователь с таким email уже существует.' })
          return true
        }
        const existingName = db.prepare('SELECT id FROM users WHERE LOWER(name) = ?').get(name.toLowerCase())
        if (existingName) {
          jsonSend(res, 409, { error: 'Это имя уже занято.' })
          return true
        }
        const existingUsername = db.prepare('SELECT id FROM users WHERE LOWER(username) = ?').get(username.toLowerCase())
        if (existingUsername) {
          jsonSend(res, 409, { error: 'Этот никнейм уже занят.' })
          return true
        }

        const id = `usr_${generateSessionToken(10)}`
        const nowIso = new Date().toISOString()
        const hashed = await hashPasswordAsync(password)
        const deviceId = body.deviceId || req.headers['x-device-id'] || ''
        const deviceName = body.deviceName || req.headers['x-device-name'] || 'Веб-браузер'

        const { newUser, trusted } = runInTransaction(() => {
          db.prepare(
            `INSERT INTO users (id, name, email, password, phone, bike_model, registered_at, username, total_distance, total_rides, total_minutes, max_speed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0)`
          ).run(id, name, email, hashed, phone, bikeModel, nowIso, username)

          db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          const created = db.prepare('SELECT * FROM users WHERE id = ?').get(id)
          const devTrust = trustUserDevice(db, {
            userId: id,
            deviceId,
            deviceName,
            ip,
            secret: sessionSecret,
            req
          })
          return { newUser: created, trusted: devTrust }
        })

        const { setCookies } = issueSession(req, newUser, {
          deviceId,
          deviceName,
          extraCookies: trusted.cookieHeader ? [trusted.cookieHeader] : []
        })

        jsonSend(res, 201, { ok: true, user: { ...sanitizeUser(newUser), ...getUserStats(id) } }, { 'Set-Cookie': setCookies })
        return true
      }

      // POST /api/auth/login
      if (pathname === '/api/auth/login' && req.method === 'POST') {
        const rlIp = checkRateLimit(`login_ip:${ip}`, 15, 5 * 60 * 1000)
        if (!rlIp.allowed) {
          jsonSend(res, 429, { error: `Слишком много попыток входа. Подождите ${rlIp.retryAfterSec} сек.` })
          return true
        }

        const body = await parseBody(req)
        const identifier = normalizeEmail(body.email || body.identifier || '')
        const password = String(body.password || '')

        if (!identifier || !password) {
          jsonSend(res, 400, { error: 'Введите email (или ник) и пароль.' })
          return true
        }

        const rlAcct = checkRateLimit(`login_acct:${identifier}`, 8, 5 * 60 * 1000)
        if (!rlAcct.allowed) {
          jsonSend(res, 429, { error: `Повторите вход через ${rlAcct.retryAfterSec} сек.` })
          return true
        }

        const user = db
          .prepare('SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?')
          .get(identifier, identifier)

        if (!user || !(await verifyPasswordAsync(password, user.password))) {
          jsonSend(res, 401, { error: 'Неверный email или пароль.' })
          return true
        }

        // Seamless upgrade of legacy password storage
        if (needsPasswordRehash(user.password)) {
          const upgradedHash = await hashPasswordAsync(password)
          db.prepare('UPDATE users SET password = ? WHERE id = ?').run(upgradedHash, user.id)
        }

        const deviceId = body.deviceId || req.headers['x-device-id'] || ''
        const deviceName = body.deviceName || req.headers['x-device-name'] || 'Веб-браузер'
        const skip2FAForTrusted = isDeviceTrusted(db, {
          req,
          userId: user.id,
          deviceId,
          secret: sessionSecret,
          ip
        })

        if (!skip2FAForTrusted) {
          const challenge = await createOrReuseLogin2FAChallenge(db, {
            user,
            deviceId,
            deviceName,
            ip
          })
          if (!challenge.ok) {
            jsonSend(res, 503, { error: challenge.error })
            return true
          }
          jsonSend(res, 200, {
            ok: false,
            requires2FA: true,
            challengeToken: challenge.challengeToken,
            maskedEmail: challenge.maskedEmail,
            cooldownSec: challenge.cooldownSec || 0
          })
          return true
        }

        resetRateLimit(`login_ip:${ip}`)
        resetRateLimit(`login_acct:${identifier}`)
        syncUserStatsFromRides(user.id)
        const stats = getUserStats(user.id)
        const { setCookies } = issueSession(req, user, { deviceId, deviceName })
        jsonSend(res, 200, { ok: true, user: { ...sanitizeUser(user), ...stats } }, { 'Set-Cookie': setCookies })
        return true
      }

      // POST /api/auth/logout
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        const session = getSession(req)
        if (session) {
          db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(session.tokenHash)
        }
        const cleared = serializeCookie(SESSION_COOKIE, '', {
          maxAge: 0,
          httpOnly: true,
          sameSite: 'Lax',
          secure: isSecureRequest(req)
        })
        jsonSend(res, 200, { ok: true }, { 'Set-Cookie': cleared })
        return true
      }

      // GET /api/auth/me
      if (pathname === '/api/auth/me' && req.method === 'GET') {
        const session = requireAuth(req, res)
        if (!session) return true
        syncUserStatsFromRides(session.user.id)
        const stats = getUserStats(session.user.id)
        jsonSend(res, 200, { ok: true, user: { ...sanitizeUser(session.user), ...stats } })
        return true
      }

      // POST /api/auth/reset-password
      if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
        const rl = checkRateLimit(`reset_pw:${ip}`, 8, 15 * 60 * 1000)
        if (!rl.allowed) {
          jsonSend(res, 429, { error: `Подождите ${rl.retryAfterSec} сек.` })
          return true
        }
        const body = await parseBody(req)
        const email = normalizeEmail(body.email)
        const code = String(body.code || '').trim()
        const newPassword = String(body.newPassword || '')

        if (!isValidEmail(email) || !code || newPassword.length < 8) {
          jsonSend(res, 400, { error: 'Укажите email, код и новый пароль от 8 символов.' })
          return true
        }

        const codeRow = db.prepare('SELECT * FROM verification_codes WHERE email = ? AND type = ?').get(email, 'reset')
        if (!codeRow || Date.now() > Number(codeRow.expires_at)) {
          if (codeRow) db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          jsonSend(res, 400, { error: 'Код сброса истёк или не найден.' })
          return true
        }
        if (Number(codeRow.attempts || 0) >= MAX_CODE_ATTEMPTS) {
          db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          jsonSend(res, 429, { error: 'Превышено количество попыток ввода кода.' })
          return true
        }
        if (!timingSafeCompare(codeRow.code, code)) {
          db.prepare('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?').run(email)
          jsonSend(res, 400, { error: 'Неверный код подтверждения.' })
          return true
        }

        const user = db.prepare('SELECT id FROM users WHERE LOWER(email) = ?').get(email)
        if (!user) {
          jsonSend(res, 404, { error: 'Пользователь не найден.' })
          return true
        }

        const upgradedResetHash = await hashPasswordAsync(newPassword)
        runInTransaction(() => {
          db.prepare('UPDATE users SET password = ? WHERE id = ?').run(upgradedResetHash, user.id)
          db.prepare('DELETE FROM verification_codes WHERE email = ?').run(email)
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id)
        })
        jsonSend(res, 200, { ok: true, message: 'Пароль обновлён. Выполните вход с новым паролем.' })
        return true
      }

      // PUT or POST /api/auth/profile or /api/account/settings — strictly authenticated userId
      if (
        (pathname === '/api/auth/profile' || pathname === '/api/account/settings') &&
        (req.method === 'PUT' || req.method === 'POST')
      ) {
        const session = requireAuth(req, res)
        if (!session) return true
        const body = await parseBody(req)
        const name = pathname === '/api/account/settings'
          ? session.user.name
          : sanitizeInput(body.name || session.user.name, 80)
        const phone = body.phone !== undefined ? sanitizeInput(body.phone, 40) : session.user.phone || ''
        const bikeModel = body.bikeModel !== undefined ? sanitizeInput(body.bikeModel, 120) : session.user.bike_model || ''

        if (!name || name.length < 2) {
          jsonSend(res, 400, { error: 'Имя должно содержать минимум 2 символа.' })
          return true
        }
        const dup = db.prepare('SELECT id FROM users WHERE LOWER(name) = ? AND id != ?').get(name.toLowerCase(), session.user.id)
        if (dup) {
          jsonSend(res, 409, { error: 'Это имя уже занято другим пользователем.' })
          return true
        }

        const prevSettings = safeJsonParse(session.user.settings_json, { theme: 'light', routeMode: 'comfortable' })
        const rawSettings = body.settings || body
        const nextSettings = {
          theme: rawSettings?.theme === 'dark' ? 'dark' : rawSettings?.theme === 'light' ? 'light' : (prevSettings?.theme || 'light'),
          routeMode: ['bikelanes', 'comfortable', 'fast'].includes(rawSettings?.routeMode)
            ? rawSettings.routeMode
            : (prevSettings?.routeMode || 'comfortable')
        }

        db.prepare('UPDATE users SET name = ?, phone = ?, bike_model = ?, settings_json = ? WHERE id = ?')
          .run(name, phone, bikeModel, JSON.stringify(nextSettings), session.user.id)

        const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(session.user.id)
        const stats = getUserStats(session.user.id)
        jsonSend(res, 200, { ok: true, user: { ...sanitizeUser(updated), ...stats } })
        return true
      }

      // GET /api/user/stats — strictly authenticated
      if (pathname === '/api/user/stats' && req.method === 'GET') {
        const session = requireAuth(req, res)
        if (!session) return true
        syncUserStatsFromRides(session.user.id)
        jsonSend(res, 200, { ok: true, stats: getUserStats(session.user.id) })
        return true
      }

      // GET /api/routes — strictly authenticated own routes
      if (pathname === '/api/routes' && req.method === 'GET') {
        const session = requireAuth(req, res)
        if (!session) return true
        const rows = db
          .prepare('SELECT * FROM routes WHERE user_id = ? ORDER BY created_at DESC LIMIT 500')
          .all(session.user.id)
        jsonSend(res, 200, { ok: true, routes: rows.map(formatRouteRow) })
        return true
      }

      // POST /api/routes — strictly authenticated, coordinate validation
      if (pathname === '/api/routes' && req.method === 'POST') {
        const session = requireAuth(req, res)
        if (!session) return true
        const body = await parseBody(req, LARGE_BODY_LIMIT)
        const coords = validateCoordinatesArray(body.coordinates)
        if (!coords) {
          jsonSend(res, 400, { error: 'Некорректные координаты маршрута.' })
          return true
        }

        const startPoint = Array.isArray(body.start) && body.start.length >= 2
          ? JSON.stringify([Number(body.start[0]), Number(body.start[1])])
          : sanitizeInput(body.startPoint || 'Точка А', 180)
        const finishPoint = Array.isArray(body.finish) && body.finish.length >= 2
          ? JSON.stringify([Number(body.finish[0]), Number(body.finish[1])])
          : sanitizeInput(body.finishPoint || 'Точка Б', 180)
        const distance = Math.max(0, Math.min(2000, Number(body.distance) || 0))
        const time = Math.max(0, Math.min(20000, Math.round(Number(body.time) || 0)))
        const summary = sanitizeInput(body.summary || '', 240)
        const bikeLaneDistance = Math.max(0, Math.min(2000, Number(body.bikeLaneDistance) || 0))
        const maxSpeed = Math.max(0, Math.min(150, Number(body.maxSpeed) || 0))
        const usedBikeLanes = Array.isArray(body.usedBikeLanes)
          ? body.usedBikeLanes.slice(0, 50).map((s) => sanitizeInput(String(s), 100))
          : []
        const steps = Array.isArray(body.steps) ? body.steps.slice(0, 600) : []
        const elevation = body.elevation && typeof body.elevation === 'object' ? body.elevation : null

        const id = sanitizeInput(String(body.id || ''), 80) || `rt_${Date.now()}_${generateSessionToken(4)}`
        const existingDel = db
          .prepare('SELECT 1 FROM deleted_routes WHERE id = ? AND user_id = ?')
          .get(id, session.user.id)
        if (existingDel) {
          jsonSend(res, 200, { ok: true, skipped: true })
          return true
        }

        const createdAt = body.createdAt && !Number.isNaN(Date.parse(body.createdAt))
          ? new Date(body.createdAt).toISOString()
          : new Date().toISOString()

        const outcome = runInTransaction(() => {
          const existing = db.prepare('SELECT * FROM routes WHERE id = ?').get(id)
          if (existing) {
            if (existing.user_id !== session.user.id) {
              return { status: 409, error: 'Идентификатор маршрута занят другой учётной записью.' }
            }
            syncUserStatsFromRides(session.user.id)
            return {
              status: 200,
              deduplicated: true,
              savedRow: existing,
              stats: getUserStats(session.user.id)
            }
          }

          db.prepare(
            `INSERT INTO routes
             (id, user_id, start_point, finish_point, distance, time, summary, used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at, max_speed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).run(
            id,
            session.user.id,
            startPoint,
            finishPoint,
            distance,
            time,
            summary,
            JSON.stringify(usedBikeLanes),
            bikeLaneDistance,
            JSON.stringify(coords),
            JSON.stringify(steps),
            elevation ? JSON.stringify(elevation) : null,
            createdAt,
            maxSpeed
          )

          syncUserStatsFromRides(session.user.id)
          const row = db.prepare('SELECT * FROM routes WHERE id = ? AND user_id = ?').get(id, session.user.id)
          return { status: 201, deduplicated: false, savedRow: row, stats: getUserStats(session.user.id) }
        })
        if (outcome.error) {
          jsonSend(res, outcome.status, { error: outcome.error })
          return true
        }
        jsonSend(res, outcome.status, {
          ok: true,
          deduplicated: Boolean(outcome.deduplicated),
          route: outcome.savedRow ? formatRouteRow(outcome.savedRow) : { id },
          stats: outcome.stats
        })
        return true
      }

      // DELETE /api/routes/:id — strict ownership (never supports userId='all')
      if (pathname.startsWith('/api/routes/') && req.method === 'DELETE') {
        const session = requireAuth(req, res)
        if (!session) return true
        const routeId = decodeURIComponent(pathname.split('/').pop() || '')
        if (!routeId) {
          jsonSend(res, 400, { error: 'Не указан ID маршрута.' })
          return true
        }
        const deleted = runInTransaction(() => {
          const info = db
            .prepare('DELETE FROM routes WHERE id = ? AND user_id = ?')
            .run(routeId, session.user.id)
          if (!info.changes) return null
          db.prepare('INSERT OR REPLACE INTO deleted_routes (id, user_id, deleted_at) VALUES (?, ?, ?)')
            .run(routeId, session.user.id, new Date().toISOString())
          syncUserStatsFromRides(session.user.id)
          return getUserStats(session.user.id)
        })
        if (!deleted) {
          jsonSend(res, 404, { error: 'Маршрут не найден или нет прав на удаление.' })
          return true
        }
        jsonSend(res, 200, { ok: true, stats: deleted })
        return true
      }

      // GET /api/account/export — versioned v2.1 full user backup archive
      if (pathname === '/api/account/export' && req.method === 'GET') {
        const session = requireAuth(req, res)
        if (!session) return true
        syncUserStatsFromRides(session.user.id)
        const routes = db
          .prepare('SELECT * FROM routes WHERE user_id = ? ORDER BY created_at DESC')
          .all(session.user.id)
          .map(formatRouteRow)
        const acceptedFriends = db
          .prepare(
            `SELECT u.id, u.name, u.username, u.bike_model, f.created_at
             FROM friends f
             JOIN users u ON u.id = f.friend_id
             WHERE f.user_id = ? AND (f.status = 'accepted' OR f.status IS NULL)
             ORDER BY LOWER(u.name) ASC`
          )
          .all(session.user.id)
          .map((f) => ({
            friendId: f.id,
            name: f.name,
            username: f.username || f.name,
            bikeModel: f.bike_model || '',
            since: f.created_at
          }))
        const userMessages = db
          .prepare(
            `SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at
             FROM messages
             WHERE sender_id = ? OR receiver_id = ?
             ORDER BY created_at ASC
             LIMIT 2000`
          )
          .all(session.user.id, session.user.id)
          .map((m) => ({
            id: m.id,
            senderId: m.sender_id,
            receiverId: m.receiver_id,
            text: m.text || '',
            type: m.type || 'text',
            payload: safeJsonParse(m.payload, null),
            clientMessageId: m.client_msg_id || null,
            createdAt: m.created_at
          }))

        const safeUser = sanitizeUser(session.user)
        const backupPayload = {
          app: 'VeloQuest',
          version: '2.1',
          exportedAt: new Date().toISOString(),
          user: { ...safeUser, ...getUserStats(session.user.id) },
          settings: safeUser.settings,
          routes,
          friends: acceptedFriends,
          messages: userMessages
        }
        jsonSend(res, 200, backupPayload, {
          'Content-Disposition': `attachment; filename="veloquest-backup-${session.user.id}.json"`
        })
        return true
      }

      // POST /api/account/import — restore user routes, settings and safe personal history inside transaction
      if (pathname === '/api/account/import' && req.method === 'POST') {
        const session = requireAuth(req, res)
        if (!session) return true
        const body = await parseBody(req, LARGE_BODY_LIMIT)

        const backupVersion = body.version ? String(body.version) : '2.0'
        if (!['2.0', '2.1'].includes(backupVersion) && !Array.isArray(body.routes)) {
          jsonSend(res, 400, { error: 'Неподдерживаемая версия или формат файла резервной копии.' })
          return true
        }
        const incomingRoutes = Array.isArray(body.routes) ? body.routes.slice(0, 400) : null
        if (!incomingRoutes) {
          jsonSend(res, 400, { error: 'Файл резервной копии не содержит массив маршрутов.' })
          return true
        }

        const result = runInTransaction(() => {
          let importedRoutes = 0
          let skippedDeleted = 0
          let restoredMessages = 0
          let restoredSettings = false

          const incomingSettings = body.settings || body.user?.settings
          if (incomingSettings && typeof incomingSettings === 'object') {
            const safeSettings = {
              theme: incomingSettings.theme === 'dark' ? 'dark' : 'light',
              routeMode: ['bikelanes', 'comfortable', 'fast'].includes(incomingSettings.routeMode)
                ? incomingSettings.routeMode
                : 'comfortable'
            }
            db.prepare('UPDATE users SET settings_json = ? WHERE id = ?')
              .run(JSON.stringify(safeSettings), session.user.id)
            restoredSettings = true
          }

          if (body.user?.bikeModel) {
            db.prepare('UPDATE users SET bike_model = ? WHERE id = ?')
              .run(sanitizeInput(body.user.bikeModel, 120), session.user.id)
          }

          for (const rt of incomingRoutes) {
            const coords = validateCoordinatesArray(rt?.coordinates)
            if (!coords) continue
            const id = sanitizeInput(String(rt.id || ''), 80) || `rt_${Date.now()}_${generateSessionToken(4)}`
            const isDeleted = db.prepare('SELECT 1 FROM deleted_routes WHERE id = ? AND user_id = ?').get(id, session.user.id)
            if (isDeleted) {
              skippedDeleted += 1
              continue
            }
            const startPoint = Array.isArray(rt.start) && rt.start.length >= 2
              ? JSON.stringify([Number(rt.start[0]), Number(rt.start[1])])
              : sanitizeInput(rt.startPoint || 'Точка А', 180)
            const finishPoint = Array.isArray(rt.finish) && rt.finish.length >= 2
              ? JSON.stringify([Number(rt.finish[0]), Number(rt.finish[1])])
              : sanitizeInput(rt.finishPoint || 'Точка Б', 180)

            const info = db.prepare(
              `INSERT OR IGNORE INTO routes
               (id, user_id, start_point, finish_point, distance, time, summary, used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at, max_speed)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).run(
              id,
              session.user.id,
              startPoint,
              finishPoint,
              Math.max(0, Math.min(2000, Number(rt.distance) || 0)),
              Math.max(0, Math.min(20000, Math.round(Number(rt.time) || 0))),
              sanitizeInput(rt.summary || '', 240),
              JSON.stringify(Array.isArray(rt.usedBikeLanes) ? rt.usedBikeLanes.slice(0, 50) : []),
              Math.max(0, Math.min(2000, Number(rt.bikeLaneDistance) || 0)),
              JSON.stringify(coords),
              JSON.stringify(Array.isArray(rt.steps) ? rt.steps.slice(0, 600) : []),
              rt.elevation ? JSON.stringify(rt.elevation) : null,
              rt.createdAt && !Number.isNaN(Date.parse(rt.createdAt)) ? new Date(rt.createdAt).toISOString() : new Date().toISOString(),
              Math.max(0, Math.min(150, Number(rt.maxSpeed) || 0))
            )
            if (info.changes) importedRoutes += 1
          }

          // Re-send friend requests only (never auto-accept consent from backup file)
          let sentFriendRequests = 0
          if (Array.isArray(body.friends)) {
            for (const f of body.friends.slice(0, 100)) {
              const targetId = sanitizeInput(String(f?.friendId || f?.id || ''), 80)
              if (!targetId || targetId === session.user.id) continue
              const targetUser = db.prepare('SELECT id FROM users WHERE id = ?').get(targetId)
              if (!targetUser) continue
              const existingRel = db
                .prepare('SELECT id FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)')
                .get(session.user.id, targetId, targetId, session.user.id)
              if (!existingRel) {
                db.prepare('INSERT OR IGNORE INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                  .run(`fr_${generateSessionToken(8)}`, session.user.id, targetId, session.user.id, 'pending', new Date().toISOString())
                sentFriendRequests += 1
              }
            }
          }

          // Restore messages ONLY if current user is the sender AND mutual active friendship exists
          if (Array.isArray(body.messages)) {
            for (const msg of body.messages.slice(0, 1500)) {
              const senderId = sanitizeInput(String(msg?.senderId || ''), 80)
              const receiverId = sanitizeInput(String(msg?.receiverId || ''), 80)
              if (senderId !== session.user.id || !receiverId || receiverId === session.user.id) continue
              if (!areMutualFriends(session.user.id, receiverId)) continue
              const msgType = ['text', 'route', 'stats'].includes(msg.type) ? msg.type : 'text'
              const msgText = sanitizeInput(msg.text || '', 2000)
              const msgPayload = validateMessagePayload(msgType, msg.payload)
              if (msgType === 'text' && !msgText) continue
              if (msgType !== 'text' && !msgPayload) continue
              const msgId = sanitizeInput(String(msg.id || ''), 80) || `msg_${Date.now()}_${generateSessionToken(5)}`
              const clientMsgId = msg.clientMessageId ? sanitizeInput(String(msg.clientMessageId), 80) : null
              const createdAt = msg.createdAt && !Number.isNaN(Date.parse(msg.createdAt)) ? new Date(msg.createdAt).toISOString() : new Date().toISOString()
              const info = db.prepare(
                'INSERT OR IGNORE INTO messages (id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
              ).run(msgId, session.user.id, receiverId, msgText, msgType, msgPayload ? JSON.stringify(msgPayload) : null, clientMsgId, createdAt)
              if (info.changes) restoredMessages += 1
            }
          }

          syncUserStatsFromRides(session.user.id)
          return {
            imported: importedRoutes,
            skippedDeleted,
            restoredSettings,
            sentFriendRequests,
            restoredMessages,
            stats: getUserStats(session.user.id)
          }
        })

        jsonSend(res, 200, { ok: true, ...result })
        return true
      }

      // GET /api/friends — accepted friends, incoming requests, outgoing requests
      if (pathname === '/api/friends' && req.method === 'GET') {
        const session = requireAuth(req, res)
        if (!session) return true
        const acceptedRows = db
          .prepare(
            `SELECT u.id, u.name, u.username, u.bike_model, u.total_distance, u.total_rides, u.total_minutes, u.max_speed
             FROM friends f
             JOIN users u ON u.id = f.friend_id
             WHERE f.user_id = ? AND (f.status = 'accepted' OR f.status IS NULL)
             ORDER BY LOWER(u.name) ASC`
          )
          .all(session.user.id)

        const incomingRows = db
          .prepare(
            `SELECT u.id, u.name, u.username, u.bike_model, u.total_distance, u.total_rides, u.total_minutes, u.max_speed, f.created_at
             FROM friends f
             JOIN users u ON u.id = f.user_id
             WHERE f.friend_id = ? AND f.status = 'pending'
             ORDER BY f.created_at DESC`
          )
          .all(session.user.id)

        const outgoingRows = db
          .prepare(
            `SELECT u.id, u.name, u.username, u.bike_model, u.total_distance, u.total_rides, u.total_minutes, u.max_speed, f.created_at
             FROM friends f
             JOIN users u ON u.id = f.friend_id
             WHERE f.user_id = ? AND f.status = 'pending'
             ORDER BY f.created_at DESC`
          )
          .all(session.user.id)

        jsonSend(res, 200, {
          ok: true,
          friends: acceptedRows.map(sanitizePublicFriend),
          incomingRequests: incomingRows.map((r) => ({ ...sanitizePublicFriend(r), requestedAt: r.created_at })),
          outgoingRequests: outgoingRows.map((r) => ({ ...sanitizePublicFriend(r), requestedAt: r.created_at }))
        })
        return true
      }

      // POST /api/friends/request (or legacy alias /api/friends/add) — sends friend request requiring consent
      if ((pathname === '/api/friends/request' || pathname === '/api/friends/add') && req.method === 'POST') {
        const session = requireAuth(req, res)
        if (!session) return true
        const rl = checkRateLimit(`friend_add:${session.user.id}`, 20, 5 * 60 * 1000)
        if (!rl.allowed) {
          jsonSend(res, 429, { error: `Слишком много запросов. Подождите ${rl.retryAfterSec} сек.` })
          return true
        }
        const body = await parseBody(req)
        const nickname = sanitizeInput(body.nickname || '', 80).toLowerCase()
        if (!nickname) {
          jsonSend(res, 400, { error: 'Введите никнейм или имя пользователя.' })
          return true
        }

        const target = db
          .prepare('SELECT id, name, username, bike_model, total_distance, total_rides, total_minutes, max_speed FROM users WHERE LOWER(username) = ? OR LOWER(name) = ?')
          .get(nickname, nickname)

        if (!target) {
          jsonSend(res, 404, { error: 'Пользователь с таким ником не найден.' })
          return true
        }
        if (target.id === session.user.id) {
          jsonSend(res, 400, { error: 'Нельзя добавить в друзья самого себя.' })
          return true
        }

        const outcome = runInTransaction(() => {
          if (areMutualFriends(session.user.id, target.id)) {
            return { code: 409, error: 'Этот пользователь уже в списке ваших друзей.' }
          }
          const alreadySent = db
            .prepare("SELECT id FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'")
            .get(session.user.id, target.id)
          if (alreadySent) {
            return { code: 409, error: 'Запрос в друзья этому пользователю уже отправлен.' }
          }

          // If target already requested us, auto-accept both sides
          const incomingPending = db
            .prepare("SELECT id FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'")
            .get(target.id, session.user.id)
          const now = new Date().toISOString()

          if (incomingPending) {
            db.prepare("UPDATE friends SET status = 'accepted' WHERE id = ?").run(incomingPending.id)
            db.prepare(
              "INSERT OR REPLACE INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (?, ?, ?, ?, 'accepted', ?)"
            ).run(`fr_${generateSessionToken(8)}`, session.user.id, target.id, target.id, now)
            return { code: 200, status: 'accepted', friend: sanitizePublicFriend(target) }
          }

          db.prepare(
            "INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)"
          ).run(`fr_${generateSessionToken(8)}`, session.user.id, target.id, session.user.id, now)
          return { code: 201, status: 'pending', request: sanitizePublicFriend(target) }
        })

        if (outcome.error) {
          jsonSend(res, outcome.code, { error: outcome.error })
          return true
        }
        jsonSend(res, outcome.code, { ok: true, ...outcome })
        return true
      }

      // POST /api/friends/accept — accept incoming friend request
      if (pathname === '/api/friends/accept' && req.method === 'POST') {
        const session = requireAuth(req, res)
        if (!session) return true
        const body = await parseBody(req)
        const requesterId = sanitizeInput(body.friendId || body.requesterId || '', 80)
        if (!requesterId) {
          jsonSend(res, 400, { error: 'Не указан отправитель запроса.' })
          return true
        }

        const accepted = runInTransaction(() => {
          const reqRow = db
            .prepare("SELECT id FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'")
            .get(requesterId, session.user.id)
          if (!reqRow) return null
          const now = new Date().toISOString()
          db.prepare("UPDATE friends SET status = 'accepted' WHERE id = ?").run(reqRow.id)
          db.prepare(
            "INSERT OR REPLACE INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (?, ?, ?, ?, 'accepted', ?)"
          ).run(`fr_${generateSessionToken(8)}`, session.user.id, requesterId, requesterId, now)
          const u = db
            .prepare('SELECT id, name, username, bike_model, total_distance, total_rides, total_minutes, max_speed FROM users WHERE id = ?')
            .get(requesterId)
          return u ? sanitizePublicFriend(u) : { id: requesterId }
        })

        if (!accepted) {
          jsonSend(res, 404, { error: 'Входящий запрос не найден.' })
          return true
        }
        jsonSend(res, 200, { ok: true, friend: accepted })
        return true
      }

      // POST /api/friends/reject — decline incoming friend request
      if (pathname === '/api/friends/reject' && req.method === 'POST') {
        const session = requireAuth(req, res)
        if (!session) return true
        const body = await parseBody(req)
        const requesterId = sanitizeInput(body.friendId || body.requesterId || '', 80)
        if (!requesterId) {
          jsonSend(res, 400, { error: 'Не указан отправитель запроса.' })
          return true
        }
        const info = db
          .prepare("DELETE FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'")
          .run(requesterId, session.user.id)
        if (!info.changes) {
          jsonSend(res, 404, { error: 'Запрос не найден.' })
          return true
        }
        jsonSend(res, 200, { ok: true })
        return true
      }

      // DELETE /api/friends/request/:targetId — cancel outgoing pending friend request
      if (pathname.startsWith('/api/friends/request/') && req.method === 'DELETE') {
        const session = requireAuth(req, res)
        if (!session) return true
        const targetId = decodeURIComponent(pathname.split('/').pop() || '')
        const info = db
          .prepare("DELETE FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'")
          .run(session.user.id, targetId)
        if (!info.changes) {
          jsonSend(res, 404, { error: 'Исходящий запрос не найден.' })
          return true
        }
        jsonSend(res, 200, { ok: true })
        return true
      }

      // DELETE /api/friends/:friendId — strictly authenticated
      if (pathname.startsWith('/api/friends/') && req.method === 'DELETE') {
        const session = requireAuth(req, res)
        if (!session) return true
        const friendId = decodeURIComponent(pathname.split('/').pop() || '')
        if (!friendId) {
          jsonSend(res, 400, { error: 'Не указан ID друга.' })
          return true
        }
        db.prepare('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)')
          .run(session.user.id, friendId, friendId, session.user.id)
        jsonSend(res, 200, { ok: true })
        return true
      }

      // GET /api/messages — strict auth + mutual accepted friendship + newest-first pagination
      if (pathname === '/api/messages' && req.method === 'GET') {
        const session = requireAuth(req, res)
        if (!session) return true
        const friendId = sanitizeInput(url.searchParams.get('friendId') || '', 80)
        if (!friendId) {
          jsonSend(res, 400, { error: 'Не указан собеседник.' })
          return true
        }
        if (!areMutualFriends(session.user.id, friendId)) {
          jsonSend(res, 403, { error: 'Просмотр переписки доступен только для друзей.' })
          return true
        }

        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50))
        const before = url.searchParams.get('before')
        let rows
        if (before && !Number.isNaN(Date.parse(before))) {
          rows = db
            .prepare(
              `SELECT rowid, id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at
               FROM messages
               WHERE ((sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?))
                 AND created_at < ?
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?`
            )
            .all(session.user.id, friendId, friendId, session.user.id, before, limit + 1)
        } else {
          rows = db
            .prepare(
              `SELECT rowid, id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at
               FROM messages
               WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?`
            )
            .all(session.user.id, friendId, friendId, session.user.id, limit + 1)
        }

        const hasMore = rows.length > limit
        const sliced = rows.slice(0, limit).reverse()
        const messages = sliced.map((m) => ({
          id: m.id,
          senderId: m.sender_id,
          receiverId: m.receiver_id,
          text: m.text || '',
          type: m.type || 'text',
          payload: safeJsonParse(m.payload, null),
          clientMessageId: m.client_msg_id || null,
          createdAt: m.created_at
        }))
        jsonSend(res, 200, { ok: true, messages, hasMore })
        return true
      }

      // POST /api/messages — strict auth + mutual friendship + idempotent clientMessageId deduplication
      if (pathname === '/api/messages' && req.method === 'POST') {
        const session = requireAuth(req, res)
        if (!session) return true
        const rl = checkRateLimit(`msg:${session.user.id}`, 45, 60 * 1000)
        if (!rl.allowed) {
          jsonSend(res, 429, { error: `Слишком много сообщений. Подождите ${rl.retryAfterSec} сек.` })
          return true
        }

        const body = await parseBody(req)
        const receiverId = sanitizeInput(body.receiverId || '', 80)
        const type = ['text', 'route', 'stats'].includes(body.type) ? body.type : 'text'
        const text = sanitizeInput(body.text || '', 2000)
        const payload = validateMessagePayload(type, body.payload)
        const clientMessageId = body.clientMessageId ? sanitizeInput(String(body.clientMessageId), 80) : null

        if (!receiverId || receiverId === session.user.id) {
          jsonSend(res, 400, { error: 'Укажите корректного получателя.' })
          return true
        }
        if (!areMutualFriends(session.user.id, receiverId)) {
          jsonSend(res, 403, { error: 'Сообщения можно отправлять только подтверждённым друзьям.' })
          return true
        }
        if (type === 'text' && !text) {
          jsonSend(res, 400, { error: 'Сообщение не может быть пустым.' })
          return true
        }
        if (type !== 'text' && !payload) {
          jsonSend(res, 400, { error: 'Некорректные данные вложения.' })
          return true
        }

        if (clientMessageId) {
          const existingMsg = db
            .prepare('SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at FROM messages WHERE sender_id = ? AND client_msg_id = ?')
            .get(session.user.id, clientMessageId)
          if (existingMsg) {
            jsonSend(res, 200, {
              ok: true,
              deduplicated: true,
              message: {
                id: existingMsg.id,
                senderId: existingMsg.sender_id,
                receiverId: existingMsg.receiver_id,
                text: existingMsg.text || '',
                type: existingMsg.type || 'text',
                payload: safeJsonParse(existingMsg.payload, null),
                clientMessageId: existingMsg.client_msg_id,
                createdAt: existingMsg.created_at
              }
            })
            return true
          }
        }

        const id = `msg_${Date.now()}_${generateSessionToken(5)}`
        const createdAt = new Date().toISOString()
        db.prepare(
          'INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(id, session.user.id, receiverId, text, type, payload ? JSON.stringify(payload) : null, clientMessageId, createdAt)

        jsonSend(res, 201, {
          ok: true,
          message: {
            id,
            senderId: session.user.id,
            receiverId,
            text,
            type,
            payload,
            clientMessageId,
            createdAt
          }
        })
        return true
      }

      jsonSend(res, 404, { error: 'API endpoint не найден.' })
      return true
    } catch (err) {
      if (err?.statusCode === 413) {
        jsonSend(res, 413, { error: 'Слишком большой размер запроса.' })
        return true
      }
      if (err?.statusCode === 400) {
        jsonSend(res, 400, { error: 'Некорректный JSON в теле запроса.' })
        return true
      }
      if (err?.code === 'SQLITE_BUSY' || err?.code === 'SQLITE_LOCKED' || /database is locked/i.test(err?.message || '')) {
        logStructured('error', 'db_busy_unavailable', { pathname, code: err.code })
        jsonSend(res, 503, { error: 'База данных временно перегружена. Повторите запрос.' })
        return true
      }
      logStructured('error', 'api_unhandled_error', { pathname, method: req.method, error: err?.message })
      jsonSend(res, 500, { error: isDev ? `Внутренняя ошибка: ${err.message}` : 'Внутренняя ошибка сервера.' })
      return true
    }
  }

  return {
    db,
    dbPath,
    handleApiRequest,
    syncUserStatsFromRides,
    getUserStats,
    checkIntegrity() {
      return verifySqliteIntegrity(dbPath)
    },
    close() {
      if (backupTimer) {
        clearInterval(backupTimer)
        backupTimer = null
      }
      try {
        db.close()
      } catch {}
    }
  }
}
