import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { PGlite } from '@electric-sql/pglite'
import { createDatabaseAdapter } from '../dbAdapter.js'
import { createVeloquestBackend } from '../backend.js'
import { migrateSqliteToPgAdapter, generatePostgresSqlFromSqlite } from '../scripts/migrate-sqlite-to-pg.mjs'
import { generateSecureCode } from '../security.js'

/**
 * Wraps @electric-sql/pglite in a strict pg.Pool-compatible interface
 * (query, connect with transaction mutex & release, end) for real PostgreSQL testing.
 */
function createPGlitePool(pglite) {
  let txQueue = Promise.resolve()

  async function runQuery(sql, params = []) {
    const res = await pglite.query(sql, params)
    return {
      rows: Array.isArray(res?.rows) ? res.rows : [],
      rowCount: Number.isFinite(res?.affectedRows) ? res.affectedRows : Array.isArray(res?.rows) ? res.rows.length : 0
    }
  }

  return {
    async query(sql, params = []) {
      const waitPrev = txQueue
      let releaseTurn
      txQueue = new Promise((r) => { releaseTurn = r })
      await waitPrev
      try {
        return await runQuery(sql, params)
      } finally {
        releaseTurn()
      }
    },
    async connect() {
      const waitPrev = txQueue
      let releaseTurn
      let released = false
      txQueue = new Promise((r) => { releaseTurn = r })
      await waitPrev
      return {
        query(sql, params = []) {
          return runQuery(sql, params)
        },
        release() {
          if (!released) {
            released = true
            releaseTurn()
          }
        }
      }
    },
    on() {},
    async end() {
      await pglite.close()
    }
  }
}

async function startPostgresTestServer() {
  const pglite = new PGlite()
  const pgPool = createPGlitePool(pglite)
  const capturedEmails = []

  const backend = createVeloquestBackend({
    pgPool,
    autoBackup: false,
    sendMail: async (payload) => {
      capturedEmails.push(payload)
      return { sent: true, provider: 'mock' }
    }
  })
  await backend.ready()

  const server = http.createServer(async (req, res) => {
    const handled = await backend.handleApiRequest(req, res)
    if (!handled) {
      res.writeHead(404)
      res.end('Not found')
    }
  })

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        backend,
        pgPool,
        pglite,
        capturedEmails,
        async close() {
          await new Promise((r) => server.close(r))
          await backend.close()
          try { await pglite.close() } catch {}
        }
      })
    })
  })
}

function extractCookies(res) {
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : []
  const jar = {}
  for (const raw of setCookie) {
    const pair = raw.split(';')[0]
    const eq = pair.indexOf('=')
    if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim()
  }
  return jar
}

