import crypto from 'node:crypto'

const HMAC_PEPPER = crypto.randomBytes(32)

/**
 * Generates a cryptographically secure numeric verification code.
 */
export function generateSecureCode(digits = 6) {
  const min = digits <= 1 ? 0 : 10 ** (digits - 1)
  const max = 10 ** digits
  return String(crypto.randomInt(min, max)).padStart(digits, '0')
}

/**
 * Generates an opaque, cryptographically strong session or challenge token.
 */
export function generateSessionToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url')
}

/**
 * Produces a SHA-256 hex digest so raw session tokens are never persisted in SQLite.
 */
export function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex')
}

/**
 * Signs an arbitrary payload string using HMAC-SHA256.
 */
export function signValue(payload, secret) {
  const data = String(payload || '')
  const mac = crypto.createHmac('sha256', String(secret)).update(data).digest('base64url')
  return `${data}.${mac}`
}

/**
 * Verifies a value previously produced by signValue and returns the payload, or null.
 */
export function verifySignedValue(signed, secret) {
  const raw = String(signed || '')
  const idx = raw.lastIndexOf('.')
  if (idx <= 0) return null
  const payload = raw.slice(0, idx)
  const expected = signValue(payload, secret)
  return timingSafeCompare(raw, expected) ? payload : null
}

/**
 * Hashes a password with salted scrypt (16-byte random salt, 64-byte key).
 */
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex')
  return `${salt}:${derived}`
}

/**
 * Hashes a password asynchronously with salted scrypt (offloaded to libuv threadpool).
 */
export function hashPasswordAsync(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), salt, 64, (err, derived) => {
      if (err) return reject(err)
      resolve(`${salt}:${derived.toString('hex')}`)
    })
  })
}

/**
 * Verifies a plaintext password synchronously against a stored scrypt hash (or legacy plaintext fallback).
 */
export function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false
  if (!storedHash.includes(':')) {
    return timingSafeCompare(String(password), storedHash)
  }
  const [salt, keyHex] = storedHash.split(':')
  if (!salt || !keyHex) return false
  try {
    const keyBuf = Buffer.from(keyHex, 'hex')
    const derived = crypto.scryptSync(String(password), salt, keyBuf.length)
    return keyBuf.length === derived.length && crypto.timingSafeEqual(keyBuf, derived)
  } catch {
    return false
  }
}

/**
 * Verifies a plaintext password asynchronously against a stored scrypt hash without blocking the event loop.
 */
export async function verifyPasswordAsync(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false
  if (!storedHash.includes(':')) {
    return timingSafeCompare(String(password), storedHash)
  }
  const [salt, keyHex] = storedHash.split(':')
  if (!salt || !keyHex) return false
  try {
    const keyBuf = Buffer.from(keyHex, 'hex')
    const derived = await new Promise((resolve, reject) => {
      crypto.scrypt(String(password), salt, keyBuf.length, (err, res) => {
        if (err) return reject(err)
        resolve(res)
      })
    })
    return keyBuf.length === derived.length && crypto.timingSafeEqual(keyBuf, derived)
  } catch {
    return false
  }
}

/**
 * Returns true if the stored password is not yet hashed with salted scrypt.
 */
export function needsPasswordRehash(storedHash) {
  return typeof storedHash !== 'string' || !storedHash.includes(':')
}

/**
 * Constant-time string comparison resistant to length timing side channels.
 */
export function timingSafeCompare(a, b) {
  const macA = crypto.createHmac('sha256', HMAC_PEPPER).update(String(a ?? '')).digest()
  const macB = crypto.createHmac('sha256', HMAC_PEPPER).update(String(b ?? '')).digest()
  return crypto.timingSafeEqual(macA, macB) && String(a ?? '') === String(b ?? '')
}

/**
 * Normalizes and sanitizes general text input (never applied blindly to passwords).
 */
