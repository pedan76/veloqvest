import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createVeloquestBackend } from '../backend.js'
import {
  hydrateOfflineQueueFromIdb,
  hydrateQuarantinedFromIdb,
  migrateLegacyQueuesToIdb
} from '../src/utils/offlineQueue.js'

function create1050SimEnv() {
  const ls = new Map()
  const stores = new Map()
  const locks = new Map()
  const prevLs = globalThis.localStorage
  const prevIdb = globalThis.indexedDB
  const prevNav = globalThis.navigator

  const getStore = (dbName, storeName) => {
    if (!stores.has(dbName)) stores.set(dbName, new Map())
    const db = stores.get(dbName)
    if (!db.has(storeName)) db.set(storeName, new Map())
    return db.get(storeName)
  }

  const state = { idbDown: false, quotaLimit: 3200 }

  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => {
      if (String(v).length > state.quotaLimit) {
        throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })
      }
      ls.set(k, String(v))
    },
    removeItem: (k) => ls.delete(k)
  }

  globalThis.indexedDB = {
    open(dbName) {
      const req = {}
      queueMicrotask(() => {
        if (state.idbDown) {
          req.error = new Error('Simulated IDB outage')
          req.onerror?.()
          return
        }
        if (!stores.has(dbName)) stores.set(dbName, new Map())
        const dbMap = stores.get(dbName)
        req.result = {
          objectStoreNames: { contains: (n) => dbMap.has(n) },
          createObjectStore: (n) => {
            getStore(dbName, n)
            return { createIndex: () => {} }
          },
          transaction: (storeName) => {
            const map = getStore(dbName, storeName)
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
                  const key = rec?.recordKey || rec?.metaKey || rec?.storageKey || String(rec)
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

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        async request(name, opts, cb) {
          const fn = typeof opts === 'function' ? opts : cb
          const prev = locks.get(name) || Promise.resolve()
          let release
          const cur = new Promise((r) => { release = r })
          locks.set(name, prev.then(() => cur))
          await prev
          try {
            return await fn()
          } finally {
            release()
          }
        }
      }
    }
  })

  return {
    state,
    ls,
    restore() {
      if (prevLs === undefined) delete globalThis.localStorage
      else globalThis.localStorage = prevLs
      if (prevIdb === undefined) delete globalThis.indexedDB
      else globalThis.indexedDB = prevIdb
      if (prevNav === undefined) delete globalThis.navigator
      else Object.defineProperty(globalThis, 'navigator', { configurable: true, value: prevNav })
    }
  }
}

test('VeloQuest 2.4 Section 25: 1,050 unique rides across 3 accounts, 2 tabs, IDB outage/recovery, legacy migration & chaos -> 0 lost, 0 duplicates', async () => {
  const env = create1050SimEnv()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-1050-'))
  const capturedEmails = []

  const backend = createVeloquestBackend({
    dbPath: path.join(tmpDir, 'preserve1050.sqlite'),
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

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  try {
    const setupUser = async (name, username, email) => {
      await fetch(`${baseUrl}/api/auth/send-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, type: 'register', name, username })
      })
      const code = capturedEmails[capturedEmails.length - 1].code
      const reg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': `dev_${username}` },
        body: JSON.stringify({ name, username, email, password: 'Password123', code })
      })
      assert.equal(reg.status, 201)
      const cookie = (reg.headers.getSetCookie ? reg.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ')
      return { user: (await reg.json()).user, cookie }
    }

    const u1 = await setupUser('Scale One', 'scale_u1', 's1@test.local')
    const u2 = await setupUser('Scale Two', 'scale_u2', 's2@test.local')
    const u3 = await setupUser('Scale Three', 'scale_u3', 's3@test.local')

    const tab1 = await import(`../src/utils/offlineQueue.js?s25_t1=${Date.now()}`)
    const tab2 = await import(`../src/utils/offlineQueue.js?s25_t2=${Date.now()}`)

    // Seed 20 legacy localStorage rides for u1 (ids 0..19) before migration
    const legacyList = Array.from({ length: 20 }, (_, idx) => ({
      id: `vq1050_${String(idx).padStart(4, '0')}`,
      userId: u1.user.id,
      startPoint: `Старт ${idx}`,
      finishPoint: `Финиш ${idx}`,
      distance: 2.5,
      time: 10,
      coordinates: [[42.874, 74.602], [42.86, 74.61]],
      createdAt: new Date(1700000000000 + idx * 1000).toISOString()
    }))
    env.ls.set(`vq_offline_rides_${u1.user.id}`, JSON.stringify(legacyList))

    const expectedByUser = new Map([
      [u1.user.id, new Set(legacyList.map((r) => r.id))],
      [u2.user.id, new Set()],
      [u3.user.id, new Set()]
    ])

    const makeRide = (idx, ownerId, invalid = false) => ({
      id: `vq1050_${String(idx).padStart(4, '0')}`,
      userId: ownerId,
      startPoint: `Старт ${idx}`,
      finishPoint: `Финиш ${idx}`,
      distance: 2.1 + (idx % 7) * 0.4,
      time: 8 + (idx % 12),
      coordinates: invalid ? [[42.87, 74.6]] : [[42.874, 74.602], [42.86, 74.61]],
      createdAt: new Date(1700000000000 + idx * 1000).toISOString()
    })

    // Enqueue 1030 more rides across 2 tabs (20..1049 => total 1,050 unique rides)
    // - u1: 0..799 (800 rides: 20 invalid -> quarantine; 25 deleted on server later; 15 kept pending via 401 tail)
    // - u2: 800..949 (150 rides)
    // - u3: 950..1049 (100 rides; first 2 saved during simulated IDB outage -> localStorage fallback!)
    const promises = []
    for (let i = 20; i < 1048; i++) {
      const ownerId = i < 800 ? u1.user.id : i < 950 ? u2.user.id : u3.user.id
      const invalid = i >= 740 && i < 760 // 20 invalid rides for u1
      const r = makeRide(i, ownerId, invalid)
      expectedByUser.get(ownerId).add(r.id)
      promises.push((i % 2 === 0 ? tab1 : tab2).enqueueOfflineRideAsync(r, ownerId))
    }
    const batchRes = await Promise.all(promises)
    assert.equal(batchRes.every((r) => r.ok && r.verified), true)

    // Simulated IDB outage while u3 saves rides 1048 and 1049 -> held honestly in degraded RAM (persistent: false) until IDB recovers
    env.state.idbDown = true
    for (const i of [1048, 1049]) {
      const r = makeRide(i, u3.user.id)
      expectedByUser.get(u3.user.id).add(r.id)
      const fallbackRes = await tab1.enqueueOfflineRideAsync(r, u3.user.id)
      assert.equal(fallbackRes.ok, false)
      assert.equal(fallbackRes.persistent, false)
      assert.equal(fallbackRes.inMemoryOnly, true)
      assert.equal(fallbackRes.storage, 'memory')
    }
    // IDB recovers!
    env.state.idbDown = false

    // Simulate app restart + repeated legacy migration attempt
    const restarted = await import(`../src/utils/offlineQueue.js?s25_restart=${Date.now()}`)
    await restarted.migrateLegacyQueuesToIdb(u1.user.id)

    let u1Calls = 0
    let u1AuthExpired = false
    const syncU1 = async (ride) => {
      u1Calls += 1
      if (u1Calls === 150 || u1Calls === 400) {
        throw Object.assign(new Error('Temp 503'), { status: 503 })
      }
      if (u1AuthExpired || ride.id === 'vq1050_0785') {
        u1AuthExpired = true
        throw Object.assign(new Error('Auth expired 401'), { status: 401 })
      }
      const r = await fetch(`${baseUrl}/api/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: u1.cookie },
        body: JSON.stringify(ride)
      })
      const body = await r.json()
      if (!r.ok) throw Object.assign(new Error(body?.error || 'ERR'), { status: r.status, data: body })
      return body
    }

    // Two temp error stops + final 401 auth pause
    await restarted.flushOfflineRideQueue(syncU1, u1.user.id)
    await restarted.flushOfflineRideQueue(syncU1, u1.user.id)
    const u1Pause = await restarted.flushOfflineRideQueue(syncU1, u1.user.id)
    assert.equal(u1Pause.pausedAuth, true)

    // Explicit user deletion of 25 synced rides for u1
    const deletedU1 = new Set()
    for (let d = 0; d < 25; d++) {
      const delId = `vq1050_${String(d).padStart(4, '0')}`
      const dr = await fetch(`${baseUrl}/api/routes/${delId}`, { method: 'DELETE', headers: { Cookie: u1.cookie } })
      assert.equal(dr.status, 200)
      deletedU1.add(delId)
    }

    // Flush u2 and u3 completely (including u3's 2 fallback-recovered rides 1048 & 1049!)
    for (const u of [u2, u3]) {
      const res = await restarted.flushOfflineRideQueue(async (ride) => {
        const r = await fetch(`${baseUrl}/api/routes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: u.cookie },
          body: JSON.stringify(ride)
        })
        return r.json()
      }, u.user.id)
      assert.equal(res.remaining, 0)
    }

    // Re-run migration again to confirm synced rides never resurrect
    await restarted.migrateLegacyQueuesToIdb(u1.user.id)

    // Final audit across ALL 1,050 rides (request full limit=2000 so server pagination never hides older rides)
    const srv1 = (await (await fetch(`${baseUrl}/api/routes?limit=2000`, { headers: { Cookie: u1.cookie } })).json()).routes
    const srv2 = (await (await fetch(`${baseUrl}/api/routes?limit=2000`, { headers: { Cookie: u2.cookie } })).json()).routes
    const srv3 = (await (await fetch(`${baseUrl}/api/routes?limit=2000`, { headers: { Cookie: u3.cookie } })).json()).routes

    const p1 = new Set((await hydrateOfflineQueueFromIdb(u1.user.id)).map((r) => r.id))
    const q1 = new Set((await hydrateQuarantinedFromIdb(u1.user.id)).map((r) => r.id))
    const s1 = new Set(srv1.map((r) => r.id))

    assert.equal(srv1.length, s1.size, 'Zero duplicate server routes for u1')
    assert.equal(srv2.length, 150)
    assert.equal(srv3.length, 100)
    assert.equal(q1.size, 20)
    assert.equal(p1.size, 15)

    for (const id of expectedByUser.get(u1.user.id)) {
      const stateCount = [s1.has(id), p1.has(id), q1.has(id), deletedU1.has(id)].filter(Boolean).length
      assert.equal(stateCount, 1, `u1 ride ${id} missing or duplicated (stateCount=${stateCount})`)
    }
    assert.equal(s1.size + p1.size + q1.size + deletedU1.size, 800)
    assert.equal(s1.size + p1.size + q1.size + deletedU1.size + srv2.length + srv3.length, 1050)
  } finally {
    await new Promise((r) => server.close(r))
    await backend.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    env.restore()
  }
})
