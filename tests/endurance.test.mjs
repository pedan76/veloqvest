import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createVeloquestBackend } from '../backend.js'
import {
  enqueueOfflineRideAsync,
  hydrateOfflineQueueFromIdb,
  flushOfflineRideQueue,
  clearOfflineRideQueue
} from '../src/utils/offlineQueue.js'

function startStressServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-endure-'))
  const dbPath = path.join(tmpDir, 'endurance.sqlite')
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

function cookieHeaderFromRes(res) {
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : []
  return setCookie.map((c) => c.split(';')[0]).join('; ')
}

test('VeloQuest 2.3 Endurance: 120 route save/list/delete cycles, 40 burst chat messages, bounded memory & queue concurrency', async () => {
  const srv = await startStressServer()
  try {
    // Register two test users
    const setupUser = async (name, username, email) => {
      await fetch(`${srv.baseUrl}/api/auth/send-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, type: 'register', name, username })
      })
      const code = srv.capturedEmails[srv.capturedEmails.length - 1].code
      const reg = await fetch(`${srv.baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': `endure_${username}` },
        body: JSON.stringify({ name, username, email, password: 'Password123', code })
      })
      assert.equal(reg.status, 201)
      return { user: (await reg.json()).user, cookie: cookieHeaderFromRes(reg) }
    }

    const u1 = await setupUser('Endure One', 'endure_1', 'e1@example.com')
    const u2 = await setupUser('Endure Two', 'endure_2', 'e2@example.com')

    // Become friends
    await fetch(`${srv.baseUrl}/api/friends/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: u1.cookie },
      body: JSON.stringify({ nickname: 'endure_2' })
    })
    await fetch(`${srv.baseUrl}/api/friends/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: u2.cookie },
      body: JSON.stringify({ requesterId: u1.user.id })
    })

    const baselineHeapMb = process.memoryUsage().heapUsed / (1024 * 1024)

    // 1. 120 sequential save -> verify -> delete route cycles + periodic GET list
    for (let i = 0; i < 120; i++) {
      const id = `endure_route_${i}`
      const save = await fetch(`${srv.baseUrl}/api/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: u1.cookie },
        body: JSON.stringify({
          id,
          startPoint: `Старт ${i}`,
          finishPoint: `Финиш ${i}`,
          distance: 3.5,
          time: 12,
          coordinates: [[42.874, 74.602], [42.86, 74.61]]
        })
      })
      assert.equal(save.status, 201)

      if (i % 2 === 0) {
        const del = await fetch(`${srv.baseUrl}/api/routes/${id}`, {
          method: 'DELETE',
          headers: { Cookie: u1.cookie }
        })
        assert.equal(del.status, 200)
      }
      if (i % 20 === 0) {
        const list = await fetch(`${srv.baseUrl}/api/routes`, { headers: { Cookie: u1.cookie } })
        assert.equal(list.status, 200)
      }
    }

    const finalRoutes = await (await fetch(`${srv.baseUrl}/api/routes`, { headers: { Cookie: u1.cookie } })).json()
    assert.equal(finalRoutes.routes.length, 60)

    // 2. Chat burst test: valid messages succeed + burst rate limit triggers cleanly (no 5xx/crash)
    let chatOk = 0
    let chatThrottled = 0
    for (let i = 0; i < 40; i++) {
      const m = await fetch(`${srv.baseUrl}/api/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: u1.cookie },
        body: JSON.stringify({
          receiverId: u2.user.id,
          text: `Стресс сообщение #${i}`,
          clientMessageId: `endure_msg_${i}`
        })
      })
      if (m.status === 201) chatOk += 1
      else if (m.status === 429) chatThrottled += 1
      else assert.fail(`Unexpected chat status ${m.status}`)
    }
    assert.ok(chatOk >= 10, `Expected at least 10 successful chat messages, got ${chatOk}`)

    const page1 = await (await fetch(`${srv.baseUrl}/api/messages?friendId=${u1.user.id}&limit=50`, { headers: { Cookie: u2.cookie } })).json()
    assert.equal(page1.messages.length, Math.min(50, chatOk))

    // 3. Parallel /api/ready + theme toggle bursts (60 operations)
    await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        fetch(`${srv.baseUrl}/api/auth/profile`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Cookie: u1.cookie },
          body: JSON.stringify({ settings: { theme: idx % 2 === 0 ? 'dark' : 'light', routeMode: 'comfortable' } })
        }).then((r) => assert.equal(r.status, 200))
      )
    )

    // 4. Parallel offline queue append stress (100 concurrent promise calls on same account -> 0 lost!)
    const mem = new Map()
    const idbData = new Map()
    const prevLS = globalThis.localStorage
    const prevIDB = globalThis.indexedDB
    globalThis.localStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k)
    }
    globalThis.indexedDB = {
      open(dbName) {
        const req = {}
        queueMicrotask(() => {
          const getMap = (store) => {
            const k = `${dbName}::${store}`
            if (!idbData.has(k)) idbData.set(k, new Map())
            return idbData.get(k)
          }
          req.result = {
            objectStoreNames: { contains: (n) => idbData.has(`${dbName}::${n}`) },
            createObjectStore: (n) => {
              getMap(n)
              return { createIndex: () => {} }
            },
            transaction: (store) => {
              const map = getMap(store)
              return {
                objectStore: () => ({
                  get: (k) => {
                    const g = {}
                    queueMicrotask(() => {
                      g.result = map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : undefined
                      g.onsuccess?.()
                    })
                    return g
                  },
                  getAll: () => {
                    const g = {}
                    queueMicrotask(() => {
                      g.result = Array.from(map.values()).map((r) => JSON.parse(JSON.stringify(r)))
                      g.onsuccess?.()
                    })
                    return g
                  },
                  index: () => ({
                    getAll: (ownerId) => {
                      const g = {}
                      queueMicrotask(() => {
                        g.result = Array.from(map.values())
                          .filter((r) => r?.ownerId === ownerId)
                          .map((r) => JSON.parse(JSON.stringify(r)))
                        g.onsuccess?.()
                      })
                      return g
                    }
                  }),
                  put: (rec) => {
                    const key = rec?.recordKey || rec?.metaKey || rec?.conflictKey || rec?.storageKey || String(rec)
                    map.set(key, JSON.parse(JSON.stringify(rec)))
                  },
                  delete: (k) => map.delete(k)
                }),
                set oncomplete(fn) {
                  if (typeof fn === 'function') queueMicrotask(fn)
                },
                set onerror(_) {}
              }
            }
          }
          req.onupgradeneeded?.()
          req.onsuccess?.()
        })
        return req
      }
    }
    try {
      clearOfflineRideQueue(u1.user.id)
      const appends = await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          enqueueOfflineRideAsync(
            { id: `concurrent_q_${i}`, userId: u1.user.id, distance: 1.1, time: 4, coordinates: [[42.87, 74.6], [42.875, 74.61]] },
            u1.user.id
          )
        )
      )
      assert.equal(appends.every((r) => r.ok && r.verified), true)
      const qAfter = await hydrateOfflineQueueFromIdb(u1.user.id)
      assert.equal(qAfter.length, 100)

      let uploadedCount = 0
      const flushRes = await flushOfflineRideQueue(async (ride) => {
        uploadedCount += 1
        return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
      }, u1.user.id)
      assert.equal(flushRes.synced, 100)
      assert.equal(flushRes.remaining, 0)
      assert.equal(uploadedCount, 100)
    } finally {
      if (prevLS === undefined) delete globalThis.localStorage
      else globalThis.localStorage = prevLS
      if (prevIDB === undefined) delete globalThis.indexedDB
      else globalThis.indexedDB = prevIDB
    }

    const endHeapMb = process.memoryUsage().heapUsed / (1024 * 1024)
    const heapDeltaMb = endHeapMb - baselineHeapMb
    assert.ok(heapDeltaMb < 90, `Unexpected heap growth during endurance loop: ${heapDeltaMb.toFixed(1)} MB`)
  } finally {
    await srv.close()
  }
})
