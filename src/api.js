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
  const { headers: customHeaders = {}, ...rest } = options
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    ...rest,
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'VeloQuest',
      'X-Device-Id': getOrCreateDeviceId(),
      'X-Device-Name': encodeURIComponent(getDeviceName()),
      ...customHeaders
    }
  })

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `Ошибка сервера (${res.status})`)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

export async function checkDbStatus() {
  try {
    const res = await fetch(`${API_BASE}/status`, { credentials: 'include' })
    if (!res.ok) return { ok: false }
    return await res.json()
  } catch {
    return { ok: false }
  }
}

export async function apiGetMe() {
  try {
    const data = await requestApi('/auth/me', { method: 'GET' })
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
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'VeloQuest',
      'X-Device-Id': getOrCreateDeviceId()
    },
    body: JSON.stringify({
      email,
      password,
      deviceId: getOrCreateDeviceId(),
      deviceName: getDeviceName()
    })
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Неверный email или пароль')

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
  return data.user
}

export async function apiGetRoutes() {
  const data = await requestApi('/routes', { method: 'GET' })
  return data.routes || []
}

export async function apiGetUserStats() {
  const data = await requestApi('/user/stats', { method: 'GET' })
  return data.stats
}

export async function apiSaveRoute(routeData) {
  return requestApi('/routes', {
    method: 'POST',
    body: JSON.stringify(routeData)
  })
}

export async function apiDeleteRoute(routeId) {
  return requestApi(`/routes/${encodeURIComponent(routeId)}`, {
    method: 'DELETE'
  })
}

export async function apiExportAccountBackup() {
  return requestApi('/account/export', { method: 'GET' })
}

export async function apiImportAccountBackup(routes) {
  return requestApi('/account/import', {
    method: 'POST',
    body: JSON.stringify({ routes })
  })
}

export async function apiGetFriends() {
  const data = await requestApi('/friends', { method: 'GET' })
  return data.friends || []
}

export async function apiAddFriend(nickname) {
  const data = await requestApi('/friends/add', {
    method: 'POST',
    body: JSON.stringify({ nickname })
  })
  return data.friend
}

export async function apiRemoveFriend(friendId) {
  return requestApi(`/friends/${encodeURIComponent(friendId)}`, {
    method: 'DELETE'
  })
}

export async function apiGetMessages(friendId, { limit = 50, before = '' } = {}) {
  const params = new URLSearchParams({ friendId, limit: String(limit) })
  if (before) params.set('before', before)
  const data = await requestApi(`/messages?${params.toString()}`, { method: 'GET' })
  return {
    messages: data.messages || [],
    hasMore: Boolean(data.hasMore)
  }
}

export async function apiSendMessage({ receiverId, text = '', type = 'text', payload = null }) {
  const data = await requestApi('/messages', {
    method: 'POST',
    body: JSON.stringify({ receiverId, text, type, payload })
  })
  return data.message
}
