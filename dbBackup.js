import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { logStructured } from './logger.js'

export function computeFileSha256(filePath) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

export function verifySqliteIntegrity(sqliteFilePath) {
  if (!sqliteFilePath || sqliteFilePath === ':memory:' || !fs.existsSync(sqliteFilePath)) {
    return { ok: false, reason: 'missing_file' }
  }
  let tempDb = null
  try {
    tempDb = new DatabaseSync(sqliteFilePath, { readOnly: true })
    const row = tempDb.prepare('PRAGMA integrity_check').get()
    const status = row?.integrity_check || Object.values(row || {})[0] || ''
    const userTable = tempDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='users'").get()
    const routesTable = tempDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='routes'").get()
    const ok = String(status).toLowerCase() === 'ok' && Boolean(userTable && routesTable)
    return { ok, status: String(status), hasCoreTables: Boolean(userTable && routesTable) }
  } catch (err) {
    return { ok: false, reason: err.message }
  } finally {
    try {
      tempDb?.close()
    } catch {}
  }
}

export function createVerifiedBackup(db, dbPath, backupDir = '') {
  if (!db || !dbPath || dbPath === ':memory:') return null
  const resolvedDir = path.resolve(
    backupDir || process.env.BACKUP_DIR || path.join(path.dirname(path.resolve(dbPath)), '.backups')
  )
  fs.mkdirSync(resolvedDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const tmpFile = path.join(resolvedDir, `.tmp-veloquest-${stamp}.sqlite`)
  const targetFile = path.join(resolvedDir, `veloquest-${stamp}.sqlite`)
  const shaFile = `${targetFile}.sha256`

  try {
    const escapedPath = tmpFile.replace(/'/g, "''")
    db.exec(`VACUUM INTO '${escapedPath}'`)

    const integrity = verifySqliteIntegrity(tmpFile)
    if (!integrity.ok) {
      fs.rmSync(tmpFile, { force: true })
      logStructured('error', 'db_backup_integrity_failed', { reason: integrity.reason || integrity.status })
      return null
    }

    fs.renameSync(tmpFile, targetFile)
    const digest = computeFileSha256(targetFile)
    fs.writeFileSync(shaFile, `${digest}  ${path.basename(targetFile)}\n`, 'utf-8')

    // Prune older snapshots keeping up to 7 verified backups
    const files = fs
      .readdirSync(resolvedDir)
      .filter((f) => f.startsWith('veloquest-') && f.endsWith('.sqlite'))
      .sort()
      .reverse()
    for (const stale of files.slice(7)) {
      fs.rmSync(path.join(resolvedDir, stale), { force: true })
      fs.rmSync(path.join(resolvedDir, `${stale}.sha256`), { force: true })
    }

    return { file: targetFile, sha256: digest, verified: true }
  } catch (err) {
    try {
      fs.rmSync(tmpFile, { force: true })
    } catch {}
    logStructured('warn', 'db_backup_skipped', { error: err.message })
    return null
  }
}

export function restoreVerifiedBackup(backupFilePath, targetDbPath) {
  if (!fs.existsSync(backupFilePath)) {
    throw new Error('Файл резервной копии не найден')
  }
  const shaFile = `${backupFilePath}.sha256`
  if (fs.existsSync(shaFile)) {
    const expected = fs.readFileSync(shaFile, 'utf-8').trim().split(/\s+/)[0]
    const actual = computeFileSha256(backupFilePath)
    if (expected && expected !== actual) {
      throw new Error('Нарушена контрольная сумма SHA-256 резервной копии')
    }
  }
  const integrity = verifySqliteIntegrity(backupFilePath)
  if (!integrity.ok) {
    throw new Error(`Повреждённая резервная копия SQLite: ${integrity.reason || integrity.status}`)
  }

  if (fs.existsSync(targetDbPath)) {
    fs.copyFileSync(targetDbPath, `${targetDbPath}.pre-restore.bak`)
  }
  fs.copyFileSync(backupFilePath, targetDbPath)
  return { ok: true, restoredFrom: backupFilePath, integrity }
}
