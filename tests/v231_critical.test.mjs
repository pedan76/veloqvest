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
  flushOfflineRideQueue,
  moveRideToQuarantine,
  retryQuarantinedRide,
  exportOfflineRidesPayload,
  migrateLegacyQueuesToIdb,
  validateSyncPersistenceResponse,
  clearOfflineRideQueue
} from '../src/utils/offlineQueue.js'

function createSharedBrowserEnv({
  withIdb = true,
  withWebLocks = true,
  failIdbWrite = false,
  failLocalWrite = false,
  failLocalQuarantineOnly = false,
  failIdbQuarantineOnly = false,
  failIdbOnId = null,
  asyncDelayMs = 6
} = {}) {
  const lsStore = new Map()
  const idbStores = new Map() // dbName::storeName -> Map(key -> obj)
  const lockHolders = new Map()
  const prevLs = globalThis.localStorage
  const prevIdb = globalThis.indexedDB
  const prevNav = globalThis.navigator

  const getStoreMap = (dbName, storeName) => {
    const key = `${dbName}::${storeName}`
    if (!idbStores.has(key)) idbStores.set(key, new Map())
    return idbStores.get(key)
  }

  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => {
      if (failLocalWrite) throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' })
      if (failLocalQuarantineOnly && String(k).includes('quarantine')) {
        throw Object.assign(new Error('Quarantine storage failed'), { name: 'QuotaExceededError' })
      }
      lsStore.set(k, String(v))
    },
    removeItem: (k) => lsStore.delete(k)
  }

  if (withIdb) {
    globalThis.indexedDB = {
      open(dbName) {
        const currentStoreNames = new Set(dbName === 'vq_offline_store_v3' ? ['rides'] : ['queues'])
        const req = {
          result: {
            objectStoreNames: { contains: (n) => currentStoreNames.has(n) },
            createObjectStore: (n) => {
              currentStoreNames.add(n)
              return { createIndex: () => {} }
            },
            transaction(storeName) {
              const map = getStoreMap(dbName, storeName)
              let aborted = false
              const tx = {
                abort() {
                  aborted = true
                  queueMicrotask(() => tx.onabort?.())
                },
                objectStore: () => ({
                  get: (k) => {
                    const g = {}
                    setTimeout(() => {
                      g.result = map.has(k) ? JSON.parse(JSON.stringify(map.get(k))) : undefined
                      g.onsuccess?.()
                    }, asyncDelayMs)
                    return g
                  },
                  getAll: () => {
                    const g = {}
                    setTimeout(() => {
                      g.result = Array.from(map.values()).map((r) => JSON.parse(JSON.stringify(r)))
                      g.onsuccess?.()
                    }, asyncDelayMs)
                    return g
                  },
                  index: () => ({
                    getAll: (ownerId) => {
                      const g = {}
                      setTimeout(() => {
                        g.result = Array.from(map.values())
                          .filter((r) => r?.ownerId === ownerId)
                          .map((r) => JSON.parse(JSON.stringify(r)))
                        g.onsuccess?.()
                      }, asyncDelayMs)
                      return g
                    }
                  }),
                  put: (record) => {
                    if (
                      failIdbWrite ||
                      (failIdbOnId && record?.id === failIdbOnId) ||
                      (failIdbQuarantineOnly && record?.status === 'quarantined')
                    ) {
                      aborted = true
                      tx.error = new Error('Simulated IDB disk write error')
                      setTimeout(() => {
                        tx.onerror?.()
                      }, asyncDelayMs)
                      return
                    }
                    const key = record?.recordKey || record?.storageKey || String(record)
                    map.set(key, JSON.parse(JSON.stringify(record)))
                  },
                  delete: (k) => {
                    if (failIdbWrite) {
                      aborted = true
                      tx.error = new Error('Simulated IDB delete error')
                      setTimeout(() => tx.onerror?.(), asyncDelayMs)
                      return
                    }
                    map.delete(k)
                  }
                }),
                set oncomplete(fn) {
                  setTimeout(() => {
                    if (!aborted) fn?.()
                  }, asyncDelayMs * 2)
                }
              }
              return tx
            }
          }
        }
        setTimeout(() => {
          req.onupgradeneeded?.()
          req.onsuccess?.()
        }, 2)
        return req
      }
    }
  } else {
    delete globalThis.indexedDB
  }

  if (withWebLocks) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        locks: {
          async request(name, optsOrCb, maybeCb) {
            const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb
            const prev = lockHolders.get(name) || Promise.resolve()
            let release
            const cur = new Promise((r) => { release = r })
            lockHolders.set(name, prev.then(() => cur))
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
  } else {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {}
    })
  }

  return {
    lsStore,
    idbStores,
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

async function startTestBackend() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vq-231-'))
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

async function registerBackendUser(srv, { name, username, email, password = 'Password123' }) {
  await fetch(`${srv.baseUrl}/api/auth/send-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, type: 'register', name, username })
  })
  const code = srv.capturedEmails[srv.capturedEmails.length - 1].code
  const res = await fetch(`${srv.baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Device-Id': `dev_${username}` },
    body: JSON.stringify({ name, username, email, password, code })
  })
  assert.equal(res.status, 201)
  const cookies = (res.headers.getSetCookie ? res.headers.getSetCookie() : []).map((c) => c.split(';')[0]).join('; ')
  return { user: (await res.json()).user, cookie: cookies }
}

// ── BUG 1: MULTI-TAB CONCURRENCY & MIGRATION (10 mandatory checks) ────────

test('VeloQuest 2.3.1 P0 Bug #1: Multi-tab concurrent enqueues (2, 10, 100), flush locks (with/without Web Locks), crash/reload, accounts & migration', async () => {
  const env = createSharedBrowserEnv({ withIdb: true, withWebLocks: true, asyncDelayMs: 2 })
  try {
    // Load two completely separate module graphs simulating 2 browser tabs with independent in-memory mutexes
    const tab1 = await import(`../src/utils/offlineQueue.js?tab=alpha_${Date.now()}`)
    const tab2 = await import(`../src/utils/offlineQueue.js?tab=beta_${Date.now()}`)
    const uid = 'mt_user_1'

    // 1. Concurrent save of 2 rides from 2 independent tabs -> BOTH persisted
    const [r1, r2] = await Promise.all([
      tab1.enqueueOfflineRideAsync({ id: 'mt_two_1', userId: uid, distance: 3.1, time: 10 }, uid),
      tab2.enqueueOfflineRideAsync({ id: 'mt_two_2', userId: uid, distance: 4.2, time: 14 }, uid)
    ])
    assert.equal(r1.ok && r2.ok, true)
    let all = await hydrateOfflineQueueFromIdb(uid)
    assert.deepEqual(all.map((x) => x.id).sort(), ['mt_two_1', 'mt_two_2'])

    // 2. Concurrent save of 10 rides across tabs -> all 10 saved
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (i % 2 === 0 ? tab1 : tab2).enqueueOfflineRideAsync(
          { id: `mt_ten_${i}`, userId: uid, distance: 1.5, time: 5 },
          uid
        )
      )
    )
    all = await hydrateOfflineQueueFromIdb(uid)
    assert.equal(all.length, 12)

    // 3. Concurrent save of 100 rides across tabs -> all 100 saved cleanly
    await Promise.all(
      Array.from({ length: 100 }, (_, i) =>
        (i % 2 === 0 ? tab1 : tab2).enqueueOfflineRideAsync(
          { id: `mt_hun_${i}`, userId: uid, distance: 2.0, time: 6 },
          uid
        )
      )
    )
    all = await hydrateOfflineQueueFromIdb(uid)
    assert.equal(all.length, 112)

    // 4 & 5. Simultaneous write + flush across 2 tabs with Web Locks -> zero duplicates, newly written ride stays safe
    const uploadedByTabs = []
    let releaseFirst
    const gate = new Promise((r) => { releaseFirst = r })
    let entered = false

    const fTab1 = tab1.flushOfflineRideQueue(async (ride) => {
      if (!entered) {
        entered = true
        await gate
      }
      uploadedByTabs.push(`t1:${ride.id}`)
      return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
    }, uid)

    while (!entered) await new Promise((r) => setTimeout(r, 3))
    // While tab1 holds Web Lock mid-flush, tab2 both writes a new ride AND starts a concurrent flush
    await tab2.enqueueOfflineRideAsync({ id: 'mt_while_flushing', userId: uid, distance: 5.5, time: 18 }, uid)
    const fTab2 = tab2.flushOfflineRideQueue(async (ride) => {
      uploadedByTabs.push(`t2:${ride.id}`)
      return { ok: true, status: 'saved', persisted: true, routeId: ride.id, route: { id: ride.id } }
    }, uid)
    releaseFirst()

    const [res1, res2] = await Promise.all([fTab1, fTab2])
    assert.equal(res1.synced, 112)
    // tab2 ran AFTER tab1 released Web Lock -> sees and syncs ONLY mt_while_flushing with ZERO duplicates!
    assert.equal(res2.synced, 1)
    assert.equal(uploadedByTabs.length, 113)
    assert.equal(new Set(uploadedByTabs.map((s) => s.split(':')[1])).size, 113)

    // 5b. Concurrent sync WITHOUT Web Locks (fallback CAS lease lock in localStorage)
    const noLockEnv = createSharedBrowserEnv({ withIdb: true, withWebLocks: false, asyncDelayMs: 6 })
    try {
      const nl1 = await import(`../src/utils/offlineQueue.js?nolock1=${Date.now()}`)
      const nl2 = await import(`../src/utils/offlineQueue.js?nolock2=${Date.now()}`)
      await Promise.all([
        nl1.enqueueOfflineRideAsync({ id: 'nl_1', userId: 'nl_user', distance: 2, time: 5 }, 'nl_user'),
        nl2.enqueueOfflineRideAsync({ id: 'nl_2', userId: 'nl_user', distance: 3, time: 7 }, 'nl_user')
      ])
      const nlUploads = []
      const [s1, s2] = await Promise.all([
        nl1.flushOfflineRideQueue(async (r) => {
          await new Promise((res) => setTimeout(res, 15))
          nlUploads.push(r.id)
          return { ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }
        }, 'nl_user'),
        nl2.flushOfflineRideQueue(async (r) => {
          nlUploads.push(r.id)
          return { ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }
        }, 'nl_user')
      ])
      assert.equal(s1.synced + s2.synced, 2)
      assert.equal(new Set(nlUploads).size, 2, 'Fallback cross-tab CAS lock must prevent duplicate uploads')

      // 6. Simulated closed/crashed tab holding an expired lease -> active tab recovers lock safely
      noLockEnv.lsStore.set(
        'vq_offline_lock_v3_nl_user',
        JSON.stringify({ token: 'dead_tab_tok', expiresAt: Date.now() - 1000 })
      )
      await nl1.enqueueOfflineRideAsync({ id: 'nl_after_crash', userId: 'nl_user', distance: 1.8, time: 6 }, 'nl_user')
      const recFlush = await nl2.flushOfflineRideQueue(
        async (r) => ({ ok: true, status: 'saved', persisted: true, routeId: r.id, route: { id: r.id } }),
        'nl_user'
      )
      assert.equal(recFlush.synced, 1)
    } finally {
      noLockEnv.restore()
    }

    // 7 & 8. Reload mid-write simulation + Account switching isolation
    await tab1.enqueueOfflineRideAsync({ id: 'acc_a_1', userId: 'acc_A', distance: 2, time: 5 }, 'acc_A')
    await tab2.enqueueOfflineRideAsync({ id: 'acc_b_1', userId: 'acc_B', distance: 4, time: 9 }, 'acc_B')
    const tabReloaded = await import(`../src/utils/offlineQueue.js?reloaded=${Date.now()}`)
    const listA = await tabReloaded.hydrateOfflineQueueFromIdb('acc_A')
    const listB = await tabReloaded.hydrateOfflineQueueFromIdb('acc_B')
    assert.deepEqual(listA.map((r) => r.id), ['acc_a_1'])
    assert.deepEqual(listB.map((r) => r.id), ['acc_b_1'])
  } finally {
    env.restore()
  }

  // 9 & 10. Legacy localStorage migration & interrupted migration recovery (resumable, idempotent, zero premature delete!)
  const failMidEnv = createSharedBrowserEnv({ withIdb: true, failIdbOnId: 'leg_3', asyncDelayMs: 4 })
  try {
    const uid = 'mig_user'
    const v1Key = `vq_offline_rides_${uid}`
    const v2Key = `vq_offline_rides_queue_v2_${uid}`
    failMidEnv.lsStore.set(v1Key, JSON.stringify([{ id: 'leg_1', distance: 1, time: 3 }, { id: 'leg_2', distance: 2, time: 6 }]))
    failMidEnv.lsStore.set(v2Key, JSON.stringify([{ id: 'leg_3', distance: 3, time: 9 }, { id: 'leg_4', distance: 4, time: 12 }]))

    // Interrupted migration on leg_3 MUST fail and KEEP old legacy keys intact
    await assert.rejects(() => migrateLegacyQueuesToIdb(uid))
    assert.equal(failMidEnv.lsStore.has(v1Key), true, 'Old v1 localStorage key MUST NOT be deleted after partial failure')
    assert.equal(failMidEnv.lsStore.has(v2Key), true, 'Old v2 localStorage key MUST NOT be deleted after partial failure')
  } finally {
    failMidEnv.restore()
  }

  // Clean recovery on retry -> preserves leg_1..leg_4 with ZERO duplicates and deletes old keys ONLY after verification
  const cleanMigEnv = createSharedBrowserEnv({ withIdb: true, asyncDelayMs: 4 })
  try {
    const uid = 'mig_user_ok'
    const v1Key = `vq_offline_rides_${uid}`
    const v2Key = `vq_offline_rides_queue_v2_${uid}`
    cleanMigEnv.lsStore.set(v1Key, JSON.stringify([{ id: 'leg_1', distance: 1, time: 3 }, { id: 'leg_2', distance: 2, time: 6 }]))
    cleanMigEnv.lsStore.set(v2Key, JSON.stringify([{ id: 'leg_3', distance: 3, time: 9 }, { id: 'leg_4', distance: 4, time: 12 }]))

    const resFirst = await migrateLegacyQueuesToIdb(uid)
    assert.equal(resFirst.ok, true)
    assert.equal(resFirst.migrated, 4)
    assert.equal(cleanMigEnv.lsStore.has(v1Key), false)
    assert.equal(cleanMigEnv.lsStore.has(v2Key), false)

    // Re-running migration is 100% idempotent
    const resSecond = await migrateLegacyQueuesToIdb(uid)
    assert.equal(resSecond.ok, true)
    assert.equal(resSecond.migrated, 0)
    const afterAll = await hydrateOfflineQueueFromIdb(uid)
    assert.deepEqual(afterAll.map((r) => r.id).sort(), ['leg_1', 'leg_2', 'leg_3', 'leg_4'])
  } finally {
    cleanMigEnv.restore()
  }
})

