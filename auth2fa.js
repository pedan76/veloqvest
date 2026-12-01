import crypto from 'node:crypto'
import {
  timingSafeCompare,
  sanitizeInput,
  checkRateLimit
} from './security.js'

/**
 * Инициализация таблиц доверенных устройств и 2FA-челленджей входа
 */
export function init2FATables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trusted_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT,
      ip TEXT,
      last_used_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(user_id, device_id),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id);

    CREATE TABLE IF NOT EXISTS login_2fa_challenges (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      device_id TEXT NOT NULL,
      device_name TEXT,
      code TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_sent_at INTEGER NOT NULL DEFAULT 0,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_login_2fa_user_dev ON login_2fa_challenges(user_id, device_id);
  `)
}

/**
 * Валидация и очистка идентификатора устройства
 */
export function normalizeDeviceId(deviceId) {
  if (!deviceId || typeof deviceId !== 'string') return ''
  const clean = deviceId.trim()
  if (!/^[a-zA-Z0-9_-]{12,80}$/.test(clean)) return ''
  return clean
}

/**
 * Проверка, является ли устройство доверенным для данного пользователя
 */
export function isDeviceTrusted(db, userId, deviceId, ip = '') {
  const cleanId = normalizeDeviceId(deviceId)
  if (!userId || !cleanId) return false

  const row = db
    .prepare('SELECT id FROM trusted_devices WHERE user_id = ? AND device_id = ?')
    .get(userId, cleanId)

  if (!row) return false

  try {
    db.prepare('UPDATE trusted_devices SET last_used_at = ?, ip = COALESCE(NULLIF(?, \'\'), ip) WHERE id = ?')
      .run(new Date().toISOString(), sanitizeInput(ip, 64), row.id)
  } catch { }

  return true
}

/**
 * Сохранение или обновление доверенного устройства пользователя
 */
export function trustUserDevice(db, { userId, deviceId, deviceName = '', ip = '' }) {
  const cleanId = normalizeDeviceId(deviceId)
  if (!userId || !cleanId) return null

  const now = new Date().toISOString()
  const cleanName = sanitizeInput(deviceName, 80) || 'Браузер'
  const cleanIp = sanitizeInput(ip, 64)
  const recordId = 'dev_' + crypto.randomBytes(8).toString('hex')

  db.prepare(`
    INSERT INTO trusted_devices (id, user_id, device_id, device_name, ip, last_used_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, device_id) DO UPDATE SET
      device_name = COALESCE(NULLIF(excluded.device_name, ''), trusted_devices.device_name),
      ip = COALESCE(NULLIF(excluded.ip, ''), trusted_devices.ip),
      last_used_at = excluded.last_used_at
  `).run(recordId, userId, cleanId, cleanName, cleanIp, now, now)

  return recordId
}

/**
 * Создание или переиспользование 2FA-челленджа при входе с нового устройства
 */
export async function createOrReuseLogin2FAChallenge(db, { user, deviceId, deviceName, ip, sendEmailFn }) {
  const now = Date.now()
  const cleanDeviceId = normalizeDeviceId(deviceId)
  const cleanDeviceName = sanitizeInput(deviceName, 80) || 'Новое устройство'

  // Очищаем просроченные челленджи
  db.prepare('DELETE FROM login_2fa_challenges WHERE expires_at < ?').run(now)

  // Если на это устройство код уже был отправлен менее минуты назад — даём ввести его, не спамя почтой
  if (cleanDeviceId) {
    const existing = db.prepare(`
      SELECT token, last_sent_at FROM login_2fa_challenges
      WHERE user_id = ? AND device_id = ? AND expires_at > ? AND attempts < 5
      LIMIT 1
    `).get(user.id, cleanDeviceId, now)

    if (existing && (now - existing.last_sent_at < 60 * 1000)) {
      return {
        ok: true,
        reused: true,
        challengeToken: existing.token,
        email: user.email,
        deviceName: cleanDeviceName,
        message: `Код подтверждения уже отправлен на ${user.email}. Введите его из письма.`
      }
    }
  }

  const ipLimit = checkRateLimit(`send_2fa_ip:${ip}`, { maxRequests: 8, windowMs: 10 * 60 * 1000 })
  if (!ipLimit.allowed) {
    return {
      ok: false,
      errorStatus: 429,
      error: `Слишком много запросов кода подтверждения. Подождите ${ipLimit.retryAfterSec} сек.`
    }
  }

  const emailLimit = checkRateLimit(`send_2fa_email:${user.email}`, { maxRequests: 1, windowMs: 60 * 1000 })
  if (!emailLimit.allowed) {
    return {
      ok: false,
      errorStatus: 429,
      error: `Пожалуйста, подождите ${emailLimit.retryAfterSec} сек. перед повторной отправкой кода.`
    }
  }

  const code = String(crypto.randomInt(100000, 1000000))
  const token = crypto.randomBytes(24).toString('hex')
  const expiresAt = now + 10 * 60 * 1000

  db.prepare('DELETE FROM login_2fa_challenges WHERE user_id = ? AND device_id = ?')
    .run(user.id, cleanDeviceId)

  db.prepare(`
    INSERT INTO login_2fa_challenges (token, user_id, email, device_id, device_name, code, expires_at, attempts, last_sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
  `).run(token, user.id, user.email, cleanDeviceId, cleanDeviceName, code, expiresAt, now)

  const mailResult = await sendEmailFn({
    to: user.email,
    code,
    type: 'login_2fa',
    deviceName: cleanDeviceName
  })

  if (!mailResult.sent) {
    db.prepare('DELETE FROM login_2fa_challenges WHERE token = ?').run(token)
    return {
      ok: false,
      errorStatus: 500,
      error: mailResult.error || 'Не удалось отправить 2FA-код подтверждения на почту'
    }
  }

  console.log(`[VeloQuest 2FA] Код подтверждения входа с нового устройства (${cleanDeviceName}) отправлен на ${user.email}`)

  return {
    ok: true,
    reused: false,
    challengeToken: token,
    email: user.email,
    deviceName: cleanDeviceName,
    message: `Вход с нового устройства. Код подтверждения отправлен на ${user.email}.`
  }
}

/**
 * Проверка 2FA-кода для завершения входа
 */
export function verifyLogin2FAChallenge(db, { challengeToken, code, ip = '', trustDevice = true }) {
  const cleanToken = sanitizeInput(challengeToken, 100)
  const cleanCode = sanitizeInput(code, 10)

  if (!cleanToken || !cleanCode) {
    return { ok: false, errorStatus: 400, error: 'Необходимо указать токен и 6-значный код' }
  }

  const row = db
    .prepare('SELECT token, user_id, email, device_id, device_name, code, expires_at, attempts FROM login_2fa_challenges WHERE token = ?')
    .get(cleanToken)

  if (!row) {
    return { ok: false, errorStatus: 400, error: 'Сессия подтверждения не найдена или устарела. Войдите заново.' }
  }

  if (row.attempts >= 5) {
    db.prepare('DELETE FROM login_2fa_challenges WHERE token = ?').run(cleanToken)
    return {
      ok: false,
      errorStatus: 429,
      error: 'Превышено количество попыток ввода кода. Код аннулирован — выполните вход заново.'
    }
  }

  if (Date.now() > row.expires_at) {
    db.prepare('DELETE FROM login_2fa_challenges WHERE token = ?').run(cleanToken)
    return { ok: false, errorStatus: 400, error: 'Срок действия кода истёк. Запросите новый код или войдите заново.' }
  }

  if (!timingSafeCompare(row.code, cleanCode)) {
    db.prepare('UPDATE login_2fa_challenges SET attempts = attempts + 1 WHERE token = ?').run(cleanToken)
    const left = Math.max(0, 5 - (row.attempts + 1))
    return { ok: false, errorStatus: 400, error: `Неверный код. Осталось попыток: ${left}` }
  }

  db.prepare('DELETE FROM login_2fa_challenges WHERE token = ?').run(cleanToken)

  if (trustDevice && row.device_id) {
    trustUserDevice(db, {
      userId: row.user_id,
      deviceId: row.device_id,
      deviceName: row.device_name,
      ip
    })
  }

  return { ok: true, userId: row.user_id }
}

/**
 * Повторная отправка 2FA-кода по активному challengeToken
 */
export async function resendLogin2FAChallenge(db, { challengeToken, ip, sendEmailFn }) {
  const cleanToken = sanitizeInput(challengeToken, 100)
  if (!cleanToken) {
    return { ok: false, errorStatus: 400, error: 'Токен сессии обязателен' }
  }

  const row = db
    .prepare('SELECT token, user_id, email, device_name, last_sent_at FROM login_2fa_challenges WHERE token = ?')
    .get(cleanToken)

  if (!row) {
    return { ok: false, errorStatus: 400, error: 'Сессия подтверждения не найдена или истекла. Повторите вход.' }
  }

  const now = Date.now()
  const elapsed = now - (row.last_sent_at || 0)
  if (elapsed < 60 * 1000) {
    const waitSec = Math.ceil((60 * 1000 - elapsed) / 1000)
    return { ok: false, errorStatus: 429, error: `Подождите ${waitSec} сек. перед повторной отправкой кода.` }
  }

  const ipLimit = checkRateLimit(`send_2fa_ip:${ip}`, { maxRequests: 8, windowMs: 10 * 60 * 1000 })
  if (!ipLimit.allowed) {
    return {
      ok: false,
      errorStatus: 429,
      error: `Слишком много запросов кода. Подождите ${ipLimit.retryAfterSec} сек.`
    }
  }

  const newCode = String(crypto.randomInt(100000, 1000000))
  const expiresAt = now + 10 * 60 * 1000

  db.prepare(`
    UPDATE login_2fa_challenges
    SET code = ?, expires_at = ?, attempts = 0, last_sent_at = ?
    WHERE token = ?
  `).run(newCode, expiresAt, now, cleanToken)

  const mailResult = await sendEmailFn({
    to: row.email,
    code: newCode,
    type: 'login_2fa',
    deviceName: row.device_name
  })

  if (!mailResult.sent) {
    return {
      ok: false,
      errorStatus: 500,
      error: mailResult.error || 'Не удалось повторно отправить письмо с кодом'
    }
  }

  return {
    ok: true,
    message: `Новый код подтверждения отправлен на ${row.email}.`
  }
}

/**
 * Обработчик API-маршрутов 2FA и доверенных устройств (общий для Vite и server.js)
 */
export async function handleAuth2FARoutes({
  db,
  pathname,
  req,
  res,
  url,
  parseBody,
  sendJson,
  getClientIp,
  sendVerificationEmail,
  buildSafeUser
}) {
  // Проверка 2FA-кода при входе с нового устройства
  if (pathname === '/api/auth/verify-2fa' && req.method === 'POST') {
    const ip = getClientIp(req)
    const { challengeToken, code, trustDevice } = await parseBody(req)
    const result = verifyLogin2FAChallenge(db, {
      challengeToken,
      code,
      ip,
      trustDevice: trustDevice !== false
    })

    if (!result.ok) {
      sendJson(res, result.errorStatus || 400, { error: result.error })
      return true
    }

    const user = db
      .prepare('SELECT id, name, username, email, phone, bike_model, registered_at FROM users WHERE id = ?')
      .get(result.userId)

    if (!user) {
      sendJson(res, 404, { error: 'Пользователь не найден' })
      return true
    }

    sendJson(res, 200, { ok: true, user: buildSafeUser(user) })
    return true
  }

  // Повторная отправка 2FA-кода
  if (pathname === '/api/auth/resend-2fa' && req.method === 'POST') {
    const ip = getClientIp(req)
    const { challengeToken } = await parseBody(req)
    const result = await resendLogin2FAChallenge(db, {
      challengeToken,
      ip,
      sendEmailFn: sendVerificationEmail
    })

    if (!result.ok) {
      sendJson(res, result.errorStatus || 400, { error: result.error })
      return true
    }

    sendJson(res, 200, { ok: true, message: result.message })
    return true
  }

  // Список доверенных устройств пользователя
  if (pathname === '/api/auth/devices' && req.method === 'GET') {
    const userId = url.searchParams.get('userId')
    const currentDeviceId = normalizeDeviceId(url.searchParams.get('deviceId') || '')
    if (!userId) {
      sendJson(res, 400, { error: 'userId обязателен' })
      return true
    }

    const rows = db.prepare(`
      SELECT id, device_id, device_name, ip, last_used_at, created_at
      FROM trusted_devices
      WHERE user_id = ?
      ORDER BY last_used_at DESC
    `).all(userId)

    const devices = rows.map(d => ({
      id: d.id,
      deviceName: d.device_name || 'Устройство',
      ip: d.ip || '',
      lastUsedAt: d.last_used_at,
      createdAt: d.created_at,
      isCurrent: Boolean(currentDeviceId && d.device_id === currentDeviceId)
    }))

    sendJson(res, 200, { ok: true, devices })
    return true
  }

  // Отзыв доверенного устройства (при следующем входе с него потребуется 2FA)
  if (pathname.startsWith('/api/auth/devices/') && req.method === 'DELETE') {
    const recordId = decodeURIComponent(pathname.replace('/api/auth/devices/', '')).trim()
    const userId = url.searchParams.get('userId')
    if (!recordId || !userId) {
      sendJson(res, 400, { error: 'id устройства и userId обязательны' })
      return true
    }

    db.prepare('DELETE FROM trusted_devices WHERE id = ? AND user_id = ?').run(recordId, userId)
    sendJson(res, 200, { ok: true })
    return true
  }

  return false
}
