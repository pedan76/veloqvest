import { cleanUserKey } from './rideValidation.js'
import { hydratePendingRides, hydrateQuarantinedRides } from './rideSync.js'

export async function exportOfflineRidesPayload(userId = null) {
  const ownerId = cleanUserKey(userId)
  const pending = await hydratePendingRides(ownerId)
  const quarantined = await hydrateQuarantinedRides(ownerId)
  return {
    version: '2.5',
    userId: ownerId,
    exportedAt: new Date().toISOString(),
    pendingRides: pending,
    quarantinedRides: quarantined
  }
}

export function parseImportedRidesBackup(rawText) {
  const parsed = typeof rawText === 'string' ? JSON.parse(rawText) : rawText
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Некорректный формат файла резервной копии')
  }
  const pending = Array.isArray(parsed.pendingRides) ? parsed.pendingRides : Array.isArray(parsed.routes) ? parsed.routes : []
  const quarantined = Array.isArray(parsed.quarantinedRides) ? parsed.quarantinedRides : []
  return {
    pendingRides: pending.filter((r) => r && r.id),
    quarantinedRides: quarantined.filter((r) => r && r.id)
  }
}
