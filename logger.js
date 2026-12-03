const REDACT_KEYS = new Set([
  'password',
  'newpassword',
  'token',
  'challengetoken',
  'sessiontoken',
  'cookie',
  'set-cookie',
  'authorization',
  'code',
  'secret',
  'api-key',
  'apikey'
])

function maskEmailValue(val) {
  const s = String(val || '')
  const at = s.indexOf('@')
  if (at <= 1) return '***'
  return `${s.slice(0, 2)}***${s.slice(at)}`
}

export function redactForLog(value, depth = 0) {
  if (depth > 4) return '[DepthLimit]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (value.includes('@') && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      return maskEmailValue(value)
    }
    return value.length > 300 ? `${value.slice(0, 300)}...` : value
  }
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.slice(0, 15).map((item) => redactForLog(item, depth + 1))
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    const lk = k.toLowerCase()
    if (REDACT_KEYS.has(lk) || lk.includes('password') || lk.includes('secret') || lk.includes('token')) {
      out[k] = '[REDACTED]'
    } else if (lk === 'email') {
      out[k] = maskEmailValue(v)
    } else {
      out[k] = redactForLog(v, depth + 1)
    }
  }
  return out
}

export function logStructured(level, event, meta = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...redactForLog(meta)
  }
  const line = JSON.stringify(entry)
  if (level === 'error') {
    console.error(line)
  } else if (level === 'warn') {
    console.warn(line)
  } else if (process.env.NODE_ENV !== 'test') {
    console.log(line)
  }
}
