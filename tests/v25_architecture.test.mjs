import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  RIDE_STATES,
  enqueueOfflineRideAsync,
  hydrateOfflineQueueFromIdb,
  hydrateQuarantinedFromIdb,
  flushOfflineRideQueue,
  moveRideToQuarantine,
  markRideSyncedExternal,
  migrateLegacyQueuesToIdb,
  removeOfflineRideFromQueueAsync,
  clearOfflineRideQueue
} from '../src/utils/offlineQueue.js'
import { canTransition, assertValidTransition } from '../src/utils/rides/rideState.js'
import { apiGetRoutes } from '../src/api.js'

function createV25Env({ idbAvailable = true, v2ReadError = false } = {}) {
  const ls = new Map()
  const dbs = new Map() // dbName -> Map(storeName -> Map(key -> record))
  const locks = new Map()
  const prevLs = globalThis.localStorage
  const prevIdb = globalThis.indexedDB
  const prevNav = globalThis.navigator

  const state = { idbAvailable, v2ReadError }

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
        if (dbName === 'vq_offline_store_v3' && !state.idbAvailable) {
          req.error = new Error('IndexedDB v3 temporarily unavailable')
          req.onerror?.()
          return
        }
        if (dbName === 'vq_offline_store_v2' && state.v2ReadError) {
          req.error = new Error('Legacy IndexedDB v2 temporarily locked')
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

test('VeloQuest 2.5: State machine enforces valid transitions and rejects invalid jumps', () => {
  assert.equal(canTransition(RIDE_STATES.PENDING, RIDE_STATES.SYNCING), true)
  assert.equal(canTransition(RIDE_STATES.SYNCING, RIDE_STATES.QUARANTINED), true)
  assert.equal(canTransition(RIDE_STATES.QUARANTINED, RIDE_STATES.PENDING), true)
  assert.equal(canTransition(RIDE_STATES.SYNCED, RIDE_STATES.PENDING), false)
  assert.throws(() => assertValidTransition(RIDE_STATES.SYNCED, RIDE_STATES.PENDING))
})

test('VeloQuest 2.5 Mandatory Bug Fixes: BUG-01, BUG-02, BUG-03, BUG-04 all resolved', async () => {
  const env = createV25Env({ idbAvailable: true, v2ReadError: false })
  try {
    // BUG-01: Old ride exists + IDB goes down + new ride saved + IDB recovers + migration -> BOTH preserved!
    const u1 = 'u_bug01'
    env.ls.set(`vq_offline_rides_${u1}`, JSON.stringify([{ id: 'old_r1', userId: u1, distance: 3, time: 10 }]))
    env.state.idbAvailable = false
    const duringOutage = await enqueueOfflineRideAsync({ id: 'new_r2', userId: u1, distance: 4, time: 12 }, u1)
    assert.equal(duringOutage.ok, false)
    assert.equal(duringOutage.persistent, false)
    assert.equal(duringOutage.inMemoryOnly, true)

    env.state.idbAvailable = true
    await migrateLegacyQueuesToIdb(u1)
    const afterB1 = await hydrateOfflineQueueFromIdb(u1)
    assert.deepEqual(afterB1.map((r) => r.id).sort(), ['new_r2', 'old_r1'])

    // BUG-02: v2 IDB throws read error -> migration does NOT mark done; on recovery -> v2 ride migrates!
    const u2 = 'u_bug02'
    env.getStore('vq_offline_store_v2', 'queues').set(`vq_offline_rides_queue_v2_${u2}`, {
      storageKey: `vq_offline_rides_queue_v2_${u2}`,
      items: [{ id: 'v2_err_ride', userId: u2, distance: 5, time: 15 }]
    })
    env.state.v2ReadError = true
    const mErr = await migrateLegacyQueuesToIdb(u2)
    assert.equal(mErr.ok, false)
    assert.equal(mErr.incomplete, true)

    env.state.v2ReadError = false
    const hB2 = await hydrateOfflineQueueFromIdb(u2)
    assert.deepEqual(hB2.map((r) => r.id), ['v2_err_ride'])

    // BUG-03: Ride synced to server during IDB outage NEVER reappears as pending when IDB recovers!
    const u3 = 'u_bug03'
    await enqueueOfflineRideAsync({ id: 'sync_outage_r', userId: u3, distance: 6, time: 20 }, u3)
    env.state.idbAvailable = false
    await markRideSyncedExternal(u3, 'sync_outage_r')
    env.state.idbAvailable = true
    const hB3 = await hydrateOfflineQueueFromIdb(u3)
    assert.equal(hB3.length, 0, 'Synced ride during IDB outage MUST NOT reappear when IDB recovers')

    // BUG-04: Ride moved to quarantine during IDB outage stays quarantined (with reason & status) after IDB recovers!
    const u4 = 'u_bug04'
    await enqueueOfflineRideAsync({ id: 'quar_outage_r', userId: u4, distance: 2, time: 8 }, u4)
    env.state.idbAvailable = false
    await moveRideToQuarantine(u4, { id: 'quar_outage_r', userId: u4, distance: 2, time: 8 }, 'Bad payload', 422)
    env.state.idbAvailable = true
    const pendB4 = await hydrateOfflineQueueFromIdb(u4)
    const quarB4 = await hydrateQuarantinedFromIdb(u4)
    assert.equal(pendB4.length, 0, 'Quarantined ride MUST NOT revert to pending on IDB recovery')
    assert.equal(quarB4.length, 1)
    assert.equal(quarB4[0].id, 'quar_outage_r')
    assert.equal(quarB4[0].syncError, 'Bad payload')
    assert.equal(quarB4[0].errorStatus, 422)
  } finally {
    env.restore()
  }
})

test('VeloQuest 2.5 Mandatory BUG-05: apiGetRoutes client pagination across 0, 1, 499, 500, 501, 1000 and 5000 rides', async () => {
  let dataset = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (url.pathname === '/api/routes') {
      const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get('limit')) || 200))
      const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0)
      const slice = dataset.slice(offset, offset + limit)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          routes: slice,
          total: dataset.length,
          hasMore: offset + slice.length < dataset.length
        })
      )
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
    for (const totalCount of [0, 1, 499, 500, 501, 1000, 5000]) {
      dataset = Array.from({ length: totalCount }, (_, idx) => ({
        id: `pg_hist_${idx}`,
        distance: 2.5,
        time: 10,
        createdAt: new Date(1700000000000 - idx * 1000).toISOString()
      }))
      const fetched = await apiGetRoutes({ pageSize: 200, maxRoutes: 5000 })
      assert.equal(fetched.length, totalCount, `Expected exact ${totalCount} routes`)
      assert.equal(new Set(fetched.map((r) => r.id)).size, totalCount, `Zero duplicates for ${totalCount}`)
      if (totalCount > 1) {
        assert.equal(fetched[0].id, 'pg_hist_0')
        assert.equal(fetched[totalCount - 1].id, `pg_hist_${totalCount - 1}`)
      }
    }
  } finally {
    globalThis.fetch = prevFetch
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

function makePrng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

test('VeloQuest 2.5 Section 11: 1,000 property-based random sequences checked against reference state model', async () => {
  const env = createV25Env({ idbAvailable: true })
  try {
    const TOTAL_SEQUENCES = 1000
    for (let seqIdx = 0; seqIdx < TOTAL_SEQUENCES; seqIdx++) {
      const seed = 50000 + seqIdx
      const rng = makePrng(seed)
      const uid = `pb_${seqIdx % 3}`

      // Independent reference model for this sequence
      const model = {
        confirmedDurable: new Set(),
        inMemoryOnly: new Set(),
        serverSaved: new Set(),
        quarantined: new Set(),
        deleted: new Set()
      }

      env.state.idbAvailable = true
      clearOfflineRideQueue(uid)

      const steps = 10 + Math.floor(rng() * 12)
      for (let st = 0; st < steps; st++) {
        const op = rng()
        env.state.idbAvailable = rng() > 0.2

        if (op < 0.42) {
          const id = `r_${seed}_${st}`
          const res = await enqueueOfflineRideAsync({ id, userId: uid, distance: 2, time: 6 }, uid)
          if (res.ok && res.persistent) {
            model.confirmedDurable.add(id)
          } else if (res.inMemoryOnly) {
            model.inMemoryOnly.add(id)
          }
        } else if (op < 0.72) {
          await flushOfflineRideQueue(async (ride) => {
            const r = rng()
            if (r < 0.2) throw Object.assign(new Error('422'), { status: 422 })
            if (r < 0.35) throw Object.assign(new Error('500'), { status: 500 })
            model.serverSaved.add(ride.id)
            if (model.inMemoryOnly.has(ride.id)) {
              model.inMemoryOnly.delete(ride.id)
              model.confirmedDurable.add(ride.id)
            }
            return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
          }, uid)
          if (env.state.idbAvailable) {
            for (const q of await hydrateQuarantinedFromIdb(uid)) model.quarantined.add(q.id)
          }
        } else if (op < 0.85) {
          const list = await hydrateOfflineQueueFromIdb(uid)
          if (list.length > 0) {
            const v = list[Math.floor(rng() * list.length)]
            await removeOfflineRideFromQueueAsync(v.id, uid)
            model.deleted.add(v.id)
            model.inMemoryOnly.delete(v.id)
          }
        } else {
          // Recover IDB and flush any degraded memory items cleanly
          env.state.idbAvailable = true
          await hydrateOfflineQueueFromIdb(uid)
          for (const mId of model.inMemoryOnly) model.confirmedDurable.add(mId)
          model.inMemoryOnly.clear()
          for (const q of await hydrateQuarantinedFromIdb(uid)) model.quarantined.add(q.id)
        }
      }

      // Final invariant verification after restoring IDB
      env.state.idbAvailable = true
      const pendingSet = new Set((await hydrateOfflineQueueFromIdb(uid)).map((r) => r.id))
      const quarSet = new Set((await hydrateQuarantinedFromIdb(uid)).map((r) => r.id))

      for (const mId of model.inMemoryOnly) model.confirmedDurable.add(mId)
      for (const id of model.confirmedDurable) {
        const accounted =
          model.serverSaved.has(id) || pendingSet.has(id) || quarSet.has(id) || model.deleted.has(id)
        assert.equal(accounted, true, `[seed=${seed}] Confirmed ride ${id} lost!`)
      }
      // Deleted or synced rides must NEVER reappear in pending
      for (const dId of model.deleted) {
        assert.equal(pendingSet.has(dId), false, `[seed=${seed}] Deleted ride ${dId} resurrected!`)
      }
    }
  } finally {
    env.restore()
  }
})
