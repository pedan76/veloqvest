import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { createVeloquestBackend } from '../backend.js'

const CONCURRENCY_LEVELS = [10, 25, 50, 100]

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(2))
}

function summarizeDurations(durations) {
  if (!durations.length) {
    return { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 }
  }
  const sorted = [...durations].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    count: sorted.length,
    avgMs: Number((sum / sorted.length).toFixed(2)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2))
  }
}

function mergeCookies(jar, res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : []
  for (const raw of list) {
    const pair = raw.split(';')[0]
    const eq = pair.indexOf('=')
    if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim()
  }
}

function cookieHeader(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ')
}

function ipForUser(index) {
  const octet3 = 10 + Math.floor(index / 200)
  const octet4 = 1 + (index % 200)
  return `198.51.${octet3}.${octet4}`
}

async function runStage(virtualUsers) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `vq-load-${virtualUsers}-`))
  const dbPath = path.join(tmpDir, 'load.sqlite')
  const latestCodeByEmail = new Map()

  const backend = createVeloquestBackend({
    dbPath,
    autoBackup: false,
    sendMail: async (payload) => {
      latestCodeByEmail.set(String(payload.to).toLowerCase(), payload.code)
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
  server.requestTimeout = 30000
  server.keepAliveTimeout = 61000
  server.headersTimeout = 65000

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  const latencies = []
  const opLatencies = {
    ready: [],
    register: [],
    login: [],
    routesPost: [],
    routesGet: [],
    messagesPost: [],
    messagesGet: []
  }
  const errors = []
  const registeredUsers = new Array(virtualUsers)

  // Pair readiness latches so user 2k creates friend request and 2k+1 accepts before chat
  const pairRequested = Array.from({ length: virtualUsers }, () => {
    let resolveFn
    const promise = new Promise((r) => { resolveFn = r })
    return { promise, resolveFn }
  })
  const pairAccepted = Array.from({ length: virtualUsers }, () => {
    let resolveFn
    const promise = new Promise((r) => { resolveFn = r })
    return { promise, resolveFn }
  })

  async function timedFetch(opName, url, opts) {
    const t0 = performance.now()
    try {
      const res = await fetch(url, opts)
      const ms = performance.now() - t0
      latencies.push(ms)
      if (opLatencies[opName]) opLatencies[opName].push(ms)
      if (!res.ok) {
        const txt = await res.text().catch(() => '')
        errors.push({ opName, status: res.status, detail: txt.slice(0, 140) })
      }
      return res
    } catch (err) {
      const ms = performance.now() - t0
      latencies.push(ms)
      errors.push({ opName, status: 'NETWORK_ERR', detail: err.message })
      return null
    }
  }

  let barrierResolve
  let registeredCount = 0
  const allRegisteredBarrier = new Promise((r) => { barrierResolve = r })

  const sampleCoords = Array.from({ length: 24 }, (_, k) => [
    Number((42.8746 - k * 0.0012).toFixed(6)),
    Number((74.605 + (k % 3) * 0.0005).toFixed(6))
  ])

  const cpuStart = process.cpuUsage()
  const rssBeforeMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1))
  const stageStart = performance.now()

  await Promise.all(
    Array.from({ length: virtualUsers }, async (_, i) => {
      const ip = ipForUser(i)
      const jar = {}
      const email = `vu_${virtualUsers}_${i}@example.com`
      const username = `vu_${virtualUsers}_${i}`
      const name = `Load Rider ${i}`
      const password = 'Password123!'
      const deviceId = `dev_vu_${i}`

      // 1. Readiness probe
      await timedFetch('ready', `${baseUrl}/api/ready`, {
        headers: { 'X-Forwarded-For': ip }
      })

      // 2. Send verification code + Register
      await fetch(`${baseUrl}/api/auth/send-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify({ email, type: 'register', name, username })
      })
      const code = latestCodeByEmail.get(email)
      const regRes = await timedFetch('register', `${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify({ name, username, email, password, code, deviceId, deviceName: 'LoadRunner' })
      })
      let userId = ''
      if (regRes?.ok) {
        mergeCookies(jar, regRes)
        const regData = await regRes.json()
        userId = regData.user?.id || ''
      }
      registeredUsers[i] = { userId, username, jar }
      registeredCount += 1
      if (registeredCount === virtualUsers) barrierResolve()

      // 3. Trusted-device login (real scrypt check)
      const loginRes = await timedFetch('login', `${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': ip,
          'Cookie': cookieHeader(jar)
        },
        body: JSON.stringify({ identifier: username, password, deviceId, deviceName: 'LoadRunner' })
      })
      if (loginRes?.ok) {
        mergeCookies(jar, loginRes)
      }

      // 4. Save bike route + list routes
      const routeId = `rt_load_${virtualUsers}_${i}`
      await timedFetch('routesPost', `${baseUrl}/api/routes`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': ip,
          'Cookie': cookieHeader(jar)
        },
        body: JSON.stringify({
          id: routeId,
          startPoint: 'Точка А',
          finishPoint: 'Точка Б',
          distance: 4.5,
          time: 16,
          coordinates: sampleCoords
        })
      })

      await timedFetch('routesGet', `${baseUrl}/api/routes`, {
        headers: {
          'X-Forwarded-For': ip,
          'Cookie': cookieHeader(jar)
        }
      })

      await allRegisteredBarrier

      // 5. Pairwise friendship + messages GET/POST
      const hasPartner = virtualUsers >= 2 && (virtualUsers % 2 === 0 || i < virtualUsers - 1)
      if (hasPartner) {
        const partnerIdx = i % 2 === 0 ? i + 1 : i - 1
        const partner = registeredUsers[partnerIdx]
        if (i % 2 === 0) {
          await fetch(`${baseUrl}/api/friends/request`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Forwarded-For': ip,
              'Cookie': cookieHeader(jar)
            },
            body: JSON.stringify({ nickname: partner.username })
          })
          pairRequested[partnerIdx].resolveFn()
          await pairAccepted[i].promise
        } else {
          await pairRequested[i].promise
          await fetch(`${baseUrl}/api/friends/accept`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Forwarded-For': ip,
              'Cookie': cookieHeader(jar)
            },
            body: JSON.stringify({ requesterId: partner.userId })
          })
          pairAccepted[partnerIdx].resolveFn()
        }

        await timedFetch('messagesPost', `${baseUrl}/api/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Forwarded-For': ip,
            'Cookie': cookieHeader(jar)
          },
          body: JSON.stringify({
            receiverId: partner.userId,
            text: `Привет от VU ${i}`,
            clientMessageId: `load_cm_${virtualUsers}_${i}`
          })
        })

        await timedFetch('messagesGet', `${baseUrl}/api/messages?friendId=${encodeURIComponent(partner.userId)}&limit=20`, {
          headers: {
            'X-Forwarded-For': ip,
            'Cookie': cookieHeader(jar)
          }
        })
      }
    })
  )

  const elapsedMs = Number((performance.now() - stageStart).toFixed(1))
  const cpuDiff = process.cpuUsage(cpuStart)
  const mem = process.memoryUsage()
  const overall = summarizeDurations(latencies)
  const rps = Number(((latencies.length / Math.max(1, elapsedMs)) * 1000).toFixed(1))

  const result = {
    virtualUsers,
    totalMeasuredRequests: latencies.length,
    errorCount: errors.length,
    errorRatePct: Number(((errors.length / Math.max(1, latencies.length)) * 100).toFixed(2)),
    elapsedMs,
    throughputRps: rps,
    latency: overall,
    perOperation: Object.fromEntries(
      Object.entries(opLatencies).map(([k, arr]) => [k, summarizeDurations(arr)])
    ),
    memoryMb: {
      rssBefore: rssBeforeMb,
      rssAfter: Number((mem.rss / (1024 * 1024)).toFixed(1)),
      heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(1))
    },
    cpuMs: {
      user: Number((cpuDiff.user / 1000).toFixed(1)),
      system: Number((cpuDiff.system / 1000).toFixed(1))
    },
    sampleErrors: errors.slice(0, 5)
  }

  await new Promise((resolve) => server.close(resolve))
  backend.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
  return result
}

async function main() {
  const results = []
  for (const level of CONCURRENCY_LEVELS) {
    const res = await runStage(level)
    results.push(res)
  }
  console.log(JSON.stringify({ benchmark: 'VeloQuest 2.1 Local Load Benchmark', stages: results }, null, 2))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
