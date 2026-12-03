import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.resolve(__dirname, '..')
import { createVeloquestBackend } from '../backend.js'
import { generateSecureCode, verifyPassword, hashPassword, needsPasswordRehash } from '../security.js'
import { scoreRouteCandidate, validateRouteGeometry } from '../src/routeProviders.js'
import { calculateBikeRouteLeg } from '../src/utils/routing.js'
import { evaluateGpsSample } from '../src/utils/gpsFilter.js'
import {
  enqueueOfflineRide,
  enqueueOfflineRideAsync,
  enqueueOfflineRideWithStatus,
  getOfflineRideQueue,
  getOfflineQueueStorageKey,
  flushOfflineRideQueue,
  clearOfflineRideQueue,
  getQuarantinedRides,
  exportOfflineRidesPayload,
  hydrateOfflineQueueFromIdb
} from '../src/utils/offlineQueue.js'
import { apiSaveRoute, apiVerifyRouteOwned } from '../src/api.js'
import { createVerifiedBackup, verifySqliteIntegrity, restoreVerifiedBackup } from '../dbBackup.js'
import { generatePostgresSqlFromSqlite } from '../scripts/migrate-sqlite-to-pg.mjs'
import { estimateBikeDurationMinutes, fetchElevationData } from '../src/utils/elevation.js'
import { calculateDistance, getClosestDistanceToRouteKm, getRemainingDistanceKm } from '../src/utils/geo.js'

function startTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-test-'))
  const dbPath = path.join(tmpDir, 'test.sqlite')
  const capturedEmails = []

  const backend = createVeloquestBackend({
    dbPath,
    autoBackup: false,
    sendMail: async (payload) => {
      capturedEmails.push(payload)
      return { sent: true, provider: 'mock' }
    }
  })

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
        capturedEmails,
        async close() {
          await new Promise((r) => server.close(r))
          await backend.close()
          fs.rmSync(tmpDir, { recursive: true, force: true })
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
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ')
}

async function registerUser(srv, { name, username, email, password }) {
  const codeReq = await fetch(`${srv.baseUrl}/api/auth/send-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, type: 'register', name, username })
  })
  assert.equal(codeReq.status, 200)
  const lastMail = srv.capturedEmails[srv.capturedEmails.length - 1]
  assert.equal(lastMail.to, email.toLowerCase())
  assert.match(lastMail.code, /^\d{6}$/)

  const regRes = await fetch(`${srv.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': `dev_${username}_12345`,
      'X-Device-Name': 'Node Test Agent'
    },
    body: JSON.stringify({
      name,
      username,
      email,
      password,
      bikeModel: 'Горный MTB',
      code: lastMail.code
    })
  })
  assert.equal(regRes.status, 201)
  const jar = extractCookies(regRes)
  assert.ok(jar.vq_session, 'Must set signed HttpOnly vq_session cookie')
  assert.ok(jar.vq_device, 'Must set signed HttpOnly vq_device cookie')
  const data = await regRes.json()
  return { user: data.user, jar }
}

test('Security primitives use CSPRNG codes and salted scrypt with legacy upgrade detection', () => {
  const c1 = generateSecureCode(6)
  const c2 = generateSecureCode(6)
  assert.match(c1, /^\d{6}$/)
  assert.match(c2, /^\d{6}$/)

  const hashed = hashPassword('VeloQuest99')
  assert.ok(hashed.includes(':'))
  assert.equal(verifyPassword('VeloQuest99', hashed), true)
  assert.equal(verifyPassword('WrongPass99', hashed), false)
  assert.equal(needsPasswordRehash(hashed), false)
  assert.equal(needsPasswordRehash('legacyPlaintext'), true)
})

test('Auth, Mandatory Email Code, Trusted Device Cookie, IDOR & CSRF Protection', async () => {
  const srv = await startTestServer()
  try {
    // 1. /api/status must not disclose internal dbFile path or user/route counts
    const statusRes = await fetch(`${srv.baseUrl}/api/status`)
    assert.equal(statusRes.status, 200)
    const statusBody = await statusRes.json()
    assert.equal(statusBody.ok, true)
    assert.equal(statusBody.dbFile, undefined)
    assert.equal(statusBody.usersCount, undefined)

    // 2. Reject registration without valid email code
    const bypassReg = await fetch(`${srv.baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'NoCodeUser',
        username: 'nocode1',
        email: 'nocode@example.com',
        password: 'Password123',
        code: '000000'
      })
    })
    assert.equal(bypassReg.status, 400)

    // 3. Unauthenticated private endpoints return 401
    for (const [method, urlPath] of [
      ['GET', '/api/routes'],
      ['GET', '/api/auth/me'],
      ['GET', '/api/friends'],
      ['GET', '/api/user/stats']
    ]) {
      const r = await fetch(`${srv.baseUrl}${urlPath}`, { method })
      assert.equal(r.status, 401, `${method} ${urlPath} should require auth`)
    }

    // 4. Cross-origin state mutation is blocked with 403 CSRF check
    const evilCsrf = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Origin': 'https://evil-attacker.example'
      },
      body: JSON.stringify({ email: 'a@b.c', password: 'Password123' })
    })
    assert.equal(evilCsrf.status, 403)

    // 5. Register User A & User B properly
    const userA = await registerUser(srv, {
      name: 'Alice Rider',
      username: 'alice_kg',
      email: 'alice@example.com',
      password: 'Password123'
    })
    const userB = await registerUser(srv, {
      name: 'Bob Rider',
      username: 'bob_kg',
      email: 'bob@example.com',
      password: 'Password123'
    })

    // 6. Forging X-Device-Id without signed vq_device cookie forces 2FA challenge
    const loginSpoofDev = await fetch(`${srv.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Device-Id': 'dev_alice_kg_12345'
      },
      body: JSON.stringify({ email: 'alice@example.com', password: 'Password123' })
    })
    const spoofBody = await loginSpoofDev.json()
    assert.equal(loginSpoofDev.status, 200)
    assert.equal(spoofBody.requires2FA, true)
    assert.ok(spoofBody.challengeToken)

    // 7. Create Route for User A and verify User B cannot delete it or use userId='all'
    const routeCreateRes = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookieHeader(userA.jar)
      },
      body: JSON.stringify({
        id: 'rt_alice_1',
        start: [42.8746, 74.5698],
        finish: [42.8300, 74.6100],
        distance: 5.4,
        time: 21,
        summary: 'Велодорожка А',
        coordinates: [[42.8746, 74.5698], [42.8520, 74.5900], [42.8300, 74.6100]]
      })
    })
    assert.equal(routeCreateRes.status, 201)

    // User B tries deleting User A's route -> 404
    const idorDel = await fetch(`${srv.baseUrl}/api/routes/rt_alice_1`, {
      method: 'DELETE',
      headers: { 'Cookie': cookieHeader(userB.jar) }
    })
    assert.equal(idorDel.status, 404)

    // Trying to delete ?userId=all fails
    const allDel = await fetch(`${srv.baseUrl}/api/routes/all?userId=all`, {
      method: 'DELETE',
      headers: { 'Cookie': cookieHeader(userB.jar) }
    })
    assert.equal(allDel.status, 404)

    // Verify User A still has her route
    const listA = await (await fetch(`${srv.baseUrl}/api/routes`, {
      headers: { 'Cookie': cookieHeader(userA.jar) }
    })).json()
    assert.equal(listA.routes.length, 1)

    // 8. Verify profile IDOR update only mutates authenticated User B
    const idorProfile = await fetch(`${srv.baseUrl}/api/auth/profile`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookieHeader(userB.jar)
      },
      body: JSON.stringify({ userId: userA.user.id, name: 'Bob Updated Only' })
    })
    assert.equal(idorProfile.status, 200)
    const checkMeA = await (await fetch(`${srv.baseUrl}/api/auth/me`, {
      headers: { 'Cookie': cookieHeader(userA.jar) }
    })).json()
    assert.equal(checkMeA.user.name, 'Alice Rider')

    // 9. Non-friend chat access must return 403
    const nonFriendRead = await fetch(`${srv.baseUrl}/api/messages?friendId=${userA.user.id}`, {
      headers: { 'Cookie': cookieHeader(userB.jar) }
    })
    assert.equal(nonFriendRead.status, 403)

    // 10. Account JSON backup export works cleanly
    const backupRes = await fetch(`${srv.baseUrl}/api/account/export`, {
      headers: { 'Cookie': cookieHeader(userA.jar) }
    })
    assert.equal(backupRes.status, 200)
    const backupJson = await backupRes.json()
    assert.equal(backupJson.routes.length, 1)
  } finally {
    await srv.close()
  }
})