export function sanitizeInput(str, maxLength = 500) {
  if (typeof str !== 'string') return ''
  return str
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLength)
}

export function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase().slice(0, 160)
}

export function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalizeEmail(email))
}

export function parseCookies(req) {
  const header = req?.headers?.cookie
  const cookies = {}
  if (!header || typeof header !== 'string') return cookies
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx <= 0) continue
    const key = part.slice(0, eqIdx).trim()
    const val = part.slice(eqIdx + 1).trim()
    try {
      cookies[key] = decodeURIComponent(val)
    } catch {
      cookies[key] = val
    }
  }
  return cookies
}

export function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value ?? '')}`]
  parts.push(`Path=${options.path || '/'}`)
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`)
  if (options.httpOnly !== false) parts.push('HttpOnly')
  if (options.sameSite) parts.push(`SameSite=${options.sameSite}`)
  if (options.secure) parts.push('Secure')
  return parts.join('; ')
}

export function isSecureRequest(req) {
  if (req?.socket?.encrypted) return true
  const proto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
  return proto === 'https'
}

export function getClientIp(req) {
  const xff = req?.headers?.['x-forwarded-for']
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0].trim()
    if (first) return first.replace(/^::ffff:/, '')
  }
  const remote = req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'unknown'
  return String(remote).replace(/^::ffff:/, '')
}

export function getAllowedOrigins(req = null) {
  const set = new Set([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:4173',
    'http://127.0.0.1:4173',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://veloqvest.onrender.com'
  ])
  const envOrigins = String(process.env.ALLOWED_ORIGIN || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  for (const orig of envOrigins) set.add(orig)

  const host = String(req?.headers?.host || '').trim()
  if (host && /^[a-z0-9.-]+(:\d{1,5})?$/i.test(host)) {
    set.add(`http://${host}`)
    set.add(`https://${host}`)
  }
  return set
}

/**
 * Creates an isolated in-memory fixed-window rate limiter instance.
 */
export function createRateLimiter() {
  const store = new Map()
  let lastPruneAt = Date.now()

  function checkRateLimit(key, maxAttempts = 5, windowMs = 60000) {
    const now = Date.now()
    if (now - lastPruneAt > 60000 || store.size > 4000) {
      for (const [k, rec] of store.entries()) {
        if (now > rec.resetAt) store.delete(k)
      }
      lastPruneAt = now
    }

    let record = store.get(key)
    if (!record || now > record.resetAt) {
      record = { count: 1, resetAt: now + windowMs }
      store.set(key, record)
      return { allowed: true, remaining: Math.max(0, maxAttempts - 1), retryAfterSec: 0 }
    }
    if (record.count >= maxAttempts) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.max(1, Math.ceil((record.resetAt - now) / 1000))
      }
    }
    record.count += 1
    return { allowed: true, remaining: Math.max(0, maxAttempts - record.count), retryAfterSec: 0 }
  }

  function resetRateLimit(key) {
    store.delete(key)
  }

  return { checkRateLimit, resetRateLimit }
}

const defaultRateLimiter = createRateLimiter()

export const checkRateLimit = defaultRateLimiter.checkRateLimit
export const resetRateLimit = defaultRateLimiter.resetRateLimit

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(self)'
}

export const API_CSP = "default-src 'none'; frame-ancestors 'none'"

export function getAppHtmlCsp(isDev = false) {
  const scriptSrc = isDev ? "'self' 'unsafe-inline'" : "'self'"
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://*.tile-cyclosm.openstreetmap.fr https://server.arcgisonline.com https://tiles.stadiamaps.com",
    "connect-src 'self' https://api.open-meteo.com https://valhalla1.openstreetmap.de https://routing.openstreetmap.de https://router.project-osrm.org https://brouter.de https://*.tile.openstreetmap.org https://*.tile-cyclosm.openstreetmap.fr https://server.arcgisonline.com ws://localhost:* ws://127.0.0.1:*",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ')
}
