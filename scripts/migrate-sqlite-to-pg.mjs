/**
 * Offline PostgreSQL migration generator and live adapter migrator for VeloQuest.
 * Reads local SQLite cleanly in read-only mode and either:
 *  1) generates an idempotent PostgreSQL SQL script (.sql), or
 *  2) executes verified parameterized migration directly against a target dbAdapter (PostgreSQL / PGlite).
 * Does NOT modify the source SQLite database or connect to paid external services automatically.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function pgLiteral(val) {
  if (val === null || val === undefined) return 'NULL'
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL'
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE'
  return `'${String(val).replace(/'/g, "''")}'`
}

function safeSelectAll(db, table) {
  try {
    const exists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table)
    if (!exists) return []
    return db.prepare(`SELECT * FROM ${table}`).all()
  } catch {
    return []
  }
}

export const POSTGRES_CORE_DDL = [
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
);`,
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
);`,
  `CREATE TABLE IF NOT EXISTS friends (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  initiator_id TEXT,
  status TEXT NOT NULL DEFAULT 'accepted',
  created_at TEXT NOT NULL,
  UNIQUE(user_id, friend_id)
);`,
  `CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT,
  type TEXT NOT NULL DEFAULT 'text',
  payload TEXT,
  client_msg_id TEXT,
  created_at TEXT NOT NULL
);`,
  `CREATE TABLE IF NOT EXISTS deleted_routes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL
);`,
  `CREATE TABLE IF NOT EXISTS trusted_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  device_name TEXT,
  ip TEXT,
  last_used_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, device_id)
);`,
  `CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);`,
  `CREATE INDEX IF NOT EXISTS idx_routes_user_created ON routes(user_id, created_at DESC);`,
  `CREATE INDEX IF NOT EXISTS idx_friends_pair ON friends(user_id, friend_id);`,
  `CREATE INDEX IF NOT EXISTS idx_messages_pair_time ON messages(sender_id, receiver_id, created_at DESC);`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_dedup ON messages(sender_id, client_msg_id) WHERE client_msg_id IS NOT NULL;`
]

export function generatePostgresSqlFromSqlite(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    const lines = [
      '-- VeloQuest PostgreSQL Migration Script (generated from SQLite)',
      'BEGIN;',
      '',
      ...POSTGRES_CORE_DDL,
      ''
    ]

    const users = safeSelectAll(db, 'users')
    for (const u of users) {
      lines.push(
        `INSERT INTO users (id, name, email, password, phone, bike_model, registered_at, username, settings_json, total_distance, total_rides, total_minutes, max_speed) VALUES (${pgLiteral(u.id)}, ${pgLiteral(u.name)}, ${pgLiteral(u.email)}, ${pgLiteral(u.password)}, ${pgLiteral(u.phone)}, ${pgLiteral(u.bike_model)}, ${pgLiteral(u.registered_at)}, ${pgLiteral(u.username)}, ${pgLiteral(u.settings_json || null)}, ${pgLiteral(u.total_distance || 0)}, ${pgLiteral(u.total_rides || 0)}, ${pgLiteral(u.total_minutes || 0)}, ${pgLiteral(u.max_speed || 0)}) ON CONFLICT (id) DO NOTHING;`
      )
    }

    const routes = safeSelectAll(db, 'routes')
    for (const r of routes) {
      lines.push(
        `INSERT INTO routes (id, user_id, start_point, finish_point, distance, time, summary, used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at, max_speed) VALUES (${pgLiteral(r.id)}, ${pgLiteral(r.user_id)}, ${pgLiteral(r.start_point)}, ${pgLiteral(r.finish_point)}, ${pgLiteral(r.distance)}, ${pgLiteral(r.time)}, ${pgLiteral(r.summary)}, ${pgLiteral(r.used_bike_lanes)}, ${pgLiteral(r.bike_lane_distance)}, ${pgLiteral(r.coordinates)}, ${pgLiteral(r.steps)}, ${pgLiteral(r.elevation)}, ${pgLiteral(r.created_at)}, ${pgLiteral(r.max_speed || 0)}) ON CONFLICT (id) DO NOTHING;`
      )
    }

    const friends = safeSelectAll(db, 'friends')
    for (const f of friends) {
      lines.push(
        `INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (${pgLiteral(f.id)}, ${pgLiteral(f.user_id)}, ${pgLiteral(f.friend_id)}, ${pgLiteral(f.initiator_id || f.user_id)}, ${pgLiteral(f.status || 'accepted')}, ${pgLiteral(f.created_at)}) ON CONFLICT (user_id, friend_id) DO NOTHING;`
      )
    }

    const messages = safeSelectAll(db, 'messages')
    for (const m of messages) {
      lines.push(
        `INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at) VALUES (${pgLiteral(m.id)}, ${pgLiteral(m.sender_id)}, ${pgLiteral(m.receiver_id)}, ${pgLiteral(m.text)}, ${pgLiteral(m.type)}, ${pgLiteral(m.payload)}, ${pgLiteral(m.client_msg_id || null)}, ${pgLiteral(m.created_at)}) ON CONFLICT (id) DO NOTHING;`
      )
    }

    const deletedRoutes = safeSelectAll(db, 'deleted_routes')
    for (const d of deletedRoutes) {
      lines.push(
        `INSERT INTO deleted_routes (id, user_id, deleted_at) VALUES (${pgLiteral(d.id)}, ${pgLiteral(d.user_id)}, ${pgLiteral(d.deleted_at)}) ON CONFLICT (id) DO NOTHING;`
      )
    }

    const trustedDevices = safeSelectAll(db, 'trusted_devices')
    for (const td of trustedDevices) {
      lines.push(
        `INSERT INTO trusted_devices (id, user_id, device_id, device_name, ip, last_used_at, created_at) VALUES (${pgLiteral(td.id)}, ${pgLiteral(td.user_id)}, ${pgLiteral(td.device_id)}, ${pgLiteral(td.device_name || null)}, ${pgLiteral(td.ip || null)}, ${pgLiteral(td.last_used_at)}, ${pgLiteral(td.created_at)}) ON CONFLICT (user_id, device_id) DO NOTHING;`
      )
    }

    lines.push('COMMIT;', '')
    return {
      sql: lines.join('\n'),
      counts: {
        users: users.length,
        routes: routes.length,
        friends: friends.length,
        messages: messages.length,
        deletedRoutes: deletedRoutes.length,
        trustedDevices: trustedDevices.length
      }
    }
  } finally {
    db.close()
  }
}

export async function migrateSqliteToPgAdapter(sqlitePath, targetPgDb) {
  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database not found at ${sqlitePath}`)
  }
  await targetPgDb.ensureReady()

  const sqliteDb = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    const users = safeSelectAll(sqliteDb, 'users')
    const routes = safeSelectAll(sqliteDb, 'routes')
    const friends = safeSelectAll(sqliteDb, 'friends')
    const messages = safeSelectAll(sqliteDb, 'messages')
    const deletedRoutes = safeSelectAll(sqliteDb, 'deleted_routes')
    const trustedDevices = safeSelectAll(sqliteDb, 'trusted_devices')
    const appSettings = safeSelectAll(sqliteDb, 'app_settings')

    const countTable = async (table) => {
      const row = await targetPgDb.get(`SELECT COUNT(*) as cnt FROM ${table}`)
      return Number(row?.cnt || 0)
    }

    const pgCountsBefore = {
      users: await countTable('users'),
      routes: await countTable('routes'),
      friends: await countTable('friends'),
      messages: await countTable('messages'),
      deletedRoutes: await countTable('deleted_routes'),
      trustedDevices: await countTable('trusted_devices')
    }

    await targetPgDb.transaction(async (tx) => {
      for (const u of users) {
        await tx.run(
          `INSERT INTO users (id, name, email, password, phone, bike_model, registered_at, username, settings_json, total_distance, total_rides, total_minutes, max_speed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          u.id,
          u.name,
          u.email,
          u.password,
          u.phone || null,
          u.bike_model || null,
          u.registered_at,
          u.username || u.name,
          u.settings_json || null,
          Number(u.total_distance) || 0,
          Number(u.total_rides) || 0,
          Number(u.total_minutes) || 0,
          Number(u.max_speed) || 0
        )
      }

      for (const r of routes) {
        await tx.run(
          `INSERT INTO routes (id, user_id, start_point, finish_point, distance, time, summary, used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at, max_speed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          r.id,
          r.user_id,
          r.start_point,
          r.finish_point,
          Number(r.distance) || 0,
          Number(r.time) || 0,
          r.summary || null,
          r.used_bike_lanes || null,
          Number(r.bike_lane_distance) || 0,
          r.coordinates,
          r.steps || null,
          r.elevation || null,
          r.created_at,
          Number(r.max_speed) || 0
        )
      }

      for (const f of friends) {
        await tx.run(
          `INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, friend_id) DO NOTHING`,
          f.id,
          f.user_id,
          f.friend_id,
          f.initiator_id || f.user_id,
          f.status || 'accepted',
          f.created_at
        )
      }

      for (const m of messages) {
        await tx.run(
          `INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          m.id,
          m.sender_id,
          m.receiver_id,
          m.text || null,
          m.type || 'text',
          m.payload || null,
          m.client_msg_id || null,
          m.created_at
        )
      }

      for (const d of deletedRoutes) {
        await tx.run(
          `INSERT INTO deleted_routes (id, user_id, deleted_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING`,
          d.id,
          d.user_id,
          d.deleted_at
        )
      }

      for (const td of trustedDevices) {
        await tx.run(
          `INSERT INTO trusted_devices (id, user_id, device_id, device_name, ip, last_used_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, device_id) DO NOTHING`,
          td.id,
          td.user_id,
          td.device_id,
          td.device_name || null,
          td.ip || null,
          td.last_used_at,
          td.created_at
        )
      }

      for (const s of appSettings) {
        if (s.key !== 'auth_hmac_secret') {
          await tx.run(
            `INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`,
            s.key,
            s.value
          )
        }
      }
    })

    const pgCountsAfter = {
      users: await countTable('users'),
      routes: await countTable('routes'),
      friends: await countTable('friends'),
      messages: await countTable('messages'),
      deletedRoutes: await countTable('deleted_routes'),
      trustedDevices: await countTable('trusted_devices')
    }

    return {
      sqliteCounts: {
        users: users.length,
        routes: routes.length,
        friends: friends.length,
        messages: messages.length,
        deletedRoutes: deletedRoutes.length,
        trustedDevices: trustedDevices.length
      },
      pgCountsBefore,
      pgCountsAfter,
      migratedAt: new Date().toISOString()
    }
  } finally {
    sqliteDb.close()
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  const srcPath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'veloquest.sqlite'))
  const outPath = path.resolve(process.argv[3] || path.join(__dirname, '..', '.backups', 'veloquest-pg-migration.sql'))
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  const res = generatePostgresSqlFromSqlite(srcPath)
  fs.writeFileSync(outPath, res.sql, 'utf-8')
  console.log('Generated PostgreSQL migration:', outPath, res.counts)
}
