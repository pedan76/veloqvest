import {
  sanitizeInput,
  timingSafeCompare,
  checkRateLimit,
  resetRateLimit,
  generateSecureCode,
  generateSessionToken,
  signValue,
  verifySignedValue,
  parseCookies,
  serializeCookie,
  isSecureRequest
} from './security.js'
import { sendVerificationEmail } from './mailer.js'

const CHALLENGE_TTL_MS = 10 * 60 * 1000
const RESEND_COOLDOWN_MS = 45 * 1000
const MAX_2FA_ATTEMPTS = 5
export const DEVICE_TRUST_COOKIE = 'vq_device'

export async function init2FATables(db) {
  await db.exec(`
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
      expires_at BIGINT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_sent_at BIGINT NOT NULL DEFAULT 0,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_login_2fa_user_dev ON login_2fa_challenges(user_id, device_id);
  `)
}

export function normalizeDeviceId(deviceId) {
  const clean = String(deviceId || '')
    .trim()
    .replace(/[^a-zA-Z0-9._:-]/g, '')
    .slice(0, 128)
  return clean.length >= 6 ? clean : ''
}

export function maskEmail(email) {
  const raw = String(email || '').trim()
  const at = raw.indexOf('@')
  if (at <= 1) return '***'
  const local = raw.slice(0, at)
  const domain = raw.slice(at)
  const shown = local.slice(0, Math.min(2, local.length))
  return `${shown}${'*'.repeat(Math.max(2, local.length - shown.length))}${domain}`
}

/**
 * Verifies device trust using BOTH a cryptographic HMAC-signed HttpOnly cookie
 * issued by the server and a matching record inside trusted_devices.
 * Never trusts an unsigned client-controlled deviceId alone.
 */
export async function isDeviceTrusted(db, { req, userId, deviceId, secret, ip = '' }) {
  const normDev = normalizeDeviceId(deviceId)
  if (!userId || !normDev || !secret) return false

  const cookies = parseCookies(req)
  const signedCookie = cookies[DEVICE_TRUST_COOKIE]
  if (!signedCookie) return false

  const verifiedPayload = verifySignedValue(signedCookie, secret)
  if (!verifiedPayload) return false

  const sepIdx = verifiedPayload.indexOf(':')
  if (sepIdx <= 0) return false
  const cookieUserId = verifiedPayload.slice(0, sepIdx)
  const cookieDeviceId = verifiedPayload.slice(sepIdx + 1)

  if (!timingSafeCompare(cookieUserId, userId) || !timingSafeCompare(cookieDeviceId, normDev)) {
    return false
  }

  const row = await db.get(
    'SELECT id FROM trusted_devices WHERE user_id = ? AND device_id = ?',
    userId,
    normDev
  )
  if (!row) return false

  await db.run(
    'UPDATE trusted_devices SET last_used_at = ?, ip = ? WHERE id = ?',
    new Date().toISOString(),
    String(ip || '').slice(0, 80),
    row.id
  )
  return true
}

export async function trustUserDevice(db, { userId, deviceId, deviceName = '', ip = '', secret = '', req = null }) {
  const normDev = normalizeDeviceId(deviceId)
  if (!userId || !normDev) return { cookieHeader: null }
  const now = new Date().toISOString()
  const cleanName = sanitizeInput(deviceName || 'Неизвестное устройство', 120)
  const cleanIp = String(ip || '').slice(0, 80)
  const existing = await db.get(
    'SELECT id FROM trusted_devices WHERE user_id = ? AND device_id = ?',
    userId,
    normDev
  )

  if (existing) {
    await db.run(
      'UPDATE trusted_devices SET device_name = ?, ip = ?, last_used_at = ? WHERE id = ?',
      cleanName,
      cleanIp,
      now,
      existing.id
    )
  } else {
    const id = `dev_${generateSessionToken(10)}`
    await db.run(
      'INSERT INTO trusted_devices (id, user_id, device_id, device_name, ip, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      userId,
      normDev,
      cleanName,
      cleanIp,
      now,
      now
    )
  }

  if (!secret) return { cookieHeader: null }
  const signed = signValue(`${userId}:${normDev}`, secret)
  const cookieHeader = serializeCookie(DEVICE_TRUST_COOKIE, signed, {
    maxAge: 60 * 60 * 24 * 60,
    httpOnly: true,
    sameSite: 'Lax',
    secure: isSecureRequest(req)
  })
  return { cookieHeader }
}

