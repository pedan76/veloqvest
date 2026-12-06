const API_BASE = '/api'
const DEVICE_ID_STORAGE_KEY = 'vq_device_id'

export function getOrCreateDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_STORAGE_KEY)
    if (!id || id.length < 8) {
      const rnd =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID().replace(/-/g, '')
          : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
      id = `vq_${rnd}`
      localStorage.setItem(DEVICE_ID_STORAGE_KEY, id)
    }
    return id
  } catch {
    return `vq_mem_${Date.now().toString(36)}`
  }
}

export function getDeviceName() {
  if (typeof navigator === 'undefined') return 'Веб-браузер'
  const ua = navigator.userAgent || ''
  let os = 'ПК'
  if (/Android/i.test(ua)) os = 'Android'
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS'
  else if (/Windows/i.test(ua)) os = 'Windows'
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS'
  else if (/Linux/i.test(ua)) os = 'Linux'

  let browser = 'Браузер'
  if (/Edg\//i.test(ua)) browser = 'Edge'
  else if (/YaBrowser/i.test(ua)) browser = 'Яндекс'
  else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) browser = 'Opera'
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome'
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari'
  else if (/Firefox\//i.test(ua)) browser = 'Firefox'

  return `${browser} (${os})`
}

async function requestApi(path, options = {}) {
  const {
    headers: customHeaders = {},
    timeoutMs = 12000,
    retries = 0,
    signal: externalSignal = null,
    ...rest
  } = options

  let attempt = 0
  while (true) {
    if (externalSignal?.aborted) {
      throw externalSignal.reason || new DOMException('Aborted', 'AbortError')
    }
    const controller = new AbortController()
    const onExternalAbort = () => controller.abort(externalSignal.reason || new DOMException('Aborted', 'AbortError'))
    if (externalSignal && typeof externalSignal.addEventListener === 'function') {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true })
    }
    const timer = setTimeout(() => controller.abort(new DOMException('Request timeout', 'AbortError')), timeoutMs)
    try {
      const res = await fetch(`${API_BASE}${path}`, {
        credentials: 'include',
        signal: controller.signal,
        ...rest,
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'VeloQuest',
          'X-Device-Id': getOrCreateDeviceId(),
          'X-Device-Name': encodeURIComponent(getDeviceName()),
          ...customHeaders
        }
      })

      const rawText = await res.text()
      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase()
      let data = null

      if (!rawText || !rawText.trim()) {
        if (res.ok) {
          const emptyErr = new Error('Сервер вернул пустой ответ вместо JSON.')
          emptyErr.status = res.status || 502
          emptyErr.isInvalidResponse = true
          throw emptyErr
        }
        data = {}
      } else {
        try {
          data = JSON.parse(rawText)
        } catch {
          const looksHtml = /^\s*</.test(rawText) || contentType.includes('text/html')
          const parseErr = new Error(
            looksHtml
              ? `Сервер временно вернул HTML вместо API-ответа (${res.status}).`
              : `Некорректный JSON-ответ сервера (${res.status}).`
          )
          parseErr.status = res.ok ? 502 : res.status
          parseErr.isInvalidResponse = true
          parseErr.isHtml = looksHtml
          if (attempt < retries && (res.status >= 500 || looksHtml || res.ok)) {
            attempt += 1
            await new Promise((r) => setTimeout(r, attempt === 1 ? 450 : 950))
            continue
          }
          throw parseErr
        }
      }

      if (!res.ok) {
        const transientHttp = res.status === 408 || res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504
        if (transientHttp && attempt < retries) {
          attempt += 1
          const retryAfterHeader = Number(res.headers?.get?.('Retry-After'))
          const waitMs = res.status === 429 && Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
            ? Math.min(4000, retryAfterHeader * 1000)
            : attempt === 1
              ? 450
              : 950
          await new Promise((r) => setTimeout(r, waitMs))
          continue
        }
        const err = new Error(data?.error || `Ошибка сервера (${res.status})`)
        err.status = res.status
        err.data = data
        throw err
      }
      return data
    } catch (err) {
      const isNetworkOrTimeout =
        err?.name === 'AbortError' ||
        err?.name === 'TypeError' ||
        /failed to fetch|network/i.test(String(err?.message || ''))
      if (isNetworkOrTimeout && attempt < retries) {
        attempt += 1
        await new Promise((r) => setTimeout(r, attempt === 1 ? 450 : 950))
        continue
      }
      if (err?.name === 'AbortError') {
        const timeoutErr = new Error('Превышено время ожидания ответа от сервера.')
        timeoutErr.status = 504
        timeoutErr.isNetworkError = true
        throw timeoutErr
      }
      if (err?.name === 'TypeError') {
        err.isNetworkError = true
      }
      throw err
    } finally {
      clearTimeout(timer)
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort)
      }
    }
  }
}

