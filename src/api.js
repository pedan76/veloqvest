// Клиент взаимодействия с локальной базой данных SQLite VeloQuest

const API_BASE = '/api'
const DEVICE_ID_STORAGE_KEY = 'veloquest_device_id'

export function getOrCreateDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_STORAGE_KEY)
    if (id && /^[a-zA-Z0-9_-]{12,80}$/.test(id)) {
      return id
    }
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      id = 'dev_' + crypto.randomUUID().replace(/-/g, '')
    } else {
      id = 'dev_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 14)
    }
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, id)
    return id
  } catch {
    return ''
  }
}

export function getDeviceName() {
  try {
    const ua = navigator.userAgent || ''
    let os = 'Устройство'
    if (/Android/i.test(ua)) os = 'Android'
    else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS'
    else if (/Windows/i.test(ua)) os = 'Windows'
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS'
    else if (/Linux/i.test(ua)) os = 'Linux'

    let browser = 'Браузер'
    if (/Edg\//i.test(ua)) browser = 'Edge'
    else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera'
    else if (/YaBrowser/i.test(ua)) browser = 'Яндекс Браузер'
    else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome'
    else if (/Firefox\//i.test(ua)) browser = 'Firefox'
    else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari'

    return `${os} · ${browser}`
  } catch {
    return 'Браузер'
  }
}

export async function checkDbStatus() {
  try {
    const res = await fetch(`${API_BASE}/status`)
    if (!res.ok) throw new Error('DB status check failed')
    return await res.json()
  } catch (e) {
    return { ok: false, error: e.message }
  }
}

export async function apiSendCode({ email, type, name, username }) {
  const res = await fetch(`${API_BASE}/auth/send-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, type, name, username })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка отправки кода')
  }
  return data
}

export async function apiVerifyCode({ email, code }) {
  const res = await fetch(`${API_BASE}/auth/verify-code`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка проверки кода')
  }
  return data
}

export async function apiResetPassword({ email, code, newPassword }) {
  const res = await fetch(`${API_BASE}/auth/reset-password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      code,
      newPassword,
      deviceId: getOrCreateDeviceId(),
      deviceName: getDeviceName()
    })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка сброса пароля')
  }
  return data
}

export async function apiRegister({ name, username, email, password, phone, bikeModel, code }) {
  const res = await fetch(`${API_BASE}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка при регистрации')
  }
  return data.user
}

export async function apiLogin({ email, password }) {
  const res = await fetch(`${API_BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      deviceId: getOrCreateDeviceId(),
      deviceName: getDeviceName()
    })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка при входе')
  }
  return data
}

export async function apiVerify2FA({ challengeToken, code, trustDevice = true }) {
  const res = await fetch(`${API_BASE}/auth/verify-2fa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeToken, code, trustDevice })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка подтверждения 2FA')
  }
  return data.user
}

export async function apiResend2FA({ challengeToken }) {
  const res = await fetch(`${API_BASE}/auth/resend-2fa`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challengeToken })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка повторной отправки кода')
  }
  return data
}

export async function apiGetTrustedDevices(userId) {
  const deviceId = getOrCreateDeviceId()
  const res = await fetch(
    `${API_BASE}/auth/devices?userId=${encodeURIComponent(userId)}&deviceId=${encodeURIComponent(deviceId)}`
  )
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка загрузки устройств')
  }
  return data.devices || []
}

export async function apiRevokeTrustedDevice(userId, recordId) {
  const res = await fetch(
    `${API_BASE}/auth/devices/${encodeURIComponent(recordId)}?userId=${encodeURIComponent(userId)}`,
    { method: 'DELETE' }
  )
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка отзыва устройства')
  }
  return data
}

export async function apiUpdateProfile({ userId, name, bikeModel, phone }) {
  const res = await fetch(`${API_BASE}/auth/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, name, bikeModel, phone })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка обновления профиля')
  }
  return data.user
}

export async function apiGetRoutes(userId) {
  const res = await fetch(`${API_BASE}/routes?userId=${encodeURIComponent(userId)}`)
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка получения маршрутов')
  }
  if (Array.isArray(data)) return { routes: data, deletedRouteIds: [], stats: null }
  return {
    routes: data.routes || [],
    deletedRouteIds: data.deletedRouteIds || [],
    stats: data.stats || null
  }
}

export async function apiGetUserStats(userId) {
  try {
    const res = await fetch(`${API_BASE}/user/stats?userId=${encodeURIComponent(userId)}`)
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || 'Ошибка получения статистики')
    return data.stats || null
  } catch (e) {
    return null
  }
}

export async function apiSaveRoute(routeData) {
  const res = await fetch(`${API_BASE}/routes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(routeData)
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка сохранения маршрута')
  }
  return data.route
}

export async function apiDeleteRoute(routeId, userId = null) {
  const query = userId ? `?userId=${encodeURIComponent(userId)}` : ''
  const res = await fetch(`${API_BASE}/routes/${encodeURIComponent(routeId)}${query}`, {
    method: 'DELETE'
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка удаления маршрута')
  }
  return data
}

// ── ВЕЛО-МЕССЕНДЖЕР И ДРУЗЬЯ ──

export async function apiGetFriends(userId) {
  const res = await fetch(`${API_BASE}/friends?userId=${encodeURIComponent(userId)}`)
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка загрузки друзей')
  }
  return data
}

export async function apiAddFriend(userId, nickname) {
  const res = await fetch(`${API_BASE}/friends/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, nickname })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка добавления друга')
  }
  return data.friend
}

export async function apiRemoveFriend(userId, friendId) {
  const res = await fetch(`${API_BASE}/friends/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, friendId })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка удаления друга')
  }
  return data
}

export async function apiGetMessages(userId, friendId) {
  const res = await fetch(`${API_BASE}/messages?userId=${encodeURIComponent(userId)}&friendId=${encodeURIComponent(friendId)}`)
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка загрузки сообщений')
  }
  return data
}

export async function apiSendMessage({ senderId, receiverId, text, type = 'text', payload = null }) {
  const res = await fetch(`${API_BASE}/messages/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ senderId, receiverId, text, type, payload })
  })
  const data = await res.json()
  if (!res.ok) {
    throw new Error(data.error || 'Ошибка отправки сообщения')
  }
  return data.message
}