export async function createOrReuseLogin2FAChallenge(
  db,
  { user, deviceId, deviceName = '', ip = '', sendMail = sendVerificationEmail }
) {
  const normDev = normalizeDeviceId(deviceId) || `sess_${generateSessionToken(8)}`
  const cleanName = sanitizeInput(deviceName || 'Веб-браузер', 120)
  const now = Date.now()

  await db.run('DELETE FROM login_2fa_challenges WHERE expires_at < ?', now)

  const existing = await db.get(
    'SELECT * FROM login_2fa_challenges WHERE user_id = ? AND device_id = ? AND expires_at > ?',
    user.id,
    normDev,
    now
  )

  if (existing && now - Number(existing.last_sent_at || 0) < RESEND_COOLDOWN_MS) {
    return {
      ok: true,
      reused: true,
      challengeToken: existing.token,
      maskedEmail: maskEmail(user.email),
      cooldownSec: Math.ceil((RESEND_COOLDOWN_MS - (now - Number(existing.last_sent_at || 0))) / 1000)
    }
  }

  const code = generateSecureCode(6)
  const token = existing ? existing.token : `2fa_${generateSessionToken(24)}`
  const expiresAt = now + CHALLENGE_TTL_MS

  const mailRes = await sendMail({
    to: user.email,
    code,
    type: 'login_2fa',
    deviceName: cleanName,
    ip,
    name: user.name
  })

  if (!mailRes.sent) {
    return {
      ok: false,
      error: mailRes.error || 'Не удалось отправить код двухфакторной аутентификации.'
    }
  }

  if (existing) {
    await db.run(
      'UPDATE login_2fa_challenges SET code = ?, expires_at = ?, attempts = 0, last_sent_at = ?, device_name = ? WHERE token = ?',
      code,
      expiresAt,
      now,
      cleanName,
      token
    )
  } else {
    await db.run(
      'INSERT INTO login_2fa_challenges (token, user_id, email, device_id, device_name, code, expires_at, attempts, last_sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
      token,
      user.id,
      user.email,
      normDev,
      cleanName,
      code,
      expiresAt,
      now
    )
  }

  return {
    ok: true,
    challengeToken: token,
    maskedEmail: maskEmail(user.email),
    expiresInSec: Math.floor(CHALLENGE_TTL_MS / 1000)
  }
}

export async function verifyLogin2FAChallenge(db, { challengeToken, code, ip = '', trustDevice = true, secret = '', req = null }) {
  const token = String(challengeToken || '').trim()
  const enteredCode = String(code || '').trim()
  if (!token || !enteredCode) {
    return { ok: false, status: 400, error: 'Укажите токен входа и код подтверждения.' }
  }

  const challenge = await db.get('SELECT * FROM login_2fa_challenges WHERE token = ?', token)
  if (!challenge) {
    return { ok: false, status: 400, error: 'Сессия подтверждения не найдена или истекла.' }
  }
  if (Date.now() > Number(challenge.expires_at)) {
    await db.run('DELETE FROM login_2fa_challenges WHERE token = ?', token)
    return { ok: false, status: 400, error: 'Срок действия кода истёк. Войдите снова.' }
  }
  if (Number(challenge.attempts || 0) >= MAX_2FA_ATTEMPTS) {
    await db.run('DELETE FROM login_2fa_challenges WHERE token = ?', token)
    return { ok: false, status: 429, error: 'Превышено количество попыток ввода кода 2FA.' }
  }

  if (!timingSafeCompare(challenge.code, enteredCode)) {
    await db.run('UPDATE login_2fa_challenges SET attempts = attempts + 1 WHERE token = ?', token)
    const remaining = MAX_2FA_ATTEMPTS - (Number(challenge.attempts || 0) + 1)
    return {
      ok: false,
      status: 400,
      error: remaining > 0 ? `Неверный код. Осталось попыток: ${remaining}` : 'Код заблокирован после неверных попыток.'
    }
  }

  const user = await db.get('SELECT * FROM users WHERE id = ?', challenge.user_id)
  if (!user) {
    await db.run('DELETE FROM login_2fa_challenges WHERE token = ?', token)
    return { ok: false, status: 404, error: 'Пользователь не найден.' }
  }

  const extraCookies = []
  if (trustDevice) {
    const trusted = await trustUserDevice(db, {
      userId: user.id,
      deviceId: challenge.device_id,
      deviceName: challenge.device_name,
      ip,
      secret,
      req
    })
    if (trusted.cookieHeader) extraCookies.push(trusted.cookieHeader)
  }

  await db.run('DELETE FROM login_2fa_challenges WHERE token = ?', token)
  return {
    ok: true,
    user,
    deviceId: challenge.device_id,
    deviceName: challenge.device_name,
    extraCookies
  }
}