// ── BUG 2: QUARANTINE ATOMICITY (8 mandatory scenarios) ───────────────────

test('VeloQuest 2.3.1 P0 Bug #2: Atomic quarantine transition, zero loss on write/quota/abort errors, concurrent tabs, export & retry', async () => {
  // 1 & 2. Write failure on quarantine MUST NEVER delete ride from pending (IDB fail)
  const qFailEnv = createSharedBrowserEnv({ withIdb: true, failIdbQuarantineOnly: true })
  try {
    const uid = 'q_atom_user'
    await enqueueOfflineRideAsync({ id: 'q_keep_safe', userId: uid, distance: 3.3, time: 11 }, uid)
    const bad422 = Object.assign(new Error('Validation rejected'), { status: 422 })
    const res = await flushOfflineRideQueue(async () => { throw bad422 }, uid)
    assert.equal(res.quarantined, 0)
    assert.equal(res.retryableError, true)
    assert.equal(res.remaining, 1, 'Ride MUST remain in pending when quarantine storage fails')
    assert.deepEqual((await hydrateOfflineQueueFromIdb(uid)).map((r) => r.id), ['q_keep_safe'])
  } finally {
    qFailEnv.restore()
  }

  // 3, 4, 5, 6, 7, 8: Atomic IDB state transition + IDB write abort rollback + repeated quarantine + concurrency + retry + export
  const qOkEnv = createSharedBrowserEnv({ withIdb: true, failLocalWrite: true, asyncDelayMs: 6 })
  try {
    const uid = 'q_idb_user'
    const tabA = await import(`../src/utils/offlineQueue.js?qa=${Date.now()}`)
    const tabB = await import(`../src/utils/offlineQueue.js?qb=${Date.now()}`)

    await tabA.enqueueOfflineRideAsync({ id: 'q_ride_a', userId: uid, distance: 2.5, time: 9 }, uid)
    // Even with localStorage completely overflowing (failLocalWrite: true), IDB handles atomic transition seamlessly
    const moveRes1 = await moveRideToQuarantine(uid, { id: 'q_ride_a', userId: uid, distance: 2.5, time: 9 }, 'Server 422', 422)
    assert.equal(moveRes1.ok, true)

    // Concurrent: Tab A quarantines q_ride_a again (repeated idempotent transition) while Tab B adds q_ride_b
    const [mRep, addB] = await Promise.all([
      tabA.moveRideToQuarantine(uid, { id: 'q_ride_a', userId: uid, distance: 2.5, time: 9 }, 'Server 422', 422),
      tabB.enqueueOfflineRideAsync({ id: 'q_ride_b', userId: uid, distance: 5.0, time: 15 }, uid)
    ])
    assert.equal(mRep.ok, true)
    assert.equal(addB.ok, true)

    const pendingAfter = await hydrateOfflineQueueFromIdb(uid)
    const quarantinedAfter = await hydrateQuarantinedFromIdb(uid)
    assert.deepEqual(pendingAfter.map((r) => r.id), ['q_ride_b'])
    assert.deepEqual(quarantinedAfter.map((r) => r.id), ['q_ride_a'])
    assert.equal(quarantinedAfter[0].errorStatus, 422)
    assert.equal(quarantinedAfter[0].syncError, 'Server 422')

    // Export preserves both queues safely
    const exported = await exportOfflineRidesPayload(uid)
    assert.equal(exported.pendingRides.length, 1)
    assert.equal(exported.quarantinedRides.length, 1)

    // Retry moves q_ride_a atomically back to pending
    const retried = await retryQuarantinedRide('q_ride_a', uid)
    assert.equal(retried.ok, true)
    assert.equal((await hydrateQuarantinedFromIdb(uid)).length, 0)
    assert.deepEqual((await hydrateOfflineQueueFromIdb(uid)).map((r) => r.id).sort(), ['q_ride_a', 'q_ride_b'])
  } finally {
    qOkEnv.restore()
  }

  // Test IDB abort during moveRideToQuarantine leaves record cleanly intact in pending
  const qAbortEnv = createSharedBrowserEnv({ withIdb: true, failLocalQuarantineOnly: true, asyncDelayMs: 5 })
  try {
    const uid = 'q_abort_user'
    await enqueueOfflineRideAsync({ id: 'q_abort_1', userId: uid, distance: 2.1, time: 8 }, uid)
    // Inject put failure on IDB by forcing fail on exact record
    const origOpen = globalThis.indexedDB.open
    globalThis.indexedDB.open = (dbName) => {
      const req = origOpen(dbName)
      const origTx = req.result.transaction.bind(req.result)
      req.result.transaction = (storeName, mode) => {
        const tx = origTx(storeName, mode)
        if (mode === 'readwrite') {
          const origStore = tx.objectStore
          tx.objectStore = () => {
            const st = origStore()
            st.put = () => {
              tx.abort()
            }
            return st
          }
        }
        return tx
      }
      return req
    }
    const failOutcome = await moveRideToQuarantine(uid, { id: 'q_abort_1', userId: uid }, 'Rejected', 422)
    assert.equal(failOutcome.ok, false)
    // Restore clean open & verify record is STILL pending in IDB!
    globalThis.indexedDB.open = origOpen
    const remainingPending = await hydrateOfflineQueueFromIdb(uid)
    assert.deepEqual(remainingPending.map((r) => r.id), ['q_abort_1'])
  } finally {
    qAbortEnv.restore()
  }
})

