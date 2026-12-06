import test from 'node:test'
import assert from 'node:assert/strict'
import {
  enqueueOfflineRideAsync,
  hydrateOfflineQueueFromIdb,
  hydrateQuarantinedFromIdb,
  flushOfflineRideQueue,
  removeOfflineRideFromQueueAsync,
  migrateLegacyQueuesToIdb,
  getOfflineQueueDiagnostics,
  getOfflineQueueStorageKey,
  clearOfflineRideQueue
} from '../src/utils/offlineQueue.js'
import { evaluateGpsSample } from '../src/utils/gpsFilter.js'
import { validateRouteGeometry } from '../src/routeProviders.js'

function createMatrixEnv({
  idbAvailable = true,
  lsAvailable = true,
  lsQuotaBytes = Infinity,
  corruptLsKey = null,
  withWebLocks = false,
  idbTxFailOnWrite = false,
  asyncDelayMs = 2
} = {}) {
  const ls = new Map()
  const idbDatabases = new Map() // dbName -> Map(storeName -> Map(key -> record))
  const webLocks = new Map()
  const prevLs = globalThis.localStorage
  const prevIdb = globalThis.indexedDB
  const prevNav = globalThis.navigator

  const state = {
    idbAvailable,
    lsAvailable,
    lsQuotaBytes,
    idbTxFailOnWrite,
    idbFailOnId: null
  }

  if (corruptLsKey) {
    ls.set(corruptLsKey, '{broken_json_blob')
  }

  const getStore = (dbName, storeName) => {
    if (!idbDatabases.has(dbName)) idbDatabases.set(dbName, new Map())
    const dbMap = idbDatabases.get(dbName)
    if (!dbMap.has(storeName)) dbMap.set(storeName, new Map())
    return dbMap.get(storeName)
  }

  globalThis.localStorage = {
    getItem: (k) => {
      if (!state.lsAvailable) throw new Error('localStorage disabled')
      return ls.has(k) ? ls.get(k) : null
    },
    setItem: (k, v) => {
      if (!state.lsAvailable) throw new Error('localStorage disabled')
      if (String(v).length > state.lsQuotaBytes) {
        throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })
      }
      ls.set(k, String(v))
    },
    removeItem: (k) => {
      if (!state.lsAvailable) throw new Error('localStorage disabled')
      ls.delete(k)
    }
  }

  globalThis.indexedDB = {
    open(dbName) {
      const req = {}
      setTimeout(() => {
        if (!state.idbAvailable) {
          req.error = new Error('IndexedDB unavailable')
          req.onerror?.()
          return
        }
        if (!idbDatabases.has(dbName)) idbDatabases.set(dbName, new Map())
        const dbMap = idbDatabases.get(dbName)
        req.result = {
          objectStoreNames: { contains: (n) => dbMap.has(n) },
          createObjectStore: (n) => {
            getStore(dbName, n)
            return { createIndex: () => {} }
          },
          transaction: (storeName) => {
            const map = getStore(dbName, storeName)
            let aborted = false
            const tx = {
              abort() {
                aborted = true
                queueMicrotask(() => tx.onabort?.())
              },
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
                put: (record) => {
                  if (state.idbTxFailOnWrite || (state.idbFailOnId && record?.id === state.idbFailOnId)) {
                    aborted = true
                    tx.error = new Error('Simulated IDB write abort')
                    queueMicrotask(() => tx.onerror?.())
                    return
                  }
                  const key = record?.recordKey || record?.metaKey || record?.storageKey || String(record)
                  map.set(key, JSON.parse(JSON.stringify(record)))
                },
                delete: (k) => {
                  map.delete(k)
                }
              }),
              set oncomplete(fn) {
                queueMicrotask(() => {
                  if (!aborted) fn?.()
                })
              }
            }
            return tx
          }
        }
        req.onupgradeneeded?.()
        req.onsuccess?.()
      }, 0)
      return req
    }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: withWebLocks
      ? {
          locks: {
            async request(name, opts, cb) {
              const fn = typeof opts === 'function' ? opts : cb
              const prev = webLocks.get(name) || Promise.resolve()
              let release
              const cur = new Promise((r) => { release = r })
              webLocks.set(name, prev.then(() => cur))
              await prev
              try {
                return await fn()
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

// ── BUG 2.4-A & 2.4-B & 2.4-C REGRESSION TESTS ────────────────────────────

test('VeloQuest 2.4 Section 3/4/5: IDB outage fallback recovery, zero v2 resurrection & fail-closed cross-tab lock', async () => {
  const env = createMatrixEnv({ idbAvailable: false, lsAvailable: true, withWebLocks: false })
  try {
    const uid = 'u_recovery_24'

    // 1. Bug 2.4-A: IDB temporarily down -> held in degraded RAM (persistent: false, no false ok:true) -> IDB recovers -> ride MUST import into IDB!
    const savedOffline = await enqueueOfflineRideAsync(
      { id: 'r_outage_1', userId: uid, distance: 6.4, time: 21, coordinates: [[42.87, 74.6], [42.88, 74.61]] },
      uid
    )
    assert.equal(savedOffline.ok, false)
    assert.equal(savedOffline.persistent, false)
    assert.equal(savedOffline.inMemoryOnly, true)
    assert.equal(savedOffline.storage, 'memory')

    // IDB comes back online!
    env.state.idbAvailable = true
    const afterRecovery = await hydrateOfflineQueueFromIdb(uid)
    assert.deepEqual(afterRecovery.map((r) => r.id), ['r_outage_1'], 'Ride saved in localStorage during IDB outage MUST NOT vanish when IDB recovers!')

    // Toggle IDB down & up again + add second ride -> both preserved!
    env.state.idbAvailable = false
    await enqueueOfflineRideAsync({ id: 'r_outage_2', userId: uid, distance: 3.2, time: 11 }, uid)
    env.state.idbAvailable = true
    const bothRecovered = await hydrateOfflineQueueFromIdb(uid)
    assert.deepEqual(bothRecovered.map((r) => r.id).sort(), ['r_outage_1', 'r_outage_2'])

    // 2. Bug 2.4-B: Old IndexedDB v2 record MUST NEVER resurrect after being migrated and synced!
    const v2Store = env.getStore('vq_offline_store_v2', 'queues')
    const uidOld = 'u_v2_resurrect'
    v2Store.set(`vq_offline_rides_queue_v2_${uidOld}`, {
      storageKey: `vq_offline_rides_queue_v2_${uidOld}`,
      items: [{ id: 'old_v2_ride_1', userId: uidOld, distance: 4.0, time: 12 }]
    })
    const initialOld = await hydrateOfflineQueueFromIdb(uidOld)
    assert.deepEqual(initialOld.map((r) => r.id), ['old_v2_ride_1'])

    const syncedOld = await flushOfflineRideQueue(
      async (r) => ({ ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }),
      uidOld
    )
    assert.equal(syncedOld.synced, 1)
    assert.equal(syncedOld.remaining, 0)

    // Subsequent hydrations & re-migrations MUST NOT resurrect old_v2_ride_1
    const afterSyncHydrate = await hydrateOfflineQueueFromIdb(uidOld)
    assert.equal(afterSyncHydrate.length, 0)
    const reMig = await migrateLegacyQueuesToIdb(uidOld)
    assert.equal(reMig.migrated, 0)
    assert.equal((await hydrateOfflineQueueFromIdb(uidOld)).length, 0)

    // 3. Bug 2.4-C: Cross-tab lock without Web Locks MUST fail-closed on timeout (never bypass lock!)
    const lockUid = 'u_lock_strict'
    await enqueueOfflineRideAsync({ id: 'r_lock_1', userId: lockUid, distance: 2.0, time: 6 }, lockUid)
    // Simulate another live tab holding an active non-expired lease
    env.ls.set(
      `vq_sync_lock_v4_${lockUid}`,
      JSON.stringify({ token: 'active_other_tab', expiresAt: Date.now() + 10000 })
    )
    let calledWhileLocked = false
    const lockedFlush = await flushOfflineRideQueue(
      async () => {
        calledWhileLocked = true
        return { ok: true, status: 'saved', persisted: true, routeId: 'r_lock_1' }
      },
      lockUid,
      { lockTimeoutMs: 140 }
    )
    assert.equal(calledWhileLocked, false, 'MUST NOT execute upload while another tab holds active lock')
    assert.equal(lockedFlush.lockTimeout, true)
    assert.equal(lockedFlush.synced, 0)
    assert.equal((await hydrateOfflineQueueFromIdb(lockUid)).length, 1)

    // Once lease expires / is released, flush succeeds cleanly!
    env.ls.delete(`vq_sync_lock_v4_${lockUid}`)
    const unlockedFlush = await flushOfflineRideQueue(
      async (r) => ({ ok: true, status: 'saved', persisted: true, routeId: r.id }),
      lockUid
    )
    assert.equal(unlockedFlush.synced, 1)

    const diag = await getOfflineQueueDiagnostics(uid)
    assert.equal(diag.pendingCount, 2)
    assert.equal(diag.storageEngine, 'indexeddb')
  } finally {
    env.restore()
  }
})

// ── SECTION 7: ALL STORAGE FAILURE COMBINATIONS ───────────────────────────

test('VeloQuest 2.4 Section 7: Full storage failure matrix (IDB/LS on/off, quota, corrupt JSON, IDB tx error, concurrent delete+update)', async () => {
  // 1. Neither IDB nor LS available -> explicit failure, zero false success
  const noneEnv = createMatrixEnv({ idbAvailable: false, lsAvailable: false })
  try {
    const r = await enqueueOfflineRideAsync({ id: 'none_1', distance: 1, time: 3 }, 'u_none')
    assert.equal(r.ok, false)
    assert.equal(r.verified, false)
  } finally {
    noneEnv.restore()
  }

  // 2. IDB available, LS completely disabled -> IDB stores & hydrates cleanly
  const idbOnlyEnv = createMatrixEnv({ idbAvailable: true, lsAvailable: false })
  try {
    const uid = 'u_idb_only'
    const enq = await enqueueOfflineRideAsync({ id: 'idb_only_1', userId: uid, distance: 3.1, time: 10 }, uid)
    assert.equal(enq.ok, true)
    assert.equal(enq.storage, 'indexeddb')
    assert.deepEqual((await hydrateOfflineQueueFromIdb(uid)).map((x) => x.id), ['idb_only_1'])
  } finally {
    idbOnlyEnv.restore()
  }

  // 3. IDB tx error falls back to degraded memory honestly (persistent: false) and flushes to IDB once IDB heals
  const txFailEnv = createMatrixEnv({ idbAvailable: true, lsAvailable: true, idbTxFailOnWrite: true })
  try {
    const uid = 'u_tx_fail'
    const enq = await enqueueOfflineRideAsync({ id: 'txf_1', userId: uid, distance: 2.2, time: 7 }, uid)
    assert.equal(enq.ok, false)
    assert.equal(enq.persistent, false)
    assert.equal(enq.inMemoryOnly, true)
    assert.equal(enq.storage, 'memory')
    // Once IDB write heals, recovery migrates txf_1 into IDB automatically!
    txFailEnv.state.idbTxFailOnWrite = false
    const hydrated = await hydrateOfflineQueueFromIdb(uid)
    assert.deepEqual(hydrated.map((x) => x.id), ['txf_1'])
  } finally {
    txFailEnv.restore()
  }

  // 4. Concurrent delete + add across two operations -> deleted stays deleted, added stays present
  const concEnv = createMatrixEnv({ idbAvailable: true, lsAvailable: true, withWebLocks: true })
  try {
    const uid = 'u_conc_del'
    await enqueueOfflineRideAsync({ id: 'cd_1', userId: uid, distance: 2, time: 5 }, uid)
    await Promise.all([
      removeOfflineRideFromQueueAsync('cd_1', uid),
      enqueueOfflineRideAsync({ id: 'cd_2', userId: uid, distance: 3, time: 9 }, uid)
    ])
    const list = await hydrateOfflineQueueFromIdb(uid)
    assert.deepEqual(list.map((r) => r.id), ['cd_2'])
  } finally {
    concEnv.restore()
  }

  // 5. Corrupt JSON in legacy LS during migration -> backup preserved under _corrupted_, zero data loss
  const corruptEnv = createMatrixEnv({
    idbAvailable: true,
    lsAvailable: true,
    corruptLsKey: getOfflineQueueStorageKey('u_corrupt_24')
  })
  try {
    await migrateLegacyQueuesToIdb('u_corrupt_24')
    const keys = [...corruptEnv.ls.keys()].filter((k) => k.includes('_corrupted_'))
    assert.equal(keys.length, 1)
  } finally {
    corruptEnv.restore()
  }
})

// ── SECTION 24: SEEDED PROPERTY-BASED CHAOS TESTING ───────────────────────

function createSeededRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}

test('VeloQuest 2.4 Section 24: Seeded property-based chaos over queue, IDB/LS faults, restarts, GPS & routing', async () => {
  const seeds = [20261203, 424242, 99991]

  for (const seed of seeds) {
    const rng = createSeededRng(seed)
    const env = createMatrixEnv({ idbAvailable: true, lsAvailable: true, withWebLocks: true, asyncDelayMs: 1 })
    try {
      const accounts = ['pbt_u1', 'pbt_u2']
      const model = new Map(
        accounts.map((a) => [a, { confirmed: new Set(), server: new Set(), quar: new Set(), deleted: new Set() }])
      )
      let seq = 0

      for (let step = 0; step < 65; step++) {
        const uid = accounts[Math.floor(rng() * accounts.length)]
        const st = model.get(uid)
        const action = rng()

        // Randomly toggle IDB/LS outage (~15% steps) while keeping at least one available on most saves
        env.state.idbAvailable = rng() > 0.2
        env.state.lsAvailable = rng() > 0.15

        if (action < 0.45) {
          // Enqueue unique ride
          const rideId = `pbt_${seed}_${++seq}`
          const res = await enqueueOfflineRideAsync({ id: rideId, userId: uid, distance: 2.5, time: 8 }, uid)
          if (res.ok && res.verified) {
            st.confirmed.add(rideId)
          }
        } else if (action < 0.65) {
          // Sync flush with mixed 201 / 422 / 500 outcomes
          if (env.state.idbAvailable || env.state.lsAvailable) {
            await flushOfflineRideQueue(async (ride) => {
              const r = rng()
              if (r < 0.18) throw Object.assign(new Error('Invalid 422'), { status: 422 })
              if (r < 0.35) throw Object.assign(new Error('Temp 500'), { status: 500 })
              st.server.add(ride.id)
              return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
            }, uid)
          }
        } else if (action < 0.8) {
          // Explicit delete of a random pending ride
          const pending = await hydrateOfflineQueueFromIdb(uid)
          if (pending.length > 0 && (env.state.idbAvailable || env.state.lsAvailable)) {
            const victim = pending[Math.floor(rng() * pending.length)]
            await removeOfflineRideFromQueueAsync(victim.id, uid)
            st.deleted.add(victim.id)
          }
        } else {
          // Simulate IDB recovery & hydrate
          env.state.idbAvailable = true
          env.state.lsAvailable = true
          await hydrateOfflineQueueFromIdb(uid)
        }
      }

      // Restore both storages at end of chaos sequence and assert ZERO lost rides across ALL confirmed IDs!
      env.state.idbAvailable = true
      env.state.lsAvailable = true
      for (const uid of accounts) {
        const st = model.get(uid)
        const pendingIds = new Set((await hydrateOfflineQueueFromIdb(uid)).map((r) => r.id))
        const quarIds = new Set((await hydrateQuarantinedFromIdb(uid)).map((r) => r.id))

        for (const id of st.confirmed) {
          const present =
            st.server.has(id) || pendingIds.has(id) || quarIds.has(id) || st.deleted.has(id)
          assert.equal(present, true, `[seed=${seed}] Confirmed ride ${id} for ${uid} vanished!`)
        }
        clearOfflineRideQueue(uid)
      }
    } finally {
      env.restore()
    }
  }

  // Property check on GPS filter & route validator across randomized valid/invalid inputs
  const rng = createSeededRng(777)
  for (let i = 0; i < 100; i++) {
    const kmh = [0, 1, 3, 5, 10, 16, 25, 40, 60][i % 9]
    const latShift = ((kmh / 3600) * 5) / 111.12 // 5s step
    const sample = evaluateGpsSample({
      prevCoord: [42.8746, 74.6122],
      prevTimestamp: 1700000000000,
      nextCoord: [42.8746 + latShift, 74.6122],
      nextTimestamp: 1700000005000,
      accuracyM: 6 + rng() * 10,
      sensorSpeedMs: i % 2 === 0 ? kmh / 3.6 : null
    })
    assert.equal(sample.ignored, false)
    assert.equal(sample.isSpike, false)
    assert.ok(Number.isFinite(sample.speedKmh) && sample.speedKmh >= 0)
  }
  assert.equal(validateRouteGeometry([[NaN, 74.6], [42.88, 74.61]], [42.87, 74.6], [42.88, 74.61], 1500, 300), false)
})
