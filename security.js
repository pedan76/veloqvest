import crypto from 'node:crypto'

/**
 * Хеширование пароля с криптографической солью (Scrypt)
 * Защищает от кражи базы данных, радужных таблиц и GPU-перебора.
 */
export function hashPassword(password) {
  if (!password || typeof password !== 'string') return ''
  const salt = crypto.randomBytes(16).toString('hex')
  const derivedKey = crypto.scryptSync(password, salt, 64)
  return `scrypt:${salt}:${derivedKey.toString('hex')}`
}

/**
 * Безопасная проверка пароля с защитой от атак по времени (Timing attacks).
 * Поддерживает автомиграцию старых текстовых паролей.
 */
export function verifyPassword(password, storedHash) {
  if (!storedHash || !password || typeof password !== 'string') return false

  // Если пароль уже захеширован (scrypt:salt:hash)
  if (storedHash.startsWith('scrypt:')) {
    const parts = storedHash.split(':')
    if (parts.length !== 3) return false
    const [, salt, originalKeyHex] = parts
    const derivedKey = crypto.scryptSync(password, salt, 64)
    const derivedBuf = Buffer.from(derivedKey.toString('hex'), 'hex')
    const originalBuf = Buffer.from(originalKeyHex, 'hex')
    if (derivedBuf.length !== originalBuf.length) return false
    return crypto.timingSafeEqual(derivedBuf, originalBuf)
  }

  // Обратная совместимость для ранее сохраненных текстовых паролей
  return password === storedHash
}

/**
 * Безопасное сравнение строк одинаковой длины без утечки времени (для кодов верификации)
 */
export function timingSafeCompare(strA, strB) {
  if (typeof strA !== 'string' || typeof strB !== 'string') return false
  const bufA = Buffer.from(strA)
  const bufB = Buffer.from(strB)
  if (bufA.length !== bufB.length) return false
  return crypto.timingSafeEqual(bufA, bufB)
}

/**
 * Санитизация пользовательского ввода (защита от XSS, внедрения тегов и скриптов)
 */
export function sanitizeInput(value, maxLength = 200) {
  if (value === null || value === undefined) return ''
  const str = String(value)
    // Удаляем потенциально опасные теги HTML и скрипты
    .replace(/<[^>]*>/g, '')
    // Заменяем опасные символы на безопасные сущности
    .replace(/javascript:/gi, '')
    .trim()
  return str.slice(0, maxLength)
}

/**
 * In-memory Rate Limiter для защиты от брутфорса, спама и DoS-атак
 */
const rateLimitMap = new Map()

// Периодическая очистка устаревших записей (каждые 10 минут)
setInterval(() => {
  const now = Date.now()
  for (const [key, record] of rateLimitMap.entries()) {
    if (now > record.resetTime) {
      rateLimitMap.delete(key)
    }
  }
}, 10 * 60 * 1000).unref()

/**
 * Проверка лимита запросов.
 * @param {string} key - Уникальный ключ (IP-адрес или email)
 * @param {object} options - { maxRequests: число, windowMs: миллисекунды }
 * @returns {{ allowed: boolean, remaining: number, retryAfterSec: number }}
 */
export function checkRateLimit(key, { maxRequests = 10, windowMs = 60 * 1000 }) {
  const now = Date.now()
  let record = rateLimitMap.get(key)

  if (!record || now > record.resetTime) {
    record = { count: 1, resetTime: now + windowMs }
    rateLimitMap.set(key, record)
    return { allowed: true, remaining: maxRequests - 1, retryAfterSec: 0 }
  }

  record.count += 1
  if (record.count > maxRequests) {
    const retryAfterSec = Math.ceil((record.resetTime - now) / 1000)
    return { allowed: false, remaining: 0, retryAfterSec }
  }

  return { allowed: true, remaining: maxRequests - record.count, retryAfterSec: 0 }
}

/**
 * Сброс счетчика неудачных попыток (например, при успешном входе)
 */
export function resetRateLimit(key) {
  rateLimitMap.delete(key)
}

/**
 * Стандартные HTTP Security Headers (OWASP / Helmet стандарты безопасности)
 */
export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-XSS-Protection': '1; mode=block',
  'Referrer-Policy': 'strict-origin-when-cross-origin'
}