export async function checkDbStatus() {
  try {
    const res = await fetch(`${API_BASE}/ready`, { credentials: 'include' })
    if (!res.ok) return { ok: false, dbReady: false }
    return await res.json()
  } catch {
    return { ok: false, dbReady: false }
  }
}

export async function apiGetMe() {
  try {
    const data = await requestApi('/auth/me', { method: 'GET', retries: 1 })
    return data.user || null
  } catch (err) {
    if (err?.status === 401) return null
    throw err
  }
}

export async function apiLogout() {
  return requestApi('/auth/logout', { method: 'POST', body: '{}' })
}

export async function apiSendCode({ email, type = 'register', name = '', username = '' }) {
  return requestApi('/auth/send-code', {
    method: 'POST',
    body: JSON.stringify({ email, type, name, username })
  })
}

export async function apiVerifyCode({ email, code }) {
  return requestApi('/auth/verify-code', {
    method: 'POST',
    body: JSON.stringify({ email, code })
  })
}

export async function apiResetPassword({ email, code, newPassword }) {
  return requestApi('/auth/reset-password', {
    method: 'POST',
    body: JSON.stringify({ email, code, newPassword })
  })
}

export async function apiRegister({ name, username, email, password, phone, bikeModel, code }) {
  const data = await requestApi('/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      name,
      username,
      email,
      password,
      phone,
      bikeModel,
      code,
      deviceId: getOrCreateDeviceId(),
      deviceName: getDeviceName()
    })
  })
  return data.user
}

export async function apiLogin({ email, password }) {
  const data = await requestApi('/auth/login', {
    method: 'POST',
    timeoutMs: 15000,
    body: JSON.stringify({
      email,
      password,
      deviceId: getOrCreateDeviceId(),
      deviceName: getDeviceName()
    })
  })

  if (data.requires2FA) {
    return {
      requires2FA: true,
      challengeToken: data.challengeToken,
      maskedEmail: data.maskedEmail,
      cooldownSec: data.cooldownSec || 0
    }
  }
  return { user: data.user }
}

export async function apiVerify2FA({ challengeToken, code, trustDevice = true }) {
  const data = await requestApi('/auth/2fa/verify', {
    method: 'POST',
    body: JSON.stringify({ challengeToken, code, trustDevice })
  })
  return data.user
}

export async function apiResend2FA({ challengeToken }) {
  return requestApi('/auth/2fa/resend', {
    method: 'POST',
    body: JSON.stringify({ challengeToken })
  })
}

export async function apiGetTrustedDevices() {
  const data = await requestApi('/auth/devices', { method: 'GET' })
  return data.devices || []
}

export async function apiRevokeTrustedDevice(recordId) {
  return requestApi(`/auth/devices/${encodeURIComponent(recordId)}`, { method: 'DELETE' })
}

export async function apiUpdateProfile({ name, bikeModel, phone }) {
  const data = await requestApi('/auth/profile', {
    method: 'PUT',
    body: JSON.stringify({ name, bikeModel, phone })
  })
  if (!data?.ok || !data?.user?.id) {
    throw new Error(data?.error || 'Сервер не подтвердил обновление профиля.')
  }
  return data.user
}

export async function apiSaveSettings({ theme, routeMode }) {
  const data = await requestApi('/account/settings', {
    method: 'PUT',
    body: JSON.stringify({ theme, routeMode })
  })
  if (!data?.ok || !data?.user?.id) {
    throw new Error(data?.error || 'Сервер не подтвердил сохранение настроек.')
  }
  return data.user
}

export async function apiGetRoutesPage({ limit = 200, offset = 0, signal = null } = {}) {
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200))
  const safeOffset = Math.max(0, Number(offset) || 0)
  const data = await requestApi(`/routes?limit=${safeLimit}&offset=${safeOffset}`, {
    method: 'GET',
    retries: 2,
    signal
  })
  const rows = Array.isArray(data?.routes) ? data.routes : []
  const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : rows.length
  const hasMore = typeof data?.hasMore === 'boolean' ? data.hasMore : safeOffset + rows.length < total
  return { routes: rows, total, hasMore }
}

/**
 * Fetches complete route history cleanly across pages (`pageSize = 200`),
 * preserving server descending order and deduplicating across page boundaries.
 */
export async function apiGetRoutes({ pageSize = 200, maxRoutes = Infinity, signal = null } = {}) {
  const safePageSize = Math.max(1, Math.min(1000, Number(pageSize) || 200))
  const dedupById = new Map()
  let offset = 0
  let guard = 0
  const maxPages = Number.isFinite(maxRoutes) ? Math.ceil(maxRoutes / safePageSize) + 2 : 5000

  while (guard < maxPages && dedupById.size < maxRoutes) {
    if (signal?.aborted) {
      throw signal.reason || new DOMException('Aborted', 'AbortError')
    }
    const page = await apiGetRoutesPage({ limit: safePageSize, offset, signal })
    for (const r of page.routes) {
      if (r?.id && !dedupById.has(String(r.id))) {
        dedupById.set(String(r.id), r)
      }
    }
    if (!page.hasMore || page.routes.length === 0) break
    offset += page.routes.length
    guard += 1
  }

  return Array.from(dedupById.values())
}

