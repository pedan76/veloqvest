import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createVeloquestBackend } from './backend.js'
import { SECURITY_HEADERS, getAppHtmlCsp, isSecureRequest } from './security.js'
import { logStructured } from './logger.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DIST_DIR = path.resolve(__dirname, 'dist')
const PORT = Number(process.env.PORT) || 3000

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}

export function createProductionServer(options = {}) {
  const backend = createVeloquestBackend({
    dbPath: options.dbPath,
    databaseUrl: options.databaseUrl,
    pgPool: options.pgPool,
    backupDir: options.backupDir,
    sendMail: options.sendMail,
    autoBackup: options.autoBackup,
    isDev: false
  })
  const distDir = path.resolve(options.distDir || DIST_DIR)
  const htmlCsp = getAppHtmlCsp(false)

  const server = http.createServer(async (req, res) => {
    try {
      const handled = await backend.handleApiRequest(req, res)
      if (handled) return

      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      let relPath = decodeURIComponent(reqUrl.pathname)
      if (relPath === '/' || relPath === '') relPath = '/index.html'

      const safeCandidate = path.resolve(distDir, `.${relPath}`)
      if (safeCandidate !== distDir && !safeCandidate.startsWith(distDir + path.sep)) {
        res.writeHead(403, SECURITY_HEADERS)
        res.end('Forbidden')
        return
      }

      let filePath = safeCandidate
      let isFile = fs.existsSync(filePath) && fs.statSync(filePath).isFile()

      if (!isFile && !path.extname(relPath)) {
        filePath = path.join(distDir, 'index.html')
        isFile = fs.existsSync(filePath) && fs.statSync(filePath).isFile()
      }

      if (!isFile) {
        res.writeHead(404, SECURITY_HEADERS)
        res.end('Not Found')
        return
      }

      const ext = path.extname(filePath).toLowerCase()
      const headers = {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        ...SECURITY_HEADERS
      }

      if (isSecureRequest(req)) {
        headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains'
      }

      if (ext === '.html') {
        headers['Content-Security-Policy'] = htmlCsp
        headers['Cache-Control'] = 'no-cache, no-store, must-revalidate'
      } else if (relPath === '/sw.js' || relPath === '/manifest.webmanifest') {
        headers['Cache-Control'] = 'no-cache, must-revalidate'
      } else if (relPath.startsWith('/assets/')) {
        headers['Cache-Control'] = 'public, max-age=31536000, immutable'
      }

      res.writeHead(200, headers)
      fs.createReadStream(filePath).pipe(res)
    } catch (err) {
      logStructured('error', 'http_server_error', { error: err?.message })
      if (!res.headersSent) {
        res.writeHead(500, SECURITY_HEADERS)
      }
      res.end('Internal Server Error')
    }
  })

  server.requestTimeout = 20000
  server.keepAliveTimeout = 61000
  server.headersTimeout = 65000

  server.on('close', () => {
    void Promise.resolve(backend.close()).catch(() => {})
  })
  return { server, backend }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectRun) {
  const { server, backend } = createProductionServer()
  backend.ready().catch((err) => {
    logStructured('error', 'database_startup_init_failed', {
      dialect: backend.dialect,
      error: err?.message
    })
  })
  server.listen(PORT, '0.0.0.0', () => {
    logStructured('info', 'server_started', {
      port: PORT,
      dbDialect: backend.dialect,
      dbFile: backend.dialect === 'sqlite' ? path.basename(backend.dbPath) : 'postgres'
    })
  })

  let shuttingDown = false
  const shutdown = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    logStructured('info', 'server_shutting_down', { signal })
    const forceTimer = setTimeout(() => {
      Promise.resolve(backend.close())
        .catch(() => {})
        .finally(() => process.exit(1))
    }, 5000)
    if (typeof forceTimer.unref === 'function') forceTimer.unref()
    server.close(() => {
      clearTimeout(forceTimer)
      Promise.resolve(backend.close())
        .catch(() => {})
        .finally(() => process.exit(0))
    })
  }
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('unhandledRejection', (reason) => {
    logStructured('error', 'unhandled_rejection', { error: String(reason?.message || reason) })
  })
  process.on('uncaughtException', (err) => {
    logStructured('error', 'uncaught_exception', { error: err?.message })
    shutdown('uncaughtException')
  })
}
