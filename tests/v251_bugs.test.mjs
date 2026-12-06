import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createVeloquestBackend } from '../backend.js'
import {
  enqueueOfflineRideAsync,
  hydrateOfflineQueueFromIdb
} from '../src/utils/offlineQueue.js'
import { ridesHaveSamePayload } from '../src/utils/rides/rideValidation.js'

function createBugTestEnv({ idbAvailable = true, lsAvailable = true, withWebLocks = true } = {}) {
  const ls = new Map()
  const dbs = new Map()
  const locks = new Map()
  const prevLs = globalThis.localStorage
  const prevIdb = globalThis.indexedDB
  const prevNav = globalThis.navigator

  const state = { idbAvailable, lsAvailable, withWebLocks }

  const getStore = (dbName, storeName) => {
    if (!dbs.has(dbName)) dbs.set(dbName, new Map())
    const db = dbs.get(dbName)
    if (!db.has(storeName)) db.set(storeName, new Map())
    return db.get(storeName)
  }

  if (lsAvailable) {
    globalThis.localStorage = {
      getItem: (k) => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => ls.set(k, String(v)),
      removeItem: (k) => ls.delete(k)
    }
  } else {
    delete globalThis.localStorage
  }

  globalThis.indexedDB = {
    open(dbName) {
      const req = {}
      queueMicrotask(() => {
        if (!state.idbAvailable) {
          req.error = new Error('IDB unavailable')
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
    value: state.withWebLocks
      ? {
          locks: {
            async request(name, optsOrCb, maybeCb) {
              const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb
              const prev = locks.get(name) || Promise.resolve()
              let release
              const cur = new Promise((r) => {
                release = r
              })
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
      : {}
  })

  return {
    state,
    ls,
    getStore,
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

test('VeloQuest 2.5.1 BUG-01: same ID with different payload MUST return conflict, preserve original & save conflict record', async () => {
  const env = createBugTestEnv()
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-251-b1-'))
  const capturedEmails = []
  const backend = createVeloquestBackend({
    dbPath: path.join(tmpDir, 'b1.sqlite'),
    autoBackup: false,
    sendMail: async (p) => {
      capturedEmails.push(p)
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
    const uid = 'u_bug01'
    const ride1 = {
      id: 'dup_id_1',
      userId: uid,
      startPoint: 'A',
      finishPoint: 'B',
      distance: 1.0,
      time: 4,
      coordinates: [[42.87, 74.6], [42.875, 74.605]]
    }
    const ride2DiffDist = {
      ...ride1,
      distance: 9.0,
      time: 28,
      coordinates: [[42.87, 74.6], [42.89, 74.65]]
    }

    // 1. Save 1 km ride -> ok
    const r1 = await enqueueOfflineRideAsync(ride1, uid)
    assert.equal(r1.ok, true)

    // 2. Identical retry -> ok & deduplicated
    const r1Retry = await enqueueOfflineRideAsync({ ...ride1 }, uid)
    assert.equal(r1Retry.ok, true)
    assert.equal(r1Retry.deduplicated, true)

    // 3. Same ID, 9 km -> MUST NOT report ok: true! Must report conflict & preserve 1 km + store conflict!
    const r2 = await enqueueOfflineRideAsync(ride2DiffDist, uid)
    assert.equal(r2.ok, false, 'Conflicting ride with same ID MUST NOT return ok: true')
    assert.equal(r2.conflict, true, 'Conflicting ride MUST return conflict: true')
    const stored = await hydrateOfflineQueueFromIdb(uid)
    assert.equal(stored.length, 1)
    assert.equal(stored[0].distance, 1.0, 'Original 1 km ride MUST NOT be overwritten')
    const conflictsMap = env.getStore('vq_offline_store_v3', 'conflicts')
    assert.ok(conflictsMap.size >= 1, 'Conflict versions MUST be preserved in conflicts store')

    // 4. Same ID for DIFFERENT user -> allowed & isolated
    const rOtherUser = await enqueueOfflineRideAsync({ ...ride2DiffDist, userId: 'u_other' }, 'u_other')
    assert.equal(rOtherUser.ok, true)

    // 5. Server-side check: same ID + same coords -> 200 already_saved; same ID + different coords (even same distance/time!) -> 409 conflict_mismatch!
    const regUser = async (email, username) => {
      await fetch(`${baseUrl}/api/auth/send-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, type: 'register', name: username, username })
      })
      const code = capturedEmails[capturedEmails.length - 1].code
      const reg = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Device-Id': `d_${username}` },
        body: JSON.stringify({ name: username, username, email, password: 'Password123', code })
      })
      return (reg.headers.getSetCookie ? reg.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ')
    }
    const cookie = await regUser('b1@test.local', 'b1user')
    const srv1 = await fetch(`${baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(ride1)
    })
    assert.equal(srv1.status, 201)

    const srvRetry = await fetch(`${baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(ride1)
    })
    assert.equal(srvRetry.status, 200)
    assert.equal((await srvRetry.json()).status, 'already_saved')

    // Same distance (1.0), same time (4), same point count (2), DIFFERENT coordinates!
    const srvDiffCoords = await fetch(`${baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ ...ride1, coordinates: [[42.87, 74.6], [42.81, 74.55]] })
    })
    assert.equal(srvDiffCoords.status, 409, 'Server MUST reject same ID with different coordinates as 409 conflict')
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    await backend.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    env.restore()
  }
})

test('VeloQuest 2.5.1 BUG-02: ridesHaveSamePayload compares coordinates, order, timestamps, nested fields & key order', () => {
  const base = {
    id: 'p_1',
    userId: 'u_1',
    startPoint: 'ЦУМ',
    finishPoint: 'Южные ворота',
    distance: 4.5,
    time: 15,
    maxSpeed: 28,
    coordinates: [[42.874, 74.602], [42.86, 74.61], [42.84, 74.62]],
    gpsPoints: [{ lat: 42.874, lon: 74.602, ts: 1000 }, { lat: 42.86, lon: 74.61, ts: 5000 }],
    steps: [{ instruction: 'Прямо', distance: 1200 }],
    elevation: { ascent: 45, descent: 10 }
  }

  // 1. Different JSON key order -> identical
  const reorderedKeys = {
    elevation: { descent: 10, ascent: 45 },
    steps: [{ distance: 1200, instruction: 'Прямо' }],
    gpsPoints: [{ ts: 1000, lon: 74.602, lat: 42.874 }, { ts: 5000, lon: 74.61, lat: 42.86 }],
    coordinates: [[42.874, 74.602], [42.86, 74.61], [42.84, 74.62]],
    maxSpeed: 28,
    time: 15,
    distance: 4.5,
    finishPoint: 'Южные ворота',
    startPoint: 'ЦУМ',
    userId: 'u_1',
    id: 'p_1'
  }
  assert.equal(ridesHaveSamePayload(base, reorderedKeys), true)

  // 2. Same metrics, different coordinates -> MUST be false
  assert.equal(
    ridesHaveSamePayload(base, { ...base, coordinates: [[42.874, 74.602], [42.865, 74.615], [42.84, 74.62]] }),
    false
  )

  // 3. Same coordinates in different order -> MUST be false
  assert.equal(
    ridesHaveSamePayload(base, { ...base, coordinates: [[42.84, 74.62], [42.86, 74.61], [42.874, 74.602]] }),
    false
  )

  // 4. Different GPS timestamps -> MUST be false
  assert.equal(
    ridesHaveSamePayload(base, {
      ...base,
      gpsPoints: [{ lat: 42.874, lon: 74.602, ts: 1000 }, { lat: 42.86, lon: 74.61, ts: 9999 }]
    }),
    false
  )

  // 5. Different nested elevation -> MUST be false
  assert.equal(ridesHaveSamePayload(base, { ...base, elevation: { ascent: 145, descent: 10 } }), false)

  // 6. Small distance difference (0.05 km = 50m, previously ignored by <= 0.1) -> MUST be false
  assert.equal(ridesHaveSamePayload(base, { ...base, distance: 4.55 }), false)

  // 7. Old records without optional new fields -> identical to each other
  const oldA = { id: 'old_1', distance: 2.0, time: 7, coordinates: [[42.87, 74.6], [42.88, 74.61]] }
  const oldB = { coordinates: [[42.87, 74.6], [42.88, 74.61]], time: 7, distance: 2.0, id: 'old_1' }
  assert.equal(ridesHaveSamePayload(oldA, oldB), true)

  // 8. Empty / corrupted -> false
  assert.equal(ridesHaveSamePayload(null, base), false)
  assert.equal(ridesHaveSamePayload({ id: 'e1', coordinates: [] }, { id: 'e1', coordinates: [[42.87, 74.6]] }), false)
})

test('VeloQuest 2.5.1 BUG-03: runWithCrossTabLock/flushOfflineRideQueue MUST NOT run unlocked when both Web Locks and localStorage are unavailable', async () => {
  // Scenario A: Web Locks unavailable + localStorage unavailable + IDB unavailable -> MUST fail closed (never run fn!)
  const envAllDown = createBugTestEnv({ idbAvailable: false, lsAvailable: false, withWebLocks: false })
  try {
    const { runWithCrossTabLock } = await import('../src/utils/rides/rideSync.js')
    let ranUnlocked = false
    await assert.rejects(
      () =>
        runWithCrossTabLock(
          'u_no_lock',
          async () => {
            ranUnlocked = true
            return 'unsafe'
          },
          { lockTimeoutMs: 120 }
        ),
      (err) => err?.isLockTimeout === true || err?.lockUnavailable === true
    )
    assert.equal(ranUnlocked, false, 'Protected operation MUST NOT execute without an acquired lock')
  } finally {
    envAllDown.restore()
  }

  // Scenario B: Web Locks unavailable + localStorage unavailable + IDB available -> uses IDB meta transaction lease & serializes!
  const envIdbLock = createBugTestEnv({ idbAvailable: true, lsAvailable: false, withWebLocks: false })
  try {
    const { flushOfflineRideQueue, enqueueOfflineRideAsync } = await import('../src/utils/offlineQueue.js')
    const uid = 'u_idb_lock'
    await enqueueOfflineRideAsync({ id: 'idb_lk_1', userId: uid, distance: 2.0, time: 6 }, uid)
    await enqueueOfflineRideAsync({ id: 'idb_lk_2', userId: uid, distance: 3.0, time: 9 }, uid)
    const uploads = []
    const [r1, r2] = await Promise.all([
      flushOfflineRideQueue(async (r) => {
        await new Promise((res) => setTimeout(res, 15))
        uploads.push(r.id)
        return { ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }
      }, uid),
      flushOfflineRideQueue(async (r) => {
        uploads.push(r.id)
        return { ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }
      }, uid)
    ])
    assert.equal(r1.synced + r2.synced, 2)
    assert.equal(new Set(uploads).size, 2)
    assert.equal(uploads.length, 2)
  } finally {
    envIdbLock.restore()
  }
})

test('VeloQuest 2.5.1 BUG-04: enqueueOfflineRideWithStatus MUST NOT return ok:true before confirmed IndexedDB transaction', async () => {
  const envFail = createBugTestEnv({ idbAvailable: false, lsAvailable: false, withWebLocks: false })
  try {
    const { enqueueOfflineRideWithStatus } = await import('../src/utils/offlineQueue.js')
    const res = await enqueueOfflineRideWithStatus({ id: 'b4_fail', userId: 'u_b4', distance: 2.0, time: 6 }, 'u_b4')
    assert.equal(res.ok, false, 'MUST NOT return ok: true when IndexedDB is unavailable')
    assert.equal(res.verified, false)
    assert.equal(res.persistent, false)
  } finally {
    envFail.restore()
  }

  const envOk = createBugTestEnv({ idbAvailable: true, lsAvailable: true, withWebLocks: true })
  try {
    const { enqueueOfflineRideWithStatus, hydrateOfflineQueueFromIdb } = await import('../src/utils/offlineQueue.js')
    const resPromise = enqueueOfflineRideWithStatus({ id: 'b4_ok', userId: 'u_b4_ok', distance: 3.5, time: 10 }, 'u_b4_ok')
    assert.equal(resPromise && typeof resPromise.then === 'function', true, 'enqueueOfflineRideWithStatus MUST be async / awaitable')
    const res = await resPromise
    assert.equal(res.ok, true)
    assert.equal(res.verified, true)
    assert.equal(res.persistent, true)
    const list = await hydrateOfflineQueueFromIdb('u_b4_ok')
    assert.deepEqual(list.map((r) => r.id), ['b4_ok'])
  } finally {
    envOk.restore()
  }
})

test('VeloQuest 2.5.1 BUG-05: apiGetRoutes retrieves full history across 0, 1, 499, 500, 501, 1000, 5000, 5001 and 10000 rides without truncation', async () => {
  const { apiGetRoutes } = await import('../src/api.js')
  let dataset = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/api/routes') {
      const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get('limit')) || 200))
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
      const slice = dataset.slice(offset, offset + limit)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, routes: slice, total: dataset.length, hasMore: offset + slice.length < dataset.length }))
      return
    }
    res.writeHead(404)
    res.end('Not found')
  })

  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const prevFetch = globalThis.fetch
  globalThis.fetch = (url, opts) => prevFetch(String(url).startsWith('/api') ? `${baseUrl}${url}` : url, opts)

  try {
    for (const totalCount of [0, 1, 499, 500, 501, 1000, 5000, 5001, 10000]) {
      dataset = Array.from({ length: totalCount }, (_, idx) => ({
        id: `h10k_${idx}`,
        distance: 2.0,
        time: 8,
        createdAt: new Date(1700000000000 - idx * 1000).toISOString()
      }))
      const fetched = await apiGetRoutes()
      assert.equal(fetched.length, totalCount, `Expected full ${totalCount} routes`)
      assert.equal(new Set(fetched.map((r) => r.id)).size, totalCount)
      if (totalCount > 1) {
        assert.equal(fetched[0].id, 'h10k_0')
        assert.equal(fetched[totalCount - 1].id, `h10k_${totalCount - 1}`)
      }
    }
  } finally {
    globalThis.fetch = prevFetch
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

function independentDeepPayloadEqual(a, b) {
  if (!a || !b) return false
  if (Number(a.distance) !== Number(b.distance)) return false
  if (Math.round(Number(a.time)) !== Math.round(Number(b.time))) return false
  const ca = a.coordinates || []
  const cb = b.coordinates || []
  if (ca.length !== cb.length) return false
  for (let i = 0; i < ca.length; i++) {
    if (Math.abs(ca[i][0] - cb[i][0]) > 1e-6 || Math.abs(ca[i][1] - cb[i][1]) > 1e-6) return false
  }
  return true
}

test('VeloQuest 2.5.1 Section 10/11: 1,000 random sequences against independent reference model (with conflicting IDs & lock faults)', async () => {
  const env = createBugTestEnv({ idbAvailable: true, lsAvailable: true, withWebLocks: true })
  const { flushOfflineRideQueue, removeOfflineRideFromQueueAsync, hydrateQuarantinedFromIdb } =
    await import('../src/utils/offlineQueue.js')
  const { clearAllRidesForOwner } = await import('../src/utils/rides/rideSync.js')
  try {
    for (let seq = 0; seq < 1000; seq++) {
      let seed = (70000 + seq) >>> 0
      const rng = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0
        return seed / 0x100000000
      }
      const uid = `ind_${seq % 3}`
      env.state.idbAvailable = true
      await clearAllRidesForOwner(uid)

      // Independent reference model: id -> { status: 'pending'|'quarantined'|'synced'|'deleted', payload, durable }
      const ref = new Map()
      const steps = 8 + Math.floor(rng() * 8)

      for (let s = 0; s < steps; s++) {
        env.state.idbAvailable = rng() > 0.2
        const op = rng()

        if (op < 0.35) {
          const id = `r_${seq}_${s}`
          const payload = {
            id,
            userId: uid,
            distance: 1 + (s % 5),
            time: 5 + s,
            coordinates: [[42.87, 74.6], [42.87 + s * 0.001, 74.61]]
          }
          const res = await enqueueOfflineRideAsync(payload, uid)
          if (env.state.idbAvailable) {
            assert.equal(res.ok, true)
            assert.equal(res.persistent, true)
            ref.set(id, { status: 'pending', payload, durable: true })
          } else {
            assert.equal(res.ok, false)
            assert.equal(res.persistent, false)
            ref.set(id, { status: 'pending', payload, durable: false })
          }
        } else if (op < 0.52 && ref.size > 0) {
          // Conflict OR idempotent retry on an existing ID!
          const keys = Array.from(ref.keys())
          const targetId = keys[Math.floor(rng() * keys.length)]
          const existing = ref.get(targetId)
          if (existing.status === 'pending') {
            const mutate = rng() > 0.45
            const incoming = mutate
              ? {
                  ...existing.payload,
                  distance: existing.payload.distance + 4,
                  coordinates: [[42.87, 74.6], [42.81, 74.55]]
                }
              : { ...existing.payload }
            const res = await enqueueOfflineRideAsync(incoming, uid)
            if (mutate) {
              assert.equal(res.ok, false, 'Conflicting ID with different payload MUST fail!')
              if (env.state.idbAvailable) {
                assert.equal(res.conflict, true, `seq=${seq} s=${s} id=${targetId} res=${JSON.stringify(res)}`)
              }
              assert.equal(independentDeepPayloadEqual(existing.payload, incoming), false)
            } else if (env.state.idbAvailable && existing.durable) {
              assert.equal(res.ok, true, `seq=${seq} s=${s} id=${targetId} res=${JSON.stringify(res)}`)
              assert.equal(res.deduplicated, true, `seq=${seq} s=${s} id=${targetId} res=${JSON.stringify(res)}`)
            }
          }
        } else if (op < 0.8) {
          await flushOfflineRideQueue(async (ride) => {
            const r = rng()
            if (r < 0.2) {
              const cur = ref.get(ride.id)
              if (cur) ref.set(ride.id, { ...cur, status: 'quarantined' })
              throw Object.assign(new Error('422'), { status: 422 })
            }
            if (r < 0.35) throw Object.assign(new Error('500'), { status: 500 })
            const cur = ref.get(ride.id)
            if (cur) ref.set(ride.id, { ...cur, status: 'synced', durable: true })
            return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
          }, uid)
          for (const q of await hydrateQuarantinedFromIdb(uid)) {
            const cur = ref.get(q.id)
            if (cur) ref.set(q.id, { ...cur, status: 'quarantined', durable: true })
          }
        } else {
          const list = await hydrateOfflineQueueFromIdb(uid)
          if (list.length > 0) {
            const v = list[Math.floor(rng() * list.length)]
            await removeOfflineRideFromQueueAsync(v.id, uid)
            const cur = ref.get(v.id)
            if (cur) ref.set(v.id, { ...cur, status: 'deleted', durable: true })
          }
        }
      }

      env.state.idbAvailable = true
      const pendMap = new Map((await hydrateOfflineQueueFromIdb(uid)).map((r) => [r.id, r]))
      const quarMap = new Map((await hydrateQuarantinedFromIdb(uid)).map((r) => [r.id, r]))
      for (const [id, entry] of ref.entries()) {
        if (entry.status === 'pending') {
          const actual = pendMap.get(id)
          assert.ok(actual, `[seq=${seq}] Pending ride ${id} missing`)
          assert.equal(independentDeepPayloadEqual(actual, entry.payload), true, `[seq=${seq}] Payload corrupted for ${id}`)
        } else if (entry.status === 'quarantined') {
          assert.equal(quarMap.has(id), true, `[seq=${seq}] Quarantined ride ${id} missing`)
          assert.equal(pendMap.has(id), false)
        } else if (entry.status === 'deleted' || entry.status === 'synced') {
          assert.equal(pendMap.has(id), false, `[seq=${seq}] ${entry.status} ride ${id} resurrected!`)
        }
      }
    }
  } finally {
    env.restore()
  }
})
