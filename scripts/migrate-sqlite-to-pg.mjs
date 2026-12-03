/**
 * Offline PostgreSQL migration generator / script for VeloQuest.
 * Reads local SQLite cleanly in read-only mode and writes a PostgreSQL-compatible
 * SQL migration bundle (schema + idempotent UPSERTs) ready for Neon / Supabase / Render PostgreSQL.
 * Does NOT alter the local SQLite database or connect to remote paid services automatically.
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

export function generatePostgresSqlFromSqlite(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true })
  try {
    const lines = [
      '-- VeloQuest PostgreSQL Migration Script (generated from SQLite)',
      'BEGIN;',
      '',
      `CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  phone TEXT,
  bike_model TEXT,
  registered_at TIMESTAMPTZ NOT NULL,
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
  created_at TIMESTAMPTZ NOT NULL,
  max_speed DOUBLE PRECISION DEFAULT 0
);`,
      `CREATE TABLE IF NOT EXISTS friends (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  initiator_id TEXT,
  status TEXT NOT NULL DEFAULT 'accepted',
  created_at TIMESTAMPTZ NOT NULL,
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
  created_at TIMESTAMPTZ NOT NULL
);`,
      ''
    ]

    const users = db.prepare('SELECT * FROM users').all()
    for (const u of users) {
      lines.push(
        `INSERT INTO users (id, name, email, password, phone, bike_model, registered_at, username, settings_json, total_distance, total_rides, total_minutes, max_speed) VALUES (${pgLiteral(u.id)}, ${pgLiteral(u.name)}, ${pgLiteral(u.email)}, ${pgLiteral(u.password)}, ${pgLiteral(u.phone)}, ${pgLiteral(u.bike_model)}, ${pgLiteral(u.registered_at)}, ${pgLiteral(u.username)}, ${pgLiteral(u.settings_json || null)}, ${pgLiteral(u.total_distance || 0)}, ${pgLiteral(u.total_rides || 0)}, ${pgLiteral(u.total_minutes || 0)}, ${pgLiteral(u.max_speed || 0)}) ON CONFLICT (id) DO NOTHING;`
      )
    }

    const routes = db.prepare('SELECT * FROM routes').all()
    for (const r of routes) {
      lines.push(
        `INSERT INTO routes (id, user_id, start_point, finish_point, distance, time, summary, used_bike_lanes, bike_lane_distance, coordinates, steps, elevation, created_at, max_speed) VALUES (${pgLiteral(r.id)}, ${pgLiteral(r.user_id)}, ${pgLiteral(r.start_point)}, ${pgLiteral(r.finish_point)}, ${pgLiteral(r.distance)}, ${pgLiteral(r.time)}, ${pgLiteral(r.summary)}, ${pgLiteral(r.used_bike_lanes)}, ${pgLiteral(r.bike_lane_distance)}, ${pgLiteral(r.coordinates)}, ${pgLiteral(r.steps)}, ${pgLiteral(r.elevation)}, ${pgLiteral(r.created_at)}, ${pgLiteral(r.max_speed || 0)}) ON CONFLICT (id) DO NOTHING;`
      )
    }

    const friends = db.prepare('SELECT * FROM friends').all()
    for (const f of friends) {
      lines.push(
        `INSERT INTO friends (id, user_id, friend_id, initiator_id, status, created_at) VALUES (${pgLiteral(f.id)}, ${pgLiteral(f.user_id)}, ${pgLiteral(f.friend_id)}, ${pgLiteral(f.initiator_id || f.user_id)}, ${pgLiteral(f.status || 'accepted')}, ${pgLiteral(f.created_at)}) ON CONFLICT (user_id, friend_id) DO NOTHING;`
      )
    }

    const messages = db.prepare('SELECT * FROM messages').all()
    for (const m of messages) {
      lines.push(
        `INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, client_msg_id, created_at) VALUES (${pgLiteral(m.id)}, ${pgLiteral(m.sender_id)}, ${pgLiteral(m.receiver_id)}, ${pgLiteral(m.text)}, ${pgLiteral(m.type)}, ${pgLiteral(m.payload)}, ${pgLiteral(m.client_msg_id || null)}, ${pgLiteral(m.created_at)}) ON CONFLICT (id) DO NOTHING;`
      )
    }

    lines.push('COMMIT;', '')
    return {
      sql: lines.join('\n'),
      counts: { users: users.length, routes: routes.length, friends: friends.length, messages: messages.length }
    }
  } finally {
    db.close()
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