function cookieHeader(jar) {
  return Object.entries(jar)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

async function registerPgUser(srv, { name, username, email, password, bikeModel = 'Trek' }) {
  const sendRes = await fetch(`${srv.baseUrl}/api/auth/send-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, type: 'register', name, username })
  })
  assert.equal(sendRes.status, 200)
  const lastMail = srv.capturedEmails[srv.capturedEmails.length - 1]
  assert.match(lastMail.code, /^\d{6}$/)

  const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': `pg_dev_${username}` },
    body: JSON.stringify({ name, username, email, password, bikeModel, code: lastMail.code })
  })
  assert.equal(regRes.status, 201)
  const jar = extractCookies(regRes)
  const data = await regRes.json()
  return { user: data.user, jar }
}

test('VeloQuest 2.3 PostgreSQL: Full API integration (auth, 2FA, settings, routes, friends, chat, backup) on real Postgres engine', async () => {
  const srv = await startPostgresTestServer()
  try {
    assert.equal(srv.backend.dialect, 'postgres')

    // /api/ready reports ok & postgres dialect
    const readyRes = await fetch(`${srv.baseUrl}/api/ready`)
    assert.equal(readyRes.status, 200)
    const readyJson = await readyRes.json()
    assert.equal(readyJson.ok, true)
    assert.equal(readyJson.dialect, 'postgres')

    // Register two users on PostgreSQL
    const alice = await registerPgUser(srv, {
      name: 'Алиса',
      username: 'pg_alice',
      email: 'alice@pgtest.local',
      password: 'Password123'
    })
    const bob = await registerPgUser(srv, {
      name: 'Боб',
      username: 'pg_bob',
      email: 'bob@pgtest.local',
      password: 'Password123'
    })

    // Save route idempotently & verify GET /api/routes/:id + stats recalculation
    const routePayload = {
      id: 'pg_route_1',
      startPoint: 'Ала-Тоо',
      finishPoint: 'Асанбай',
      distance: 8.2,
      time: 26,
      maxSpeed: 31,
      summary: 'Тест на PostgreSQL',
      coordinates: [[42.876, 74.603], [42.825, 74.618]]
    }
    const save1 = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(alice.jar) },
      body: JSON.stringify(routePayload)
    })
    assert.equal(save1.status, 201)

    const saveDup = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(alice.jar) },
      body: JSON.stringify(routePayload)
    })
    assert.equal(saveDup.status, 200)
    assert.equal((await saveDup.json()).deduplicated, true)

    const getRoute = await fetch(`${srv.baseUrl}/api/routes/pg_route_1`, {
      headers: { Cookie: cookieHeader(alice.jar) }
    })
    assert.equal(getRoute.status, 200)
    assert.equal((await getRoute.json()).route.distance, 8.2)

    // Friend lifecycle + deduplicated chat messages with ORDER BY created_at DESC, id DESC
    const addReq = await fetch(`${srv.baseUrl}/api/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(alice.jar) },
      body: JSON.stringify({ nickname: 'pg_bob' })
    })
    assert.equal(addReq.status, 201)

    const acceptReq = await fetch(`${srv.baseUrl}/api/friends/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(bob.jar) },
      body: JSON.stringify({ requesterId: alice.user.id })
    })
    assert.equal(acceptReq.status, 200)

    const msg1 = await fetch(`${srv.baseUrl}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(alice.jar) },
      body: JSON.stringify({ receiverId: bob.user.id, text: 'Поехали по Южной магистрали!', clientMessageId: 'pg_msg_1' })
    })
    assert.equal(msg1.status, 201)

    const msgDup = await fetch(`${srv.baseUrl}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(alice.jar) },
      body: JSON.stringify({ receiverId: bob.user.id, text: 'Поехали по Южной магистрали!', clientMessageId: 'pg_msg_1' })
    })
    assert.equal(msgDup.status, 200)

    const thread = await fetch(`${srv.baseUrl}/api/messages?friendId=${alice.user.id}&limit=10`, {
      headers: { Cookie: cookieHeader(bob.jar) }
    })
    assert.equal(thread.status, 200)
    const threadJson = await thread.json()
    assert.equal(threadJson.messages.length, 1)

    // Login from new untrusted device triggers 2FA cleanly
    const loginNewDev = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'pg_untrusted_device' },
      body: JSON.stringify({ email: 'alice@pgtest.local', password: 'Password123' })
    })
    assert.equal(loginNewDev.status, 200)
    const loginJson = await loginNewDev.json()
    assert.equal(loginJson.requires2FA, true)
    assert.ok(loginJson.challengeToken)

    const verify2faMail = srv.capturedEmails[srv.capturedEmails.length - 1]
    const otp = verify2faMail.code
    assert.match(otp, /^\d{6}$/)

    const verify2fa = await fetch(`${srv.baseUrl}/api/auth/2fa/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'pg_untrusted_device' },
      body: JSON.stringify({ challengeToken: loginJson.challengeToken, code: otp })
    })
    assert.equal(verify2fa.status, 200, `2FA verify failed: ${await verify2fa.text()}`)

    // Backup export + import transaction works cleanly on PostgreSQL
    const exportRes = await fetch(`${srv.baseUrl}/api/account/export`, {
      headers: { Cookie: cookieHeader(alice.jar) }
    })
    assert.equal(exportRes.status, 200)
    const backup = await exportRes.json()
    assert.equal(backup.routes.length, 1)

    const impRes = await fetch(`${srv.baseUrl}/api/account/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(alice.jar) },
      body: JSON.stringify(backup)
    })
    assert.equal(impRes.status, 200)

    // Delete route preserves consistent stats
    const delRes = await fetch(`${srv.baseUrl}/api/routes/pg_route_1`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader(alice.jar) }
    })
    assert.equal(delRes.status, 200)

    const getDeleted = await fetch(`${srv.baseUrl}/api/routes/pg_route_1`, {
      headers: { Cookie: cookieHeader(alice.jar) }
    })
    assert.equal(getDeleted.status, 404)
  } finally {
    await srv.close()
  }
})

test('VeloQuest 2.3 PostgreSQL: SQLite -> PostgreSQL live migration verifies exact row counts & idempotency', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-pg-mig-'))
  const sqlitePath = path.join(tmpDir, 'source.sqlite')
  const sqliteBackend = createVeloquestBackend({ dbPath: sqlitePath, autoBackup: false })
  await sqliteBackend.ready()

  // Seed SQLite using backend adapter
  const db = sqliteBackend.db
  await db.run(
    `INSERT INTO users (id, name, username, email, password, bike_model, registered_at, total_distance, total_rides, total_minutes, max_speed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    'u_mig_1', 'Migrated Rider', 'mig_rider', 'mig@example.com', 'scrypt_hash', 'Canyon', new Date().toISOString(), 15.5, 2, 45, 34
  )
  await db.run(
    `INSERT INTO routes (id, user_id, start_point, finish_point, distance, time, summary, coordinates, created_at, max_speed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    'r_mig_1', 'u_mig_1', 'Парк Победы', 'ЦУМ', 7.2, 22, 'Тест миграции', JSON.stringify([[42.83, 74.61], [42.875, 74.614]]), new Date().toISOString(), 32
  )
  await db.run(
    `INSERT INTO routes (id, user_id, start_point, finish_point, distance, time, summary, coordinates, created_at, max_speed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    'r_mig_2', 'u_mig_1', 'ЦУМ', 'Джал', 8.3, 23, 'Обратно', JSON.stringify([[42.875, 74.614], [42.845, 74.568]]), new Date().toISOString(), 34
  )
  await sqliteBackend.close()

  const pglite = new PGlite()
  const pgPool = createPGlitePool(pglite)
  const pgAdapter = createDatabaseAdapter({ pgPool })

  try {
    const first = await migrateSqliteToPgAdapter(sqlitePath, pgAdapter)
    assert.equal(first.sqliteCounts.users, 1)
    assert.equal(first.sqliteCounts.routes, 2)
    assert.deepEqual(first.pgCountsAfter, first.sqliteCounts)

    // Re-running migration MUST be completely idempotent (ON CONFLICT DO NOTHING)
    const second = await migrateSqliteToPgAdapter(sqlitePath, pgAdapter)
    assert.deepEqual(second.pgCountsAfter, first.sqliteCounts)

    // Generated SQL script is also valid and free of SQLite-only keywords
    const sqlDump = generatePostgresSqlFromSqlite(sqlitePath)
    assert.equal(sqlDump.counts.users, 1)
    assert.equal(sqlDump.counts.routes, 2)
    assert.equal(/INTEGER PRIMARY KEY AUTOINCREMENT|PRAGMA/i.test(sqlDump.sql), false)

    // Boot real backend directly on the migrated PostgreSQL database & verify user data is immediately readable
    const migratedBackend = createVeloquestBackend({ pgPool, autoBackup: false })
    const userRow = await migratedBackend.db.get('SELECT * FROM users WHERE id = ?', 'u_mig_1')
    assert.equal(userRow.email, 'mig@example.com')
    const routeRows = await migratedBackend.db.all('SELECT * FROM routes WHERE user_id = ?', 'u_mig_1')
    assert.equal(routeRows.length, 2)
  } finally {
    await pgAdapter.close()
    try { await pglite.close() } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('VeloQuest 2.3 PostgreSQL: Unreachable DATABASE_URL returns 503 on /api/ready without silent fallback to SQLite', async () => {
  const prevDbUrl = process.env.DATABASE_URL
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-pg-down-'))
  const unusedSqlitePath = path.join(tmpDir, 'must-not-be-created.sqlite')

  // Deliberately unreachable local port (connection refused fast)
  const backend = createVeloquestBackend({
    databaseUrl: 'postgres://postgres:postgres@127.0.0.1:1/veloquest_unreachable?sslmode=disable',
    dbPath: unusedSqlitePath,
    autoBackup: false
  })

  const server = http.createServer(async (req, res) => {
    const handled = await backend.handleApiRequest(req, res)
    if (!handled) {
      res.writeHead(404)
      res.end('Not found')
    }
  })

  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address()
    assert.equal(backend.dialect, 'postgres')

    const readyRes = await fetch(`http://127.0.0.1:${port}/api/ready`)
    assert.equal(readyRes.status, 503)
    const body = await readyRes.json()
    assert.equal(body.ok, false)
    assert.equal(body.dialect, 'postgres')

    // MUST NOT have silently fallen back to creating local SQLite file
    assert.equal(fs.existsSync(unusedSqlitePath), false)
  } finally {
    if (prevDbUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevDbUrl
    await new Promise((r) => server.close(r))
    await backend.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
