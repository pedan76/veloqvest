import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import { logStructured } from './logger.js'

// Parse 64-bit BIGINT (OID 20) as JS Number when within safe integer range (COUNT(*), epoch ms)
pg.types.setTypeParser(20, (val) => {
  if (val === null || val === undefined) return null
  const num = Number(val)
  return Number.isSafeInteger(num) ? num : val
})

function sanitizePgErrorMsg(raw) {
  return String(raw || 'Database error')
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, 'postgresql://***:***@')
    .replace(/(password\s*=\s*)[^\s&;]+/gi, '$1***')
}

function isLoopbackHost(host) {
  const clean = String(host || '').toLowerCase()
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1' || clean === '[::1]'
}

function loadTrustedCa(env, parsedUrl) {
  const inlineCa = String(env.PG_SSL_CA || '').trim()
  if (inlineCa) {
    return inlineCa.replace(/\\n/g, '\n')
  }
  const caPath = String(env.PG_SSL_CA_PATH || parsedUrl?.searchParams?.get('sslrootcert') || '').trim()
  if (caPath) {
    if (!fs.existsSync(caPath)) {
      throw new Error(`PostgreSQL CA certificate file not found: ${caPath}`)
    }
    return fs.readFileSync(caPath, 'utf-8')
  }
  return undefined
}

/**
 * Strips query parameters that conflict with explicit pg `ssl` option
 * without altering credentials, host, port or database name.
 */
export function buildSafePgConnectionString(databaseUrl) {
  const raw = String(databaseUrl || '').trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    parsed.searchParams.delete('sslmode')
    parsed.searchParams.delete('sslrootcert')
    parsed.searchParams.delete('uselibpqcompat')
    return parsed.toString()
  } catch {
    return raw
  }
}

/**
 * Resolves strict PostgreSQL TLS configuration:
 * - Remote hosts default to verified TLS (`rejectUnauthorized: true`).
 * - Supports custom trusted CA (`PG_SSL_CA`, `PG_SSL_CA_PATH`, `sslrootcert`).
 * - Rejects insecure flags (`sslmode=no-verify`, `sslmode=disable` on remote host,
 *   or `PG_SSL_REJECT_UNAUTHORIZED=false`) in production (`NODE_ENV === 'production'`).
 */
export function resolvePostgresSslOption(databaseUrl, env = process.env) {
  const raw = String(databaseUrl || '').trim()
  if (!raw) return undefined

  let parsed = null
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error('Invalid DATABASE_URL format')
  }

  const host = parsed.hostname
  const loopback = isLoopbackHost(host)
  const isProd = String(env.NODE_ENV || '').toLowerCase() === 'production'
  const sslMode = String(parsed.searchParams.get('sslmode') || '').toLowerCase()
  const explicitInsecureEnv = String(env.PG_SSL_REJECT_UNAUTHORIZED || '').toLowerCase() === 'false'
  const explicitAllowLocalDisable = String(env.PG_ALLOW_INSECURE_SSL_LOCAL || '').toLowerCase() === 'true'

  if (explicitInsecureEnv || sslMode === 'no-verify' || sslMode === 'allow') {
    if (isProd) {
      throw new Error(
        'Insecure PostgreSQL TLS configuration (rejectUnauthorized: false / sslmode=no-verify) is forbidden in production.'
      )
    }
    return { rejectUnauthorized: false }
  }

  if (sslMode === 'disable') {
    if (!loopback && (isProd || !explicitAllowLocalDisable)) {
      throw new Error(
        'Refusing to disable TLS (sslmode=disable) for a remote PostgreSQL server. Set a local/non-production override only for dev.'
      )
    }
    return false
  }

  const ca = loadTrustedCa(env, parsed)

  if (loopback && !sslMode && !ca) {
    // Local loopback PostgreSQL without explicit sslmode uses non-TLS local socket/TCP by default
    return false
  }

  // Default for remote hosts (and explicit require/verify-ca/verify-full): strict certificate verification ON
  const sslConfig = { rejectUnauthorized: true }
  if (ca) sslConfig.ca = ca
  return sslConfig
}

/**
 * Rewrites positional `?` SQL parameters into PostgreSQL `$1, $2, ...`
 * while preserving question marks inside single-quoted string literals.
 */
export function rewritePlaceholdersForPg(sql) {
  let out = ''
  let paramIdx = 1
  let inSingleQuote = false

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "'") {
      out += ch
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "'"
        i += 1
      } else {
        inSingleQuote = !inSingleQuote
      }
      continue
    }
    if (ch === '?' && !inSingleQuote) {
      out += `$${paramIdx}`
      paramIdx += 1
      continue
    }
    out += ch
  }
  return out
}

