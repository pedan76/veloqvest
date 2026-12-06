import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createVeloquestBackend } from '../backend.js'
import { apiGetRoutes } from '../src/api.js'
import {
  hydrateOfflineQueueFromIdb,
  hydrateQuarantinedFromIdb,
  markRideSyncedExternal
} from '../src/utils/offlineQueue.js'

function create5000Env() {
  const ls = new Map()
  const dbs = new Map()
  const locks = new Map()
  const prevLs = globalThis.localStorage
  const prevIdb = globalThis.indexedDB
  const prevNav = globalThis.navigator

  const state = { idbAvailable: true }

  const getStore = (dbName, storeName) => {
    if (!dbs.has(dbName)) dbs.set(dbName, new Map())
    const db = dbs.get(dbName)
    if (!db.has(storeName)) db.set(storeName, new Map())
    return db.get(storeName)
  }

  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => ls.set(k, String(v)),
    removeItem: (k) => ls.delete(k)
  }

  globalThis.indexedDB = {
    open(dbName) {
      const req = {}
      queueMicrotask(() => {
        if (!state.idbAvailable) {
          req.error = new Error('IDB temporarily unavailable')
          req.onerror?.()
          return
        }
        if (!dbs.has(dbName)) dbs.set(dbName, new Map())
        const dbMap = dbs.get(dbName)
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

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      locks: {
        async request(name, optsOrCb, maybeCb) {
          const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb
          const prev = locks.get(name) || Promise.resolve()
          let release
          const cur = new Promise((r) => { release = r })
          locks.set(name, prev.then(() => cur))
          await prev
          try {
            return await cb()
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

test('VeloQuest 2.5 Section 12: 5,000 unique rides across 4 accounts, 2 tabs, IDB outages & paginated history -> 0 lost, 0 duplicates', async () => {
  const env = create5000Env()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-5000-'))
  const capturedEmails = []

  const backend = createVeloquestBackend({
    dbPath: path.join(tmpDir, 'preserve5000.sqlite'),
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
  server.keepAliveTimeout = 60000
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const prevFetch = globalThis.fetch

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

    const users = [
      await setupUser('Scale 1', 'sc_1', 'sc1@test.local'),
      await setupUser('Scale 2', 'sc_2', 'sc2@test.local'),
      await setupUser('Scale 3', 'sc_3', 'sc3@test.local'),
      await setupUser('Scale 4', 'sc_4', 'sc4@test.local')
    ]

    const tab1 = await import(`../src/utils/offlineQueue.js?s5000_t1=${Date.now()}`)
    const tab2 = await import(`../src/utils/offlineQueue.js?s5000_t2=${Date.now()}`)

    const expectedByUser = new Map(users.map((u) => [u.user.id, new Set()]))
    const makeRide = (idx, ownerId, invalid = false) => ({
      id: `vq5000_${String(idx).padStart(4, '0')}`,
      userId: ownerId,
      startPoint: `Старт ${idx}`,
      finishPoint: `Финиш ${idx}`,
      distance: 2.0 + (idx % 10) * 0.25,
      time: 7 + (idx % 15),
      coordinates: invalid ? [[42.87, 74.6]] : [[42.874, 74.602], [42.86, 74.61]],
      createdAt: new Date(1700000000000 + idx * 1000).toISOString()
    })

    // Seed 50 legacy rides for user[0] (0..49)
    const legacy50 = Array.from({ length: 50 }, (_, idx) => makeRide(idx, users[0].user.id))
    env.ls.set(`vq_offline_rides_${users[0].user.id}`, JSON.stringify(legacy50))
    for (const r of legacy50) expectedByUser.get(users[0].user.id).add(r.id)

    // Enqueue remaining 4,950 rides in batches across 2 tabs (50..4999)
    // - users[0]: 0..1999 (2,000 rides; 30 invalid -> quarantine, 40 deleted, 20 kept pending via 401 tail)
    // - users[1]: 2000..3199 (1,200 rides)
    // - users[2]: 3200..4199 (1,000 rides)
    // - users[3]: 4200..4999 (800 rides; last 5 saved during IDB outage -> 4200..4994 in IDB, 4995..4999 direct/degraded)
    for (let start = 50; start < 4995; start += 250) {
      const end = Math.min(4995, start + 250)
      const chunk = []
      for (let idx = start; idx < end; idx++) {
        const uIdx = idx < 2000 ? 0 : idx < 3200 ? 1 : idx < 4200 ? 2 : 3
        const ownerId = users[uIdx].user.id
        const invalid = uIdx === 0 && idx >= 1900 && idx < 1930 // 30 invalid rides
        const r = makeRide(idx, ownerId, invalid)
        expectedByUser.get(ownerId).add(r.id)
        chunk.push((idx % 2 === 0 ? tab1 : tab2).enqueueOfflineRideAsync(r, ownerId))
      }
      const res = await Promise.all(chunk)
      assert.equal(res.every((x) => x.ok && x.persistent), true)
    }

    // IDB outage check: saving when IDB AND server fail MUST report persistent: false (never false confirmation!)
    env.state.idbAvailable = false
    for (let idx = 4995; idx < 5000; idx++) {
      const r = makeRide(idx, users[3].user.id)
      expectedByUser.get(users[3].user.id).add(r.id)
      const memRes = await tab1.enqueueOfflineRideAsync(r, users[3].user.id)
      assert.equal(memRes.ok, false)
      assert.equal(memRes.persistent, false)
      assert.equal(memRes.inMemoryOnly, true)
    }

    // Also test BUG-03: direct server save of vq5000_4200 while IDB is down -> tombstone prevents resurrection on recovery
    const directRes = await fetch(`${baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: users[3].cookie },
      body: JSON.stringify(makeRide(4200, users[3].user.id))
    })
    assert.equal(directRes.status, 201)
    await markRideSyncedExternal(users[3].user.id, 'vq5000_4200')

    // IDB recovers -> all 4,995 IDB items + 5 in-memory items preserved cleanly, vq5000_4200 cleared cleanly!
    env.state.idbAvailable = true
    await tab1.migrateLegacyQueuesToIdb(users[0].user.id)

    // Sync users[0] with simulated temp errors + 401 pause at vq5000_1980 (leaving 1980..1999 pending)
    let u0Calls = 0
    let u0AuthExpired = false
    const syncU0 = async (ride) => {
      u0Calls += 1
      if (u0Calls === 300 || u0Calls === 900) {
        throw Object.assign(new Error('Temp 503'), { status: 503 })
      }
      if (u0AuthExpired || ride.id === 'vq5000_1980') {
        u0AuthExpired = true
        throw Object.assign(new Error('401 expired'), { status: 401 })
      }
      const r = await fetch(`${baseUrl}/api/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: users[0].cookie },
        body: JSON.stringify(ride)
      })
      const body = await r.json()
      if (!r.ok) throw Object.assign(new Error(body?.error || 'ERR'), { status: r.status })
      return body
    }

    await tab1.flushOfflineRideQueue(syncU0, users[0].user.id)
    await tab1.flushOfflineRideQueue(syncU0, users[0].user.id)
    const u0Pause = await tab1.flushOfflineRideQueue(syncU0, users[0].user.id)
    assert.equal(u0Pause.pausedAuth, true)

    // Delete 40 synced routes for users[0]
    const deletedU0 = new Set()
    for (let d = 0; d < 40; d++) {
      const id = `vq5000_${String(d).padStart(4, '0')}`
      const dr = await fetch(`${baseUrl}/api/routes/${id}`, { method: 'DELETE', headers: { Cookie: users[0].cookie } })
      assert.equal(dr.status, 200)
      deletedU0.add(id)
    }

    // Sync users[1], users[2], users[3] completely
    for (const u of [users[1], users[2], users[3]]) {
      const fl = await tab2.flushOfflineRideQueue(async (ride) => {
        const r = await fetch(`${baseUrl}/api/routes`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: u.cookie },
          body: JSON.stringify(ride)
        })
        return r.json()
      }, u.user.id)
      assert.equal(fl.remaining, 0)
    }

    // Verify full paginated client retrieval (apiGetRoutes) across ALL 4 accounts!
    const getAllViaApi = async (cookie) => {
      globalThis.fetch = (url, opts) =>
        prevFetch(String(url).startsWith('/api') ? `${baseUrl}${url}` : url, {
          ...opts,
          headers: { ...(opts?.headers || {}), Cookie: cookie }
        })
      return apiGetRoutes({ pageSize: 200, maxRoutes: 5000 })
    }

    const srv0 = await getAllViaApi(users[0].cookie)
    const srv1 = await getAllViaApi(users[1].cookie)
    const srv2 = await getAllViaApi(users[2].cookie)
    const srv3 = await getAllViaApi(users[3].cookie)

    const p0 = new Set((await hydrateOfflineQueueFromIdb(users[0].user.id)).map((r) => r.id))
    const q0 = new Set((await hydrateQuarantinedFromIdb(users[0].user.id)).map((r) => r.id))
    const s0 = new Set(srv0.map((r) => r.id))

    assert.equal(srv0.length, s0.size, 'Zero duplicates for account 0')
    assert.equal(srv1.length, 1200)
    assert.equal(srv2.length, 1000)
    assert.equal(srv3.length, 800)
    assert.equal(q0.size, 30)
    assert.equal(p0.size, 20)

    for (const id of expectedByUser.get(users[0].user.id)) {
      const count = [s0.has(id), p0.has(id), q0.has(id), deletedU0.has(id)].filter(Boolean).length
      assert.equal(count, 1, `Account 0 ride ${id} missing or duplicated (count=${count})`)
    }
    assert.equal(s0.size + p0.size + q0.size + deletedU0.size + srv1.length + srv2.length + srv3.length, 5000)
  } finally {
    globalThis.fetch = prevFetch
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    await backend.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    env.restore()
  }
})