test('Chat descending pagination shows newest messages first and loads older batches', async () => {
  const srv = await startTestServer()
  try {
    const userA = await registerUser(srv, {
      name: 'Rider One',
      username: 'rider1',
      email: 'r1@example.com',
      password: 'Password123'
    })
    const userB = await registerUser(srv, {
      name: 'Rider Two',
      username: 'rider2',
      email: 'r2@example.com',
      password: 'Password123'
    })

    // Send friend request (pending until userB consents)
    const addRes = await fetch(`${srv.baseUrl}/api/friends/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookieHeader(userA.jar)
      },
      body: JSON.stringify({ nickname: 'rider2' })
    })
    assert.equal(addRes.status, 201)
    const reqJson = await addRes.json()
    assert.equal(reqJson.status, 'pending')
    assert.equal(reqJson.request.email, undefined, 'Friend projection must not expose private email')

    // Pending friendship must NOT unlock private chat yet
    const blockedChat = await fetch(`${srv.baseUrl}/api/messages?friendId=${userB.user.id}`, {
      headers: { 'Cookie': cookieHeader(userA.jar) }
    })
    assert.equal(blockedChat.status, 403)

    // Recipient accepts friend request explicitly
    const acceptRes = await fetch(`${srv.baseUrl}/api/friends/accept`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookieHeader(userB.jar)
      },
      body: JSON.stringify({ requesterId: userA.user.id })
    })
    assert.equal(acceptRes.status, 200)
    const friendObj = (await acceptRes.json()).friend
    assert.equal(friendObj.email, undefined, 'Accepted friend must not expose private email')

    // Seed 60 ordered messages cleanly in DB
    const baseMs = Date.parse('2026-12-01T10:00:00.000Z')
    const insertMsg = srv.backend.db.prepare(
      'INSERT INTO messages (id, sender_id, receiver_id, text, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    for (let i = 1; i <= 60; i++) {
      insertMsg.run(
        `m_${i}`,
        i % 2 === 0 ? userA.user.id : userB.user.id,
        i % 2 === 0 ? userB.user.id : userA.user.id,
        `Message #${i}`,
        'text',
        null,
        new Date(baseMs + i * 1000).toISOString()
      )
    }

    // Fetch latest 20 messages
    const page1Res = await fetch(`${srv.baseUrl}/api/messages?friendId=${userB.user.id}&limit=20`, {
      headers: { 'Cookie': cookieHeader(userA.jar) }
    })
    assert.equal(page1Res.status, 200)
    const page1 = await page1Res.json()
    assert.equal(page1.hasMore, true)
    assert.equal(page1.messages.length, 20)
    assert.equal(page1.messages[0].text, 'Message #41')
    assert.equal(page1.messages[19].text, 'Message #60')

    // Fetch next older 20 via cursor `before`
    const page2Res = await fetch(
      `${srv.baseUrl}/api/messages?friendId=${userB.user.id}&limit=20&before=${encodeURIComponent(page1.messages[0].createdAt)}`,
      { headers: { 'Cookie': cookieHeader(userA.jar) } }
    )
    const page2 = await page2Res.json()
    assert.equal(page2.hasMore, true)
    assert.equal(page2.messages[0].text, 'Message #21')
    assert.equal(page2.messages[19].text, 'Message #40')
  } finally {
    await srv.close()
  }
})