export async function apiGetUserStats() {
  const data = await requestApi('/user/stats', { method: 'GET', retries: 2 })
  return data.stats
}

export async function apiSaveRoute(routeData) {
  return requestApi('/routes', {
    method: 'POST',
    retries: routeData?.id ? 2 : 0,
    timeoutMs: 18000,
    body: JSON.stringify(routeData)
  })
}

export async function apiVerifyRouteOwned(routeId, expectedRide = null) {
  try {
    const data = await requestApi(`/routes/${encodeURIComponent(routeId)}`, {
      method: 'GET',
      retries: 1
    })
    const confirmedId = String(data?.routeId || data?.route?.id || '')
    const existsForOwner = Boolean(data?.ok === true && data?.persisted === true && confirmedId === String(routeId))
    if (!existsForOwner) {
      return { existsForOwner: false, persisted: false, routeId: confirmedId }
    }
    let contentMatches = true
    if (expectedRide && data?.route) {
      const distDiff = Math.abs(Number(data.route.distance || 0) - Number(expectedRide.distance || 0))
      const timeDiff = Math.abs(Math.round(Number(data.route.time || 0)) - Math.round(Number(expectedRide.time || 0)))
      if (distDiff > 0.25 || timeDiff > 3) {
        contentMatches = false
      }
    }
    return {
      existsForOwner: true,
      persisted: true,
      routeId: confirmedId,
      route: data.route,
      contentMatches
    }
  } catch (err) {
    if (err?.status === 404) {
      return { existsForOwner: false, persisted: false, routeId: '' }
    }
    throw err
  }
}

export async function apiDeleteRoute(routeId) {
  return requestApi(`/routes/${encodeURIComponent(routeId)}`, {
    method: 'DELETE',
    retries: 1
  })
}

export async function apiExportAccountBackup() {
  return requestApi('/account/export', { method: 'GET', timeoutMs: 20000 })
}

export async function apiImportAccountBackup(payload) {
  const bodyObj = Array.isArray(payload) ? { version: '2.0', routes: payload } : payload
  const data = await requestApi('/account/import', {
    method: 'POST',
    timeoutMs: 25000,
    body: JSON.stringify(bodyObj)
  })
  if (!data?.ok || !Number.isFinite(Number(data?.imported))) {
    throw new Error(data?.error || 'Сервер не подтвердил импорт резервной копии.')
  }
  return data
}

export async function apiGetFriendsData() {
  const data = await requestApi('/friends', { method: 'GET', retries: 1 })
  return {
    friends: data.friends || [],
    incomingRequests: data.incomingRequests || [],
    outgoingRequests: data.outgoingRequests || []
  }
}

export async function apiGetFriends() {
  const data = await apiGetFriendsData()
  return data.friends
}

export async function apiRequestFriend(nickname) {
  return requestApi('/friends/request', {
    method: 'POST',
    body: JSON.stringify({ nickname })
  })
}

export async function apiAddFriend(nickname) {
  const data = await apiRequestFriend(nickname)
  return data.friend || data.request
}

export async function apiAcceptFriendRequest(friendId) {
  return requestApi('/friends/accept', {
    method: 'POST',
    body: JSON.stringify({ friendId })
  })
}

export async function apiRejectFriendRequest(friendId) {
  return requestApi('/friends/reject', {
    method: 'POST',
    body: JSON.stringify({ friendId })
  })
}

export async function apiCancelFriendRequest(targetId) {
  return requestApi(`/friends/request/${encodeURIComponent(targetId)}`, {
    method: 'DELETE'
  })
}

export async function apiRemoveFriend(friendId) {
  return requestApi(`/friends/${encodeURIComponent(friendId)}`, {
    method: 'DELETE'
  })
}

export async function apiGetMessages(friendId, { limit = 50, before = '' } = {}) {
  const params = new URLSearchParams({ friendId, limit: String(limit) })
  if (before) params.set('before', before)
  const data = await requestApi(`/messages?${params.toString()}`, { method: 'GET', retries: 1 })
  return {
    messages: data.messages || [],
    hasMore: Boolean(data.hasMore)
  }
}

export async function apiSendMessage({ receiverId, text = '', type = 'text', payload = null, clientMessageId = '' }) {
  const dedupId = clientMessageId || `cmsg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
  const data = await requestApi('/messages', {
    method: 'POST',
    retries: 2,
    body: JSON.stringify({ receiverId, text, type, payload, clientMessageId: dedupId })
  })
  if (!data?.ok || data?.persisted === false || !data?.message?.id) {
    throw new Error(data?.error || 'Сервер не подтвердил сохранение сообщения.')
  }
  return data.message
}
