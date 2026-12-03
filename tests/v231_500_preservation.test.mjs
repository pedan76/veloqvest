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
  hydrateQuarantinedFromIdb,
  flushOfflineRideQueue
} from '../src/utils/offlineQueue.js'

function createSimulationStorage({ quotaBytes = Infinity } = {}) {
  const ls = new Map()
  const idb = new Map()
  const locks = new Map()
  const prevLs = globalThis.localStorage
  const prevIdb = globalThis.indexedDB
  const prevNav = globalThis.navigator

  globalThis.localStorage = {
    getItem: (k) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k, v) => {
      if (String(v).length > quotaBytes) {
        throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })
      }
      ls.set(k, String(v))
    },
    removeItem: (k) => ls.delete(k)
  }

  globalThis.indexedDB = {
    open() {
      const req = {
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => ({ createIndex: () => {} }),
          transaction: () => ({
            objectStore: () => ({
              get: (k) => {
                const g = {}
                queueMicrotask(() => {
                  g.result = idb.has(k) ? JSON.parse(JSON.stringify(idb.get(k))) : undefined
                  g.onsuccess?.()
                })
                return g
              },
              getAll: () => {
                const g = {}
                queueMicrotask(() => {
                  g.result = Array.from(idb.values()).map((r) => JSON.parse(JSON.stringify(r)))
                  g.onsuccess?.()
                })
                return g
              },
              index: () => ({
                getAll: (ownerId) => {
                  const g = {}
                  queueMicrotask(() => {
                    g.result = Array.from(idb.values())
                      .filter((r) => r?.ownerId === ownerId)
                      .map((r) => JSON.parse(JSON.stringify(r)))
                    g.onsuccess?.()
                  })
                  return g
                }
              }),
              put: (rec) => {
                idb.set(rec?.recordKey || String(rec), JSON.parse(JSON.stringify(rec)))
              },
              delete: (k) => idb.delete(k)
            }),
            set oncomplete(fn) {
              if (typeof fn === 'function') queueMicrotask(fn)
            },
            set onerror(_) {}
          })
        }
      }
      queueMicrotask(() => {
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

test('VeloQuest 2.3.1 Section 10: 520 unique rides survive offline/online, 429/500/422/401, quota, restarts & account switching with 0 losses & 0 duplicates', async () => {
  // Tight localStorage quota triggers continuous spill-over into transactional IndexedDB
  const env = createSimulationStorage({ quotaBytes: 2400 })
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-520-'))
  const capturedEmails = []

  const backend = createVeloquestBackend({
    dbPath: path.join(tmpDir, 'preserve520.sqlite'),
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

    const userA = await setupUser('Endurance A', 'endure_a', 'ea@test.local')
    const userB = await setupUser('Endurance B', 'endure_b', 'eb@test.local')

    const tab1 = await import(`../src/utils/offlineQueue.js?s10_t1=${Date.now()}`)
    const tab2 = await import(`../src/utils/offlineQueue.js?s10_t2=${Date.now()}`)

    // Generate 520 unique rides:
    // - 0..439 for userA (10 permanently rejected 422 -> quarantine; 15 explicitly deleted later; 10 kept pending due to tail 401; rest synced)
    // - 440..519 (80 rides) for userB (account switch isolation check)
    const expectedA = new Set()
    const expectedB = new Set()
    const invalidA = new Set()
    const deletedA = new Set()
    const pendingLateA = new Set()

    const makeRide = (idx, ownerId, badCoords = false) => ({
      id: `vq520_ride_${String(idx).padStart(3, '0')}`,
      userId: ownerId,
      startPoint: `Старт ${idx}`,
      finishPoint: `Финиш ${idx}`,
      distance: 2.5 + (idx % 10) * 0.3,
      time: 8 + (idx % 15),
      coordinates: badCoords ? [[42.87, 74.6]] : [[42.874, 74.602], [42.86, 74.61]],
      createdAt: new Date(1700000000000 + idx * 1000).toISOString()
    })

    // 1. Multi-tab parallel append of 520 rides
    const enqueuePromises = []
    for (let i = 0; i < 520; i++) {
      const isB = i >= 440
      const ownerId = isB ? userB.user.id : userA.user.id
      const isInvalid = !isB && i >= 400 && i < 410
      const ride = makeRide(i, ownerId, isInvalid)
      if (isB) expectedB.add(ride.id)
      else {
        expectedA.add(ride.id)
        if (isInvalid) invalidA.add(ride.id)
      }
      enqueuePromises.push((i % 2 === 0 ? tab1 : tab2).enqueueOfflineRideAsync(ride, ownerId))
    }
    const enqResults = await Promise.all(enqueuePromises)
    assert.equal(enqResults.every((r) => r.ok && r.verified), true)

    assert.equal((await hydrateOfflineQueueFromIdb(userA.user.id)).length, 440)
    assert.equal((await hydrateOfflineQueueFromIdb(userB.user.id)).length, 80)

    // 2. Simulate flaky network/server chaos on User A sync:
    // - First wave: offline -> temporary 503 after 150 rides -> auth expiry (401) at index 429 (so 430..439 stay pending)
    let callNum = 0
    let sessionExpired = false
    const saveWithChaos = async (ride, cookie) => {
      callNum += 1
      if (callNum === 40 || callNum === 120) {
        // Temporary 500 or 429 retryable
        throw Object.assign(new Error('Temp error'), { status: callNum === 40 ? 429 : 500 })
      }
      if (sessionExpired) {
        throw Object.assign(new Error('Auth expired'), { status: 401 })
      }
      if (ride.id === 'vq520_ride_430') {
        sessionExpired = true
        throw Object.assign(new Error('Auth expired'), { status: 401 })
      }
      const r = await fetch(`${baseUrl}/api/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(ride)
      })
      const body = await r.json()
      if (!r.ok) {
        throw Object.assign(new Error(body?.error || `HTTP ${r.status}`), { status: r.status, data: body })
      }
      return body
    }

    // Flush #1 stops at temp error 429 around item 40
    const wave1 = await flushOfflineRideQueue((r) => saveWithChaos(r, userA.cookie), userA.user.id)
    assert.equal(wave1.retryableError, true)
    assert.ok(wave1.synced > 0)

    // Simulate app restart (fresh module import reads persisted IDB & resumes cleanly)
    const restarted = await import(`../src/utils/offlineQueue.js?restart=${Date.now()}`)

    // Flush #2 hits 500 at 120 -> retryable
    const wave2 = await restarted.flushOfflineRideQueue((r) => saveWithChaos(r, userA.cookie), userA.user.id)
    assert.equal(wave2.retryableError, true)

    // Flush #3 processes remaining valid, quarantines 10 invalid (400/422 from backend coordinate validation!),
    // then pauses safely on 401 at ride 430 (keeping 430..439 in pending!)
    const wave3 = await restarted.flushOfflineRideQueue((r) => saveWithChaos(r, userA.cookie), userA.user.id)
    assert.equal(wave3.pausedAuth, true)
    for (let k = 430; k < 440; k++) pendingLateA.add(`vq520_ride_${String(k).padStart(3, '0')}`)

    // Explicit delete of 15 already-synced rides on server
    for (let d = 0; d < 15; d++) {
      const delId = `vq520_ride_${String(d).padStart(3, '0')}`
      const dr = await fetch(`${baseUrl}/api/routes/${delId}`, { method: 'DELETE', headers: { Cookie: userA.cookie } })
      assert.equal(dr.status, 200)
      deletedA.add(delId)
    }

    // Account switch: User B syncs cleanly while User A stays paused on 401
    const resB = await restarted.flushOfflineRideQueue(async (ride) => {
      const r = await fetch(`${baseUrl}/api/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userB.cookie },
        body: JSON.stringify(ride)
      })
      return r.json()
    }, userB.user.id)
    assert.equal(resB.synced, 80)
    assert.equal(resB.remaining, 0)

    // 3. Final mathematical audit over ALL 520 rides
    const dbRoutesA = (await (await fetch(`${baseUrl}/api/routes`, { headers: { Cookie: userA.cookie } })).json()).routes
    const dbRoutesB = (await (await fetch(`${baseUrl}/api/routes`, { headers: { Cookie: userB.cookie } })).json()).routes
    const pendingA = await hydrateOfflineQueueFromIdb(userA.user.id)
    const quarA = await hydrateQuarantinedFromIdb(userA.user.id)
    const pendingB = await hydrateOfflineQueueFromIdb(userB.user.id)
    const quarB = await hydrateQuarantinedFromIdb(userB.user.id)

    const srvIdsA = new Set(dbRoutesA.map((r) => r.id))
    const pendingIdsA = new Set(pendingA.map((r) => r.id))
    const quarIdsA = new Set(quarA.map((r) => r.id))

    // Zero duplicate rows on server for either user
    assert.equal(dbRoutesA.length, srvIdsA.size, 'Zero duplicates allowed for User A')
    assert.equal(dbRoutesB.length, expectedB.size, 'All 80 User B rides saved without duplicates')
    assert.equal(pendingB.length, 0)
    assert.equal(quarB.length, 0)

    // Every single one of User A's 440 rides MUST be in EXACTLY ONE state: serverActive | pending | quarantined | deleted
    for (const id of expectedA) {
      const locations = [
        srvIdsA.has(id) ? 1 : 0,
        pendingIdsA.has(id) ? 1 : 0,
        quarIdsA.has(id) ? 1 : 0,
        deletedA.has(id) ? 1 : 0
      ].reduce((a, b) => a + b, 0)
      assert.equal(locations, 1, `Ride ${id} missing or duplicated across states (count=${locations})`)
    }
    assert.equal(quarIdsA.size, invalidA.size)
    assert.equal(pendingIdsA.size, pendingLateA.size)
    assert.equal(srvIdsA.size + pendingIdsA.size + quarIdsA.size + deletedA.size, 440)
  } finally {
    await new Promise((r) => server.close(r))
    await backend.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    env.restore()
  }
})