test('Routing policy, quality scoring, terrain duration, AbortSignal & off-route geometry math', async () => {
  // 1. Bicycle providers never include routed-foot
  const provSource = fs.readFileSync(path.join(ROOT_DIR, 'src/routeProviders.js'), 'utf-8')
  assert.equal(/https?:\/\/[^\s'"]*routed-foot/i.test(provSource), false)

  // 2. Route quality scoring rejects huge detours / 2-point stubs over rich paths
  const pFrom = [42.8746, 74.6122]
  const pTo = [42.8300, 74.6122]
  const goodScore = scoreRouteCandidate(
    {
      provider: 'valhalla',
      profileVerified: 'bicycle',
      distance: 5200,
      duration: 950,
      coordinates: Array.from({ length: 40 }, (_, i) => [42.8746 - i * 0.0011, 74.6122]),
      steps: [{ maneuver: { type: 'depart' } }, { maneuver: { type: 'turn' } }, { maneuver: { type: 'arrive' } }]
    },
    pFrom,
    pTo,
    { withSteps: true, mode: 'bikelanes' }
  )
  const stubScore = scoreRouteCandidate(
    {
      provider: 'fossgis-bike',
      profileVerified: 'bicycle',
      distance: 25000,
      duration: 3600,
      coordinates: [pFrom, pTo],
      steps: []
    },
    pFrom,
    pTo,
    { withSteps: true, mode: 'bikelanes' }
  )
  const unverifiedCarScore = scoreRouteCandidate(
    {
      provider: 'car-fallback',
      distance: 5000,
      duration: 600,
      coordinates: Array.from({ length: 40 }, (_, i) => [42.8746 - i * 0.0011, 74.6122]),
      steps: []
    },
    pFrom,
    pTo,
    { withSteps: true, mode: 'bikelanes' }
  )
  assert.ok(goodScore > stubScore)
  assert.equal(unverifiedCarScore, -Infinity)

  // 3. Slope-aware duration: uphill climb South takes noticeably longer than downhill North over same path
  const southCoords = [
    [42.880, 74.605],
    [42.860, 74.605],
    [42.840, 74.605],
    [42.815, 74.605]
  ]
  const northCoords = [...southCoords].reverse()
  const uphillMinutes = estimateBikeDurationMinutes(
    southCoords,
    {
      profile: [
        { dist: 0, elev: 750 },
        { dist: 2.2, elev: 810 },
        { dist: 4.4, elev: 875 },
        { dist: 7.2, elev: 940 }
      ]
    },
    2,
    'comfortable'
  )
  const downhillMinutes = estimateBikeDurationMinutes(
    northCoords,
    {
      profile: [
        { dist: 0, elev: 940 },
        { dist: 2.8, elev: 875 },
        { dist: 5.0, elev: 810 },
        { dist: 7.2, elev: 750 }
      ]
    },
    2,
    'comfortable'
  )
  assert.ok(Number.isFinite(uphillMinutes) && Number.isFinite(downhillMinutes))
  assert.ok(uphillMinutes > downhillMinutes, `Expected uphill (${uphillMinutes}m) > downhill (${downhillMinutes}m)`)

  // 4. Off-route & remaining distance calculations
  const line = [[42.870, 74.600], [42.870, 74.620]]
  assert.ok(getClosestDistanceToRouteKm(line, [42.870, 74.610]) < 0.005)
  assert.ok(getClosestDistanceToRouteKm(line, [42.871, 74.610]) > 0.09) // > 90m off route
  const remMid = getRemainingDistanceKm(line, [42.870, 74.610], 1.6)
  assert.ok(remMid > 0.6 && remMid < 1.0)

  // 5. AbortController cleanly cancels elevation fetch
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => fetchElevationData(line, ac.signal),
    (err) => err?.name === 'AbortError'
  )
})

test('VeloQuest 2.1: health/ready probes, friend consent lifecycle & idempotent message deduplication', async () => {
  const srv = await startTestServer()
  try {
    // 1. Health & Readiness probes
    const readyRes = await fetch(`${srv.baseUrl}/api/ready`)
    assert.equal(readyRes.status, 200)
    const readyData = await readyRes.json()
    assert.equal(readyData.ok, true)
    assert.equal(readyData.dbReady, true)
    assert.equal(JSON.stringify(readyData).includes('test.sqlite'), false, 'Must not expose local DB path')

    const uA = await registerUser(srv, {
      name: 'Biker A',
      username: 'biker_a',
      email: 'ba@example.com',
      password: 'Password123'
    })
    const uB = await registerUser(srv, {
      name: 'Biker B',
      username: 'biker_b',
      email: 'bb@example.com',
      password: 'Password123'
    })
    const uC = await registerUser(srv, {
      name: 'Biker C',
      username: 'biker_c',
      email: 'bc@example.com',
      password: 'Password123'
    })

    // 2. Duplicate outgoing friend request blocked (409), cancel works cleanly
    const req1 = await fetch(`${srv.baseUrl}/api/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({ nickname: 'biker_b' })
    })
    assert.equal(req1.status, 201)

    const dupReq = await fetch(`${srv.baseUrl}/api/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({ nickname: 'biker_b' })
    })
    assert.equal(dupReq.status, 409)

    const listB = await (await fetch(`${srv.baseUrl}/api/friends`, {
      headers: { 'Cookie': cookieHeader(uB.jar) }
    })).json()
    assert.equal(listB.incomingRequests.length, 1)
    assert.equal(listB.friends.length, 0)

    const rejectRes = await fetch(`${srv.baseUrl}/api/friends/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uB.jar) },
      body: JSON.stringify({ requesterId: uA.user.id })
    })
    assert.equal(rejectRes.status, 200)

    // 3. Outgoing request cancel by sender
    const reqAC = await fetch(`${srv.baseUrl}/api/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({ nickname: 'biker_c' })
    })
    assert.equal(reqAC.status, 201)
    const cancelRes = await fetch(`${srv.baseUrl}/api/friends/request/${uC.user.id}`, {
      method: 'DELETE',
      headers: { 'Cookie': cookieHeader(uA.jar) }
    })
    assert.equal(cancelRes.status, 200)

    // 4. Reciprocal pending requests auto-accept mutually
    await fetch(`${srv.baseUrl}/api/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({ nickname: 'biker_b' })
    })
    const mutualAccept = await fetch(`${srv.baseUrl}/api/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uB.jar) },
      body: JSON.stringify({ nickname: 'biker_a' })
    })
    assert.equal(mutualAccept.status, 200)
    const mutualData = await mutualAccept.json()
    assert.equal(mutualData.status, 'accepted')

    // 5. Idempotent clientMessageId prevents duplicate chat rows on network retry
    const msgIdempotencyKey = 'cm_retry_abc_123'
    const m1 = await fetch(`${srv.baseUrl}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({
        receiverId: uB.user.id,
        text: 'Встречаемся у Южных ворот',
        clientMessageId: msgIdempotencyKey
      })
    })
    assert.equal(m1.status, 201)
    const d1 = await m1.json()

    const m2 = await fetch(`${srv.baseUrl}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({
        receiverId: uB.user.id,
        text: 'Встречаемся у Южных ворот',
        clientMessageId: msgIdempotencyKey
      })
    })
    assert.equal(m2.status, 200)
    const d2 = await m2.json()
    assert.equal(d2.deduplicated, true)
    assert.equal(d2.message.id, d1.message.id)
  } finally {
    await srv.close()
  }
})

test('VeloQuest 2.1: settings persistence & Backup v2.1 full export/import transaction safety', async () => {
  const srv = await startTestServer()
  try {
    const uA = await registerUser(srv, {
      name: 'Exporter',
      username: 'exp_rider',
      email: 'exp@example.com',
      password: 'Password123'
    })
    const uB = await registerUser(srv, {
      name: 'Peer',
      username: 'peer_rider',
      email: 'peer@example.com',
      password: 'Password123'
    })

    // Save settings + route
    const setRes = await fetch(`${srv.baseUrl}/api/account/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({ theme: 'dark', routeMode: 'bikelanes' })
    })
    assert.equal(setRes.status, 200)

    const routeSave = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uA.jar) },
      body: JSON.stringify({
        id: 'rt_backup_1',
        startPoint: 'Ала-Тоо',
        finishPoint: 'Асанбай',
        distance: 8.4,
        time: 26,
        coordinates: [[42.876, 74.603], [42.835, 74.618]]
      })
    })
    assert.equal(routeSave.status, 201)

    const exportRes = await fetch(`${srv.baseUrl}/api/account/export`, {
      headers: { 'Cookie': cookieHeader(uA.jar) }
    })
    assert.equal(exportRes.status, 200)
    const backup = await exportRes.json()
    assert.equal(backup.version, '2.1')
    assert.equal(backup.settings.theme, 'dark')
    assert.equal(backup.settings.routeMode, 'bikelanes')
    assert.equal(backup.routes.length, 1)

    // Delete route, change settings, then restore cleanly via import
    await fetch(`${srv.baseUrl}/api/routes/rt_backup_1`, {
      method: 'DELETE',
      headers: { 'Cookie': cookieHeader(uA.jar) }
    })
    // Wait: rt_backup_1 is in deleted_routes tombstone for uA; test restoring new route + forged friend/message filtering into uB
    const forgedBackup = {
      ...backup,
      routes: [
        {
          id: 'rt_restored_new',
          startPoint: 'Филармония',
          finishPoint: 'Южная магистраль',
          distance: 5.5,
          time: 18,
          coordinates: [[42.878, 74.587], [42.830, 74.595]]
        }
      ],
      friends: [{ id: uA.user.id }],
      messages: [
        // Spoofed senderId & non-mutual friend must both be dropped safely
        {
          id: 'msg_forged',
          senderId: uA.user.id,
          receiverId: uB.user.id,
          text: 'Forged'
        }
      ]
    }
    const importRes = await fetch(`${srv.baseUrl}/api/account/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Cookie': cookieHeader(uB.jar) },
      body: JSON.stringify(forgedBackup)
    })
    assert.equal(importRes.status, 200)
    const impJson = await importRes.json()
    assert.equal(impJson.imported, 1)
    assert.equal(impJson.restoredSettings, true)
    assert.equal(impJson.sentFriendRequests, 1)
    assert.equal(impJson.restoredMessages, 0, 'Unconsented/forged messages must never be imported')

    // Friend request from import stays pending (does not bypass target consent)
    const bFriends = await (await fetch(`${srv.baseUrl}/api/friends`, {
      headers: { 'Cookie': cookieHeader(uB.jar) }
    })).json()
    assert.equal(bFriends.friends.length, 0)
    assert.equal(bFriends.outgoingRequests.length, 1)
  } finally {
    await srv.close()
  }
})

