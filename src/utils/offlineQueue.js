const OFFLINE_RIDES_KEY = 'vq_offline_rides_queue'

export function getOfflineRideQueue() {
  try {
    const raw = localStorage.getItem(OFFLINE_RIDES_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function enqueueOfflineRide(ride) {
  if (!ride || !ride.id) return []
  const queue = getOfflineRideQueue()
  if (queue.some((item) => item.id === ride.id)) {
    return queue
  }
  const next = [...queue, { ...ride, queuedAt: new Date().toISOString() }].slice(-50)
  try {
    localStorage.setItem(OFFLINE_RIDES_KEY, JSON.stringify(next))
  } catch {}
  return next
}

export function removeOfflineRideFromQueue(rideId) {
  const queue = getOfflineRideQueue().filter((item) => item.id !== rideId)
  try {
    localStorage.setItem(OFFLINE_RIDES_KEY, JSON.stringify(queue))
  } catch {}
  return queue
}

export async function flushOfflineRideQueue(saveFn) {
  const queue = getOfflineRideQueue()
  if (!queue.length || typeof saveFn !== 'function') {
    return { synced: 0, remaining: queue.length }
  }
  let synced = 0
  const remainingList = []
  for (const ride of queue) {
    try {
      await saveFn(ride)
      synced += 1
    } catch (err) {
      // Stop early if network is still unavailable; drop permanently malformed payloads (400)
      if (err?.status === 400 || err?.status === 409) {
        continue
      }
      remainingList.push(ride)
    }
  }
  try {
    localStorage.setItem(OFFLINE_RIDES_KEY, JSON.stringify(remainingList))
  } catch {}
  return { synced, remaining: remainingList.length }
}