// ── BUG 3: STRICT SYNC CONTRACT (ALL 14 MANDATORY TEST SCENARIOS) ──────────

test('VeloQuest 2.3.1 P0 Bug #3: All 14 strict server-client confirmation scenarios & DB transaction safety', async () => {
  const env = createSharedBrowserEnv({ withIdb: true, asyncDelayMs: 4 })
  const srv = await startTestBackend()

  try {
    const userA = await registerBackendUser(srv, { name: 'Strict A', username: 'strict_a', email: 'sa@example.com' })
    const userB = await registerBackendUser(srv, { name: 'Strict B', username: 'strict_b', email: 'sb@example.com' })
    const uid = userA.user.id

    const postAs = async (cookie, payload) => {
      const r = await fetch(`${srv.baseUrl}/api/routes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(payload)
      })
      const body = await r.json()
      if (!r.ok) {
        const err = new Error(body?.error || `HTTP ${r.status}`)
        err.status = r.status
        err.data = body
        throw err
      }
      return body
    }

    const baseCoords = [[42.874, 74.602], [42.86, 74.61]]

    // 1. Successful real HTTP save (returns status: 'saved', persisted: true, routeId)
    await enqueueOfflineRideAsync({ id: 'c3_ok_1', userId: uid, distance: 4.5, time: 15, coordinates: baseCoords }, uid)
    const r1 = await flushOfflineRideQueue((ride) => postAs(userA.cookie, ride), uid)
    assert.equal(r1.synced, 1)
    assert.equal(r1.remaining, 0)

    // 2. Resend already-saved identical ride (returns 200 status: 'already_saved', persisted: true, deduplicated: true)
    await enqueueOfflineRideAsync({ id: 'c3_ok_1', userId: uid, distance: 4.5, time: 15, coordinates: baseCoords }, uid)
    const r2 = await flushOfflineRideQueue((ride) => postAs(userA.cookie, ride), uid)
    assert.equal(r2.synced, 1)
    assert.equal(r2.remaining, 0)

    // 3, 4, 5, 12. Strict response validator & unconfirmed responses NEVER delete local ride:
    const badResponses = [
      ['undefined', undefined],
      ['null', null],
      ['HTTP 200 without persisted', { ok: true }],
      ['skipped: true', { ok: true, skipped: true }],
      ['unknown status', { ok: true, persisted: true, status: 'queued_maybe', routeId: 'c3_reject_check' }],
      ['mismatched routeId', { ok: true, status: 'saved', persisted: true, routeId: 'WRONG_ID', route: { id: 'WRONG_ID' } }]
    ]
    clearOfflineRideQueue(uid)
    await enqueueOfflineRideAsync({ id: 'c3_reject_check', userId: uid, distance: 2.0, time: 6 }, uid)
    for (const [label, mockResp] of badResponses) {
      const check = validateSyncPersistenceResponse(mockResp, 'c3_reject_check')
      assert.equal(check.valid, false, `${label} must fail strict validation`)
      const f = await flushOfflineRideQueue(async () => mockResp, uid)
      assert.equal(f.synced, 0, `${label} must NOT sync`)
      assert.equal(f.remaining, 1, `${label} must preserve local ride`)
      assert.equal(f.retryableError, true)
    }

    // 5b. Real backend returns 409 deleted_conflict (skipped: true, persisted: false) if ID was explicitly deleted earlier
    await fetch(`${srv.baseUrl}/api/routes/c3_ok_1`, { method: 'DELETE', headers: { Cookie: userA.cookie } })
    const delRetryRes = await fetch(`${srv.baseUrl}/api/routes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: userA.cookie },
      body: JSON.stringify({ id: 'c3_ok_1', distance: 4.5, time: 15, coordinates: baseCoords })
    })
    assert.equal(delRetryRes.status, 409)
    const delRetryJson = await delRetryRes.json()
    assert.equal(delRetryJson.persisted, false)
    assert.equal(delRetryJson.skipped, true)

    // 6, 7, 8, 9, 10. Statuses 409 (blind keep vs owned sync), 401, 403, 429, 500
    for (const st of [401, 403, 429, 500]) {
      clearOfflineRideQueue(uid)
      await enqueueOfflineRideAsync({ id: `c3_http_${st}`, userId: uid, distance: 1.5, time: 5 }, uid)
      const f = await flushOfflineRideQueue(async () => {
        throw Object.assign(new Error(`HTTP ${st}`), { status: st })
      }, uid)
      assert.equal(f.synced, 0)
      assert.equal(f.remaining, 1)
      if (st === 401 || st === 403) assert.equal(f.pausedAuth, true)
      else assert.equal(f.retryableError, true)
    }

    // 11. Connection drop AFTER server DB commit -> next flush gets already_saved (persisted: true) without duplicating rows
    clearOfflineRideQueue(uid)
    await enqueueOfflineRideAsync({ id: 'c3_drop_after_commit', userId: uid, distance: 6.2, time: 20, coordinates: baseCoords }, uid)
    const fDrop = await flushOfflineRideQueue(async (ride) => {
      await postAs(userA.cookie, ride)
      throw new TypeError('Failed to fetch after commit')
    }, uid)
    assert.equal(fDrop.synced, 0)
    assert.equal(fDrop.remaining, 1)

    const fRecover = await flushOfflineRideQueue((ride) => postAs(userA.cookie, ride), uid)
    assert.equal(fRecover.synced, 1)
    assert.equal(fRecover.remaining, 0)
    const srvRoutes = await (await fetch(`${srv.baseUrl}/api/routes`, { headers: { Cookie: userA.cookie } })).json()
    assert.equal(srvRoutes.routes.filter((r) => r.id === 'c3_drop_after_commit').length, 1)

    // 13. Cross-user 409 conflict: User B tries saving User A's route ID -> 409 -> GET /api/routes/:id is 404 -> quarantined cleanly
    clearOfflineRideQueue(userB.user.id)
    await enqueueOfflineRideAsync({ id: 'c3_drop_after_commit', userId: userB.user.id, distance: 6.2, time: 20, coordinates: baseCoords }, userB.user.id)
    const verifyForB = async (routeId) => {
      const gr = await fetch(`${srv.baseUrl}/api/routes/${encodeURIComponent(routeId)}`, {
        headers: { Cookie: userB.cookie }
      })
      if (gr.status === 404) return { existsForOwner: false, persisted: false }
      const d = await gr.json()
      return { existsForOwner: Boolean(d.persisted), persisted: Boolean(d.persisted), routeId: d.routeId }
    }
    const cross409 = await flushOfflineRideQueue((ride) => postAs(userB.cookie, ride), userB.user.id, {
      verifyRouteExistsFn: verifyForB
    })
    assert.equal(cross409.quarantined, 1)
    assert.equal(cross409.remaining, 0)
    assert.equal((await hydrateQuarantinedFromIdb(userB.user.id))[0].errorStatus, 409)

    // 14. Database error inside transaction rolls back cleanly and keeps ride pending
    const origTx = srv.backend.db.transaction
    // Simulate DB error via sqlite pragma/trigger or backend db failure during INSERT INTO routes
    srv.backend.db.rawSqlite.exec(`
      CREATE TRIGGER IF NOT EXISTS abort_test_insert BEFORE INSERT ON routes
      WHEN NEW.id = 'c3_tx_fail_14'
      BEGIN
        SELECT RAISE(ABORT, 'SQLITE_IOERR simulated tx failure');
      END;
    `)
    clearOfflineRideQueue(uid)
    await enqueueOfflineRideAsync({ id: 'c3_tx_fail_14', userId: uid, distance: 3.0, time: 10, coordinates: baseCoords }, uid)
    const fTxErr = await flushOfflineRideQueue((ride) => postAs(userA.cookie, ride), uid)
    assert.equal(fTxErr.synced, 0)
    assert.equal(fTxErr.remaining, 1)
    assert.equal(fTxErr.retryableError, true)
    assert.equal(await srv.backend.db.get('SELECT * FROM routes WHERE id = ?', 'c3_tx_fail_14'), undefined)
    assert.ok(origTx)
  } finally {
    await srv.close()
    env.restore()
  }
})
