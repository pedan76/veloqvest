import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createVeloquestBackend } from '../backend.js'
import { generateSecureCode, verifyPassword, hashPassword, needsPasswordRehash } from '../security.js'
import { scoreRouteCandidate } from '../src/routeProviders.js'
import { estimateBikeDurationMinutes, fetchElevationData } from '../src/utils/elevation.js'
import { getClosestDistanceToRouteKm, getRemainingDistanceKm } from '../src/utils/geo.js'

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
          backend.close()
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

    // Add mutual friend
    const addRes = await fetch(`${srv.baseUrl}/api/friends/add`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': cookieHeader(userA.jar)
      },
      body: JSON.stringify({ nickname: 'rider2' })
    })
    assert.equal(addRes.status, 200)
    const friendObj = (await addRes.json()).friend
    assert.equal(friendObj.email, undefined, 'Friend projection must not expose private email')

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
  const provSource = fs.readFileSync('d:/Desktop/veloqvest/src/routeProviders.js', 'utf-8')
  assert.equal(/https?:\/\/[^\s'"]*routed-foot/i.test(provSource), false)

  // 2. Route quality scoring rejects huge detours / 2-point stubs over rich paths
  const pFrom = [42.8746, 74.6122]
  const pTo = [42.8300, 74.6122]
  const goodScore = scoreRouteCandidate(
    {
      provider: 'valhalla',
      distance: 5200,
      coordinates: Array.from({ length: 40 }, (_, i) => [42.8746 - i * 0.0011, 74.6122]),
      steps: [{ maneuver: { type: 'depart' } }, { maneuver: { type: 'turn' } }, { maneuver: { type: 'arrive' } }]
    },
    pFrom,
    pTo,
    { withSteps: true, mode: 'bikelanes' }
  )
  const stubScore = scoreRouteCandidate(
    {
      provider: 'osrm-bicycle',
      distance: 25000,
      coordinates: [pFrom, pTo],
      steps: []
    },
    pFrom,
    pTo,
    { withSteps: true, mode: 'bikelanes' }
  )
  assert.ok(goodScore > stubScore)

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
