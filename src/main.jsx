import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.jsx'
import './index.css'

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    let refreshing = false
    let userConfirmedUpdate = false

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      // Never unexpectedly reload unless user explicitly confirmed applying an update
      if (!userConfirmedUpdate || refreshing) return
      refreshing = true
      window.location.reload()
    })

    navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((registration) => {
        if (registration.waiting) {
          window.dispatchEvent(new CustomEvent('vq-sw-update-ready'))
        }
        registration.addEventListener('updatefound', () => {
          const newWorker = registration.installing
          if (!newWorker) return
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              window.dispatchEvent(new CustomEvent('vq-sw-update-ready'))
            }
          })
        })

        window.addEventListener('vq-sw-apply-update', () => {
          userConfirmedUpdate = true
          if (registration.waiting) {
            registration.waiting.postMessage({ type: 'SKIP_WAITING' })
          } else {
            window.location.reload()
          }
        })
      })
      .catch(() => {
        // SW error must never block app render
      })
  })
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