const POSTGRES_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    phone TEXT,
    bike_model TEXT,
    registered_at TEXT NOT NULL,
    username TEXT,
    settings_json TEXT,
    total_distance DOUBLE PRECISION DEFAULT 0,
    total_rides INTEGER DEFAULT 0,
    total_minutes INTEGER DEFAULT 0,
    max_speed DOUBLE PRECISION DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS routes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    start_point TEXT NOT NULL,
    finish_point TEXT NOT NULL,
    distance DOUBLE PRECISION NOT NULL,
    time INTEGER NOT NULL,
    summary TEXT,
    used_bike_lanes TEXT,
    bike_lane_distance DOUBLE PRECISION,
    coordinates TEXT NOT NULL,
    steps TEXT,
    elevation TEXT,
    created_at TEXT NOT NULL,
    max_speed DOUBLE PRECISION DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS verification_codes (
    email TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    type TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_sent_at BIGINT NOT NULL DEFAULT 0,
    verified INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS friends (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    initiator_id TEXT,
    status TEXT NOT NULL DEFAULT 'accepted',
    created_at TEXT NOT NULL,
    UNIQUE(user_id, friend_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    receiver_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    text TEXT,
    type TEXT NOT NULL DEFAULT 'text',
    payload TEXT,
    client_msg_id TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS deleted_routes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    deleted_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT,
    device_name TEXT,
    ip TEXT,
    created_at TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    last_seen_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS trusted_devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    device_name TEXT,
    ip TEXT,
    last_used_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(user_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS login_2fa_challenges (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    device_id TEXT NOT NULL,
    device_name TEXT,
    code TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_sent_at BIGINT NOT NULL DEFAULT 0
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_name_lower ON users(LOWER(name))',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(LOWER(username))',
  'CREATE INDEX IF NOT EXISTS idx_routes_user_created ON routes(user_id, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_friends_user ON friends(user_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_friends_target ON friends(friend_id, status)',
  'CREATE INDEX IF NOT EXISTS idx_messages_pair ON messages(sender_id, receiver_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_messages_receiver_pair ON messages(receiver_id, sender_id, created_at)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_dedup ON messages(sender_id, client_msg_id) WHERE client_msg_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_deleted_routes_user ON deleted_routes(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at)',
  'CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id)',
  'CREATE INDEX IF NOT EXISTS idx_login_2fa_user_dev ON login_2fa_challenges(user_id, device_id)'
]

function initSqliteRaw(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
  }
  const sqlite = new DatabaseSync(dbPath)
  sqlite.exec('PRAGMA journal_mode = WAL;')
  sqlite.exec('PRAGMA foreign_keys = ON;')
  sqlite.exec('PRAGMA busy_timeout = 5000;')

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      phone TEXT,
      bike_model TEXT,
      registered_at TEXT NOT NULL,
      username TEXT,
      settings_json TEXT,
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
      initiator_id TEXT,
      status TEXT NOT NULL DEFAULT 'accepted',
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
      client_msg_id TEXT,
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
  `)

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
    try { sqlite.exec(sql) } catch {}
  }

  sqlite.exec(`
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
    CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id);
    CREATE INDEX IF NOT EXISTS idx_login_2fa_user_dev ON login_2fa_challenges(user_id, device_id);
  `)

  return sqlite
}

/**
 * Unified database adapter supporting local SQLite (`node:sqlite`) and
 * PostgreSQL (`pg.Pool` via DATABASE_URL, or injected PG client such as PGlite).
 * Strictly refuses to fall back silently to empty SQLite when PostgreSQL is configured.
 */
export function createDatabaseAdapter({ databaseUrl = '', dbPath = '', pgPool = null } = {}) {
  const effectiveUrl = String(databaseUrl || '').trim()
  const usePostgres = Boolean(pgPool || effectiveUrl)

  if (!usePostgres) {
    const rawSqlite = initSqliteRaw(dbPath)
    let writeQueue = Promise.resolve()

    const execOnSqlite = {
      dialect: 'sqlite',
      rawSqlite,
      async get(sql, ...params) {
        return rawSqlite.prepare(sql).get(...params)
      },
      async all(sql, ...params) {
        return rawSqlite.prepare(sql).all(...params)
      },
      async run(sql, ...params) {
        const info = rawSqlite.prepare(sql).run(...params)
        return { changes: Number(info?.changes) || 0, rows: [] }
      },
      async exec(sql) {
        rawSqlite.exec(sql)
      }
    }

    return {
      ...execOnSqlite,
      prepare(sql) {
        return rawSqlite.prepare(sql)
      },
      async ensureReady() {
        return true
      },
      async transaction(fn) {
        // Serialize async SQLite transaction callbacks so BEGIN IMMEDIATE never overlaps across concurrent promises
        const runTask = writeQueue.then(async () => {
          let attempts = 0
          while (true) {
            try {
              rawSqlite.exec('BEGIN IMMEDIATE')
              try {
                const res = await fn(execOnSqlite)
                rawSqlite.exec('COMMIT')
                return res
              } catch (innerErr) {
                try { rawSqlite.exec('ROLLBACK') } catch {}
                throw innerErr
              }
            } catch (err) {
              if ((err?.code === 'SQLITE_BUSY' || /database is locked/i.test(err?.message || '')) && attempts < 3) {
                attempts += 1
                await new Promise((r) => setTimeout(r, 25 * attempts))
                continue
              }
              throw err
            }
          }
        })
        writeQueue = runTask.catch(() => {})
        return runTask
      },
      close() {
        try { rawSqlite.close() } catch {}
      }
    }
  }

  // PostgreSQL Mode (pg.Pool OR injected compatible pool e.g. PGlite wrapper in tests)
  const ownsPool = !pgPool
  const sslOption = pgPool ? undefined : resolvePostgresSslOption(effectiveUrl)
  const safeConnStr = pgPool ? '' : buildSafePgConnectionString(effectiveUrl)
  const connTimeoutMs = Math.max(1500, Math.min(30000, Number(process.env.PG_CONNECT_TIMEOUT_MS) || 8000))
  const queryTimeoutMs = Math.max(2000, Math.min(60000, Number(process.env.PG_QUERY_TIMEOUT_MS) || 15000))

  const pool =
    pgPool ||
    new pg.Pool({
      connectionString: safeConnStr || effectiveUrl,
      max: Math.max(2, Math.min(50, Number(process.env.PG_POOL_MAX) || 15)),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: connTimeoutMs,
      query_timeout: queryTimeoutMs,
      statement_timeout: queryTimeoutMs,
      ssl: sslOption
    })

  if (typeof pool.on === 'function') {
    pool.on('error', (err) => {
      logStructured('error', 'postgres_pool_error', { error: sanitizePgErrorMsg(err?.message || 'Pool connection error') })
    })
  }

  let schemaReady = false
  let schemaPromise = null

  async function runQueryOn(target, sql, params = []) {
    const pgSql = rewritePlaceholdersForPg(sql)
    return target.query(pgSql, params)
  }

  function wrapRunner(target) {
    return {
      dialect: 'postgres',
      async get(sql, ...params) {
        const res = await runQueryOn(target, sql, params)
        return res?.rows?.[0]
      },
      async all(sql, ...params) {
        const res = await runQueryOn(target, sql, params)
        return Array.isArray(res?.rows) ? res.rows : []
      },
      async run(sql, ...params) {
        const res = await runQueryOn(target, sql, params)
        return { changes: Number(res?.rowCount) || 0, rows: res?.rows || [] }
      },
      async exec(sql) {
        await target.query(sql)
      }
    }
  }

  async function ensureReady() {
    if (schemaReady) return true
    if (schemaPromise) return schemaPromise

    schemaPromise = (async () => {
      const client = typeof pool.connect === 'function' ? await pool.connect() : pool
      try {
        await client.query('SELECT 1')
        for (const stmt of POSTGRES_SCHEMA_STATEMENTS) {
          await client.query(stmt)
        }
        schemaReady = true
        return true
      } finally {
        if (client !== pool && typeof client.release === 'function') {
          client.release()
        }
      }
    })().catch((err) => {
      schemaPromise = null
      logStructured('error', 'postgres_init_failed', { error: sanitizePgErrorMsg(err?.message) })
      throw err
    })

    return schemaPromise
  }

  const rootRunner = wrapRunner(pool)

  return {
    dialect: 'postgres',
    pool,
    rawSqlite: null,
    prepare() {
      throw new Error('Synchronous prepare() is only supported in SQLite mode; use async db methods for PostgreSQL.')
    },
    ensureReady,
    async get(sql, ...params) {
      await ensureReady()
      return rootRunner.get(sql, ...params)
    },
    async all(sql, ...params) {
      await ensureReady()
      return rootRunner.all(sql, ...params)
    },
    async run(sql, ...params) {
      await ensureReady()
      return rootRunner.run(sql, ...params)
    },
    async exec(sql) {
      await ensureReady()
      return rootRunner.exec(sql)
    },
    async transaction(fn) {
      await ensureReady()
      const hasConnect = typeof pool.connect === 'function'
      let attempts = 0
      while (true) {
        const client = hasConnect ? await pool.connect() : pool
        try {
          await client.query('BEGIN')
          try {
            const tx = wrapRunner(client)
            const result = await fn(tx)
            await client.query('COMMIT')
            return result
          } catch (innerErr) {
            try { await client.query('ROLLBACK') } catch {}
            throw innerErr
          }
        } catch (err) {
          // Retry transient PostgreSQL serialization / deadlock errors (40001 / 40P01)
          if ((err?.code === '40001' || err?.code === '40P01') && attempts < 3) {
            attempts += 1
            await new Promise((r) => setTimeout(r, 25 * attempts))
            continue
          }
          throw err
        } finally {
          if (hasConnect && client !== pool && typeof client.release === 'function') {
            client.release()
          }
        }
      }
    },
    async close() {
      if (ownsPool && typeof pool.end === 'function') {
        try { await pool.end() } catch {}
      }
    }
  }
}