export async function resendLogin2FAChallenge(db, { challengeToken, ip = '', sendMail = sendVerificationEmail }) {
  const token = String(challengeToken || '').trim()
  if (!token) return { ok: false, status: 400, error: 'Не указан токен входа.' }

  const challenge = await db.get('SELECT * FROM login_2fa_challenges WHERE token = ?', token)
  if (!challenge) {
    return { ok: false, status: 400, error: 'Сессия подтверждения не найдена.' }
  }

  const now = Date.now()
  if (now - Number(challenge.last_sent_at || 0) < RESEND_COOLDOWN_MS) {
    const waitSec = Math.ceil((RESEND_COOLDOWN_MS - (now - Number(challenge.last_sent_at || 0))) / 1000)
    return { ok: false, status: 429, error: `Подождите ${waitSec} сек. перед повторной отправкой.` }
  }

  const user = await db.get('SELECT id, name, email FROM users WHERE id = ?', challenge.user_id)
  if (!user) return { ok: false, status: 404, error: 'Пользователь не найден.' }

  const newCode = generateSecureCode(6)
  const mailRes = await sendMail({
    to: user.email,
    code: newCode,
    type: 'login_2fa',
    deviceName: challenge.device_name,
    ip,
    name: user.name
  })

  if (!mailRes.sent) {
    return { ok: false, status: 500, error: mailRes.error || 'Не удалось повторно отправить код.' }
  }

  await db.run(
    'UPDATE login_2fa_challenges SET code = ?, expires_at = ?, attempts = 0, last_sent_at = ? WHERE token = ?',
    newCode,
    now + CHALLENGE_TTL_MS,
    now,
    token
  )

  return { ok: true, maskedEmail: maskEmail(user.email) }
}

export async function handleAuth2FARoutes({
  pathname,
  req,
  res,
  db,
  ip,
  secret,
  parseBody,
  sendJson,
  requireAuth,
  sanitizeUser,
  issueSession,
  syncUserStatsFromRides,
  getUserStats,
  sendMail = sendVerificationEmail
}) {
  // POST /api/auth/2fa/verify
  if (pathname === '/api/auth/2fa/verify' && req.method === 'POST') {
    const rl = checkRateLimit(`2fa_verify:${ip}`, 12, 5 * 60 * 1000)
    if (!rl.allowed) {
      return sendJson(res, 429, { error: `Слишком много попыток. Подождите ${rl.retryAfterSec} сек.` }), true
    }

    const body = await parseBody(req)
    const tokenKey = `2fa_tok:${String(body.challengeToken || '').slice(0, 64)}`
    const rlToken = checkRateLimit(tokenKey, 6, 5 * 60 * 1000)
    if (!rlToken.allowed) {
      return sendJson(res, 429, { error: `Повторите через ${rlToken.retryAfterSec} сек.` }), true
    }

    const result = await verifyLogin2FAChallenge(db, {
      challengeToken: body.challengeToken,
      code: body.code,
      ip,
      trustDevice: body.trustDevice !== false,
      secret,
      req
    })

    if (!result.ok) {
      sendJson(res, result.status || 400, { error: result.error })
      return true
    }

    resetRateLimit(`2fa_verify:${ip}`)
    resetRateLimit(tokenKey)

    await syncUserStatsFromRides(result.user.id)
    const stats = await getUserStats(result.user.id)
    const { setCookies } = await issueSession(req, result.user, {
      deviceId: result.deviceId,
      deviceName: result.deviceName,
      extraCookies: result.extraCookies
    })

    sendJson(
      res,
      200,
      {
        ok: true,
        user: { ...sanitizeUser(result.user), ...stats }
      },
      { 'Set-Cookie': setCookies }
    )
    return true
  }

  // POST /api/auth/2fa/resend
  if (pathname === '/api/auth/2fa/resend' && req.method === 'POST') {
    const rl = checkRateLimit(`2fa_resend:${ip}`, 6, 5 * 60 * 1000)
    if (!rl.allowed) {
      sendJson(res, 429, { error: `Подождите ${rl.retryAfterSec} сек.` })
      return true
    }
    const body = await parseBody(req)
    const result = await resendLogin2FAChallenge(db, {
      challengeToken: body.challengeToken,
      ip,
      sendMail
    })
    if (!result.ok) {
      sendJson(res, result.status || 400, { error: result.error })
      return true
    }
    sendJson(res, 200, { ok: true, maskedEmail: result.maskedEmail })
    return true
  }

  // GET /api/auth/devices — strict authenticated ownership
  if (pathname === '/api/auth/devices' && req.method === 'GET') {
    const session = await requireAuth(req, res)
    if (!session) return true
    const devices = await db.all(
      'SELECT id, device_id, device_name, ip, last_used_at, created_at FROM trusted_devices WHERE user_id = ? ORDER BY last_used_at DESC',
      session.user.id
    )
    sendJson(res, 200, { ok: true, devices })
    return true
  }

  // DELETE /api/auth/devices/:id — strict authenticated ownership
  if (pathname.startsWith('/api/auth/devices/') && req.method === 'DELETE') {
    const session = await requireAuth(req, res)
    if (!session) return true
    const recordId = decodeURIComponent(pathname.split('/').pop() || '')
    const info = await db.run(
      'DELETE FROM trusted_devices WHERE id = ? AND user_id = ?',
      recordId,
      session.user.id
    )
    if (!info.changes) {
      sendJson(res, 404, { error: 'Устройство не найдено.' })
      return true
    }
    sendJson(res, 200, { ok: true })
    return true
  }

  return false
}