test('VeloQuest 2.1: verified SQLite backup/restore SHA-256 & PostgreSQL migration SQL generator', async () => {
  const srv = await startTestServer()
  const tmpRestoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-restore-'))
  try {
    await registerUser(srv, {
      name: 'Backup User',
      username: 'bak_user',
      email: 'bak@example.com',
      password: 'Password123'
    })
    const dbFile = path.join(tmpRestoreDir, 'source.sqlite')
    srv.backend.db.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`)

    const backupDir = path.join(tmpRestoreDir, 'backups')
    const res = createVerifiedBackup(srv.backend.db, dbFile, backupDir)
    assert.ok(res && res.verified)
    assert.match(res.sha256, /^[0-9a-f]{64}$/)
    assert.equal(verifySqliteIntegrity(res.file).ok, true)

    // Generate read-only PostgreSQL migration SQL
    const pgOut = generatePostgresSqlFromSqlite(res.file)
    assert.equal(pgOut.counts.users, 1)
    assert.ok(pgOut.sql.includes('CREATE TABLE IF NOT EXISTS users'))
    assert.ok(pgOut.sql.includes('ON CONFLICT (id) DO NOTHING'))

    // Restore works cleanly on intact backup
    const restoredPath = path.join(tmpRestoreDir, 'restored.sqlite')
    const restoreRes = restoreVerifiedBackup(res.file, restoredPath)
    assert.equal(restoreRes.ok, true)
    assert.equal(verifySqliteIntegrity(restoredPath).ok, true)

    // Corrupting SHA-256 file rejects restore
    fs.writeFileSync(`${res.file}.sha256`, `${'0'.repeat(64)}  fake.sqlite\n`, 'utf-8')
    assert.throws(() => restoreVerifiedBackup(res.file, restoredPath), /SHA-256/)
  } finally {
    await srv.close()
    fs.rmSync(tmpRestoreDir, { recursive: true, force: true })
  }
})

test('VeloQuest 2.1: strict route geometry validation & 25m straight-line snap rejection', async () => {
  const pFrom = [42.8746, 74.6122]
  const pTo = [42.8300, 74.6122]

  // Reject invalid coords, 2-point air lines > 180m, > 650m endpoint mismatch, zero-length loops
  assert.equal(validateRouteGeometry([[NaN, 74.6], pTo], pFrom, pTo, 1000), false)
  assert.equal(validateRouteGeometry([pFrom, pTo], pFrom, pTo, 5000), false)
  assert.equal(validateRouteGeometry([pFrom, [42.8746, 74.61221]], pFrom, pTo, 5), false)
  assert.equal(validateRouteGeometry([[42.90, 74.6122], [42.86, 74.6122], pTo], pFrom, pTo, 4000), false)

  // Valid rich geometry near endpoints passes
  const richLine = Array.from({ length: 30 }, (_, i) => [42.8746 - i * (0.0446 / 29), 74.6122])
  assert.equal(validateRouteGeometry(richLine, pFrom, pTo, 5000), true)

  // Mocked routing provider failure (>25m from bike lane) must reject cleanly, never draw straight line across blocks
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), headers: new Map() })
  try {
    await assert.rejects(
      () => calculateBikeRouteLeg([42.881, 74.575], [42.845, 74.645], { mode: 'bikelanes' }),
      /не найден/i
    )
  } finally {
    globalThis.fetch = origFetch
  }
})

test('VeloQuest 2.1: GPS drift/spike filtering & offline ride queue deduplication', async () => {
  const t0 = 1700000000000
  const base = [42.8746, 74.6122]

  // 1. Coarse GPS fix (> 140m) ignored when already riding
  const coarse = evaluateGpsSample({
    prevCoord: base,
    prevTimestamp: t0,
    nextCoord: [42.8748, 74.6122],
    nextTimestamp: t0 + 3000,
    accuracyM: 210
  })
  assert.equal(coarse.ignored, true)

  // 2. Teleportation spike (> 75 km/h or >80m in <3s) rejected
  const spike = evaluateGpsSample({
    prevCoord: base,
    prevTimestamp: t0,
    nextCoord: [42.8760, 74.6122], // ~155m in 2s (~279 km/h)
    nextTimestamp: t0 + 2000,
    accuracyM: 10
  })
  assert.equal(spike.isSpike, true)
  assert.equal(spike.deltaKm, 0)

  // 3. Stationary drift while stopped (6m jitter under 25m accuracy + low sensor speed) zeroes distance
  const jitter = evaluateGpsSample({
    prevCoord: base,
    prevTimestamp: t0,
    nextCoord: [42.87465, 74.6122], // ~5.5m
    nextTimestamp: t0 + 4000,
    accuracyM: 22,
    sensorSpeedMs: 0.2 // 0.72 km/h
  })
  assert.equal(jitter.isMoving, false)
  assert.equal(jitter.deltaKm, 0)
  assert.equal(jitter.speedKmh, 0)

  // 4. Normal cycling (~18 km/h) counted accurately
  const ride = evaluateGpsSample({
    prevCoord: base,
    prevTimestamp: t0,
    nextCoord: [42.874825, 74.6122], // ~25m in 5s = 18 km/h
    nextTimestamp: t0 + 5000,
    accuracyM: 8,
    sensorSpeedMs: 5.0, // 18 km/h
    recentSpeedsKmh: [17, 19]
  })
  assert.equal(ride.ignored, false)
  assert.equal(ride.isSpike, false)
  assert.equal(ride.isMoving, true)
  assert.ok(ride.deltaKm > 0.02 && ride.deltaKm < 0.03)
  assert.equal(ride.speedKmh, 18)

  // 5. Offline ride queue deduplicates by id and flushes cleanly when server recovers
  const memStore = new Map()
  const prevStorage = globalThis.localStorage
  globalThis.localStorage = {
    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => memStore.set(k, String(v)),
    removeItem: (k) => memStore.delete(k)
  }
  try {
    enqueueOfflineRide({ id: 'ride_offline_1', distance: 4.2, time: 14 })
    enqueueOfflineRide({ id: 'ride_offline_1', distance: 4.2, time: 14 })
    enqueueOfflineRide({ id: 'ride_offline_2', distance: 2.1, time: 8 })
    assert.equal(getOfflineRideQueue().length, 2)

    let attempts = 0
    const saved = []
    const flush1 = await flushOfflineRideQueue(async (r) => {
      attempts += 1
      if (r.id === 'ride_offline_2') {
        throw new Error('Temporary 503')
      }
      saved.push(r.id)
      return { ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }
    })
    assert.equal(attempts, 2)
    assert.equal(flush1.synced, 1)
    assert.equal(flush1.remaining, 1)
    assert.deepEqual(saved, ['ride_offline_1'])

    const flush2 = await flushOfflineRideQueue(async (r) => {
      saved.push(r.id)
      return { ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }
    })
    assert.equal(flush2.synced, 1)
    assert.equal(flush2.remaining, 0)
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }
})

test('VeloQuest 2.2: offlineQueue preserves concurrent enqueues, isolates accounts, compacts quota & server deduplicates', async () => {
  const memStore = new Map()
  const prevStorage = globalThis.localStorage
  let throwQuotaOnce = false
  globalThis.localStorage = {
    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => {
      if (throwQuotaOnce && String(v).length > 4000) {
        throwQuotaOnce = false
        const err = new Error('QuotaExceededError')
        err.name = 'QuotaExceededError'
        throw err
      }
      memStore.set(k, String(v))
    },
    removeItem: (k) => memStore.delete(k)
  }

  const srv = await startTestServer()
  try {
    const uA = await registerUser(srv, { name: 'Queue A', username: 'qa_user', email: 'qa@example.com', password: 'Password123' })
    const uB = await registerUser(srv, { name: 'Queue B', username: 'qb_user', email: 'qb@example.com', password: 'Password123' })

    // 1. Concurrent enqueue during active sync MUST NOT lose newly added ride
    enqueueOfflineRide({ id: 'ride_sync_1', userId: uA.user.id, distance: 3.1, time: 11 }, uA.user.id)
    let releaseFirst
    const firstInFlight = new Promise((r) => { releaseFirst = r })
    let enteredFirst = false

    const flushPromise = flushOfflineRideQueue(async (ride) => {
      if (ride.id === 'ride_sync_1') {
        enteredFirst = true
        await firstInFlight
      }
      return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
    }, uA.user.id)

    while (!enteredFirst) await new Promise((r) => setTimeout(r, 5))
    // Enqueue a brand-new ride WHILE ride_sync_1 is in flight over network
    enqueueOfflineRide({ id: 'ride_concurrent_new', userId: uA.user.id, distance: 6.4, time: 20 }, uA.user.id)
    releaseFirst()

    const resFlush = await flushPromise
    assert.equal(resFlush.synced, 1)
    assert.equal(resFlush.remaining, 1)
    assert.deepEqual(getOfflineRideQueue(uA.user.id).map((r) => r.id), ['ride_concurrent_new'])

    // 2. Account isolation: User B never sees or flushes User A's rides
    assert.equal(getOfflineRideQueue(uB.user.id).length, 0)
    const bFlush = await flushOfflineRideQueue(async () => { throw new Error('Should not upload user A ride') }, uB.user.id)
    assert.equal(bFlush.synced, 0)

    // 3. Simultaneous multi-ride enqueue + simulated QuotaExceededError compaction
    throwQuotaOnce = true
    const hugeCoords = Array.from({ length: 600 }, (_, i) => [42.87 - i * 0.0001, 74.61])
    enqueueOfflineRide({ id: 'ride_huge_2', userId: uA.user.id, distance: 5.2, time: 15, coordinates: hugeCoords }, uA.user.id)
    assert.equal(getOfflineRideQueue(uA.user.id).length, 2)
    const compactedHuge = getOfflineRideQueue(uA.user.id).find((r) => r.id === 'ride_huge_2')
    assert.ok(compactedHuge.coordinates.length <= 251, 'Quota recovery compacts oversized coordinates cleanly')

    // 4. Server-side idempotency & cross-user collision guard (POST /api/routes)
    const rideBody = {
      id: 'ride_idem_99',
      startPoint: 'Точка А',
      finishPoint: 'Точка Б',
      distance: 4.4,
      time: 14,
      maxSpeed: 28,
      summary: 'Заезд (3 дек. в 18:00) · макс. 28 км/ч',
      coordinates: [[42.874, 74.602], [42.860, 74.610]]
    }
    const save1 = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(uA.jar) },
      body: JSON.stringify(rideBody)
    })
    assert.equal(save1.status, 201)

    // Simulated retry after network dropped response must return 200 deduplicated: true without inflating stats
    const saveRetry = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(uA.jar) },
      body: JSON.stringify(rideBody)
    })
    assert.equal(saveRetry.status, 200)
    const retryJson = await saveRetry.json()
    assert.equal(retryJson.deduplicated, true)
    assert.equal(retryJson.stats.total_rides, 1)

    // Cross-user route ID collision rejected cleanly with 409
    const crossSave = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(uB.jar) },
      body: JSON.stringify(rideBody)
    })
    assert.equal(crossSave.status, 409)

    clearOfflineRideQueue(uA.user.id)
    assert.equal(getOfflineRideQueue(uA.user.id).length, 0)
  } finally {
    await srv.close()
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  }
})

test('VeloQuest 2.2: GPS simulation (0..60 km/h with & without coords.speed, anchored 16 km/h, stale & outage recovery)', () => {
  function runGpsTrackSimulation(speedKmh, useSensorSpeed) {
    const t0 = 1700000000000
    const startLat = 42.8700
    const startLon = 74.6100
    const metersPerSec = speedKmh / 3.6
    // ~111320 m per deg latitude
    const dLatPerSec = metersPerSec / 111320
    let anchorCoord = [startLat, startLon]
    let anchorTs = t0
    let totalKm = 0
    let maxMeasuredKmh = 0
    let movingTicks = 0
    let recent = []
    let prevTruth = [startLat, startLon]
    let trueKm = 0

    for (let s = 1; s <= 30; s++) {
      // At 0 km/h, inject realistic +/- 2.5m stationary GPS wobble
      const jitterLat = speedKmh === 0 ? ((s % 2 === 0 ? 1 : -1) * 0.000022) : 0
      const jitterLon = speedKmh === 0 ? ((s % 3 === 0 ? 1 : -1) * 0.000018) : 0
      const coord = [startLat + s * dLatPerSec + jitterLat, startLon + jitterLon]
      const ts = t0 + s * 1000
      if (speedKmh > 0) {
        trueKm += calculateDistance(prevTruth, coord)
        prevTruth = coord
      }

      const sample = evaluateGpsSample({
        prevCoord: anchorCoord,
        prevTimestamp: anchorTs,
        nextCoord: coord,
        nextTimestamp: ts,
        accuracyM: 10,
        sensorSpeedMs: useSensorSpeed ? metersPerSec : null,
        recentSpeedsKmh: recent,
        nowMs: ts
      })
      assert.equal(sample.ignored, false)
      assert.equal(sample.isSpike, false)

      if (sample.isMoving) movingTicks += 1
      if (sample.deltaKm > 0) totalKm += sample.deltaKm
      if (sample.speedKmh > 0) {
        recent = [...recent.slice(-4), sample.speedKmh]
        maxMeasuredKmh = Math.max(maxMeasuredKmh, sample.speedKmh)
      }
      if (sample.advanceAnchor !== false) {
        anchorCoord = coord
        anchorTs = ts
      }
    }
    return { trueKm, totalKm, maxMeasuredKmh, movingTicks }
  }

  // 0 km/h stationary noise -> 0 km and 0 speed both with & without speed sensor
  for (const withSensor of [true, false]) {
    const idle = runGpsTrackSimulation(0, withSensor)
    assert.equal(idle.totalKm, 0, `Idle drift must stay 0 km (sensor=${withSensor})`)
    assert.equal(idle.maxMeasuredKmh, 0)
  }

  // Explicitly reproduce & verify the 16 km/h without coords.speed scenario
  const sim16NoSensor = runGpsTrackSimulation(16, false)
  assert.ok(sim16NoSensor.movingTicks >= 6, '16 km/h without sensor speed must register moving ticks')
  assert.ok(
    Math.abs(sim16NoSensor.totalKm - sim16NoSensor.trueKm) / sim16NoSensor.trueKm < 0.06,
    `16 km/h distance (${sim16NoSensor.totalKm.toFixed(4)}) must match true (${sim16NoSensor.trueKm.toFixed(4)}) within 6%`
  )
  assert.ok(sim16NoSensor.maxMeasuredKmh >= 14 && sim16NoSensor.maxMeasuredKmh <= 18)

  // Full range: 3, 5, 10, 25, 40, 60 km/h both with & without coords.speed
  for (const targetKmh of [3, 5, 10, 25, 40, 60]) {
    for (const withSensor of [true, false]) {
      const sim = runGpsTrackSimulation(targetKmh, withSensor)
      const relErr = Math.abs(sim.totalKm - sim.trueKm) / sim.trueKm
      assert.ok(
        relErr < 0.09,
        `Speed ${targetKmh} km/h (sensor=${withSensor}) distance ${sim.totalKm.toFixed(4)} vs true ${sim.trueKm.toFixed(4)} err=${(relErr * 100).toFixed(1)}%`
      )
      assert.ok(sim.maxMeasuredKmh >= targetKmh - 2 && sim.maxMeasuredKmh <= targetKmh + 3)
    }
  }

  // Stale timestamp & >45s tunnel/outage anchor reset without adding jump distance
  const base = [42.8746, 74.6122]
  const tNow = 1700000500000
  assert.equal(
    evaluateGpsSample({
      prevCoord: base,
      prevTimestamp: tNow,
      nextCoord: [42.875, 74.6122],
      nextTimestamp: tNow - 1000,
      nowMs: tNow
    }).ignored,
    true
  )
  const outage = evaluateGpsSample({
    prevCoord: base,
    prevTimestamp: tNow - 60000,
    nextCoord: [42.880, 74.6122], // ~600m jump over 60s
    nextTimestamp: tNow,
    accuracyM: 12,
    nowMs: tNow
  })
  assert.equal(outage.resetAnchor, true)
  assert.equal(outage.deltaKm, 0)
})

test('VeloQuest 2.2: invalid route geometry rejection (duplicate pts, mismatch, 350m gap) & verified bike providers', () => {
  const pFrom = [42.8746, 74.6122]
  const pTo = [42.8300, 74.6122]

  // Bug repro: 3 identical coords claiming reportedDistanceM = 1000 MUST be rejected!
  assert.equal(validateRouteGeometry([pFrom, pFrom, pFrom], pFrom, pTo, 1000, 300), false)

  // Tightened endpoint gap: 350m off endpoint rejected (previously allowed up to 650m)
  const offStart = [42.8778, 74.6122] // ~355m north
  const offCoords = Array.from({ length: 20 }, (_, i) => [offStart[0] - i * ((offStart[0] - pTo[0]) / 19), pFrom[1]])
  assert.equal(validateRouteGeometry(offCoords, pFrom, pTo, 5200, 900), false)

  // Large 1500m air-line gap inside route rejected
  assert.equal(
    validateRouteGeometry([pFrom, [42.855, 74.6122], [42.838, 74.6122], pTo], pFrom, pTo, 5000, 900),
    false
  )

  // Unrealistic duration (0s or >90km/h) rejected
  const validShape = Array.from({ length: 30 }, (_, i) => [pFrom[0] - i * ((pFrom[0] - pTo[0]) / 29), pFrom[1]])
  assert.equal(validateRouteGeometry(validShape, pFrom, pTo, 4960, 0), false)
  assert.equal(validateRouteGeometry(validShape, pFrom, pTo, 4960, 60), false) // ~297 km/h rejected

  // Valid route passes cleanly
  assert.equal(validateRouteGeometry(validShape, pFrom, pTo, 4960, 950), true)

  // Car demo endpoint URL completely removed from provider & CSP sources
  const provSource = fs.readFileSync(path.join(ROOT_DIR, 'src/routeProviders.js'), 'utf-8')
  const secSource = fs.readFileSync(path.join(ROOT_DIR, 'security.js'), 'utf-8')
  assert.equal(/router\.project-osrm\.org/i.test(provSource), false)
  assert.equal(/router\.project-osrm\.org/i.test(secSource), false)
})

test('VeloQuest 2.2: PWA SW skips automatic skipWaiting & main.jsx gates reload on user confirmation', () => {
  const swSource = fs.readFileSync(path.join(ROOT_DIR, 'public/sw.js'), 'utf-8')
  const mainSource = fs.readFileSync(path.join(ROOT_DIR, 'src/main.jsx'), 'utf-8')

  const installMatch = swSource.match(/addEventListener\(\s*'install'[\s\S]*?\n\}\)/)
  assert.ok(installMatch, 'install listener must exist in public/sw.js')
  assert.equal(/skipWaiting/.test(installMatch[0]), false, 'install handler must NEVER auto-call skipWaiting()')
  assert.ok(/type === 'SKIP_WAITING'/.test(swSource), 'explicit SKIP_WAITING message handler required')
  assert.ok(/pathname\.startsWith\('\/api'\)/.test(swSource), '/api responses must never be cached by SW')

  assert.ok(/userConfirmedUpdate/.test(mainSource), 'controllerchange reload must be gated on explicit user confirmation')
})

function installMockBrowserStorage({ failLocalWrite = false, localQuotaLimit = Infinity, withMockIdb = false } = {}) {
  const memStore = new Map()
  const idbStore = new Map()
  const prevStorage = globalThis.localStorage
  const prevIdb = globalThis.indexedDB

  globalThis.localStorage = {
    getItem: (k) => (memStore.has(k) ? memStore.get(k) : null),
    setItem: (k, v) => {
      if (failLocalWrite) {
        const err = new Error('Storage disabled')
        err.name = 'SecurityError'
        throw err
      }
      const str = String(v)
      if (str.length > localQuotaLimit) {
        const err = new Error('QuotaExceededError')
        err.name = 'QuotaExceededError'
        throw err
      }
      memStore.set(k, str)
    },
    removeItem: (k) => memStore.delete(k)
  }

  if (withMockIdb) {
    globalThis.indexedDB = {
      open() {
        const req = {
          result: {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => {},
            transaction: () => ({
              objectStore: () => ({
                get: (k) => {
                  const g = {}
                  queueMicrotask(() => {
                    g.result = idbStore.has(k) ? JSON.parse(JSON.stringify(idbStore.get(k))) : undefined
                    g.onsuccess?.()
                  })
                  return g
                },
                getAll: () => {
                  const g = {}
                  queueMicrotask(() => {
                    g.result = Array.from(idbStore.values()).map((r) => JSON.parse(JSON.stringify(r)))
                    g.onsuccess?.()
                  })
                  return g
                },
                index: () => ({
                  getAll: (owner) => {
                    const g = {}
                    queueMicrotask(() => {
                      g.result = Array.from(idbStore.values())
                        .filter((r) => r?.ownerId === owner)
                        .map((r) => JSON.parse(JSON.stringify(r)))
                      g.onsuccess?.()
                    })
                    return g
                  }
                }),
                put: (record) => {
                  const key = record?.recordKey || record?.storageKey || String(record)
                  idbStore.set(key, JSON.parse(JSON.stringify(record)))
                },
                delete: (k) => {
                  idbStore.delete(k)
                }
              }),
              set oncomplete(fn) {
                if (typeof fn === 'function') queueMicrotask(fn)
              },
              set onerror(_) {}
            }),
            close: () => {}
          }
        }
        queueMicrotask(() => {
          req.onupgradeneeded?.()
          req.onsuccess?.()
        })
        return req
      }
    }
  }

  return {
    memStore,
    idbStore,
    restore() {
      if (prevStorage === undefined) delete globalThis.localStorage
      else globalThis.localStorage = prevStorage
      if (prevIdb === undefined) delete globalThis.indexedDB
      else globalThis.indexedDB = prevIdb
    }
  }
}

test('VeloQuest 2.3: Bug #1/#2 fix — 50, 51, 100, 500 queued rides preserved with IndexedDB fallback & zero false success on storage failure', async () => {
  // 1. Scale up to 50 -> 51 -> 100 -> 500 rides using IndexedDB even when localStorage hits tight quota
  const env = installMockBrowserStorage({ localQuotaLimit: 1800, withMockIdb: true })
  try {
    const uid = 'vq_user_scale'
    for (let i = 1; i <= 500; i++) {
      const res = await enqueueOfflineRideAsync(
        { id: `ride_scale_${i}`, userId: uid, distance: 1.5, time: 5, startPoint: 'A', finishPoint: 'B', coordinates: [[42.87, 74.6], [42.88, 74.61]] },
        uid
      )
      assert.equal(res.ok, true)
      assert.equal(res.verified, true)
      assert.equal(res.count, i)
    }

    const hydrated = await hydrateOfflineQueueFromIdb(uid)
    assert.equal(hydrated.length, 500)
    assert.equal(hydrated[0].id, 'ride_scale_1', '51st/100th/500th rides MUST NEVER evict ride_scale_1')
    assert.equal(hydrated[49].id, 'ride_scale_50')
    assert.equal(hydrated[50].id, 'ride_scale_51')
    assert.equal(hydrated[99].id, 'ride_scale_100')
    assert.equal(hydrated[499].id, 'ride_scale_500')

    // Simulated JSON export contains all 500 rides
    const exported = await exportOfflineRidesPayload(uid)
    assert.equal(exported.pendingRides.length, 500)

    // Simulated reload mid-sync after saving 200 rides -> 300 remain intact
    let uploaded = 0
    const midFlush = await flushOfflineRideQueue(async (ride) => {
      uploaded += 1
      if (uploaded > 200) {
        const netErr = new Error('Simulated reload / network abort')
        throw netErr
      }
      return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
    }, uid)
    assert.equal(midFlush.synced, 200)
    assert.equal(midFlush.remaining, 300)
    assert.equal(midFlush.retryableError, true)
    assert.equal((await hydrateOfflineQueueFromIdb(uid))[0].id, 'ride_scale_201')
  } finally {
    env.restore()
  }

  // 2. When BOTH IndexedDB & localStorage fail, NEVER fake success
  const failEnv = installMockBrowserStorage({ failLocalWrite: true, withMockIdb: false })
  try {
    const uid = 'vq_user_broken_storage'
    const asyncFail = await enqueueOfflineRideAsync({ id: 'ride_fail_1', distance: 2.0, time: 7 }, uid)
    assert.equal(asyncFail.ok, false)
    assert.equal(asyncFail.verified, false)
    assert.equal(asyncFail.storageUnavailable, true)

    assert.throws(
      () => enqueueOfflineRide({ id: 'ride_fail_2', distance: 2.0, time: 7 }, uid),
      (err) => err.storageError === true
    )

    // Corrupted JSON blob in localStorage is backed up rather than silently overwritten
    failEnv.restore()
    const corruptEnv = installMockBrowserStorage({ failLocalWrite: false, withMockIdb: false })
    try {
      const corruptKey = getOfflineQueueStorageKey('vq_corrupt')
      corruptEnv.memStore.set(corruptKey, '{bad json')
      const st = enqueueOfflineRideWithStatus({ id: 'ride_after_corrupt', distance: 1.2, time: 5 }, 'vq_corrupt')
      assert.equal(st.ok, false)
      assert.equal(st.corrupted, true)
      const backupKeys = [...corruptEnv.memStore.keys()].filter((k) => k.startsWith(`${corruptKey}_corrupted_`))
      assert.equal(backupKeys.length, 1)
    } finally {
      corruptEnv.restore()
    }
  } finally {
    failEnv.restore()
  }
})

test('VeloQuest 2.3: Bug #3 fix — strict HTTP triage (200/201/400/401/403/404/408/409/413/422/429/5xx/HTML/empty) & GET /api/routes/:id', async () => {
  const env = installMockBrowserStorage({ withMockIdb: true })
  const prevFetch = globalThis.fetch
  const srv = await startTestServer()

  try {
    const userA = await registerUser(srv, { name: 'Status A', username: 'status_a', email: 'status_a@example.com', password: 'Password123' })
    const userB = await registerUser(srv, { name: 'Status B', username: 'status_b', email: 'status_b@example.com', password: 'Password123' })

    // Verify GET /api/routes/:id ownership endpoint
    const rOwned = {
      id: 'ride_owned_srv_1',
      startPoint: 'Старт',
      finishPoint: 'Финиш',
      distance: 4.5,
      time: 14,
      coordinates: [[42.874, 74.602], [42.86, 74.61]]
    }
    const saveRes = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader(userA.jar) },
      body: JSON.stringify(rOwned)
    })
    assert.equal(saveRes.status, 201)

    const getOwned = await fetch(`${srv.baseUrl}/api/routes/${rOwned.id}`, {
      headers: { Cookie: cookieHeader(userA.jar) }
    })
    assert.equal(getOwned.status, 200)
    const getOwnedBody = await getOwned.json()
    assert.equal(getOwnedBody.ok, true)
    assert.equal(getOwnedBody.route.id, rOwned.id)

    const getForeign = await fetch(`${srv.baseUrl}/api/routes/${rOwned.id}`, {
      headers: { Cookie: cookieHeader(userB.jar) }
    })
    assert.equal(getForeign.status, 404)

    // Test requestApi handling of empty 200, HTML 200 proxy page, 5xx retries & timeouts via mocked fetch
    let mockedStatus = 200
    let mockedBody = ''
    let mockedContentType = 'text/html'
    globalThis.fetch = async () =>
      new Response(mockedBody, {
        status: mockedStatus,
        headers: { 'Content-Type': mockedContentType }
      })

    // HTML proxy page with status 200 MUST reject cleanly
    mockedStatus = 200
    mockedBody = '<html><body>Proxy Error</body></html>'
    mockedContentType = 'text/html; charset=utf-8'
    await assert.rejects(() => apiSaveRoute({ ...rOwned, id: 'r_html' }, { retries: 0 }), (e) => e.isHtml === true)

    // Empty 200 body MUST reject cleanly
    mockedBody = '   '
    mockedContentType = 'application/json'
    await assert.rejects(() => apiSaveRoute({ ...rOwned, id: 'r_empty' }, { retries: 0 }), (e) => e.isInvalidResponse === true)

    // Test every HTTP error class in flushOfflineRideQueue:
    const uid = userA.user.id
    const errWithStatus = (status, msg = `HTTP ${status}`) => {
      const e = new Error(msg)
      e.status = status
      return e
    }

    // a) Retryable statuses preserve queue intact (404, 408, 429, 500, 502, 503, 504, network error)
    for (const status of [404, 408, 429, 500, 502, 503, 504, 0]) {
      clearOfflineRideQueue(uid)
      await enqueueOfflineRideAsync({ id: `r_retry_${status}`, userId: uid, distance: 1, time: 3 }, uid)
      const res = await flushOfflineRideQueue(
        async () => {
          throw status === 0 ? new TypeError('Failed to fetch') : errWithStatus(status)
        },
        uid
      )
      assert.equal(res.synced, 0, `Status ${status} must NOT delete ride`)
      assert.equal(res.remaining, 1, `Status ${status} must keep ride in queue`)
      assert.equal(res.retryableError, true)
    }

    // b) 401 & 403 pause sync with pausedAuth = true without losing rides
    for (const authStatus of [401, 403]) {
      clearOfflineRideQueue(uid)
      await enqueueOfflineRideAsync({ id: `r_auth_${authStatus}`, userId: uid, distance: 2, time: 6 }, uid)
      const res = await flushOfflineRideQueue(async () => { throw errWithStatus(authStatus) }, uid)
      assert.equal(res.pausedAuth, true)
      assert.equal(res.remaining, 1)
      assert.equal(res.quarantineCount, 0)
    }

    // c) 409 without verifyRouteExistsFn keeps ride safely; WITH owned verification removes; WITH foreign/absent quarantines!
    clearOfflineRideQueue(uid)
    await enqueueOfflineRideAsync({ id: 'r_409_blind', userId: uid, distance: 2, time: 6 }, uid)
    const blind409 = await flushOfflineRideQueue(async () => { throw errWithStatus(409) }, uid)
    assert.equal(blind409.synced, 0)
    assert.equal(blind409.remaining, 1, 'Blind 409 without ownership check MUST NEVER drop ride')

    clearOfflineRideQueue(uid)
    await enqueueOfflineRideAsync({ id: rOwned.id, userId: uid, distance: 4.5, time: 14 }, uid)
    // Restore real local fetch proxied to test server for apiVerifyRouteOwned
    globalThis.fetch = (url, opts) =>
      prevFetch(String(url).startsWith('/api') ? `${srv.baseUrl}${url}` : url, {
        ...opts,
        headers: { ...(opts?.headers || {}), Cookie: cookieHeader(userA.jar) }
      })
    const ownedCheck = await apiVerifyRouteOwned(rOwned.id)
    assert.equal(ownedCheck.existsForOwner, true)
    const owner409 = await flushOfflineRideQueue(
      async () => { throw errWithStatus(409) },
      uid,
      { verifyRouteExistsFn: apiVerifyRouteOwned }
    )
    assert.equal(owner409.synced, 1)
    assert.equal(owner409.remaining, 0)

    // Cross-owner 409 quarantines rather than silently erasing ride data
    await enqueueOfflineRideAsync({ id: 'r_409_foreign', userId: uid, distance: 2, time: 6 }, uid)
    const foreign409 = await flushOfflineRideQueue(
      async () => { throw errWithStatus(409) },
      uid,
      { verifyRouteExistsFn: apiVerifyRouteOwned }
    )
    assert.equal(foreign409.quarantined, 1)
    assert.equal(foreign409.remaining, 0)
    assert.equal(getQuarantinedRides(uid).length, 1)

    // d) Validation/size errors 400, 413, 422 quarantine with error status & reason instead of infinite retry or silent loss
    clearOfflineRideQueue(uid)
    for (const badStatus of [400, 413, 422]) {
      await enqueueOfflineRideAsync({ id: `r_bad_${badStatus}`, userId: uid, distance: 1, time: 2 }, uid)
      const qRes = await flushOfflineRideQueue(async () => { throw errWithStatus(badStatus, `Rejected ${badStatus}`) }, uid)
      assert.equal(qRes.quarantined, 1)
      assert.equal(qRes.remaining, 0)
    }
    const quarantined = getQuarantinedRides(uid)
    assert.equal(quarantined.length, 3)
    assert.deepEqual(quarantined.map((q) => q.errorStatus).sort(), [400, 413, 422])
  } finally {
    globalThis.fetch = prevFetch
    await srv.close()
    env.restore()
  }
})

test('VeloQuest 2.3: Edge routing & GPS boundary resilience (equal A=B, <15m, rapid abort, corrupted GPS)', async () => {
  const bishkekA = [42.8746, 74.6122]
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => calculateBikeRouteLeg(bishkekA, [42.85, 74.61], { mode: 'comfortable', signal: controller.signal }),
    (err) => err?.name === 'AbortError'
  )

  const tinyDistKm = calculateDistance(bishkekA, [42.87465, 74.61225])
  assert.ok(tinyDistKm < 0.015)

  const invalidSample = evaluateGpsSample({
    prevCoord: bishkekA,
    prevTimestamp: 1700000000000,
    nextCoord: [NaN, Infinity],
    nextTimestamp: 1700000005000,
    accuracyM: 5
  })
  assert.equal(invalidSample.ignored, true)
})
