import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
  isDeviceTrusted,
  trustUserDevice,
  createOrReuseLogin2FAChallenge,
  handleAuth2FARoutes
} from './auth2fa.js'
import { handleGeocodeRoute } from './geocode.js'
import { createVerifiedBackup, verifySqliteIntegrity } from './dbBackup.js'
import { createDatabaseAdapter } from './dbAdapter.js'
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

function isDbTransientError(err) {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === '57P01' ||
    code === '57P03' ||
    code === '08006' ||
    code === '08001' ||
    code === '08003' ||
    /database is locked|connection terminated|connect ECONNREFUSED|timeout expired/i.test(msg)
  )
}

export function createDatabaseBackup(dbOrAdapter, dbPath, backupDir = '') {
  const raw = dbOrAdapter?.rawSqlite || dbOrAdapter
  if (!raw) return null
  return createVerifiedBackup(raw, dbPath, backupDir)
}

export function createVeloquestBackend(options = {}) {
  const databaseUrl = String(options.databaseUrl ?? process.env.DATABASE_URL ?? '').trim()
  const usePostgres = Boolean(options.pgPool || databaseUrl)
  const dbPath = usePostgres ? '' : resolveDatabasePath(options.dbPath)
  const db = createDatabaseAdapter({
    databaseUrl,
    dbPath,
    pgPool: options.pgPool || null
  })
  const sendMail = options.sendMail || sendVerificationEmail
  const isDev = Boolean(options.isDev)
  const { checkRateLimit, resetRateLimit } = createRateLimiter()
  let backupTimer = null
  let cachedSessionSecret = ''

  const envSecret = String(process.env.SESSION_SECRET || '').trim()
  if (envSecret && envSecret.length >= 24 && !envSecret.startsWith('change-this-to')) {
    cachedSessionSecret = envSecret
  }

  async function ensureSessionSecret() {
    if (cachedSessionSecret) return cachedSessionSecret
    await db.ensureReady()
    const existing = await db.get("SELECT value FROM app_settings WHERE key = 'session_secret'")
    if (existing?.value && existing.value.length >= 32) {
      cachedSessionSecret = existing.value
      return cachedSessionSecret
    }
    const generated = generateSessionToken(48)
    await db.run(
      'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      'session_secret',
      generated
    )
    cachedSessionSecret = generated
    return cachedSessionSecret
  }

  async function ensureBackendReady() {
    await db.ensureReady()
    return ensureSessionSecret()
  }

  async function runInTransaction(fn) {
    return db.transaction(fn)
  }

  if (!usePostgres && options.autoBackup !== false && dbPath !== ':memory:' && db.rawSqlite) {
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
    if (shouldBackup) createVerifiedBackup(db.rawSqlite, dbPath, resolvedBackupDir)

    backupTimer = setInterval(() => {
      createVerifiedBackup(db.rawSqlite, dbPath, resolvedBackupDir)
    }, 6 * 60 * 60 * 1000)
    if (typeof backupTimer.unref === 'function') backupTimer.unref()
  }

  async function syncUserStatsFromRides(userId, runner = db) {
    const agg = await runner.get(
      `SELECT
         COUNT(*) as rides,
         COALESCE(SUM(distance), 0) as dist,
         COALESCE(SUM(time), 0) as mins,
         COALESCE(MAX(max_speed), 0) as top_speed
       FROM routes
       WHERE user_id = ? AND (id LIKE 'ride_%' OR summary LIKE 'Заезд%')`,
      userId
    )

    const rides = Number(agg?.rides) || 0
    const dist = Math.round((Number(agg?.dist) || 0) * 100) / 100
    const mins = Math.round(Number(agg?.mins) || 0)
    const maxSpeed = Math.round((Number(agg?.top_speed) || 0) * 10) / 10

    await runner.run(
      'UPDATE users SET total_distance = ?, total_rides = ?, total_minutes = ?, max_speed = ? WHERE id = ?',
      dist,
      rides,
      mins,
      maxSpeed,
      userId
    )
  }

  async function getUserStats(userId, runner = db) {
    const row = await runner.get(
      'SELECT total_distance, total_rides, total_minutes, max_speed FROM users WHERE id = ?',
      userId
    )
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

  async function issueSession(req, user, { deviceId = '', deviceName = '', extraCookies = [] } = {}) {
    const secret = await ensureSessionSecret()
    const nowMs = Date.now()
    await db.run('DELETE FROM sessions WHERE expires_at < ?', nowMs)

    const rawToken = generateSessionToken(32)
    const tokenHash = hashToken(rawToken)
    const nowIso = new Date(nowMs).toISOString()
    const expiresAt = nowMs + SESSION_TTL_MS

    await db.run(
      'INSERT INTO sessions (token_hash, user_id, device_id, device_name, ip, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      tokenHash,
      user.id,
      String(deviceId || '').slice(0, 128),
      sanitizeInput(deviceName || '', 120),
      getClientIp(req),
      nowIso,
      expiresAt,
      nowIso
    )

    const signedSession = signValue(rawToken, secret)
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

  async function getSession(req) {
    const secret = await ensureSessionSecret()
    let rawToken = null
    const authHeader = String(req.headers.authorization || '')
    if (authHeader.startsWith('Bearer ')) {
      const candidate = authHeader.slice(7).trim()
      rawToken = verifySignedValue(candidate, secret) || candidate
    } else {
      const cookies = parseCookies(req)
      if (cookies[SESSION_COOKIE]) {
        rawToken = verifySignedValue(cookies[SESSION_COOKIE], secret)
      }
    }
    if (!rawToken) return null

    const tokenHash = hashToken(rawToken)
    const row = await db.get(
      'SELECT s.token_hash, s.expires_at, s.last_seen_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?',
      tokenHash
    )

    if (!row || Date.now() > Number(row.expires_at)) {
      if (row) await db.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash)
      return null
    }

    const lastSeenMs = Date.parse(row.last_seen_at || '') || 0
    if (Date.now() - lastSeenMs > 5 * 60 * 1000) {
      await db.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', new Date().toISOString(), tokenHash)
    }
    return { tokenHash, user: row }
  }

  async function requireAuth(req, res) {
    const session = await getSession(req)
    if (!session) {
      sendJson(res, 401, { error: 'Требуется авторизация.' }, {}, req)
      return null
    }
    return session
  }

  async function areMutualFriends(userA, userB, runner = db) {
    if (!userA || !userB || userA === userB) return false
    const fwd = await runner.get(
      "SELECT 1 as ok FROM friends WHERE user_id = ? AND friend_id = ? AND (status = 'accepted' OR status IS NULL)",
      userA,
      userB
    )
    const rev = await runner.get(
      "SELECT 1 as ok FROM friends WHERE user_id = ? AND friend_id = ? AND (status = 'accepted' OR status IS NULL)",
      userB,
      userA
    )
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
    const start = parseEndpointCoord(r.start_point, coords[0] || null)
    const finish = parseEndpointCoord(r.finish_point, coords[coords.length - 1] || null)
    return {
      id: r.id,
      userId: r.user_id,
      startPoint: r.start_point,
      finishPoint: r.finish_point,
      start,
      finish,
      mid: null,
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
      // GET /api/status — fast sanitized liveness check
      if (pathname === '/api/status' && req.method === 'GET') {
        jsonSend(res, 200, {
          ok: true,
          service: 'VeloQuest API',
          timestamp: new Date().toISOString()
        })
        return true
      }

      // Ensure DB connection & schema are ready before DB-backed handlers (never silent fallback to empty SQLite!)
      try {
        await ensureBackendReady()
      } catch (dbErr) {
        logStructured('error', 'db_readiness_failed', { dialect: db.dialect, error: dbErr?.message })
        jsonSend(res, 503, {
          ok: false,
          dbReady: false,
          dialect: db.dialect,
          error: 'База данных временно недоступна.'
        })
        return true
      }

      // GET /api/health and /api/ready — real DB readiness probe without leaking FS paths
      if ((pathname === '/api/health' || pathname === '/api/ready') && req.method === 'GET') {
        const probe = await db.get('SELECT 1 as ok')
        await db.get('SELECT id FROM users LIMIT 1')
        const ready = Boolean(Number(probe?.ok) === 1)
        if (!ready) {
          jsonSend(res, 503, { ok: false, dbReady: false, dialect: db.dialect, error: 'База данных не готова.' })
          return true
        }
        jsonSend(res, 200, {
          ok: true,
          dbReady: true,
          dialect: db.dialect,
          service: 'VeloQuest API',
          timestamp: new Date().toISOString()
        })
        return true
      }

      // Delegate geocode & routing proxy endpoints
      if (await handleGeocodeRoute({ pathname, url, req, res, sendJson: jsonSend, checkRateLimit, ip })) {
        return true
      }

      const secret = await ensureSessionSecret()

      // Delegate 2FA & trusted device management
      if (
        await handleAuth2FARoutes({
          pathname,
          req,
          res,
          db,
          ip,
          secret,
          parseBody,
          sendJson: jsonSend,
          requireAuth,
          sanitizeUser,
          issueSession,
          syncUserStatsFromRides,
          getUserStats,
          sendMail
        })
      ) {
        return true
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

        const existingEmail = await db.get('SELECT id FROM users WHERE LOWER(email) = ?', email)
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
            const dupName = await db.get('SELECT id FROM users WHERE LOWER(name) = ?', name.toLowerCase())
            if (dupName) {
              jsonSend(res, 409, { error: 'Это имя пользователя уже занято.' })
              return true
            }
          }
          if (username) {
            const dupNick = await db.get(
              'SELECT id FROM users WHERE LOWER(username) = ? OR LOWER(name) = ?',
              username.toLowerCase(),
              username.toLowerCase()
            )
            if (dupNick) {
              jsonSend(res, 409, { error: 'Этот никнейм уже занят.' })
              return true
            }
          }
        }

        const now = Date.now()
        const prev = await db.get('SELECT last_sent_at FROM verification_codes WHERE email = ?', email)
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

        await db.run(
          `INSERT INTO verification_codes (email, code, type, expires_at, attempts, last_sent_at, verified)
           VALUES (?, ?, ?, ?, 0, ?, 0)
           ON CONFLICT (email) DO UPDATE SET
             code = excluded.code,
             type = excluded.type,
             expires_at = excluded.expires_at,
             attempts = 0,
             last_sent_at = excluded.last_sent_at,
             verified = 0`,
          email,
          code,
          type,
          now + CODE_TTL_MS,
          now
        )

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

        const row = await db.get('SELECT * FROM verification_codes WHERE email = ?', email)
        if (!row) {
          jsonSend(res, 400, { error: 'Код не найден. Запросите новый код.' })
          return true
        }
        if (Date.now() > Number(row.expires_at)) {
          await db.run('DELETE FROM verification_codes WHERE email = ?', email)
          jsonSend(res, 400, { error: 'Срок действия кода истёк.' })
          return true
        }
        if (Number(row.attempts || 0) >= MAX_CODE_ATTEMPTS) {
          await db.run('DELETE FROM verification_codes WHERE email = ?', email)
          jsonSend(res, 429, { error: 'Превышено количество неверных попыток.' })
          return true
        }
        if (!timingSafeCompare(row.code, code)) {
          await db.run('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?', email)
          jsonSend(res, 400, { error: 'Неверный код подтверждения.' })
          return true
        }

        await db.run('UPDATE verification_codes SET verified = 1, expires_at = ? WHERE email = ?', Date.now() + 15 * 60 * 1000, email)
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
        const username = sanitizeInput(body.username || name || '', 40).toLowerCase()
        const email = normalizeEmail(body.email)
        const password = String(body.password || '')
        const phone = sanitizeInput(body.phone || '', 40)
        const bikeModel = sanitizeInput(body.bikeModel || 'Горный MTB', 120)
        const code = String(body.code || '').trim()

        if (!name || name.length < 2) {
          jsonSend(res, 400, { error: 'Имя должно содержать минимум 2 символа.' })
          return true
        }
        if (!username || !/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
          jsonSend(res, 400, { error: 'Укажите никнейм из 3–32 латинских символов или цифр.' })
          return true
        }
        if (!isValidEmail(email)) {
          jsonSend(res, 400, { error: 'Некорректный email.' })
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

        const codeRow = await db.get('SELECT * FROM verification_codes WHERE email = ? AND type = ?', email, 'register')
        if (!codeRow || Date.now() > Number(codeRow.expires_at)) {
          if (codeRow) await db.run('DELETE FROM verification_codes WHERE email = ?', email)
          jsonSend(res, 400, { error: 'Код подтверждения истёк или не был запрошен.' })
          return true
        }
        if (Number(codeRow.attempts || 0) >= MAX_CODE_ATTEMPTS) {
          await db.run('DELETE FROM verification_codes WHERE email = ?', email)
          jsonSend(res, 429, { error: 'Превышено число попыток ввода кода.' })
          return true
        }
        if (!timingSafeCompare(codeRow.code, code)) {
          await db.run('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?', email)
          jsonSend(res, 400, { error: 'Неверный код подтверждения email.' })
          return true
        }

        const existingEmail = await db.get('SELECT id FROM users WHERE LOWER(email) = ?', email)
        if (existingEmail) {
          jsonSend(res, 409, { error: 'Пользователь с таким email уже существует.' })
          return true
        }
        const existingName = await db.get('SELECT id FROM users WHERE LOWER(name) = ?', name.toLowerCase())
        if (existingName) {
          jsonSend(res, 409, { error: 'Это имя уже занято.' })
          return true
        }
        const existingUsername = await db.get('SELECT id FROM users WHERE LOWER(username) = ?', username.toLowerCase())
        if (existingUsername) {
          jsonSend(res, 409, { error: 'Этот никнейм уже занят.' })
          return true
        }

        const id = `usr_${generateSessionToken(10)}`
        const nowIso = new Date().toISOString()
        const hashed = await hashPasswordAsync(password)
        const deviceId = body.deviceId || req.headers['x-device-id'] || ''
        const deviceName = body.deviceName || req.headers['x-device-name'] || 'Веб-браузер'

        const { newUser, trusted } = await runInTransaction(async (tx) => {
          await tx.run(
            `INSERT INTO users (id, name, email, password, phone, bike_model, registered_at, username, total_distance, total_rides, total_minutes, max_speed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0)`,
            id,
            name,
            email,
            hashed,
            phone,
            bikeModel,
            nowIso,
            username
          )

          await tx.run('DELETE FROM verification_codes WHERE email = ?', email)
          const created = await tx.get('SELECT * FROM users WHERE id = ?', id)
          const devTrust = await trustUserDevice(tx, {
            userId: id,
            deviceId,
            deviceName,
            ip,
            secret,
            req
          })
          return { newUser: created, trusted: devTrust }
        })

        const { setCookies } = await issueSession(req, newUser, {
          deviceId,
          deviceName,
          extraCookies: trusted.cookieHeader ? [trusted.cookieHeader] : []
        })

        const stats = await getUserStats(id)
        jsonSend(res, 201, { ok: true, user: { ...sanitizeUser(newUser), ...stats } }, { 'Set-Cookie': setCookies })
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

        const user = await db.get(
          'SELECT * FROM users WHERE LOWER(email) = ? OR LOWER(username) = ?',
          identifier,
          identifier
        )

        if (!user || !(await verifyPasswordAsync(password, user.password))) {
          jsonSend(res, 401, { error: 'Неверный email или пароль.' })
          return true
        }

        if (needsPasswordRehash(user.password)) {
          const upgradedHash = await hashPasswordAsync(password)
          await db.run('UPDATE users SET password = ? WHERE id = ?', upgradedHash, user.id)
        }

        const deviceId = body.deviceId || req.headers['x-device-id'] || ''
        const deviceName = body.deviceName || req.headers['x-device-name'] || 'Веб-браузер'
        const skip2FAForTrusted = await isDeviceTrusted(db, {
          req,
          userId: user.id,
          deviceId,
          secret,
          ip
        })

        if (!skip2FAForTrusted) {
          const challenge = await createOrReuseLogin2FAChallenge(db, {
            user,
            deviceId,
            deviceName,
            ip,
            sendMail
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
        await syncUserStatsFromRides(user.id)
        const stats = await getUserStats(user.id)
        const { setCookies } = await issueSession(req, user, { deviceId, deviceName })
        jsonSend(res, 200, { ok: true, user: { ...sanitizeUser(user), ...stats } }, { 'Set-Cookie': setCookies })
        return true
      }

      // POST /api/auth/logout
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        const session = await getSession(req)
        if (session) {
          await db.run('DELETE FROM sessions WHERE token_hash = ?', session.tokenHash)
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
        const session = await requireAuth(req, res)
        if (!session) return true
        await syncUserStatsFromRides(session.user.id)
        const stats = await getUserStats(session.user.id)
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

        const codeRow = await db.get('SELECT * FROM verification_codes WHERE email = ? AND type = ?', email, 'reset')
        if (!codeRow || Date.now() > Number(codeRow.expires_at)) {
          if (codeRow) await db.run('DELETE FROM verification_codes WHERE email = ?', email)
          jsonSend(res, 400, { error: 'Код сброса истёк или не найден.' })
          return true
        }
        if (Number(codeRow.attempts || 0) >= MAX_CODE_ATTEMPTS) {
          await db.run('DELETE FROM verification_codes WHERE email = ?', email)
          jsonSend(res, 429, { error: 'Превышено количество попыток ввода кода.' })
          return true
        }
        if (!timingSafeCompare(codeRow.code, code)) {
          await db.run('UPDATE verification_codes SET attempts = attempts + 1 WHERE email = ?', email)
          jsonSend(res, 400, { error: 'Неверный код подтверждения.' })
          return true
        }

        const user = await db.get('SELECT id FROM users WHERE LOWER(email) = ?', email)
        if (!user) {
          jsonSend(res, 404, { error: 'Пользователь не найден.' })
          return true
        }

        const upgradedResetHash = await hashPasswordAsync(newPassword)
        await runInTransaction(async (tx) => {
          await tx.run('UPDATE users SET password = ? WHERE id = ?', upgradedResetHash, user.id)
          await tx.run('DELETE FROM verification_codes WHERE email = ?', email)
          await tx.run('DELETE FROM sessions WHERE user_id = ?', user.id)
        })
        jsonSend(res, 200, { ok: true, message: 'Пароль обновлён. Выполните вход с новым паролем.' })
        return true
      }

      // PUT or POST /api/auth/profile or /api/account/settings — strictly authenticated userId
      if (
        (pathname === '/api/auth/profile' || pathname === '/api/account/settings') &&
        (req.method === 'PUT' || req.method === 'POST')
      ) {
        const session = await requireAuth(req, res)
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
        const dup = await db.get('SELECT id FROM users WHERE LOWER(name) = ? AND id != ?', name.toLowerCase(), session.user.id)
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

        await db.run(
          'UPDATE users SET name = ?, phone = ?, bike_model = ?, settings_json = ? WHERE id = ?',
          name,
          phone,
          bikeModel,
          JSON.stringify(nextSettings),
          session.user.id
        )

        const updated = await db.get('SELECT * FROM users WHERE id = ?', session.user.id)
        const stats = await getUserStats(session.user.id)
        jsonSend(res, 200, { ok: true, user: { ...sanitizeUser(updated), ...stats } })
        return true
      }

      // GET /api/user/stats — strictly authenticated own stats
      if (pathname === '/api/user/stats' && req.method === 'GET') {
        const session = await requireAuth(req, res)
        if (!session) return true
        await syncUserStatsFromRides(session.user.id)
        jsonSend(res, 200, { ok: true, stats: await getUserStats(session.user.id) })
        return true
      }

      // GET /api/routes — strictly authenticated own routes with safe pagination
      if (pathname === '/api/routes' && req.method === 'GET') {
        const session = await requireAuth(req, res)
        if (!session) return true
        const limit = Math.max(1, Math.min(5000, Number(url.searchParams.get('limit')) || 500))
        const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
        const countRow = await db.get('SELECT COUNT(*) as total FROM routes WHERE user_id = ?', session.user.id)
        const total = Number(countRow?.total || 0)
        const rows = await db.all(
          'SELECT * FROM routes WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
          session.user.id,
          limit,
          offset
        )
        jsonSend(res, 200, {
          ok: true,
          routes: rows.map(formatRouteRow),
          total,
          hasMore: offset + rows.length < total
        })
        return true
      }

      // GET /api/routes/:id — strictly authenticated single route ownership check (used for 409 verification)
      if (pathname.startsWith('/api/routes/') && req.method === 'GET') {
        const session = await requireAuth(req, res)
        if (!session) return true
        const routeId = decodeURIComponent(pathname.split('/').pop() || '')
        if (!routeId) {
          jsonSend(res, 400, { error: 'Не указан ID маршрута.' })
          return true
        }
        const row = await db.get('SELECT * FROM routes WHERE id = ? AND user_id = ?', routeId, session.user.id)
        if (!row) {
          jsonSend(res, 404, { error: 'Маршрут не найден.' })
          return true
        }
        jsonSend(res, 200, {
          ok: true,
          status: 'already_saved',
          persisted: true,
          routeId: row.id,
          route: formatRouteRow(row)
        })
        return true
      }

      // POST /api/routes — strictly authenticated, coordinate validation, idempotent deduplication
      if (pathname === '/api/routes' && req.method === 'POST') {
        const session = await requireAuth(req, res)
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
        const existingDel = await db.get('SELECT 1 as ok FROM deleted_routes WHERE id = ? AND user_id = ?', id, session.user.id)
        if (existingDel) {
          jsonSend(res, 409, {
            ok: false,
            status: 'deleted_conflict',
            persisted: false,
            skipped: true,
            routeId: id,
            error: 'Поездка с таким ID ранее была удалена в этом аккаунте.'
          })
          return true
        }

        const createdAt = body.createdAt && !Number.isNaN(Date.parse(body.createdAt))
          ? new Date(body.createdAt).toISOString()
          : new Date().toISOString()

        const outcome = await runInTransaction(async (tx) => {
          const existing = await tx.get('SELECT * FROM routes WHERE id = ?', id)
          if (existing) {
            if (existing.user_id !== session.user.id) {
              return { status: 409, opStatus: 'conflict', error: 'Идентификатор маршрута занят другой учётной записью.' }
            }
            const existingCoords = safeJsonParse(existing.coordinates, [])
            const distDiff = Math.abs((Number(existing.distance) || 0) - distance)
            const timeDiff = Math.abs(Math.round(Number(existing.time) || 0) - time)
            const samePointCount = Array.isArray(existingCoords) && existingCoords.length === coords.length
            const sameCoords =
              samePointCount &&
              existingCoords.every((pt, idx) => {
                const c = coords[idx]
                return (
                  Array.isArray(pt) &&
                  Array.isArray(c) &&
                  Math.abs(Number(pt[0]) - Number(c[0])) <= 1e-5 &&
                  Math.abs(Number(pt[1]) - Number(c[1])) <= 1e-5
                )
              })
            const matchesContent =
              distDiff <= 0.01 &&
              timeDiff <= 1 &&
              sameCoords &&
              String(existing.start_point || '') === String(startPoint || '') &&
              String(existing.finish_point || '') === String(finishPoint || '')
            if (!matchesContent) {
              return {
                status: 409,
                opStatus: 'conflict_mismatch',
                error: 'Конфликт содержимого: под этим ID уже сохранён другой маршрут.'
              }
            }
            await syncUserStatsFromRides(session.user.id, tx)
            return {
              status: 200,
              opStatus: 'already_saved',
              deduplicated: true,
              savedRow: existing,
              stats: await getUserStats(session.user.id, tx)
            }
          }

          await tx.run(
            `INSERT INTO routes
             (id, user_id, start_point, finish_point, distance, time, summary, used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at, max_speed)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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

          const row = await tx.get('SELECT * FROM routes WHERE id = ? AND user_id = ?', id, session.user.id)
          if (!row || row.id !== id) {
            throw new Error('Route insert persistence verification failed')
          }
          await syncUserStatsFromRides(session.user.id, tx)
          return {
            status: 201,
            opStatus: 'saved',
            deduplicated: false,
            savedRow: row,
            stats: await getUserStats(session.user.id, tx)
          }
        })

        if (outcome.error) {
          jsonSend(res, outcome.status, {
            ok: false,
            status: outcome.opStatus || 'conflict',
            persisted: false,
            routeId: id,
            error: outcome.error
          })
          return true
        }
        jsonSend(res, outcome.status, {
          ok: true,
          status: outcome.opStatus,
          persisted: true,
          deduplicated: Boolean(outcome.deduplicated),
          routeId: outcome.savedRow.id,
          route: formatRouteRow(outcome.savedRow),
          stats: outcome.stats
        })
        return true
      }

      // DELETE /api/routes/:id — strict ownership (never supports userId='all')
      if (pathname.startsWith('/api/routes/') && req.method === 'DELETE') {
        const session = await requireAuth(req, res)
        if (!session) return true
        const routeId = decodeURIComponent(pathname.split('/').pop() || '')
        if (!routeId) {
          jsonSend(res, 400, { error: 'Не указан ID маршрута.' })
          return true
        }
        const deleted = await runInTransaction(async (tx) => {
          const info = await tx.run('DELETE FROM routes WHERE id = ? AND user_id = ?', routeId, session.user.id)
          if (!info.changes) return null
          await tx.run(
            'INSERT INTO deleted_routes (id, user_id, deleted_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET user_id = excluded.user_id, deleted_at = excluded.deleted_at',
            routeId,
            session.user.id,
            new Date().toISOString()
          )
          await syncUserStatsFromRides(session.user.id, tx)
          return getUserStats(session.user.id, tx)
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
        const session = await requireAuth(req, res)
        if (!session) return true
        await syncUserStatsFromRides(session.user.id)
        const routes = (await db.all('SELECT * FROM routes WHERE user_id = ? ORDER BY created_at DESC', session.user.id))
          .map(formatRouteRow)
        const acceptedFriends = (
          await db.all(
            `SELECT u.id, u.name, u.username, u.bike_model, f.created_at
             FROM friends f
             JOIN users u ON u.id = f.friend_id
             WHERE f.user_id = ? AND (f.status = 'accepted' OR f.status IS NULL)
             ORDER BY LOWER(u.name) ASC`,
            session.user.id
          )
        ).map((f) => ({
          friendId: f.id,
          name: f.name,
          username: f.username || f.name,
          bikeModel: f.bike_model || '',
          since: f.created_at
        }))
        const userMessages = (
          await db.all(
            `SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at
             FROM messages
             WHERE sender_id = ? OR receiver_id = ?
             ORDER BY created_at ASC
             LIMIT 2000`,
            session.user.id,
            session.user.id
          )
        ).map((m) => ({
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
        const stats = await getUserStats(session.user.id)
        const backupPayload = {
          app: 'VeloQuest',
          version: '2.1',
          exportedAt: new Date().toISOString(),
          user: { ...safeUser, ...stats },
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
        const session = await requireAuth(req, res)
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

        const result = await runInTransaction(async (tx) => {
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
            await tx.run('UPDATE users SET settings_json = ? WHERE id = ?', JSON.stringify(safeSettings), session.user.id)
            restoredSettings = true
          }

          if (body.user?.bikeModel) {
            await tx.run('UPDATE users SET bike_model = ? WHERE id = ?', sanitizeInput(body.user.bikeModel, 120), session.user.id)
          }

          for (const rt of incomingRoutes) {
            const coords = validateCoordinatesArray(rt?.coordinates)
            if (!coords) continue
            const id = sanitizeInput(String(rt.id || ''), 80) || `rt_${Date.now()}_${generateSessionToken(4)}`
            const isDeleted = await tx.get('SELECT 1 as ok FROM deleted_routes WHERE id = ? AND user_id = ?', id, session.user.id)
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

            const info = await tx.run(
              `INSERT INTO routes
               (id, user_id, start_point, finish_point, distance, time, summary, used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at, max_speed)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (id) DO NOTHING`,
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

          let sentFriendRequests = 0
          if (Array.isArray(body.friends)) {
            for (const f of body.friends.slice(0, 100)) {
              const targetId = sanitizeInput(String(f?.friendId || f?.id || ''), 80)
              if (!targetId || targetId === session.user.id) continue
              const targetUser = await tx.get('SELECT id FROM users WHERE id = ?', targetId)
              if (!targetUser) continue
              const existingRel = await tx.get(
                'SELECT id FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)',
                session.user.id,
                targetId,
                targetId,
                session.user.id
              )
              if (!existingRel) {
                await tx.run(
                  'INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, friend_id) DO NOTHING',
                  `fr_${generateSessionToken(8)}`,
                  session.user.id,
                  targetId,
                  session.user.id,
                  'pending',
                  new Date().toISOString()
                )
                sentFriendRequests += 1
              }
            }
          }

          if (Array.isArray(body.messages)) {
            for (const msg of body.messages.slice(0, 1500)) {
              const senderId = sanitizeInput(String(msg?.senderId || ''), 80)
              const receiverId = sanitizeInput(String(msg?.receiverId || ''), 80)
              if (senderId !== session.user.id || !receiverId || receiverId === session.user.id) continue
              if (!(await areMutualFriends(session.user.id, receiverId, tx))) continue
              const msgType = ['text', 'route', 'stats'].includes(msg.type) ? msg.type : 'text'
              const msgText = sanitizeInput(msg.text || '', 2000)
              const msgPayload = validateMessagePayload(msgType, msg.payload)
              if (msgType === 'text' && !msgText) continue
              if (msgType !== 'text' && !msgPayload) continue
              const msgId = sanitizeInput(String(msg.id || ''), 80) || `msg_${Date.now()}_${generateSessionToken(5)}`
              const clientMsgId = msg.clientMessageId ? sanitizeInput(String(msg.clientMessageId), 80) : null
              const createdAt = msg.createdAt && !Number.isNaN(Date.parse(msg.createdAt)) ? new Date(msg.createdAt).toISOString() : new Date().toISOString()
              const info = await tx.run(
                'INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
                msgId,
                session.user.id,
                receiverId,
                msgText,
                msgType,
                msgPayload ? JSON.stringify(msgPayload) : null,
                clientMsgId,
                createdAt
              )
              if (info.changes) restoredMessages += 1
            }
          }

          await syncUserStatsFromRides(session.user.id, tx)
          return {
            imported: importedRoutes,
            skippedDeleted,
            restoredSettings,
            sentFriendRequests,
            restoredMessages,
            stats: await getUserStats(session.user.id, tx)
          }
        })

        jsonSend(res, 200, { ok: true, ...result })
        return true
      }

      // GET /api/friends — accepted friends, incoming requests, outgoing requests
      if (pathname === '/api/friends' && req.method === 'GET') {
        const session = await requireAuth(req, res)
        if (!session) return true
        const acceptedRows = await db.all(
          `SELECT u.id, u.name, u.username, u.bike_model, u.total_distance, u.total_rides, u.total_minutes, u.max_speed
           FROM friends f
           JOIN users u ON u.id = f.friend_id
           WHERE f.user_id = ? AND (f.status = 'accepted' OR f.status IS NULL)
           ORDER BY LOWER(u.name) ASC`,
          session.user.id
        )

        const incomingRows = await db.all(
          `SELECT u.id, u.name, u.username, u.bike_model, u.total_distance, u.total_rides, u.total_minutes, u.max_speed, f.created_at
           FROM friends f
           JOIN users u ON u.id = f.user_id
           WHERE f.friend_id = ? AND f.status = 'pending'
           ORDER BY f.created_at DESC`,
          session.user.id
        )

        const outgoingRows = await db.all(
          `SELECT u.id, u.name, u.username, u.bike_model, u.total_distance, u.total_rides, u.total_minutes, u.max_speed, f.created_at
           FROM friends f
           JOIN users u ON u.id = f.friend_id
           WHERE f.user_id = ? AND f.status = 'pending'
           ORDER BY f.created_at DESC`,
          session.user.id
        )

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
        const session = await requireAuth(req, res)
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

        const target = await db.get(
          'SELECT id, name, username, bike_model, total_distance, total_rides, total_minutes, max_speed FROM users WHERE LOWER(username) = ? OR LOWER(name) = ?',
          nickname,
          nickname
        )

        if (!target) {
          jsonSend(res, 404, { error: 'Пользователь с таким ником не найден.' })
          return true
        }
        if (target.id === session.user.id) {
          jsonSend(res, 400, { error: 'Нельзя добавить в друзья самого себя.' })
          return true
        }

        const outcome = await runInTransaction(async (tx) => {
          if (await areMutualFriends(session.user.id, target.id, tx)) {
            return { code: 409, error: 'Этот пользователь уже в списке ваших друзей.' }
          }
          const alreadySent = await tx.get(
            "SELECT id FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'",
            session.user.id,
            target.id
          )
          if (alreadySent) {
            return { code: 409, error: 'Запрос в друзья этому пользователю уже отправлен.' }
          }

          const incomingPending = await tx.get(
            "SELECT id FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'",
            target.id,
            session.user.id
          )
          const now = new Date().toISOString()

          if (incomingPending) {
            await tx.run("UPDATE friends SET status = 'accepted' WHERE id = ?", incomingPending.id)
            await tx.run(
              `INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at)
               VALUES (?, ?, ?, ?, 'accepted', ?)
               ON CONFLICT (user_id, friend_id) DO UPDATE SET status = 'accepted', initiator_id = excluded.initiator_id`,
              `fr_${generateSessionToken(8)}`,
              session.user.id,
              target.id,
              target.id,
              now
            )
            return { code: 200, status: 'accepted', friend: sanitizePublicFriend(target) }
          }

          await tx.run(
            "INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
            `fr_${generateSessionToken(8)}`,
            session.user.id,
            target.id,
            session.user.id,
            now
          )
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
        const session = await requireAuth(req, res)
        if (!session) return true
        const body = await parseBody(req)
        const requesterId = sanitizeInput(body.friendId || body.requesterId || '', 80)
        if (!requesterId) {
          jsonSend(res, 400, { error: 'Не указан отправитель запроса.' })
          return true
        }

        const accepted = await runInTransaction(async (tx) => {
          const reqRow = await tx.get(
            "SELECT id FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'",
            requesterId,
            session.user.id
          )
          if (!reqRow) return null
          const now = new Date().toISOString()
          await tx.run("UPDATE friends SET status = 'accepted' WHERE id = ?", reqRow.id)
          await tx.run(
            `INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at)
             VALUES (?, ?, ?, ?, 'accepted', ?)
             ON CONFLICT (user_id, friend_id) DO UPDATE SET status = 'accepted', initiator_id = excluded.initiator_id`,
            `fr_${generateSessionToken(8)}`,
            session.user.id,
            requesterId,
            requesterId,
            now
          )
          const u = await tx.get(
            'SELECT id, name, username, bike_model, total_distance, total_rides, total_minutes, max_speed FROM users WHERE id = ?',
            requesterId
          )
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
        const session = await requireAuth(req, res)
        if (!session) return true
        const body = await parseBody(req)
        const requesterId = sanitizeInput(body.friendId || body.requesterId || '', 80)
        if (!requesterId) {
          jsonSend(res, 400, { error: 'Не указан отправитель запроса.' })
          return true
        }
        const info = await db.run(
          "DELETE FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'",
          requesterId,
          session.user.id
        )
        if (!info.changes) {
          jsonSend(res, 404, { error: 'Запрос не найден.' })
          return true
        }
        jsonSend(res, 200, { ok: true })
        return true
      }

      // DELETE /api/friends/request/:targetId — cancel outgoing pending friend request
      if (pathname.startsWith('/api/friends/request/') && req.method === 'DELETE') {
        const session = await requireAuth(req, res)
        if (!session) return true
        const targetId = decodeURIComponent(pathname.split('/').pop() || '')
        const info = await db.run(
          "DELETE FROM friends WHERE user_id = ? AND friend_id = ? AND status = 'pending'",
          session.user.id,
          targetId
        )
        if (!info.changes) {
          jsonSend(res, 404, { error: 'Исходящий запрос не найден.' })
          return true
        }
        jsonSend(res, 200, { ok: true })
        return true
      }

      // DELETE /api/friends/:friendId — strictly authenticated
      if (pathname.startsWith('/api/friends/') && req.method === 'DELETE') {
        const session = await requireAuth(req, res)
        if (!session) return true
        const friendId = decodeURIComponent(pathname.split('/').pop() || '')
        if (!friendId) {
          jsonSend(res, 400, { error: 'Не указан ID друга.' })
          return true
        }
        await db.run(
          'DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)',
          session.user.id,
          friendId,
          friendId,
          session.user.id
        )
        jsonSend(res, 200, { ok: true })
        return true
      }

      // GET /api/messages — strict auth + mutual accepted friendship + newest-first pagination
      if (pathname === '/api/messages' && req.method === 'GET') {
        const session = await requireAuth(req, res)
        if (!session) return true
        const friendId = sanitizeInput(url.searchParams.get('friendId') || '', 80)
        if (!friendId) {
          jsonSend(res, 400, { error: 'Не указан собеседник.' })
          return true
        }
        if (!(await areMutualFriends(session.user.id, friendId))) {
          jsonSend(res, 403, { error: 'Просмотр переписки доступен только для друзей.' })
          return true
        }

        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50))
        const before = url.searchParams.get('before')
        let rows
        if (before && !Number.isNaN(Date.parse(before))) {
          rows = await db.all(
            `SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at
             FROM messages
             WHERE ((sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?))
               AND created_at < ?
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            session.user.id,
            friendId,
            friendId,
            session.user.id,
            before,
            limit + 1
          )
        } else {
          rows = await db.all(
            `SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at
             FROM messages
             WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)
             ORDER BY created_at DESC, id DESC
             LIMIT ?`,
            session.user.id,
            friendId,
            friendId,
            session.user.id,
            limit + 1
          )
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
        const session = await requireAuth(req, res)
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
        if (!(await areMutualFriends(session.user.id, receiverId))) {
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
          const existingMsg = await db.get(
            'SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at FROM messages WHERE sender_id = ? AND client_msg_id = ?',
            session.user.id,
            clientMessageId
          )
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
        const insertRes = await db.run(
          `INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (sender_id, client_msg_id) WHERE client_msg_id IS NOT NULL DO NOTHING`,
          id,
          session.user.id,
          receiverId,
          text,
          type,
          payload ? JSON.stringify(payload) : null,
          clientMessageId,
          createdAt
        )

        if (clientMessageId && insertRes.changes === 0) {
          const dupMsg = await db.get(
            'SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at FROM messages WHERE sender_id = ? AND client_msg_id = ?',
            session.user.id,
            clientMessageId
          )
          if (dupMsg) {
            jsonSend(res, 200, {
              ok: true,
              status: 'already_saved',
              persisted: true,
              deduplicated: true,
              messageId: dupMsg.id,
              message: {
                id: dupMsg.id,
                senderId: dupMsg.sender_id,
                receiverId: dupMsg.receiver_id,
                text: dupMsg.text || '',
                type: dupMsg.type || 'text',
                payload: safeJsonParse(dupMsg.payload, null),
                clientMessageId: dupMsg.client_msg_id,
                createdAt: dupMsg.created_at
              }
            })
            return true
          }
        }

        const persistedRow = await db.get(
          'SELECT id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at FROM messages WHERE id = ? AND sender_id = ?',
          id,
          session.user.id
        )
        if (!persistedRow) {
          jsonSend(res, 500, { ok: false, persisted: false, error: 'Не удалось подтвердить сохранение сообщения.' })
          return true
        }

        jsonSend(res, 201, {
          ok: true,
          status: 'saved',
          persisted: true,
          messageId: persistedRow.id,
          message: {
            id: persistedRow.id,
            senderId: persistedRow.sender_id,
            receiverId: persistedRow.receiver_id,
            text: persistedRow.text || '',
            type: persistedRow.type || 'text',
            payload: safeJsonParse(persistedRow.payload, null),
            clientMessageId: persistedRow.client_msg_id,
            createdAt: persistedRow.created_at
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
      if (isDbTransientError(err)) {
        logStructured('error', 'db_transient_unavailable', { dialect: db.dialect, pathname, code: err.code })
        jsonSend(res, 503, { error: 'База данных временно недоступна. Повторите запрос.' })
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
    dialect: db.dialect,
    ready: ensureBackendReady,
    handleApiRequest,
    syncUserStatsFromRides,
    getUserStats,
    checkIntegrity() {
      if (db.dialect === 'postgres') {
        return { ok: true, dialect: 'postgres' }
      }
      return verifySqliteIntegrity(dbPath)
    },
    async close() {
      if (backupTimer) {
        clearInterval(backupTimer)
        backupTimer = null
      }
      try {
        await db.close()
      } catch {}
    }
  }
}
