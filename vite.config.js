import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { createVeloquestBackend } from './backend.js'

function veloquestDatabasePlugin() {
  let backend = null
  return {
    name: 'veloquest-sqlite-backend',
    configureServer(server) {
      backend = createVeloquestBackend({ isDev: true })
      server.middlewares.use(async (req, res, next) => {
        if (!req.url || !req.url.startsWith('/api')) {
          return next()
        }
        try {
          const handled = await backend.handleApiRequest(req, res)
          if (!handled) next()
        } catch (err) {
          console.error('[VeloQuest Vite API Error]:', err)
          if (!res.headersSent) {
            res.statusCode = 500
            res.setHeader('Content-Type', 'application/json')
            res.end(JSON.stringify({ error: 'Внутренняя ошибка API сервера' }))
          }
        }
      })
      server.httpServer?.once('close', () => {
        if (backend) {
          const closing = backend
          backend = null
          void Promise.resolve(closing.close()).catch(() => {})
        }
      })
    }
  }
}

export default defineConfig({
  plugins: [react(), veloquestDatabasePlugin()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/leaflet') || id.includes('node_modules/react-leaflet')) {
            return 'leaflet'
          }
          if (id.includes('node_modules/lucide-react')) {
            return 'icons'
          }
        }
      }
    }
  },
  server: {
    port: 5173
  }
})
