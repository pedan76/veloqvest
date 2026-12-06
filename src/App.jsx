import { useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react'
import {
  MapContainer,
  TileLayer,
  Marker,
  Popup,
  Polyline,
  Tooltip
} from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import './index.css'
import './designSystem.css'
import {
  Map as MapIcon,
  MapPin,
  Navigation,
  Search,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Layers,
  Maximize2,
  Minimize2,
  Compass,
  Route,
  Gauge,
  User,
  Play,
  Square,
  RotateCcw,
  Plus,
  Minus,
  Expand,
  Bookmark,
  Save,
  Locate,
  Trash2,
  SlidersHorizontal,
  TreePine,
  Flag,
  Bike,
  Check,
  X,
  Menu,
  Clock,
  Mountain,
  Sun,
  Moon,
  SunMedium,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Wifi,
  RefreshCw,
  Award
} from 'lucide-react'
import {
  checkDbStatus,
  apiGetMe,
  apiLogout,
  apiSendCode,
  apiResetPassword,
  apiRegister,
  apiLogin,
  apiVerify2FA,
  apiResend2FA,
  apiGetTrustedDevices,
  apiRevokeTrustedDevice,
  apiUpdateProfile,
  apiSaveSettings,
  apiGetRoutes,
  apiGetUserStats,
  apiSaveRoute,
  apiVerifyRouteOwned,
  apiDeleteRoute
} from './api.js'
import { BIKE_TYPES, BISHKEK, POPULAR_ROUTES, ROUTE_MODES } from './data/constants.js'
import { places } from './data/bishkekPlaces.js'
import { BIKE_LANES } from './data/bikeLanes.js'
import { useTheme } from './hooks/useTheme.js'
import { fetchBishkekAddresses } from './utils/geocodeClient.js'
import { calculateBikeRouteLeg } from './utils/routing.js'
import {
  calculateDistance,
  calculateBearingDeg,
  getRouteForwardBearing,
  getActiveNavigationTurn,
  getClosestDistanceToRouteKm,
  getRemainingDistanceKm,
  formatRideTime,
  formatStepInstruction,
  isBikeLaneStreet
} from './utils/geo.js'
import {
  fetchElevationData,
  estimateBikeDurationMinutes
} from './utils/elevation.js'
import {
  getTileProviderConfig,
  TILE_PROVIDERS
} from './utils/tileCache.js'
import { evaluateGpsSample } from './utils/gpsFilter.js'
import {
  clearOfflineRideQueue,
  enqueueOfflineRideAsync,
  exportOfflineRidesPayload,
  flushOfflineRideQueue,
  hydrateOfflineQueueFromIdb,
  hydrateQuarantinedFromIdb,
  markRideSyncedExternal,
  removeOfflineRideFromQueueAsync,
  validateSyncPersistenceResponse
} from './utils/offlineQueue.js'
import {
  markerIcons,
  makeIcon,
  startIcon,
  midIcon,
  finishIconB,
  finishIconC,
  myLocationIcon,
  MapClick,
  fitMapToRouteBounds,
  MapRotationController,
  RotatedMapViewport,
  MapCenter,
  MapRouteFit,
  MapController
} from './components/MapViewport.jsx'
import { ElevationProfileChart, elevHoverIcon } from './components/ElevationProfileChart.jsx'
import { renderStepIcon } from './components/StepIcon.jsx'

const SpeedometerTab = lazy(() => import('./components/SpeedometerTab.jsx'))
const RoutesTab = lazy(() => import('./components/RoutesTab.jsx'))
const ProfileTab = lazy(() => import('./components/ProfileTab.jsx'))

function validatePasswordStandard(password) {
  if (!password || typeof password !== 'string') return false
  if (/[а-яёА-ЯЁ]/.test(password)) return false
  return password.length >= 8 && /\d/.test(password) && /[A-Z]/.test(password)
}

const NAV_ITEMS = [
  { key: 'Карта', icon: MapIcon, label: 'Карта' },
  { key: 'Маршруты', icon: Route, label: 'Маршруты' },
  { key: 'Спидометр', icon: Gauge, label: 'Спидометр' },
  { key: 'Профиль', icon: User, label: 'Профиль' },
]

function App() {
  const { theme, toggleTheme } = useTheme()
  const [activeTab, setActiveTab] = useState('Карта')
  const [routeMode, setRouteMode] = useState(() => {
    try {
      return localStorage.getItem('vq_route_mode') || 'comfortable'
    } catch {
      return 'comfortable'
    }
  })
  const [routeRetryCounter, setRouteRetryCounter] = useState(0)
  const [routeNotice, setRouteNotice] = useState('')
  const [gpsStatus, setGpsStatus] = useState('idle')
  const [gpsAccuracyM, setGpsAccuracyM] = useState(null)
  const [trustedDevices, setTrustedDevices] = useState([])
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine !== false : true))
  const [tileProviderId, setTileProviderId] = useState('osm')
  const [mapTilesWarning, setMapTilesWarning] = useState('')
  const [swUpdateAvailable, setSwUpdateAvailable] = useState(false)
  const [swUpdateBlockedMsg, setSwUpdateBlockedMsg] = useState('')
  const [showOnboardingHint, setShowOnboardingHint] = useState(() => {
    try {
      return localStorage.getItem('vq_onboarding_done') !== '1'
    } catch {
      return false
    }
  })
  const [pendingSyncCount, setPendingSyncCount] = useState(0)
  const [quarantineSyncCount, setQuarantineSyncCount] = useState(0)
  const [syncAlertMsg, setSyncAlertMsg] = useState('')
  const [unsavedRideFallback, setUnsavedRideFallback] = useState(null)

  const tileErrorStreakRef = useRef(0)
  const routeAbortRef = useRef(null)
  const routeReqIdRef = useRef(0)
  const routeCoordinatesRef = useRef([])
  const offRouteCountRef = useRef(0)
  const lastRerouteAtRef = useRef(0)

  const [currentLocation, setCurrentLocation] = useState(null)
  const [locationError, setLocationError] = useState('')
  const [locating, setLocating] = useState(false)
  const [centerTrigger, setCenterTrigger] = useState(0)
  const suppressRouteFitUntilRef = useRef(0)
  const [isMapExpanded, setIsMapExpanded] = useState(false)
  const mainMapRef = useRef(null)

  // Поисковик по точным адресам Бишкека (Точка А = местоположение, Точка Б = выбранный адрес)
  const [searchOpen, setSearchOpen] = useState(false)
  const [addressQuery, setAddressQuery] = useState('')
  const [addressResults, setAddressResults] = useState([])
  const [addressSearching, setAddressSearching] = useState(false)
  const [addressDropdownOpen, setAddressDropdownOpen] = useState(false)
  const searchBoxRef = useRef(null)
  const searchToggleRef = useRef(null)
  const searchInputRef = useRef(null)

  useEffect(() => {
    if (!isMapExpanded && !searchOpen) return
    const onKeyDown = e => {
      if (e.key === 'Escape') {
        if (searchOpen) {
          setSearchOpen(false)
          setAddressDropdownOpen(false)
        } else if (isMapExpanded) {
          setIsMapExpanded(false)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isMapExpanded, searchOpen])

  useEffect(() => {
    if (searchOpen) {
      setTimeout(() => {
        try { searchInputRef.current?.focus() } catch { }
      }, 40)
    }
  }, [searchOpen])

  useEffect(() => {
    const handleClickOutside = e => {
      const insideBox = searchBoxRef.current && searchBoxRef.current.contains(e.target)
      const onToggle = searchToggleRef.current && searchToggleRef.current.contains(e.target)
      if (!insideBox && !onToggle) {
        setAddressDropdownOpen(false)
        setSearchOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  const currentLocationRef = useRef(null)
  useEffect(() => {
    currentLocationRef.current = currentLocation
  }, [currentLocation])

  useEffect(() => {
    const q = addressQuery.trim()
    if (q.length < 2) {
      setAddressResults([])
      setAddressSearching(false)
      return
    }

    const controller = new AbortController()
    const timer = setTimeout(async () => {
      setAddressSearching(true)
      try {
        const items = await fetchBishkekAddresses(q, controller.signal, currentLocationRef.current)
        if (!controller.signal.aborted) {
          setAddressResults(items)
          setAddressDropdownOpen(true)
        }
      } catch (err) {
        if (err?.name !== 'AbortError') {
          setAddressResults([])
        }
      } finally {
        if (!controller.signal.aborted) {
          setAddressSearching(false)
        }
      }
    }, 300)

    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [addressQuery])

  const [startPoint, setStartPoint] = useState(null)
  const [midPoint, setMidPoint] = useState(null)
  const [finishPoint, setFinishPoint] = useState(null)
  const [isSelectingThirdPoint, setIsSelectingThirdPoint] = useState(false)
  const skipNextRecalcRef = useRef(false)

  // Умная безопасная веломаршрутизация (только велодорожки и тротуары)
  const [routeCoordinates, setRouteCoordinates] = useState([])
  const [autoRotateMap, setAutoRotateMap] = useState(true)
  const [gpsHeadingDeg, setGpsHeadingDeg] = useState(null)
  const [tracking, setTracking] = useState(false)
  const [routeSteps, setRouteSteps] = useState([])
  const activeRouteBearing = useMemo(() => {
    if (!autoRotateMap) return null
    const routeHeading = getRouteForwardBearing(routeCoordinates, currentLocation)
    if (routeHeading !== null) return routeHeading
    if (tracking && gpsHeadingDeg !== null) return gpsHeadingDeg
    return null
  }, [autoRotateMap, routeCoordinates, currentLocation, tracking, gpsHeadingDeg])
  const activeNavTurn = useMemo(
    () => getActiveNavigationTurn(routeCoordinates, routeSteps, currentLocation),
    [routeCoordinates, routeSteps, currentLocation]
  )
  const [routeDistance, setRouteDistance] = useState(0)
  const [routeDuration, setRouteDuration] = useState(0)
  const [routeSummary, setRouteSummary] = useState('')
  const [routeLoading, setRouteLoading] = useState(false)
  const [routeError, setRouteError] = useState('')
  const [showSteps, setShowSteps] = useState(false)
  const [usedBikeLanes, setUsedBikeLanes] = useState([])
  const [bikeLaneDistance, setBikeLaneDistance] = useState(0)

  // Данные о рельефе, подъёмах и спусках
  const [routeElevation, setRouteElevation] = useState({
    ascent: 0,
    descent: 0,
    minElev: 0,
    maxElev: 0,
    avgGrade: 0,
    maxGrade: 0,
    profile: [],
    segments: [],
    allSegments: [],
    coloredSegments: []
  })
  const [hoveredProfilePoint, setHoveredProfilePoint] = useState(null)
  const [highlightedSegment, setHighlightedSegment] = useState(null)

  const [savedRoutes, setSavedRoutes] = useState([])
  const [isRouteSaved, setIsRouteSaved] = useState(false)

  const [filters, setFilters] = useState({
    park: true,
    place: true,
    bike: true,
    danger: true,
    flag: true
  })
  const [showFiltersModal, setShowFiltersModal] = useState(false)

  // Состояние аутентификации и профиля пользователя (с сохранением в localStorage)
  const [currentUser, setCurrentUser] = useState(() => {
    try {
      const saved = localStorage.getItem('veloquest_user')
      return saved ? JSON.parse(saved) : null
    } catch {
      return null
    }
  })

  // Синхронизированная статистика аккаунта из SQLite базы данных
  const [serverStats, setServerStats] = useState(() => {
    try {
      const saved = localStorage.getItem('veloquest_user')
      if (saved) {
        const u = JSON.parse(saved)
        if (u?.stats) return u.stats
        if (u?.id) {
          const s = localStorage.getItem('veloquest_stats_' + u.id)
          if (s) return JSON.parse(s)
        }
      }
    } catch { }
    return null
  })

  // Статистика пользователя — одинаковая и синхронизированная на всех устройствах
  const userStats = useMemo(() => {
    // 1. Приоритет: данные из SQLite базы данных аккаунта
    if (serverStats && currentUser?.id) {
      return {
        totalKm: Number(serverStats.totalKm) || 0,
        ridesCount: Number(serverStats.ridesCount) || 0,
        totalMinutes: Number(serverStats.totalMinutes) || 0,
        hoursDisplay: serverStats.hoursDisplay || '0 ч'
      }
    }

    // 2. Fallback: расчет исключительно по реальным записанным поездкам (без запланированных маршрутов)
    const validRides = (savedRoutes || []).filter(
      r => String(r.id).startsWith('ride_') && (Number(r.distance) || 0) >= 0.03
    )
    const totalKm = validRides.reduce((sum, r) => sum + (Number(r.distance) || 0), 0)
    const ridesCount = validRides.length
    const totalMinutes = validRides.reduce((sum, r) => sum + (Number(r.time) || 0), 0)

    let hoursDisplay = '0 ч'
    if (totalMinutes > 0) {
      if (totalMinutes < 60) {
        hoursDisplay = `${(totalMinutes / 60).toFixed(1)} ч`
      } else {
        const h = Math.floor(totalMinutes / 60)
        const m = totalMinutes % 60
        hoursDisplay = m > 0 ? `${h} ч ${m} м` : `${h} ч`
      }
    }

    return {
      totalKm,
      ridesCount,
      totalMinutes,
      hoursDisplay
    }
  }, [serverStats, currentUser, savedRoutes])

  // Вкладка авторизации в профиле: 'login' (вход) | 'register' (регистрация) | 'forgot' (восстановление пароля)
  const [authMode, setAuthMode] = useState('register')
  const [authError, setAuthError] = useState('')
  const [authSuccess, setAuthSuccess] = useState('')

  // Двухэтапная регистрация (2-Step Verification через код Email)
  const [verifyModalOpen, setVerifyModalOpen] = useState(false)
  const [verifyCode, setVerifyCode] = useState('')
  const [verifyLoading, setVerifyLoading] = useState(false)

  // 2FA при входе с нового устройства
  const [loginLoading, setLoginLoading] = useState(false)
  const [twoFactorChallenge, setTwoFactorChallenge] = useState(null)
  const [twoFactorCode, setTwoFactorCode] = useState('')
  const [twoFactorLoading, setTwoFactorLoading] = useState(false)
  const [twoFactorError, setTwoFactorError] = useState('')
  const [twoFactorInfo, setTwoFactorInfo] = useState('')

  // Восстановление пароля через Gmail-код
  const [resetStep, setResetStep] = useState(1) // 1: ввод email, 2: ввод кода и нового пароля
  const [resetEmail, setResetEmail] = useState('')
  const [resetCode, setResetCode] = useState('')
  const [resetNewPassword, setResetNewPassword] = useState('')
  const [resetRepeatPassword, setResetRepeatPassword] = useState('')
  const [resetLoading, setResetLoading] = useState(false)
  const [showResetPassword, setShowResetPassword] = useState(false)

  // Поля формы регистрации / входа
  const [regUsername, setRegUsername] = useState('')
  const [regName, setRegName] = useState('')
  const [regEmail, setRegEmail] = useState('')
  const [regPassword, setRegPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [regBikeModel, setRegBikeModel] = useState('Горный MTB')

  // ── Screen Wake Lock API (экран автоматически не отключается во время использования) ──
  const [keepScreenAwake, setKeepScreenAwake] = useState(true)
  const [screenWakeLock, setScreenWakeLock] = useState(false)
  const wakeLockRef = useRef(null)

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) {
      return
    }

    let isMounted = true

    const requestWakeLock = async () => {
      if (!keepScreenAwake || document.visibilityState !== 'visible') return
      try {
        if (wakeLockRef.current !== null) return
        const sentinel = await navigator.wakeLock.request('screen')
        wakeLockRef.current = sentinel
        if (isMounted) setScreenWakeLock(true)

        sentinel.addEventListener('release', () => {
          wakeLockRef.current = null
          if (isMounted) setScreenWakeLock(false)
        })
      } catch (err) {
        if (isMounted) setScreenWakeLock(false)
      }
    }

    const releaseWakeLock = async () => {
      if (wakeLockRef.current) {
        try {
          await wakeLockRef.current.release()
        } catch (e) { }
        wakeLockRef.current = null
        if (isMounted) setScreenWakeLock(false)
      }
    }

    if (keepScreenAwake) {
      requestWakeLock()
    } else {
      releaseWakeLock()
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible' && keepScreenAwake) {
        requestWakeLock()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)

    return () => {
      isMounted = false
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      releaseWakeLock()
    }
  }, [keepScreenAwake])

  const [username, setUsername] = useState(() => {
    try {
      const saved = localStorage.getItem('veloquest_user')
      if (saved) {
        const u = JSON.parse(saved)
        return u.name || 'Велосипедист'
      }
    } catch { }
    return 'Велосипедист'
  })
  const [editName, setEditName] = useState(() => currentUser?.name || 'Велосипедист')
  const [editBikeModel, setEditBikeModel] = useState(() => currentUser?.bikeModel || currentUser?.bike_model || 'Горный MTB')
  const [profileSavedMsg, setProfileSavedMsg] = useState('')
  const [profileError, setProfileError] = useState('')
  const [routeSavedToast, setRouteSavedToast] = useState(false)

  // Синхронизация данных профиля при смене пользователя или загрузке
  useEffect(() => {
    if (currentUser) {
      if (currentUser.name) setEditName(currentUser.name)
      const bModel = currentUser.bikeModel || currentUser.bike_model
      if (bModel) setEditBikeModel(bModel)
    }
  }, [currentUser])

  const routesLoadSeqRef = useRef(0)
  const routesAbortRef = useRef(null)

  // Автоматическая загрузка и синхронизация маршрутов текущего аккаунта из базы данных
  const loadUserRoutes = useCallback(async (userOverride = null) => {
    const activeUser = userOverride || currentUser
    const reqSeq = ++routesLoadSeqRef.current
    if (routesAbortRef.current) {
      try { routesAbortRef.current.abort() } catch {}
    }
    const ac = new AbortController()
    routesAbortRef.current = ac

    // Читаем локальный чёрный список удалённых маршрутов
    let localDeleted = []
    try {
      localDeleted = JSON.parse(localStorage.getItem('veloquest_deleted_routes') || '[]').map(String)
    } catch { }

    const combinedDeletedSet = new Set(localDeleted)

    if (activeUser && activeUser.id) {
      try {
        const resData = await apiGetRoutes({ signal: ac.signal })
        if (reqSeq !== routesLoadSeqRef.current) return
        const allDbRoutes = Array.isArray(resData) ? resData : (resData?.routes || [])
        const serverDeletedIds = Array.isArray(resData?.deletedRouteIds) ? resData.deletedRouteIds.map(String) : []

        for (const id of serverDeletedIds) {
          combinedDeletedSet.add(id)
        }
        try {
          localStorage.setItem('veloquest_deleted_routes', JSON.stringify(Array.from(combinedDeletedSet)))
        } catch { }

        if (resData?.stats) {
          setServerStats(resData.stats)
          try {
            localStorage.setItem('veloquest_stats_' + activeUser.id, JSON.stringify(resData.stats))
          } catch { }
        }

        const validDbRoutes = allDbRoutes.filter(r => !combinedDeletedSet.has(String(r.id)))
        let pendingQueued = []
        try {
          pendingQueued = await hydrateOfflineQueueFromIdb(activeUser.id)
        } catch { }
        const dbIds = new Set(validDbRoutes.map(r => String(r.id)))
        const mergedWithPending = [
          ...pendingQueued.filter(q => q?.id && !dbIds.has(String(q.id)) && !combinedDeletedSet.has(String(q.id))),
          ...validDbRoutes
        ]

        setSavedRoutes(mergedWithPending)
        try {
          localStorage.setItem('veloquest_saved_routes_' + activeUser.id, JSON.stringify(mergedWithPending))
        } catch { }

        try {
          const guest = JSON.parse(localStorage.getItem('veloquest_saved_routes_guest') || '[]')
          if (Array.isArray(guest)) {
            const cleanGuest = guest.filter(r => !combinedDeletedSet.has(String(r.id)))
            localStorage.setItem('veloquest_saved_routes_guest', JSON.stringify(cleanGuest))
          }
        } catch { }
        return
      } catch (e) {
        if (e?.status === 401) {
          setCurrentUser(null)
          localStorage.removeItem('veloquest_user')
        } else {
          console.warn('Не удалось загрузить маршруты из SQLite, используем локальные:', e.message)
        }
      }
    }

    try {
      const local = localStorage.getItem('veloquest_saved_routes_' + (activeUser?.id || 'guest'))
      if (local) {
        const parsed = JSON.parse(local)
        if (Array.isArray(parsed)) {
          const clean = parsed.filter(r => !combinedDeletedSet.has(String(r.id)))
          setSavedRoutes(clean)
        }
      }
    } catch { }
  }, [currentUser])

  const loadUserStats = useCallback(async (userOverride = null) => {
    const activeUser = userOverride || currentUser
    if (!activeUser || !activeUser.id) return
    try {
      const stats = await apiGetUserStats()
      if (stats) {
        setServerStats(stats)
        try {
          localStorage.setItem('veloquest_stats_' + activeUser.id, JSON.stringify(stats))
        } catch { }
      }
    } catch { }
  }, [currentUser])

  const loadTrustedDevices = useCallback(async (userOverride = null) => {
    const activeUser = userOverride || currentUser
    if (!activeUser?.id) {
      setTrustedDevices([])
      return
    }
    try {
      const devices = await apiGetTrustedDevices()
      setTrustedDevices(devices)
    } catch {
      setTrustedDevices([])
    }
  }, [currentUser])

  async function handleRevokeTrustedDevice(recordId) {
    try {
      await apiRevokeTrustedDevice(recordId)
      setTrustedDevices(prev => prev.filter(d => d.id !== recordId))
    } catch (err) {
      setProfileError(err.message || 'Не удалось удалить устройство')
    }
  }

  // Гидратация активной HttpOnly-сессии с сервера при запуске приложения
  useEffect(() => {
    let active = true
    apiGetMe()
      .then((me) => {
        if (!active) return
        if (me && me.id) {
          setCurrentUser(me)
          setUsername(me.name)
          setEditName(me.name)
          setEditBikeModel(me.bikeModel || 'Горный MTB')
          if (me.settings?.routeMode && ['bikelanes', 'comfortable', 'fast'].includes(me.settings.routeMode)) {
            setRouteMode(me.settings.routeMode)
          }
          setServerStats({
            total_distance: me.total_distance || 0,
            total_rides: me.total_rides || 0,
            total_minutes: me.total_minutes || 0,
            max_speed: me.max_speed || 0
          })
          try {
            localStorage.setItem('veloquest_user', JSON.stringify(me))
          } catch { }
        } else {
          setCurrentUser(null)
          setServerStats(null)
          try {
            localStorage.removeItem('veloquest_user')
          } catch { }
        }
      })
      .catch(() => { })
    return () => { active = false }
  }, [])

  // Persist route mode + sync preferences to server if logged in
  useEffect(() => {
    try {
      localStorage.setItem('vq_route_mode', routeMode)
    } catch { }
    if (currentUser?.id && navigator.onLine !== false) {
      apiSaveSettings({ theme, routeMode }).catch(() => { })
    }
  }, [routeMode, theme, currentUser?.id])

  useEffect(() => {
    routeCoordinatesRef.current = routeCoordinates
  }, [routeCoordinates])

  // 1. Загрузка маршрутов, статистики и доверенных устройств при смене пользователя
  useEffect(() => {
    loadUserRoutes()
    loadUserStats()
    loadTrustedDevices()
  }, [loadUserRoutes, loadUserStats, loadTrustedDevices])

  // 2. Автоматическая синхронизация при открытии вкладок
  useEffect(() => {
    if (activeTab === 'Маршруты') {
      loadUserRoutes()
      loadUserStats()
    } else if (activeTab === 'Профиль' && currentUser?.id) {
      loadUserStats()
      loadTrustedDevices()
    }
  }, [activeTab, currentUser?.id, loadUserRoutes, loadUserStats, loadTrustedDevices])

  // 3. Автоматическая синхронизация при возврате на страницу (разблокировка телефона, возврат во вкладку)
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        loadUserRoutes()
        loadUserStats()
      }
    }
    const handleOnline = () => {
      loadUserRoutes()
      loadUserStats()
    }
    document.addEventListener('visibilitychange', handleVisibility)
    window.addEventListener('online', handleOnline)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
      window.removeEventListener('online', handleOnline)
    }
  }, [loadUserRoutes, loadUserStats])

  // Состояние доступности локальной базы данных
  const [dbInfo, setDbInfo] = useState({ ok: true, usersCount: 0, routesCount: 0 })
  useEffect(() => {
    checkDbStatus().then(status => {
      if (status && status.ok) {
        setDbInfo(status)
      }
    })
  }, [currentUser, savedRoutes.length])

  // Автоматический расчёт умного веломаршрута с отменой устаревших запросов (AbortController)
  useEffect(() => {
    if (skipNextRecalcRef.current) {
      skipNextRecalcRef.current = false
      return
    }
    setIsRouteSaved(false)
    if (!startPoint || !finishPoint) {
      if (routeAbortRef.current) {
        routeAbortRef.current.abort()
        routeAbortRef.current = null
      }
      setRouteCoordinates([])
      setRouteDistance(0)
      setRouteDuration(0)
      setRouteSteps([])
      setRouteSummary('')
      setRouteError('')
      setUsedBikeLanes([])
      setBikeLaneDistance(0)
      return
    }

    if (routeAbortRef.current) {
      routeAbortRef.current.abort()
    }
    const controller = new AbortController()
    routeAbortRef.current = controller
    const myReqId = ++routeReqIdRef.current
    setRouteLoading(true)
    setRouteError('')

    async function calculateSafeRoute() {
      try {
        let cleanCoords = []
        let allSteps = []
        let usedLanes = []
        let bikeLaneDistNum = 0
        let summary = ''

        if (midPoint) {
          const leg1 = await calculateBikeRouteLeg(startPoint, midPoint, { signal: controller.signal, mode: routeMode })
          const leg2 = await calculateBikeRouteLeg(midPoint, finishPoint, { signal: controller.signal, mode: routeMode })

          cleanCoords = [...leg1.coords, ...leg2.coords.slice(1)]
          const leg1StepsWithoutArrival = leg1.steps.filter(s => s.maneuver?.type !== 'arrive')
          const transitStep = {
            instruction: 'Промежуточная точка Б: продолжение движения к точке В',
            name: 'Точка Б',
            distance: 0,
            maneuver: { type: 'continue', modifier: 'straight' },
            isBike: false
          }
          allSteps = [...leg1StepsWithoutArrival, transitStep, ...leg2.steps]
          usedLanes = Array.from(new Set([...leg1.usedLanes, ...leg2.usedLanes]))
          bikeLaneDistNum = leg1.bikeLaneDist + leg2.bikeLaneDist
          summary = usedLanes.length > 0
            ? usedLanes.join(' → ')
            : (leg1.summary && leg2.summary ? `${leg1.summary} → ${leg2.summary}` : 'Маршрут через точку Б')
        } else {
          const leg = await calculateBikeRouteLeg(startPoint, finishPoint, { signal: controller.signal, mode: routeMode })
          cleanCoords = leg.coords
          allSteps = leg.steps
          usedLanes = leg.usedLanes
          bikeLaneDistNum = leg.bikeLaneDist
          summary = leg.summary
        }

        if (controller.signal.aborted || myReqId !== routeReqIdRef.current) return

        let totalDist = 0
        for (let i = 0; i < cleanCoords.length - 1; i++) {
          totalDist += calculateDistance(cleanCoords[i], cleanCoords[i + 1])
        }
        const distKm = totalDist.toFixed(2)

        const elevData = await fetchElevationData(cleanCoords, controller.signal)
        if (controller.signal.aborted || myReqId !== routeReqIdRef.current) return

        const durMin = estimateBikeDurationMinutes(cleanCoords, elevData, bikeLaneDistNum, routeMode, totalDist)

        const enrichedSteps = allSteps.map(step => {
          const stepCoord = step.maneuver?.location ? [step.maneuver.location[1], step.maneuver.location[0]] : null
          if (!stepCoord || elevData.profile.length === 0) return step

          let nearest = elevData.profile[0]
          let minDist = Infinity
          for (const pt of elevData.profile) {
            const d = calculateDistance(stepCoord, pt.coord)
            if (d < minDist) {
              minDist = d
              nearest = pt
            }
          }

          return {
            ...step,
            elevation: nearest.elev,
            grade: nearest.grade,
            streetName: nearest.street
          }
        })

        setRouteCoordinates(cleanCoords)
        setRouteDistance(distKm)
        setRouteDuration(durMin)
        setRouteSteps(enrichedSteps)
        setRouteSummary(summary)
        setUsedBikeLanes(usedLanes)
        setBikeLaneDistance(bikeLaneDistNum > 0 ? bikeLaneDistNum.toFixed(1) : 0)
        setRouteElevation(elevData)
        setRouteError('')
        setRouteLoading(false)
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted || myReqId !== routeReqIdRef.current) {
          return
        }
        console.warn('Ошибка построения веломаршрута:', err)
        // Никогда не рисуем фиктивную прямую линию через здания вместо веломаршрута
        setRouteCoordinates([])
        setRouteDistance(0)
        setRouteDuration(0)
        setRouteSteps([])
        setRouteSummary('')
        setUsedBikeLanes([])
        setBikeLaneDistance(0)
        setRouteElevation({
          ascent: 0,
          descent: 0,
          minElev: 0,
          maxElev: 0,
          avgGrade: 0,
          maxGrade: 0,
          profile: [],
          segments: [],
          allSegments: [],
          coloredSegments: []
        })
        setRouteError('Не удалось построить велосипедный маршрут между выбранными точками. Повторите попытку или переставьте маркер ближе к улице или велодорожке.')
        setRouteLoading(false)
      }
    }

    calculateSafeRoute()

    return () => {
      controller.abort()
    }
  }, [startPoint, midPoint, finishPoint, routeMode, routeRetryCounter])

  const [menuOpen, setMenuOpen] = useState(false)
  const [speed, setSpeed] = useState(0)
  const [maxSpeed, setMaxSpeed] = useState(0)
  const [watchId, setWatchId] = useState(null)
  const [prevPos, setPrevPos] = useState(null)
  const [prevTime, setPrevTime] = useState(null)
  const [rideSeconds, setRideSeconds] = useState(0)
  const [movingSeconds, setMovingSeconds] = useState(0)
  const [pausedSeconds, setPausedSeconds] = useState(0)
  const [rideDistanceKm, setRideDistanceKm] = useState(0)
  const [isCockpitOpen, setIsCockpitOpen] = useState(false)
  const [recordedTrack, setRecordedTrack] = useState([])
  const [stopConfirming, setStopConfirming] = useState(false)
  const [rideSavedModal, setRideSavedModal] = useState(null)
  const [restoredRideToast, setRestoredRideToast] = useState(false)
  const stopTimeoutRef = useRef(null)
  const prevTimeRef = useRef(null)
  const prevPosRef = useRef(null)
  const watchIdRef = useRef(null)
  const restoredSessionRef = useRef(false)
  const activeRideIdRef = useRef('')
  const finishingRideRef = useRef(false)
  const isMovingNowRef = useRef(false)
  const recentSpeedsRef = useRef([])
  const lastGpsFixAtRef = useRef(0)

  const handleTileError = useCallback(() => {
    tileErrorStreakRef.current += 1
    if (tileErrorStreakRef.current >= 6) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setMapTilesWarning('Нет подключения к интернету: загрузка новых участков карты приостановлена.')
      } else if (tileProviderId === 'osm') {
        setTileProviderId('cyclosm')
        tileErrorStreakRef.current = 0
        setMapTilesWarning('Основной сервер карт временно недоступен — переключено на резервный слой CyclOSM.')
      } else {
        setMapTilesWarning('Картографический сервис временно отвечает с задержкой. Попробуйте позже.')
      }
    }
  }, [tileProviderId])

  const handleTileLoad = useCallback(() => {
    tileErrorStreakRef.current = 0
    setMapTilesWarning(prev => (prev ? '' : prev))
  }, [])

  // Отслеживание онлайн/офлайн состояния, PWA обновлений и изолированной многовкладочной автосинхронизации поездок
  useEffect(() => {
    const uid = currentUser?.id || null
    let cancelled = false

    const refreshCounts = async () => {
      if (!uid) {
        if (!cancelled) {
          setPendingSyncCount(0)
          setQuarantineSyncCount(0)
        }
        return
      }
      const [list, qList] = await Promise.all([
        hydrateOfflineQueueFromIdb(uid),
        hydrateQuarantinedFromIdb(uid)
      ])
      if (!cancelled) {
        setPendingSyncCount(list.length)
        setQuarantineSyncCount(qList.length)
      }
    }

    const syncPendingRides = async () => {
      await refreshCounts()
      if (cancelled || navigator.onLine === false || !uid) return
      try {
        const res = await flushOfflineRideQueue(apiSaveRoute, uid, {
          verifyRouteExistsFn: apiVerifyRouteOwned
        })
        if (!cancelled) {
          setPendingSyncCount(res.remaining)
          setQuarantineSyncCount(res.quarantineCount || 0)
          if (res.pausedAuth) {
            setSyncAlertMsg('Сессия истекла — войдите снова для завершения синхронизации поездок.')
          } else if (res.quarantineCount > 0) {
            setSyncAlertMsg(`Часть поездок (${res.quarantineCount}) не принята сервером — экспортируйте резервную копию.`)
          } else if (res.remaining === 0) {
            setSyncAlertMsg('')
          }
          if (res.synced > 0) {
            loadUserRoutes(currentUser)
            loadUserStats(currentUser)
          }
        }
      } catch { }
    }

    const onOnline = () => {
      setIsOnline(true)
      setMapTilesWarning('')
      syncPendingRides()
    }
    const onOffline = () => {
      setIsOnline(false)
    }
    const onSwUpdate = () => setSwUpdateAvailable(true)
    const onQueueChanged = () => refreshCounts()
    const onStorageSync = (e) => {
      if (!e.key || e.key.startsWith('vq_offline_')) refreshCounts()
    }

    let bc = null
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel('vq_offline_sync')
        bc.onmessage = () => refreshCounts()
      }
    } catch { }

    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    window.addEventListener('vq-sw-update-ready', onSwUpdate)
    window.addEventListener('vq-offline-queue-changed', onQueueChanged)
    window.addEventListener('storage', onStorageSync)

    syncPendingRides()

    return () => {
      cancelled = true
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('vq-sw-update-ready', onSwUpdate)
      window.removeEventListener('vq-offline-queue-changed', onQueueChanged)
      window.removeEventListener('storage', onStorageSync)
      try { bc?.close() } catch { }
    }
  }, [currentUser?.id])

  // Таймер времени текущей поездки, раздельный учёт движения/остановок и контроль потери GPS
  useEffect(() => {
    let interval = null
    if (tracking) {
      interval = setInterval(() => {
        setRideSeconds(s => s + 1)
        if (isMovingNowRef.current) {
          setMovingSeconds(m => m + 1)
        } else {
          setPausedSeconds(p => p + 1)
        }
        if (lastGpsFixAtRef.current > 0 && Date.now() - lastGpsFixAtRef.current > 14000) {
          setGpsStatus('none')
          setSpeed(0)
          isMovingNowRef.current = false
        }
      }, 1000)
    }
    return () => {
      if (interval) clearInterval(interval)
    }
  }, [tracking])

  function requestGeolocationWithFallback(onSuccess, onError, { highTimeout = 10000, lowTimeout = 15000 } = {}) {
    if (!navigator.geolocation) {
      if (onError) onError({ code: 0, message: 'Geolocation unavailable' })
      return
    }

    navigator.geolocation.getCurrentPosition(
      onSuccess,
      err => {
        if (err?.code === 2 || err?.code === 3) {
          navigator.geolocation.getCurrentPosition(
            onSuccess,
            onError || (() => { }),
            { enableHighAccuracy: false, timeout: lowTimeout, maximumAge: 15000 }
          )
          return
        }
        if (onError) onError(err)
      },
      { enableHighAccuracy: true, timeout: highTimeout, maximumAge: 2000 }
    )
  }

  // Автоматически определяем местоположение при запуске, чтобы точка А всегда была готова
  useEffect(() => {
    requestGeolocationWithFallback(
      pos => {
        const coords = [pos.coords.latitude, pos.coords.longitude]
        setCurrentLocation(prev => prev || coords)
        setStartPoint(prev => prev || coords)
      },
      null,
      { highTimeout: 8000, lowTimeout: 12000 }
    )
  }, [])

  function locateMe(onSuccess = null, { centerMap = true } = {}) {
    if (!navigator.geolocation) {
      setLocationError('Браузер не поддерживает геолокацию.')
      return
    }

    setLocating(true)
    setLocationError('')

    requestGeolocationWithFallback(
      position => {
        const coords = [
          position.coords.latitude,
          position.coords.longitude
        ]

        setCurrentLocation(coords)
        setStartPoint(prev => (!prev || calculateDistance(prev, coords) > 0.025 ? coords : prev))
        if (centerMap) {
          setCenterTrigger(prev => prev + 1)
        }
        setLocationError('')
        setLocating(false)
        if (typeof onSuccess === 'function') {
          onSuccess(coords)
        }
      },
      error => {
        setLocating(false)

        if (error.code === 1) {
          setLocationError('Разреши браузеру доступ к местоположению.')
        } else if (error.code === 2) {
          setLocationError('Не удалось определить местоположение.')
        } else {
          setLocationError('Время ожидания истекло. Попробуй ещё раз.')
        }
      },
      { highTimeout: 12000, lowTimeout: 15000 }
    )
  }

  function handleLocateMe() {
    suppressRouteFitUntilRef.current = Date.now() + 8000
    if (currentLocation) {
      const prevLoc = currentLocation
      setStartPoint(prev => (!prev || calculateDistance(prev, prevLoc) > 0.025 ? prevLoc : prev))
      setCenterTrigger(prev => prev + 1)
      locateMe(
        freshCoords => {
          if (calculateDistance(prevLoc, freshCoords) > 0.05) {
            setCenterTrigger(prev => prev + 1)
          }
        },
        { centerMap: false }
      )
    } else {
      locateMe(null, { centerMap: true })
    }
  }

  function fitWholeRouteOnMap() {
    if (!mainMapRef.current || routeCoordinates.length < 2) return
    const mapEl = mainMapRef.current.getContainer()
    const viewportEl = mapEl?.parentElement?.parentElement
    const pad = viewportEl && mapEl && mapEl.clientWidth > viewportEl.clientWidth
      ? Math.max(50, Math.round((mapEl.clientWidth - Math.min(viewportEl.clientWidth, viewportEl.clientHeight)) * 0.45) + 28)
      : 50
    fitMapToRouteBounds(mainMapRef.current, routeCoordinates, pad, true)
  }

  function selectDestination(coords) {
    // Если выбирается 3-я точка (Финиш В):
    if (isSelectingThirdPoint) {
      setFinishPoint(coords)
      setIsSelectingThirdPoint(false)
      return
    }

    // Точка А всегда = текущее местоположение, точка Б = выбранное место прибытия
    suppressRouteFitUntilRef.current = 0
    setMidPoint(null)
    setFinishPoint(coords)

    if (currentLocation) {
      setStartPoint(currentLocation)
    } else if (navigator.geolocation) {
      setLocating(true)
      requestGeolocationWithFallback(
        pos => {
          const gpsCoords = [pos.coords.latitude, pos.coords.longitude]
          setCurrentLocation(gpsCoords)
          setStartPoint(gpsCoords)
          setLocating(false)
        },
        () => {
          setLocating(false)
          setStartPoint(prev => prev || BISHKEK)
        },
        { highTimeout: 6000, lowTimeout: 10000 }
      )
    } else {
      setStartPoint(BISHKEK)
    }
  }

  function choosePoint(coords) {
    selectDestination(coords)
  }

  function handleSelectSearchAddress(item) {
    if (!item || !Array.isArray(item.coords)) return
    setAddressQuery(item.title)
    setAddressDropdownOpen(false)
    setSearchOpen(false)
    setActiveTab('Карта')
    setIsCockpitOpen(false)
    selectDestination(item.coords)
  }

  async function handleSearchSubmit(e) {
    if (e && e.preventDefault) e.preventDefault()
    const q = addressQuery.trim()
    if (q.length < 2) return

    if (addressResults.length > 0) {
      handleSelectSearchAddress(addressResults[0])
      return
    }

    setAddressSearching(true)
    try {
      const items = await fetchBishkekAddresses(q, undefined, currentLocationRef.current)
      setAddressResults(items)
      if (items.length > 0) {
        handleSelectSearchAddress(items[0])
      } else {
        setAddressDropdownOpen(true)
      }
    } catch { } finally {
      setAddressSearching(false)
    }
  }

  // Построение популярного маршрута от местоположения пользователя
  async function handleSelectPopularRoute(destinationCoords, destinationName) {
    let start = currentLocation

    if (!start) {
      if ('geolocation' in navigator) {
        setLocating(true)
        try {
          const pos = await new Promise((resolve, reject) => {
            requestGeolocationWithFallback(resolve, reject, { highTimeout: 6000, lowTimeout: 10000 })
          })
          start = [pos.coords.latitude, pos.coords.longitude]
          setCurrentLocation(start)
        } catch {
          start = BISHKEK
        } finally {
          setLocating(false)
        }
      } else {
        start = BISHKEK
      }
    }

    setStartPoint(start)
    setMidPoint(null)
    setFinishPoint(destinationCoords)
    setIsSelectingThirdPoint(false)

    // Плавный скролл к началу карты
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function clearRoute() {
    setStartPoint(currentLocation || null)
    setMidPoint(null)
    setFinishPoint(null)
    setIsSelectingThirdPoint(false)
    setRouteCoordinates([])
    setRouteDistance(0)
    setRouteDuration(0)
    setRouteSteps([])
    setRouteSummary('')
    setRouteError('')
    setUsedBikeLanes([])
    setBikeLaneDistance(0)
    setRouteElevation({
      ascent: 0,
      descent: 0,
      minElev: 0,
      maxElev: 0,
      avgGrade: 0,
      maxGrade: 0,
      profile: [],
      segments: [],
      allSegments: [],
      coloredSegments: []
    })
    setHoveredProfilePoint(null)
    setHighlightedSegment(null)
    setShowSteps(false)
    setIsRouteSaved(false)
  }

  async function saveRoute() {
    if (!startPoint || !finishPoint || isRouteSaved) return
    setIsRouteSaved(true)

    const route = {
      id: 'rt_' + Date.now(),
      userId: currentUser?.id || 'guest',
      start: [...startPoint],
      mid: midPoint ? [...midPoint] : null,
      finish: [...finishPoint],
      distance: routeDistance,
      time: routeDuration,
      coordinates: routeCoordinates,
      steps: routeSteps,
      summary: routeSummary || 'Веломаршрут по Бишкеку',
      usedBikeLanes,
      bikeLaneDistance,
      elevation: routeElevation
    }

    if (currentUser && currentUser.id) {
      try {
        const res = await apiSaveRoute(route)
        const syncCheck = validateSyncPersistenceResponse(res, route.id)
        if (!syncCheck.valid) {
          throw new Error(syncCheck.reason || 'Сервер не подтвердил сохранение маршрута')
        }
        const stored = res?.route || route
        if (stored && stored.id) {
          await markRideSyncedExternal(currentUser.id, stored.id)
          setSavedRoutes(previous => [stored, ...previous.filter(r => r.id !== stored.id)])
          try {
            const localKey = 'veloquest_saved_routes_' + currentUser.id
            const parsedCur = JSON.parse(localStorage.getItem(localKey) || '[]')
            const cur = Array.isArray(parsedCur) ? parsedCur : []
            localStorage.setItem(localKey, JSON.stringify([stored, ...cur.filter(r => r.id !== stored.id)]))
          } catch { }
          setRouteSavedToast(true)
          setTimeout(() => setRouteSavedToast(false), 3500)
          return
        }
      } catch (err) {
        console.warn('Ошибка сохранения маршрута в БД, сохраняем локально:', err.message)
      }
    }

    // Резервное сохранение в localStorage с обязательной проверкой записи (без ложного подтверждения)
    const localKey = 'veloquest_saved_routes_' + (currentUser?.id || 'guest')
    let localSaveOk = false
    let nextRoutesList = null
    try {
      const curRaw = localStorage.getItem(localKey)
      const curList = curRaw ? JSON.parse(curRaw) : savedRoutes
      nextRoutesList = [route, ...(Array.isArray(curList) ? curList : []).filter(r => r.id !== route.id)]
      localStorage.setItem(localKey, JSON.stringify(nextRoutesList))
      localSaveOk = localStorage.getItem(localKey) !== null
    } catch {
      localSaveOk = false
    }

    if (localSaveOk && nextRoutesList) {
      setSavedRoutes(nextRoutesList)
      setRouteSavedToast(true)
      setTimeout(() => setRouteSavedToast(false), 3500)
    } else {
      setIsRouteSaved(false)
      setRouteNotice('Не удалось сохранить маршрут: сервер недоступен, а память браузера переполнена или заблокирована.')
      setTimeout(() => setRouteNotice(''), 6000)
    }
  }

  async function deleteSavedRoute(routeId) {
    const idStr = String(routeId)

    // 1. Помещаем в постоянный чёрный список удалённых, чтобы маршрут не воскресал
    try {
      const parsedDel = JSON.parse(localStorage.getItem('veloquest_deleted_routes') || '[]')
      const deletedList = Array.isArray(parsedDel) ? parsedDel : []
      if (!deletedList.includes(idStr)) {
        localStorage.setItem('veloquest_deleted_routes', JSON.stringify([...deletedList, idStr]))
      }
    } catch { }

    // 2. Немедленно удаляем из локального стейта и из localStorage соответствующего профиля
    setSavedRoutes(prev => {
      const filtered = prev.filter(r => String(r.id) !== idStr)
      try {
        if (currentUser?.id) {
          localStorage.setItem('veloquest_saved_routes_' + currentUser.id, JSON.stringify(filtered))
        } else {
          localStorage.setItem('veloquest_saved_routes_guest', JSON.stringify(filtered))
        }
      } catch { }
      return filtered
    })
    removeOfflineRideFromQueueAsync(idStr, currentUser?.id || 'guest').catch(() => { })

    // 3. Отправляем запрос на удаление на сервер
    if (currentUser && currentUser.id) {
      try {
        await apiDeleteRoute(routeId)
        loadUserStats(currentUser)
      } catch (e) {
        if (e?.status !== 404) {
          setRouteNotice(e.message || 'Удалено локально, но не удалось удалить с сервера (проверьте сеть).')
          setTimeout(() => setRouteNotice(''), 5000)
        }
      }
    }
  }

  function openSavedRoute(route) {
    if (!route) return
    if (route.coordinates && route.coordinates.length > 1) {
      skipNextRecalcRef.current = true
    }
    setIsRouteSaved(true)
    setRouteLoading(false)
    setRouteError('')
    const resolvedStart = route.start || route.coordinates?.[0] || null
    const resolvedFinish = route.finish || route.coordinates?.[route.coordinates?.length - 1] || null
    setStartPoint(resolvedStart)
    setMidPoint(route.mid || null)
    setFinishPoint(resolvedFinish)
    setIsSelectingThirdPoint(false)
    if (route.coordinates) setRouteCoordinates(route.coordinates)
    if (route.distance) setRouteDistance(route.distance)
    if (route.time) setRouteDuration(route.time)
    if (route.steps) setRouteSteps(route.steps)
    if (route.summary) setRouteSummary(route.summary)
    if (route.usedBikeLanes) setUsedBikeLanes(route.usedBikeLanes)
    if (route.bikeLaneDistance) setBikeLaneDistance(route.bikeLaneDistance)
    if (route.elevation) {
      setRouteElevation(route.elevation)
    } else if (route.coordinates && route.coordinates.length > 1) {
      fetchElevationData(route.coordinates).then(setRouteElevation)
    }
    setActiveTab('Карта')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function toggleFilter(type) {
    setFilters(previous => ({
      ...previous,
      [type]: !previous[type]
    }))
  }

  async function saveUsername() {
    const cleanNick = editName.trim()
    if (!cleanNick || cleanNick.length < 2) {
      setProfileError('Имя должно содержать минимум 2 символа.')
      return
    }
    setProfileError('')
    setProfileSavedMsg('')

    const bikeToSave = editBikeModel.trim() || 'Горный MTB'

    if (currentUser && currentUser.id) {
      try {
        const updatedUser = await apiUpdateProfile({
          userId: currentUser.id,
          name: cleanNick,
          bikeModel: bikeToSave
        })
        if (updatedUser) {
          const userWithBike = {
            ...updatedUser,
            bikeModel: updatedUser.bikeModel || bikeToSave
          }
          setCurrentUser(userWithBike)
          setUsername(userWithBike.name)
          setEditName(userWithBike.name)
          setEditBikeModel(userWithBike.bikeModel)
          try {
            localStorage.setItem('veloquest_user', JSON.stringify(userWithBike))
          } catch { }
          setProfileSavedMsg('Данные профиля и тип велосипеда сохранены! 💾')
          setTimeout(() => setProfileSavedMsg(''), 3000)
          return
        }
      } catch (e) {
        setProfileError(e.message || 'Ошибка обновления профиля')
        return
      }
    }

    const updated = currentUser
      ? { ...currentUser, name: cleanNick, bikeModel: bikeToSave }
      : { name: cleanNick, bikeModel: bikeToSave, registeredAt: new Date().toLocaleDateString('ru-RU') }

    setCurrentUser(updated)
    setUsername(cleanNick)
    setEditName(cleanNick)
    setEditBikeModel(bikeToSave)
    try {
      localStorage.setItem('veloquest_user', JSON.stringify(updated))
      setProfileSavedMsg('Данные профиля и тип велосипеда сохранены!')
      setTimeout(() => setProfileSavedMsg(''), 3000)
    } catch {
      setProfileError('Не удалось сохранить профиль локально: хранилище браузера заполнено или заблокировано.')
    }
  }

  // Обработка регистрации нового велосипедиста (Шаг 1: валидация пароля и отправка кода на Gmail)
  async function handleRegister(e) {
    if (e && e.preventDefault) e.preventDefault()
    setAuthError('')
    setAuthSuccess('')

    const cleanUser = regUsername.trim().toLowerCase()
    if (!cleanUser) {
      setAuthError('Укажите уникальный Username.')
      return
    }
    if (!/^[a-zA-Z0-9]{3,25}$/.test(cleanUser)) {
      setAuthError('Username может содержать только английские буквы и цифры от 3 до 25 символов без пробелов.')
      return
    }

    const cleanDisplay = regName.trim()
    if (!cleanDisplay || cleanDisplay.length < 2) {
      setAuthError('Пожалуйста, укажите имя в профиле от 2 символов.')
      return
    }

    if (!regEmail.trim() || !regEmail.includes('@')) {
      setAuthError('Пожалуйста, введите корректный email адрес.')
      return
    }

    if (/[а-яёА-ЯЁ]/.test(regPassword)) {
      setAuthError('Пароль не должен содержать русские буквы. Переключите раскладку на английский язык.')
      return
    }

    if (!validatePasswordStandard(regPassword)) {
      setAuthError('Пароль должен содержать минимум 8 символов, заглавную английскую букву и цифру.')
      return
    }

    setVerifyLoading(true)
    try {
      const res = await apiSendCode({
        email: regEmail.trim(),
        type: 'register',
        name: cleanDisplay,
        username: cleanUser
      })
      setVerifyCode('')
      setVerifyModalOpen(true)
      setAuthSuccess(res.message || `Письмо с проверочным кодом отправлено на ${regEmail.trim()}`)
    } catch (apiErr) {
      setAuthError(apiErr.message || 'Ошибка отправки проверочного кода')
    } finally {
      setVerifyLoading(false)
    }
  }

  // Завершение двухэтапной регистрации после ввода кода (Шаг 2)
  async function handleConfirmRegistration(e) {
    if (e && e.preventDefault) e.preventDefault()
    setAuthError('')
    setVerifyLoading(true)

    if (!verifyCode.trim() || verifyCode.trim().length < 6) {
      setAuthError('Введите 6-значный проверочный код.')
      setVerifyLoading(false)
      return
    }

    try {
      const userFromDb = await apiRegister({
        name: regName.trim(),
        username: regUsername.trim().toLowerCase(),
        email: regEmail.trim(),
        password: regPassword,
        phone: '',
        bikeModel: regBikeModel.trim(),
        code: verifyCode.trim()
      })

      if (userFromDb) {
        setCurrentUser(userFromDb)
        setUsername(userFromDb.name)
        setEditName(userFromDb.name)
        setEditBikeModel(userFromDb.bikeModel || '')
        localStorage.setItem('veloquest_user', JSON.stringify(userFromDb))
        loadUserRoutes(userFromDb)
        setAuthSuccess('Регистрация успешно завершена! Добро пожаловать в VeloQuest. 🚲')
        setVerifyModalOpen(false)
        setRegPassword('')
        setVerifyCode('')
      }
    } catch (apiErr) {
      setAuthError(apiErr.message || 'Ошибка подтверждения регистрации')
    } finally {
      setVerifyLoading(false)
    }
  }

  // Отправка проверочного кода для сброса пароля (Шаг 1 восстановления)
  async function handleSendResetCode(e) {
    if (e && e.preventDefault) e.preventDefault()
    setAuthError('')
    setAuthSuccess('')

    if (!resetEmail.trim() || !resetEmail.includes('@')) {
      setAuthError('Введите корректный email адрес.')
      return
    }

    setResetLoading(true)
    try {
      const res = await apiSendCode({ email: resetEmail.trim(), type: 'reset' })
      setResetCode('')
      setResetStep(2)
      setAuthSuccess(res.message || `Код подтверждения отправлен на ${resetEmail.trim()}!`)
    } catch (err) {
      setAuthError(err.message || 'Пользователь с таким email не найден')
    } finally {
      setResetLoading(false)
    }
  }

  // Подтверждение смены пароля по коду (Шаг 2 восстановления)
  async function handleConfirmPasswordReset(e) {
    if (e && e.preventDefault) e.preventDefault()
    setAuthError('')
    setAuthSuccess('')

    if (!resetCode.trim() || resetCode.trim().length < 6) {
      setAuthError('Введите 6-значный проверочный код.')
      return
    }

    if (/[а-яёА-ЯЁ]/.test(resetNewPassword)) {
      setAuthError('Пароль не должен содержать русские буквы. Переключите раскладку на английский язык.')
      return
    }

    if (!validatePasswordStandard(resetNewPassword)) {
      setAuthError('Новый пароль должен содержать минимум 8 символов, заглавную латинскую букву и цифру.')
      return
    }

    if (resetNewPassword !== resetRepeatPassword) {
      setAuthError('Введённые пароли не совпадают.')
      return
    }

    setResetLoading(true)
    try {
      const res = await apiResetPassword({
        email: resetEmail.trim(),
        code: resetCode.trim(),
        newPassword: resetNewPassword
      })

      if (res.ok) {
        setAuthSuccess(res.message || 'Пароль успешно обновлён! Выполните вход с новым паролем.')
        setAuthMode('login')
        setResetStep(1)
        setResetNewPassword('')
        setResetRepeatPassword('')
        setResetCode('')
      }
    } catch (err) {
      setAuthError(err.message || 'Ошибка сброса пароля')
    } finally {
      setResetLoading(false)
    }
  }

  // Финализация входа после проверки пароля (и 2FA при новом устройстве)
  function completeLoginSuccess(loggedUser, message) {
    setCurrentUser(loggedUser)
    setServerStats({
      total_distance: loggedUser.total_distance || 0,
      total_rides: loggedUser.total_rides || 0,
      total_minutes: loggedUser.total_minutes || 0,
      max_speed: loggedUser.max_speed || 0
    })
    setUsername(loggedUser.name)
    setEditName(loggedUser.name)
    setEditBikeModel(loggedUser.bikeModel || 'Горный MTB')
    localStorage.setItem('veloquest_user', JSON.stringify(loggedUser))
    loadUserRoutes(loggedUser)
    loadUserStats(loggedUser)
    loadTrustedDevices(loggedUser)
    setAuthSuccess(message)
    setRegPassword('')

    // Автомиграция маршрутов, сохранённых в гостевом режиме
    try {
      const guestRoutes = JSON.parse(localStorage.getItem('veloquest_saved_routes_guest') || '[]')
      if (Array.isArray(guestRoutes) && guestRoutes.length > 0) {
        for (const r of guestRoutes) {
          apiSaveRoute(r).catch(() => { })
        }
        localStorage.removeItem('veloquest_saved_routes_guest')
        loadUserRoutes(loggedUser)
        loadUserStats(loggedUser)
      }
    } catch { }
  }

  // Обработка входа существующего пользователя из базы данных SQLite
  async function handleLogin(emailOrEvent, passwordArg = null) {
    if (emailOrEvent && emailOrEvent.preventDefault) emailOrEvent.preventDefault()
    setAuthError('')
    setAuthSuccess('')

    const emailVal = typeof emailOrEvent === 'string' ? emailOrEvent.trim() : regEmail.trim()
    const passVal = typeof passwordArg === 'string' ? passwordArg : regPassword

    if (!emailVal) {
      setAuthError('Введите email или никнейм для входа.')
      return
    }
    if (!passVal) {
      setAuthError('Введите пароль.')
      return
    }

    setLoginLoading(true)
    try {
      const loginRes = await apiLogin({
        email: emailVal,
        password: passVal
      })

      if (loginRes && loginRes.requires2FA) {
        setTwoFactorChallenge({
          challengeToken: loginRes.challengeToken,
          email: emailVal,
          maskedEmail: loginRes.maskedEmail || emailVal,
          deviceName: loginRes.deviceName || 'Новое устройство'
        })
        setTwoFactorCode('')
        setTwoFactorError('')
        setTwoFactorInfo(loginRes.message || '')
        return
      }

      const loggedUser = loginRes?.user || loginRes
      if (loggedUser && loggedUser.id) {
        completeLoginSuccess(
          loggedUser,
          `С возвращением, ${loggedUser.name}! Все маршруты загружены.`
        )
        return
      }
    } catch (loginErr) {
      setAuthError(loginErr.message || 'Не удалось войти в аккаунт')
    } finally {
      setLoginLoading(false)
    }
  }

  // Подтверждение 2FA-кода при входе с нового устройства
  async function handleConfirm2FA(codeOrEvent, trustDeviceArg = true) {
    if (codeOrEvent && codeOrEvent.preventDefault) codeOrEvent.preventDefault()
    if (!twoFactorChallenge) return

    setTwoFactorError('')
    setTwoFactorInfo('')

    const cleanCode = (typeof codeOrEvent === 'string' ? codeOrEvent : twoFactorCode).trim()
    if (cleanCode.length < 6) {
      setTwoFactorError('Введите 6-значный код из письма.')
      return
    }

    setTwoFactorLoading(true)
    try {
      const loggedUser = await apiVerify2FA({
        challengeToken: twoFactorChallenge.challengeToken,
        code: cleanCode,
        trustDevice: trustDeviceArg !== false
      })

      if (loggedUser) {
        setTwoFactorChallenge(null)
        setTwoFactorCode('')
        setTwoFactorError('')
        setTwoFactorInfo('')
        completeLoginSuccess(
          loggedUser,
          `Устройство подтверждено! С возвращением, ${loggedUser.name}.`
        )
      }
    } catch (err) {
      setTwoFactorError(err.message || 'Неверный код подтверждения')
    } finally {
      setTwoFactorLoading(false)
    }
  }

  // Повторная отправка 2FA-кода на почту
  async function handleResend2FA() {
    if (!twoFactorChallenge) return
    setTwoFactorError('')
    setTwoFactorInfo('')
    setTwoFactorLoading(true)
    try {
      const res = await apiResend2FA({ challengeToken: twoFactorChallenge.challengeToken })
      setTwoFactorInfo(res.message || 'Новый код отправлен на вашу почту.')
    } catch (err) {
      setTwoFactorError(err.message || 'Не удалось отправить код повторно')
    } finally {
      setTwoFactorLoading(false)
    }
  }

  // Выход из профиля с отзывом серверной сессии и очисткой приватного кэша
  async function handleLogout() {
    try {
      await apiLogout()
    } catch { }
    const exitingUserId = currentUser?.id
    setCurrentUser(null)
    setServerStats(null)
    setTrustedDevices([])
    setUsername('Велосипедист')
    setEditName('Велосипедист')
    setEditBikeModel('Горный MTB')
    setSavedRoutes([])
    try {
      localStorage.removeItem('veloquest_user')
      localStorage.removeItem('veloquest_active_ride')
      localStorage.removeItem('veloquest_deleted_routes')
      localStorage.removeItem('vq_offline_rides_queue')
      if (exitingUserId) {
        localStorage.removeItem('veloquest_saved_routes_' + exitingUserId)
        localStorage.removeItem('veloquest_stats_' + exitingUserId)
        // Очередь отложенной синхронизации при наличии неподтверждённых записей изолируется за аккаунтом,
        // а гостевые и прочие приватные кэши очищаются
      }
      clearOfflineRideQueue('guest')
      setPendingSyncCount(0)
    } catch { }
    setRestoredRideToast(false)
    setAuthMode('login')
    setAuthSuccess('')
    setAuthError('')
  }

  const startTracking = useCallback((isResume = false) => {
    if (!navigator.geolocation) {
      setLocationError('Браузер не поддерживает геолокацию.')
      return
    }
    if (watchIdRef.current !== null && isResume) {
      // Prevent duplicate concurrent GPS subscriptions if watcher is already active
      return
    }
    finishingRideRef.current = false
    setTracking(true)
    setSpeed(0)
    setStopConfirming(false)
    lastGpsFixAtRef.current = Date.now()

    if (!isResume) {
      activeRideIdRef.current = `ride_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      setMaxSpeed(0)
      setRideSeconds(0)
      setMovingSeconds(0)
      setPausedSeconds(0)
      setRideDistanceKm(0)
      setPrevPos(null)
      setPrevTime(null)
      prevPosRef.current = null
      prevTimeRef.current = null
      isMovingNowRef.current = false
      recentSpeedsRef.current = []
      setRecordedTrack([])
    } else {
      if (!activeRideIdRef.current) {
        activeRideIdRef.current = `ride_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
      }
      prevTimeRef.current = Date.now()
      isMovingNowRef.current = false
    }

    // Если уже был активный watchPosition — аккуратно останавливаем его перед новым запуском
    if (watchIdRef.current !== null) {
      try {
        navigator.geolocation.clearWatch(watchIdRef.current)
      } catch { }
      watchIdRef.current = null
    }

    // 1. При холодном старте сразу определяем текущее местоположение (с откатом на сетевую геолокацию)
    if (!isResume) {
      requestGeolocationWithFallback(
        pos => {
          const startCoords = [pos.coords.latitude, pos.coords.longitude]
          setLocationError('')
          setCurrentLocation(startCoords)
          setRecordedTrack(track => (track.length === 0 ? [startCoords] : track))
          if (!prevPosRef.current) {
            setPrevPos(startCoords)
            setPrevTime(Date.now())
            prevPosRef.current = startCoords
            prevTimeRef.current = Date.now()
          }
        },
        err => {
          if (err?.code === 1) {
            setLocationError('Разреши браузеру доступ к геолокации для ведения по маршруту.')
          }
        },
        { highTimeout: 8000, lowTimeout: 12000 }
      )
    }

    // 2. Непрерывное отслеживание движения и отрисовка маршрута в реальном времени
    const startWatch = highAccuracy => {
      if (watchIdRef.current !== null) {
        try {
          navigator.geolocation.clearWatch(watchIdRef.current)
        } catch { }
        watchIdRef.current = null
      }

      try {
        const id = navigator.geolocation.watchPosition(
          pos => {
            const coords = [pos.coords.latitude, pos.coords.longitude]
            const accuracy = typeof pos.coords.accuracy === 'number' ? pos.coords.accuracy : 0
            const now = Date.now()
            const fixTs = Number.isFinite(pos.timestamp) && pos.timestamp > 0 && pos.timestamp <= now + 5000 ? pos.timestamp : now
            const lastPos = prevPosRef.current
            const lastTime = prevTimeRef.current

            lastGpsFixAtRef.current = now

            const sample = evaluateGpsSample({
              prevCoord: lastPos,
              prevTimestamp: lastTime,
              nextCoord: coords,
              nextTimestamp: fixTs,
              accuracyM: accuracy,
              sensorSpeedMs: pos.coords.speed,
              recentSpeedsKmh: recentSpeedsRef.current,
              nowMs: now
            })

            setGpsAccuracyM(accuracy > 0 ? accuracy : null)
            setGpsStatus(sample.gpsStatus || 'weak')

            if (sample.ignored) {
              return
            }

            setLocationError('')
            setCurrentLocation(coords)

            // Автоматическое перестроение маршрута при сходе с трека (> 55 м)
            if (routeCoordinatesRef.current.length >= 2 && accuracy <= 50) {
              const offKm = getClosestDistanceToRouteKm(routeCoordinatesRef.current, coords)
              if (offKm > 0.055) {
                offRouteCountRef.current += 1
                if (offRouteCountRef.current >= 2 && now - lastRerouteAtRef.current > 15000) {
                  lastRerouteAtRef.current = now
                  offRouteCountRef.current = 0
                  setStartPoint(coords)
                  setMidPoint(null)
                  setRouteNotice('Отклонение от маршрута — перестраиваем путь...')
                  setTimeout(() => setRouteNotice(''), 5000)
                }
              } else {
                offRouteCountRef.current = 0
              }
            }

            if (sample.isSpike) {
              setSpeed(0)
              isMovingNowRef.current = false
              return
            }

            isMovingNowRef.current = Boolean(sample.isMoving)

            if (sample.isMoving) {
              setRecordedTrack(track => {
                if (track.length === 0) return [coords]
                const last = track[track.length - 1]
                const d = calculateDistance(last, coords)
                if (d >= 0.004) {
                  return [...track, coords]
                }
                return track
              })

              if (lastPos && lastTime && sample.deltaKm > 0) {
                setRideDistanceKm(d => d + sample.deltaKm)
              }

              setSpeed(sample.speedKmh)
              if (sample.speedKmh > 0) {
                recentSpeedsRef.current = [...recentSpeedsRef.current.slice(-4), sample.speedKmh]
                setMaxSpeed(m => Math.max(m, sample.speedKmh))
              }

              if (
                typeof pos.coords.heading === 'number' &&
                !Number.isNaN(pos.coords.heading) &&
                (pos.coords.speed || 0) >= 1.2
              ) {
                setGpsHeadingDeg(pos.coords.heading)
              } else if (lastPos && sample.deltaKm >= 0.008) {
                setGpsHeadingDeg(calculateBearingDeg(lastPos, coords))
              }
            } else {
              // Остановка велосипедиста — не накручиваем дистанцию из-за дрейфа GPS
              setSpeed(0)
            }

            // Продвигаем опорную точку только когда накоплено реальное смещение или подтверждена холодная/долгая пауза;
            // иначе удерживаем якорь, чтобы медленное движение (~3..16 км/ч без coords.speed) не терялось
            if (sample.advanceAnchor !== false) {
              prevPosRef.current = coords
              prevTimeRef.current = fixTs
              setPrevPos(coords)
              setPrevTime(fixTs)
            }
          },
          err => {
            if (highAccuracy && (err?.code === 2 || err?.code === 3)) {
              startWatch(false)
              return
            }
            console.warn('Ошибка watchPosition:', err)
            setGpsStatus('none')
            if (err?.code === 1) {
              setLocationError('Разреши браузеру доступ к геолокации для ведения по маршруту.')
            }
          },
          highAccuracy
            ? { enableHighAccuracy: true, timeout: 15000, maximumAge: 1500 }
            : { enableHighAccuracy: false, timeout: 20000, maximumAge: 10000 }
        )
        watchIdRef.current = id
        setWatchId(id)
      } catch (e) {
        console.warn('Ошибка запуска watchPosition:', e)
      }
    }

    startWatch(true)
  }, [])

  // Сброс и отмена активной поездки
  const cancelActiveRide = useCallback(() => {
    if (watchIdRef.current !== null) {
      try {
        navigator.geolocation.clearWatch(watchIdRef.current)
      } catch { }
      watchIdRef.current = null
    }
    setWatchId(null)
    setTracking(false)
    setGpsHeadingDeg(null)
    setSpeed(0)
    setMaxSpeed(0)
    setRideSeconds(0)
    setMovingSeconds(0)
    setPausedSeconds(0)
    setRideDistanceKm(0)
    setPrevPos(null)
    setPrevTime(null)
    prevTimeRef.current = null
    prevPosRef.current = null
    activeRideIdRef.current = ''
    isMovingNowRef.current = false
    recentSpeedsRef.current = []
    setRecordedTrack([])
    setStopConfirming(false)
    setRestoredRideToast(false)
    try {
      localStorage.removeItem('veloquest_active_ride')
    } catch { }
  }, [])

  // Очистка геолокации при размонтировании компонента
  useEffect(() => {
    return () => {
      if (watchIdRef.current !== null) {
        try {
          navigator.geolocation.clearWatch(watchIdRef.current)
        } catch { }
        watchIdRef.current = null
      }
    }
  }, [])

  // Восстановление активной поездки при перезагрузке страницы (строго 1 раз при старте)
  useEffect(() => {
    if (restoredSessionRef.current) return
    restoredSessionRef.current = true

    try {
      const savedRideStr = localStorage.getItem('veloquest_active_ride')
      if (savedRideStr) {
        const savedRide = JSON.parse(savedRideStr)
        // Проверяем актуальность сессии (не старше 24 часов)
        if (savedRide && savedRide.timestamp && (Date.now() - savedRide.timestamp < 24 * 3600 * 1000)) {
          if (Array.isArray(savedRide.recordedTrack) && savedRide.recordedTrack.length > 0) {
            setRecordedTrack(savedRide.recordedTrack)
          }
          if (savedRide.rideId) activeRideIdRef.current = savedRide.rideId
          if (typeof savedRide.rideSeconds === 'number' && savedRide.rideSeconds > 0) {
            setRideSeconds(savedRide.rideSeconds)
          }
          if (typeof savedRide.movingSeconds === 'number' && savedRide.movingSeconds > 0) {
            setMovingSeconds(savedRide.movingSeconds)
          }
          if (typeof savedRide.pausedSeconds === 'number' && savedRide.pausedSeconds > 0) {
            setPausedSeconds(savedRide.pausedSeconds)
          }
          if (typeof savedRide.rideDistanceKm === 'number' && savedRide.rideDistanceKm > 0) {
            setRideDistanceKm(savedRide.rideDistanceKm)
          }
          if (typeof savedRide.maxSpeed === 'number' && savedRide.maxSpeed > 0) {
            setMaxSpeed(savedRide.maxSpeed)
          }
          if (savedRide.prevPos) {
            setPrevPos(savedRide.prevPos)
            prevPosRef.current = savedRide.prevPos
          }
          if (savedRide.isCockpitOpen) {
            setIsCockpitOpen(true)
          }
          if (savedRide.startPoint && savedRide.finishPoint && Array.isArray(savedRide.routeCoordinates) && savedRide.routeCoordinates.length > 1) {
            skipNextRecalcRef.current = true
          }
          if (savedRide.startPoint) setStartPoint(savedRide.startPoint)
          if (savedRide.midPoint) setMidPoint(savedRide.midPoint)
          if (savedRide.finishPoint) setFinishPoint(savedRide.finishPoint)
          if (savedRide.routeCoordinates && savedRide.routeCoordinates.length > 0) {
            setRouteCoordinates(savedRide.routeCoordinates)
          }
          if (savedRide.routeDistance) setRouteDistance(savedRide.routeDistance)
          if (savedRide.routeDuration) setRouteDuration(savedRide.routeDuration)
          if (savedRide.routeSteps) setRouteSteps(savedRide.routeSteps)
          if (savedRide.routeSummary) setRouteSummary(savedRide.routeSummary)
          if (savedRide.usedBikeLanes) setUsedBikeLanes(savedRide.usedBikeLanes)
          if (savedRide.bikeLaneDistance) setBikeLaneDistance(savedRide.bikeLaneDistance)
          if (savedRide.routeElevation) setRouteElevation(savedRide.routeElevation)

          if (savedRide.tracking) {
            startTracking(true)
            setRestoredRideToast(true)
            setTimeout(() => setRestoredRideToast(false), 7000)
          }
        } else {
          localStorage.removeItem('veloquest_active_ride')
        }
      }
    } catch (e) {
      console.warn('Ошибка восстановления активной поездки:', e)
    }
  }, [startTracking])

  // Сохранение активной сессии поездки в localStorage, чтобы при перезагрузке ничего не стёрлось
  useEffect(() => {
    if (tracking || (recordedTrack.length > 0 && rideSeconds > 0)) {
      try {
        const payload = {
          rideId: activeRideIdRef.current || '',
          tracking,
          isCockpitOpen,
          rideSeconds,
          movingSeconds,
          pausedSeconds,
          rideDistanceKm,
          maxSpeed,
          recordedTrack,
          prevPos,
          startPoint,
          midPoint,
          finishPoint,
          routeCoordinates,
          routeDistance,
          routeDuration,
          routeSteps,
          routeSummary,
          usedBikeLanes,
          bikeLaneDistance,
          routeElevation,
          timestamp: Date.now()
        }
        localStorage.setItem('veloquest_active_ride', JSON.stringify(payload))
      } catch (e) { }
    }
  }, [
    tracking,
    isCockpitOpen,
    rideSeconds,
    movingSeconds,
    pausedSeconds,
    rideDistanceKm,
    maxSpeed,
    recordedTrack,
    prevPos,
    startPoint,
    midPoint,
    finishPoint,
    routeCoordinates,
    routeDistance,
    routeDuration,
    routeSteps,
    routeSummary,
    usedBikeLanes,
    bikeLaneDistance,
    routeElevation
  ])

  // Сохранение перед закрытием/перезагрузкой страницы
  useEffect(() => {
    const handleSaveBeforeUnload = () => {
      if (tracking || (recordedTrack.length > 0 && rideSeconds > 0)) {
        try {
          const payload = {
            rideId: activeRideIdRef.current || '',
            tracking,
            isCockpitOpen,
            rideSeconds,
            movingSeconds,
            pausedSeconds,
            rideDistanceKm,
            maxSpeed,
            recordedTrack,
            prevPos,
            startPoint,
            midPoint,
            finishPoint,
            routeCoordinates,
            routeDistance,
            routeDuration,
            routeSteps,
            routeSummary,
            usedBikeLanes,
            bikeLaneDistance,
            routeElevation,
            timestamp: Date.now()
          }
          localStorage.setItem('veloquest_active_ride', JSON.stringify(payload))
        } catch (e) { }
      }
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handleSaveBeforeUnload()
      } else if (document.visibilityState === 'visible' && tracking) {
        prevTimeRef.current = Date.now()
        lastGpsFixAtRef.current = Date.now()
      }
    }
    window.addEventListener('beforeunload', handleSaveBeforeUnload)
    window.addEventListener('pagehide', handleSaveBeforeUnload)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      window.removeEventListener('beforeunload', handleSaveBeforeUnload)
      window.removeEventListener('pagehide', handleSaveBeforeUnload)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [
    tracking,
    isCockpitOpen,
    rideSeconds,
    movingSeconds,
    pausedSeconds,
    rideDistanceKm,
    maxSpeed,
    recordedTrack,
    prevPos,
    startPoint,
    midPoint,
    finishPoint,
    routeCoordinates,
    routeDistance,
    routeDuration,
    routeSteps,
    routeSummary,
    usedBikeLanes,
    bikeLaneDistance,
    routeElevation
  ])

  // Защита от случайного нажатия: СТОП требует 2 нажатий
  function handleStopClick() {
    if (!stopConfirming) {
      setStopConfirming(true)
      if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current)
      stopTimeoutRef.current = setTimeout(() => {
        setStopConfirming(false)
      }, 3500)
      return
    }

    if (stopTimeoutRef.current) clearTimeout(stopTimeoutRef.current)
    setStopConfirming(false)
    finishAndSaveRide()
  }

  // Завершение и автоматическое сохранение пройденного маршрута с защитой от дублей и офлайн-очередью
  async function finishAndSaveRide() {
    if (finishingRideRef.current) return
    finishingRideRef.current = true
    isMovingNowRef.current = false

    if (watchIdRef.current !== null) {
      try {
        navigator.geolocation.clearWatch(watchIdRef.current)
      } catch { }
      watchIdRef.current = null
    }
    if (watchId !== null) {
      try {
        navigator.geolocation.clearWatch(watchId)
      } catch { }
    }
    setWatchId(null)
    setTracking(false)
    setSpeed(0)

    const trackPoints = recordedTrack
    // В статистику и историю идёт ТОЛЬКО реально пройденное в движении GPS расстояние
    const totalDist = rideDistanceKm > 0
      ? parseFloat(rideDistanceKm.toFixed(2))
      : 0

    const activeDurSec = movingSeconds > 0 ? movingSeconds : rideSeconds
    const totalMinutes = Math.max(1, Math.round(activeDurSec / 60))
    const nowTimeStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    const nowDateStr = new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })
    const rideId = activeRideIdRef.current || `ride_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
    activeRideIdRef.current = ''

    const clearActiveSnapshot = () => {
      try {
        localStorage.removeItem('veloquest_active_ride')
      } catch { }
    }

    if (totalDist >= 0.03 && trackPoints.length >= 2) {
      const startP = trackPoints[0] || currentLocation || BISHKEK
      const finishP = trackPoints[trackPoints.length - 1] || currentLocation || BISHKEK
      const currentMaxSpeed = Math.round(maxSpeed || 0)

      const savedRide = {
        id: rideId,
        userId: currentUser?.id || 'guest',
        start: startP,
        mid: null,
        finish: finishP,
        distance: totalDist,
        time: totalMinutes,
        maxSpeed: currentMaxSpeed,
        coordinates: trackPoints.length > 0 ? trackPoints : [startP, finishP],
        steps: [],
        summary: `Заезд (${nowDateStr} в ${nowTimeStr}) · макс. ${currentMaxSpeed} км/ч`,
        usedBikeLanes: [],
        bikeLaneDistance: 0,
        elevation: null,
        createdAt: new Date().toISOString()
      }

      if (currentUser && currentUser.id) {
        try {
          const dbSaved = await apiSaveRoute(savedRide)
          const syncCheck = validateSyncPersistenceResponse(dbSaved, savedRide.id)
          if (!syncCheck.valid) {
            throw new Error(syncCheck.reason || 'Сервер не подтвердил сохранение поездки')
          }
          const actualRide = dbSaved?.route || savedRide
          await markRideSyncedExternal(currentUser.id, actualRide.id)
          setSavedRoutes(prev => [actualRide, ...prev.filter(r => r.id !== actualRide.id)])
          try {
            const localKey = 'veloquest_saved_routes_' + currentUser.id
            const parsedLocal = JSON.parse(localStorage.getItem(localKey) || '[]')
            const currentLocal = Array.isArray(parsedLocal) ? parsedLocal : []
            localStorage.setItem(localKey, JSON.stringify([actualRide, ...currentLocal.filter(r => r.id !== actualRide.id)]))
          } catch { }
          clearActiveSnapshot()
          loadUserStats(currentUser)
          setRideSavedModal({
            distance: totalDist,
            time: totalMinutes,
            seconds: rideSeconds,
            maxSpeed: maxSpeed,
            savedOffline: false
          })
          return
        } catch (err) {
          console.warn('Нет подтверждения сохранения от сервера — переводим заезд в надёжную офлайн-очередь:', err.message)
          const qRes = await enqueueOfflineRideAsync(savedRide, currentUser.id)
          if (qRes.ok && qRes.verified) {
            setPendingSyncCount(qRes.count)
            setSavedRoutes(prev => [savedRide, ...prev.filter(r => r.id !== savedRide.id)])
            try {
              const localKey = 'veloquest_saved_routes_' + currentUser.id
              const parsedLocal = JSON.parse(localStorage.getItem(localKey) || '[]')
              const currentLocal = Array.isArray(parsedLocal) ? parsedLocal : []
              localStorage.setItem(localKey, JSON.stringify([savedRide, ...currentLocal.filter(r => r.id !== savedRide.id)]))
            } catch { }
            clearActiveSnapshot()
            setRideSavedModal({
              distance: totalDist,
              time: totalMinutes,
              seconds: rideSeconds,
              maxSpeed: maxSpeed,
              savedOffline: true
            })
            return
          }
          // Оба канала (сервер и локальная очередь) отказали — НЕ показываем ложный успех и НЕ удаляем активную поездку!
          setUnsavedRideFallback({ ride: savedRide, error: qRes.error || err.message || 'Ошибка записи данных' })
          return
        }
      } else {
        const qRes = await enqueueOfflineRideAsync(savedRide, 'guest')
        let localGuestOk = false
        try {
          const localKey = 'veloquest_saved_routes_guest'
          const currentLocal = JSON.parse(localStorage.getItem(localKey) || '[]')
          const nextGuest = [savedRide, ...(Array.isArray(currentLocal) ? currentLocal : []).filter(r => r.id !== savedRide.id)]
          localStorage.setItem(localKey, JSON.stringify(nextGuest))
          localGuestOk = localStorage.getItem(localKey) !== null
        } catch {
          localGuestOk = false
        }
        if (qRes.ok || localGuestOk) {
          setSavedRoutes(prev => [savedRide, ...prev.filter(r => r.id !== savedRide.id)])
          clearActiveSnapshot()
          setRideSavedModal({
            distance: totalDist,
            time: totalMinutes,
            seconds: rideSeconds,
            maxSpeed: maxSpeed,
            savedOffline: true
          })
        } else {
          setUnsavedRideFallback({ ride: savedRide, error: qRes.error || 'Локальное хранилище переполнено или недоступно' })
        }
      }
    } else {
      // Если движения не было (< 30 м), не засоряем статистику и сбрасываем счётчик поездки
      clearActiveSnapshot()
      setRideSeconds(0)
      setRideDistanceKm(0)
      setMaxSpeed(0)
      setPrevPos(null)
      setPrevTime(null)
      prevPosRef.current = null
      prevTimeRef.current = null
      setRecordedTrack([])
    }
  }

  function stopTracking() {
    handleStopClick()
  }

  return (
    <div className="app">

      {/* Нижняя навигация — только на мобильных */}
      <nav className="bottom-nav">
        {NAV_ITEMS.map(item => {
          const Icon = item.icon
          return (
            <button
              key={item.key}
              className={`bottom-nav-item ${activeTab === item.key ? 'active' : ''}`}
              onClick={() => {
                if (item.key === 'Спидометр') {
                  setIsCockpitOpen(true)
                } else {
                  setIsCockpitOpen(false)
                }
                setActiveTab(item.key)
              }}
            >
              <Icon size={20} strokeWidth={activeTab === item.key ? 2.2 : 1.6} />
              <span>{item.label}</span>
            </button>
          )
        })}
      </nav>

      <main className="main">

        <header className="topbar">
          <div className="topbar-left">
            <div className="brand" onClick={() => setActiveTab('Карта')}>
              <div className="brand-icon">
                <Bike size={20} strokeWidth={2.5} />
              </div>
              <div className="brand-title">
                <h2>Velo<span>Quest</span></h2>
              </div>
            </div>

            <nav className="topbar-nav">
              {NAV_ITEMS.map(item => {
                const Icon = item.icon
                const isActive = activeTab === item.key
                return (
                  <button
                    key={item.key}
                    className={`topbar-nav-btn ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      if (item.key === 'Спидометр') {
                        setIsCockpitOpen(true)
                      } else {
                        setIsCockpitOpen(false)
                      }
                      setActiveTab(item.key)
                    }}
                  >
                    <Icon size={16} strokeWidth={isActive ? 2.2 : 1.8} />
                    <span>{item.label}</span>
                  </button>
                )
              })}
            </nav>
          </div>

          <div className="topbar-right">
            <div className="topbar-city">
              <MapPin size={14} />
              <span>Бишкек</span>
            </div>
            <button
              ref={searchToggleRef}
              type="button"
              className={`topbar-search-toggle-btn ${searchOpen ? 'active' : ''}`}
              onClick={() => setSearchOpen(prev => !prev)}
              title="Поиск адреса в Бишкеке"
              aria-label="Поиск адреса в Бишкеке"
            >
              <Search size={15} />
            </button>
            <button
              type="button"
              className="topbar-theme-btn"
              onClick={toggleTheme}
              title={theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'}
              aria-label="Переключить тему оформления"
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>
            <button
              type="button"
              className={`topbar-wake-pill ${keepScreenAwake ? 'active' : ''}`}
              onClick={() => setKeepScreenAwake(prev => !prev)}
              title={keepScreenAwake ? 'Экран не гаснет' : 'Автоотключение экрана'}
            >
              <SunMedium size={14} />
              <span className="wake-pill-text">{keepScreenAwake ? 'Экран' : 'Авто'}</span>
            </button>
            <div className="topbar-user" onClick={() => setActiveTab('Профиль')}>
              <User size={14} />
              <span>{username}</span>
            </div>
            <button
              className={`hamburger ${menuOpen ? 'open' : ''}`}
              onClick={() => setMenuOpen(prev => !prev)}
              aria-label="Меню навигации"
            >
              <span></span>
              <span></span>
              <span></span>
            </button>
          </div>
        </header>

        {/* Выдвижной поисковик по точным адресам Бишкека */}
        {searchOpen && (
          <div className="topbar-search-popover" ref={searchBoxRef}>
            <form onSubmit={handleSearchSubmit} className="topbar-search-form">
              <Search size={16} className="topbar-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="topbar-search-input"
                placeholder="Поиск улицы или дома (напр.: Чуй 155, 7 мкр 14)..."
                value={addressQuery}
                onFocus={() => {
                  if (addressResults.length > 0 || addressQuery.trim().length >= 2) {
                    setAddressDropdownOpen(true)
                  }
                }}
                onChange={e => {
                  setAddressQuery(e.target.value)
                  if (e.target.value.trim().length >= 2) {
                    setAddressDropdownOpen(true)
                  } else {
                    setAddressDropdownOpen(false)
                  }
                }}
              />
              {addressSearching ? (
                <Loader2 size={15} className="spin-icon topbar-search-spinner" />
              ) : addressQuery ? (
                <button
                  type="button"
                  className="topbar-search-clear"
                  onClick={() => {
                    setAddressQuery('')
                    setAddressResults([])
                    setAddressDropdownOpen(false)
                    searchInputRef.current?.focus()
                  }}
                  aria-label="Очистить поиск"
                >
                  <X size={13} />
                </button>
              ) : null}
              <button
                type="button"
                className="topbar-search-close-btn"
                onClick={() => {
                  setSearchOpen(false)
                  setAddressDropdownOpen(false)
                }}
                aria-label="Закрыть поиск"
              >
                <X size={15} />
              </button>
            </form>

            {addressDropdownOpen && addressQuery.trim().length >= 2 && (
              <div className="topbar-search-dropdown">
                {addressSearching && addressResults.length === 0 ? (
                  <div className="topbar-search-status">Поиск адресов в Бишкеке...</div>
                ) : addressResults.length === 0 ? (
                  <div className="topbar-search-status">Адрес в Бишкеке не найден</div>
                ) : (
                  addressResults.map(item => (
                    <button
                      key={item.id}
                      type="button"
                      className="topbar-search-item"
                      onClick={() => handleSelectSearchAddress(item)}
                    >
                      <MapPin size={15} className="topbar-search-pin" />
                      <div className="topbar-search-item-text">
                        <strong>{item.title}</strong>
                        <small>{item.subtitle}</small>
                      </div>
                      <ChevronRight size={15} className="topbar-search-go" />
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
        )}

        {menuOpen && (
          <div className="dropdown-nav" onClick={() => setMenuOpen(false)}>
            {NAV_ITEMS.map(item => {
              const Icon = item.icon
              return (
                <button
                  key={item.key}
                  className={`dropdown-nav-item ${activeTab === item.key ? 'active' : ''}`}
                  onClick={() => {
                    if (item.key === 'Спидометр') {
                      setIsCockpitOpen(true)
                    } else {
                      setIsCockpitOpen(false)
                    }
                    setActiveTab(item.key)
                  }}
                >
                  <Icon size={16} /> {item.label}
                </button>
              )
            })}
          </div>
        )}

        <div className="content">

          {activeTab === 'Карта' && (
            <>
              <div className="map-tools">

                <section className="map-panel">
                  <div className="map-panel-header-desktop">
                    <h3>Велонавигатор Бишкек</h3>
                    <span className="map-panel-badge">Только велопути</span>
                  </div>

                  {!isOnline && (
                    <div className="vq-alert info" style={{ marginBottom: 10 }}>
                      <Wifi size={15} />
                      <span>Нет подключения к интернету: активная поездка сохраняется локально. Новые маршруты требуют сети.</span>
                    </div>
                  )}

                  {pendingSyncCount > 0 && isOnline && (
                    <div className="vq-alert info" style={{ marginBottom: 10 }}>
                      <Loader2 size={14} className="spin" />
                      <span>Ожидает синхронизации поездок: {pendingSyncCount}</span>
                    </div>
                  )}

                  {(syncAlertMsg || quarantineSyncCount > 0) && (
                    <div className="vq-alert error" style={{ marginBottom: 10, flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
                      <span>{syncAlertMsg || `Поездки с ошибкой синхронизации: ${quarantineSyncCount}`}</span>
                      <button
                        type="button"
                        className="grey-button"
                        style={{ padding: '6px 10px', fontSize: 12 }}
                        onClick={async () => {
                          try {
                            const payload = await exportOfflineRidesPayload(currentUser?.id || 'guest')
                            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
                            const url = URL.createObjectURL(blob)
                            const a = document.createElement('a')
                            a.href = url
                            a.download = `veloquest-offline-rides-${Date.now()}.json`
                            a.click()
                            setTimeout(() => URL.revokeObjectURL(url), 1000)
                          } catch { }
                        }}
                      >
                        Скачать несинхронизированные поездки (JSON)
                      </button>
                    </div>
                  )}

                  {mapTilesWarning && (
                    <div className="vq-alert error" style={{ marginBottom: 10 }}>
                      <AlertTriangle size={15} />
                      <span>{mapTilesWarning}</span>
                    </div>
                  )}

                  {locationError && (
                    <p className="location-error">{locationError}</p>
                  )}

                  {routeNotice && (
                    <div className="vq-alert info" style={{ marginBottom: 10 }}>
                      <Navigation size={15} />
                      <span>{routeNotice}</span>
                    </div>
                  )}

                  <div className="route-mode-switch" role="group" aria-label="Режим веломаршрута">
                    {ROUTE_MODES.map(m => (
                      <button
                        key={m.id}
                        type="button"
                        className={`route-mode-pill ${routeMode === m.id ? 'active' : ''}`}
                        onClick={() => setRouteMode(m.id)}
                        title={m.desc}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  <div className="map-quick-actions">
                    <button
                      type="button"
                      className="green-button locate-compact-btn"
                      onClick={handleLocateMe}
                      disabled={locating}
                      title="Обновить местоположение"
                    >
                      <Locate size={15} />
                      <span>{locating ? 'Ищем...' : 'Моё местоположение'}</span>
                    </button>

                    {finishPoint && (
                      <button
                        type="button"
                        className="grey-button reset-pill-btn"
                        onClick={clearRoute}
                      >
                        <Trash2 size={14} />
                        <span>Сбросить</span>
                      </button>
                    )}
                  </div>

                  {!finishPoint && !routeLoading && !routeError && (
                    <>
                      {showOnboardingHint && (
                        <div className="vq-onboarding-hint" role="region" aria-label="Быстрый старт">
                          <div className="vq-onboarding-head">
                            <strong>Как построить веломаршрут</strong>
                            <button
                              type="button"
                              className="vq-onboarding-dismiss"
                              onClick={() => {
                                setShowOnboardingHint(false)
                                try { localStorage.setItem('vq_onboarding_done', '1') } catch { }
                              }}
                              aria-label="Скрыть подсказку"
                            >
                              Понятно
                            </button>
                          </div>
                          <ol className="vq-onboarding-steps">
                            <li>Нажмите на карту или найдите дом в поиске</li>
                            <li>Выберите профиль: Велодорожки, Комфортный или Быстрый</li>
                            <li>Нажмите «Поехали» — регистрация не требуется</li>
                          </ol>
                        </div>
                      )}
                      <div className="map-empty-guide">
                        <p>Нажмите на карту или найдите улицу и дом через поиск сверху — мы построим оптимальный веломаршрут с учётом велодорожек и рельефа.</p>
                        <button
                          type="button"
                          className="vq-btn-secondary map-open-search-btn"
                          onClick={() => {
                            setSearchOpen(true)
                            setTimeout(() => searchInputRef.current?.focus(), 60)
                          }}
                        >
                          <Search size={15} />
                          <span>Найти адрес в Бишкеке</span>
                        </button>
                      </div>
                    </>
                  )}

                  {/* Кнопка добавления или удаления 3-й точки при готовом маршруте */}
                  {finishPoint && !midPoint && (
                    <button
                      type="button"
                      className="grey-button add-waypoint-btn"
                      onClick={() => {
                        setMidPoint(finishPoint)
                        setFinishPoint(null)
                        setIsSelectingThirdPoint(true)
                      }}
                    >
                      <Plus size={14} /> Добавить 3-ю точку
                    </button>
                  )}

                  {finishPoint && midPoint && (
                    <button
                      type="button"
                      className="grey-button remove-waypoint-btn"
                      onClick={() => {
                        setFinishPoint(midPoint)
                        setMidPoint(null)
                      }}
                    >
                      <Trash2 size={13} /> Убрать точку В
                    </button>
                  )}

                  {/* Индикатор загрузки умного маршрута */}
                  {routeLoading && (
                    <div className="route-loading-box">
                      <Loader2 size={16} className="spin-icon" />
                      <span>Строим оптимальный веломаршрут...</span>
                    </div>
                  )}

                  {/* Ошибка построения маршрута (без фиктивной прямой линии!) */}
                  {!routeLoading && routeError && (
                    <div className="route-error-card">
                      <div className="route-error-msg">
                        <AlertTriangle size={16} />
                        <span>{routeError}</span>
                      </div>
                      <button
                        type="button"
                        className="vq-btn-secondary"
                        onClick={() => setRouteRetryCounter(c => c + 1)}
                      >
                        <RefreshCw size={14} />
                        <span>Повторить расчёт</span>
                      </button>
                    </div>
                  )}

                  {/* Результат умного маршрута */}
                  {finishPoint && !routeLoading && routeDistance > 0 && (
                    <div className="route-result">
                      <div className="route-metrics">
                        <div>
                          <span className="route-metric-label">Дистанция</span>
                          <h2>{routeDistance} км</h2>
                        </div>
                        <div>
                          <span className="route-metric-label">Время</span>
                          <h2>{routeDuration} мин</h2>
                        </div>
                        {routeElevation && routeElevation.ascent !== undefined && (
                          <>
                            <div className="elev-metric-gain">
                              <span className="route-metric-label">Подъём</span>
                              <h2 className="text-ascent">+{routeElevation.ascent} м</h2>
                            </div>
                            <div className="elev-metric-loss">
                              <span className="route-metric-label">Спуск</span>
                              <h2 className="text-descent">-{routeElevation.descent} м</h2>
                            </div>
                          </>
                        )}
                      </div>

                      {bikeLaneDistance > 0 && (
                        <div className="route-lane-share-pill">
                          <Bike size={14} />
                          <span>По официальным велодорожкам: {bikeLaneDistance} км</span>
                        </div>
                      )}

                      <button
                        type="button"
                        className="vq-btn-primary cockpit-launch-btn"
                        onClick={() => {
                          setIsCockpitOpen(true)
                          if (!tracking) startTracking()
                        }}
                      >
                        <Navigation size={16} />
                        <span>Поехали</span>
                      </button>

                      <button
                        type="button"
                        className={`grey-button ${isRouteSaved ? 'saved-success-btn' : ''}`}
                        onClick={saveRoute}
                        disabled={isRouteSaved}
                      >
                        {isRouteSaved ? (
                          <>
                            <CheckCircle2 size={14} /> Сохранено
                          </>
                        ) : (
                          <>
                            <Save size={14} /> Сохранить
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </section>

                <div className={`real-map ${isMapExpanded ? 'expanded' : ''}`} style={{ position: isMapExpanded ? undefined : 'relative' }}>
                  {/* Плавающие кнопки управления сверху справа: Слои + Развернуть карту */}
                  <div className="map-top-fab-group">
                    <button
                      type="button"
                      className="map-layer-fab"
                      onClick={() => setShowFiltersModal(true)}
                      title="Слои"
                    >
                      <SlidersHorizontal size={16} />
                      <span>Слои</span>
                    </button>

                    <button
                      type="button"
                      className="map-expand-fab"
                      onClick={() => setIsMapExpanded(prev => !prev)}
                      title={isMapExpanded ? 'Свернуть' : 'На весь экран'}
                      aria-label={isMapExpanded ? 'Свернуть карту' : 'Развернуть карту'}
                    >
                      {isMapExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                    </button>
                  </div>

                  {/* Плавающий баннер ожидания клика 3-й точки */}
                  {isSelectingThirdPoint && (
                    <div className="picking-third-banner">
                      <MapPin size={16} />
                      <span style={{ fontSize: '12px', fontWeight: 700 }}>
                        Укажите точку В на карте
                      </span>
                      <button
                        type="button"
                        className="btn-action btn-reset"
                        style={{ padding: '4px 10px', fontSize: '11px' }}
                        onClick={() => {
                          setIsSelectingThirdPoint(false)
                          if (midPoint) {
                            setFinishPoint(midPoint)
                            setMidPoint(null)
                          }
                        }}
                      >
                        Отмена
                      </button>
                    </div>
                  )}

                  <RotatedMapViewport bearingDeg={activeRouteBearing}>
                    {({ stageSize, fitPad }) => (
                      <MapContainer
                        center={BISHKEK}
                        zoom={13}
                        minZoom={10}
                        maxZoom={19}
                        scrollWheelZoom={true}
                        zoomControl={false}
                        attributionControl={true}
                      >
                        <TileLayer
                          key={`main-tile-${tileProviderId}`}
                          url={getTileProviderConfig(tileProviderId).url}
                          attribution={getTileProviderConfig(tileProviderId).attribution}
                          maxZoom={getTileProviderConfig(tileProviderId).maxZoom}
                          keepBuffer={3}
                          updateWhenIdle={true}
                          updateWhenZooming={false}
                          eventHandlers={{
                            tileerror: handleTileError,
                            tileload: handleTileLoad
                          }}
                        />

                        <MapController mapRef={mainMapRef} expanded={isMapExpanded} />
                        <MapRotationController stageSize={stageSize} />
                        <MapClick onPick={choosePoint} />

                        <MapCenter position={currentLocation} trigger={centerTrigger} hasRoute={Boolean(startPoint && finishPoint)} />

                        {places
                          .filter(place => filters[place.type])
                          .map(place => (
                            <Marker
                              key={place.id}
                              position={place.position}
                              icon={makeIcon(place.type, place.icon)}
                            >
                              <Popup>
                                <div style={{ minWidth: '180px', maxWidth: '240px' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                                    <span style={{ fontSize: '15px' }}>{place.icon || markerIcons[place.type] || '📍'}</span>
                                    <strong style={{ fontSize: '13px', lineHeight: 1.25, color: '#0f172a' }}>{place.name}</strong>
                                  </div>
                                  {place.type === 'danger' && (
                                    <div style={{ display: 'inline-block', background: '#fee2e2', color: '#b91c1c', fontSize: '10px', fontWeight: 700, padding: '2px 6px', borderRadius: '4px', marginBottom: '6px' }}>
                                      Опасный участок
                                    </div>
                                  )}
                                  {place.type === 'park' && (
                                    <div style={{ display: 'inline-block', background: '#dcfce7', color: '#15803d', fontSize: '10px', fontWeight: 700, padding: '2px 6px', borderRadius: '4px', marginBottom: '6px' }}>
                                      Парк
                                    </div>
                                  )}
                                  {place.type === 'bike' && (
                                    <div style={{ display: 'inline-block', background: '#fef3c7', color: '#b45309', fontSize: '10px', fontWeight: 700, padding: '2px 6px', borderRadius: '4px', marginBottom: '6px' }}>
                                      Велосервис
                                    </div>
                                  )}
                                  {place.type === 'flag' && (
                                    <div style={{ display: 'inline-block', background: '#fee2e2', color: '#dc2626', fontSize: '10px', fontWeight: 700, padding: '2px 6px', borderRadius: '4px', marginBottom: '6px' }}>
                                      Ориентир
                                    </div>
                                  )}
                                  {place.type === 'place' && (
                                    <div style={{ display: 'inline-block', background: '#e0e7ff', color: '#4338ca', fontSize: '10px', fontWeight: 700, padding: '2px 6px', borderRadius: '4px', marginBottom: '6px' }}>
                                      Локация
                                    </div>
                                  )}
                                  <div style={{ fontSize: '11px', color: '#475569', lineHeight: 1.45, marginBottom: '8px' }}>
                                    {place.description}
                                  </div>
                                  <div style={{ display: 'flex', gap: '6px' }}>
                                    <button
                                      type="button"
                                      style={{
                                        flex: 1,
                                        padding: '6px 10px',
                                        fontSize: '11.5px',
                                        fontWeight: 700,
                                        borderRadius: '8px',
                                        border: 'none',
                                        background: '#0284c7',
                                        color: '#ffffff',
                                        cursor: 'pointer'
                                      }}
                                      onClick={() => {
                                        selectDestination(place.position)
                                        try { mainMapRef.current?.closePopup() } catch { }
                                      }}
                                    >
                                      {isSelectingThirdPoint ? 'Выбрать точкой В' : 'Поехать сюда'}
                                    </button>
                                  </div>
                                </div>
                              </Popup>
                            </Marker>
                          ))}

                        {currentLocation && (
                          <Marker
                            position={currentLocation}
                            icon={myLocationIcon}
                          >
                            <Popup>
                              <strong>Вы здесь</strong>
                            </Popup>
                          </Marker>
                        )}

                        {startPoint && (
                          <Marker position={startPoint} icon={startIcon}>
                            <Popup><strong>Точка А</strong> — Старт</Popup>
                          </Marker>
                        )}

                        {midPoint && (
                          <Marker position={midPoint} icon={midIcon}>
                            <Popup><strong>Точка Б</strong></Popup>
                          </Marker>
                        )}

                        {finishPoint && (
                          <Marker position={finishPoint} icon={midPoint ? finishIconC : finishIconB}>
                            <Popup><strong>{midPoint ? 'Точка В — Финиш' : 'Точка Б — Финиш'}</strong></Popup>
                          </Marker>
                        )}

                        {/* Официальные велодорожки Бишкека (постоянно отображаются на карте) */}
                        {BIKE_LANES.map(lane => (
                          <Polyline
                            key={`bg-${lane.id}`}
                            positions={lane.coordinates}
                            pathOptions={{
                              color: '#10b981',
                              weight: 7,
                              opacity: 0.35,
                              lineCap: 'round',
                              lineJoin: 'round'
                            }}
                          />
                        ))}
                        {BIKE_LANES.map(lane => (
                          <Polyline
                            key={`fg-${lane.id}`}
                            positions={lane.coordinates}
                            pathOptions={{
                              color: '#047857',
                              weight: 4,
                              opacity: 0.95,
                              dashArray: '10 6',
                              lineCap: 'round',
                              lineJoin: 'round'
                            }}
                          >
                            <Tooltip sticky direction="top">
                              <div className="bikelane-tooltip">
                                <strong>{lane.name}</strong>
                                <span>{lane.distanceKm} км</span>
                              </div>
                            </Tooltip>
                            <Popup>
                              <div className="bikelane-popup">
                                <div className="bikelane-popup-header">
                                  <strong>{lane.name}</strong>
                                </div>
                                <p className="bikelane-popup-street">{lane.distanceKm} км · {lane.surface}</p>
                              </div>
                            </Popup>
                          </Polyline>
                        ))}

                        {routeCoordinates.length > 1 ? (
                          <>
                            {/* Подложка маршрута (тень для четкости) */}
                            <Polyline
                              positions={routeCoordinates}
                              pathOptions={{
                                color: '#1e1b4b',
                                weight: 9,
                                opacity: 0.28,
                                lineCap: 'round',
                                lineJoin: 'round'
                              }}
                            />

                            {/* Цветные сегменты маршрута по высотам: 
                            Подъём = Тёплый солнечный оранжевый (#f59e0b)
                            Спуск = Свежий бирюзовый / циан (#06b6d4)
                            Равнина = Насыщенный синий индиго (#4f46e5) */}
                            {routeElevation && routeElevation.coloredSegments && routeElevation.coloredSegments.length > 0 ? (
                              routeElevation.coloredSegments.map((seg, sIdx) => {
                                const segCoords = (seg.coords && Array.isArray(seg.coords) && seg.coords.length >= 2)
                                  ? seg.coords
                                  : (seg.from && seg.to ? [seg.from, seg.to] : null)
                                if (!segCoords) return null
                                return (
                                  <Polyline
                                    key={`colored-seg-${sIdx}`}
                                    positions={segCoords}
                                    pathOptions={{
                                      color: seg.color || '#4f46e5',
                                      weight: 6,
                                      opacity: 0.98,
                                      lineCap: 'round',
                                      lineJoin: 'round'
                                    }}
                                  >
                                    <Tooltip sticky direction="top">
                                      <div className="route-elev-tooltip">
                                        <strong>{seg.slopeType === 'climb' ? '🔺 Подъём' : seg.slopeType === 'descent' ? '🔻 Спуск' : '➡️ Равнина'}</strong>
                                        <span>Высота: {seg.startElev ?? ''} м → {seg.endElev ?? ''} м {seg.diff !== undefined ? ` · ${seg.diff > 0 ? `+${seg.diff}` : seg.diff} м` : ''}</span>
                                        {seg.grade !== undefined && seg.grade !== 0 && (
                                          <span className="tooltip-grade-num">Уклон: {seg.grade > 0 ? `+${seg.grade}%` : `${seg.grade}%`}</span>
                                        )}
                                      </div>
                                    </Tooltip>
                                  </Polyline>
                                )
                              })
                            ) : (
                              <Polyline
                                positions={routeCoordinates}
                                pathOptions={{
                                  color: '#4f46e5',
                                  weight: 6,
                                  opacity: 0.95,
                                  lineCap: 'round',
                                  lineJoin: 'round'
                                }}
                              />
                            )}

                            {/* Подсветка выбранного сегмента подъема или спуска */}
                            {highlightedSegment && highlightedSegment.coords && (
                              <Polyline
                                positions={highlightedSegment.coords}
                                pathOptions={{
                                  color: highlightedSegment.type === 'climb' ? '#f59e0b' : highlightedSegment.type === 'descent' ? '#06b6d4' : '#10b981',
                                  weight: 9,
                                  opacity: 0.95,
                                  lineCap: 'round',
                                  lineJoin: 'round'
                                }}
                              >
                                <Popup>
                                  <div className="segment-popup">
                                    <strong>{highlightedSegment.type === 'climb' ? '🔺 Подъём' : '🔻 Спуск'}: {highlightedSegment.street}</strong>
                                    <p>Перепад: <strong>{highlightedSegment.diff > 0 ? `+${highlightedSegment.diff}` : highlightedSegment.diff} м</strong> · уклон {highlightedSegment.grade}%</p>
                                    <p>Дистанция: {highlightedSegment.lengthKm} км</p>
                                  </div>
                                </Popup>
                              </Polyline>
                            )}

                            {/* Интерактивный маркер точки на графике высот при наведении */}
                            {hoveredProfilePoint && (
                              <Marker position={hoveredProfilePoint.coord} icon={elevHoverIcon}>
                                <Tooltip permanent direction="top" offset={[0, -10]}>
                                  <div className="elev-hover-tooltip">
                                    <strong>⛰️ {hoveredProfilePoint.elev} м</strong>
                                    <span>{hoveredProfilePoint.street} · {hoveredProfilePoint.dist} км</span>
                                    {hoveredProfilePoint.grade !== 0 && (
                                      <span className={hoveredProfilePoint.grade > 0 ? 'climb-text' : 'descent-text'}>
                                        {hoveredProfilePoint.grade > 0 ? `🔺 +${hoveredProfilePoint.grade}%` : `🔻 ${hoveredProfilePoint.grade}%`}
                                      </span>
                                    )}
                                  </div>
                                </Tooltip>
                              </Marker>
                            )}
                            <MapRouteFit coordinates={routeCoordinates} suppressUntilRef={suppressRouteFitUntilRef} fitPad={fitPad} />
                          </>
                        ) : (
                          startPoint && finishPoint && (
                            <Polyline
                              positions={[startPoint, finishPoint]}
                              pathOptions={{
                                color: '#6366f1',
                                weight: 5,
                                dashArray: '8 8'
                              }}
                            />
                          )
                        )}
                      </MapContainer>
                    )}
                  </RotatedMapViewport>

                  {/* Нижняя левая группа на карте: легенда цветов + панель маршрута в полноэкранном режиме */}
                  {(routeCoordinates.length > 1 || (isMapExpanded && finishPoint && !routeLoading && routeDistance > 0)) && (
                    <div className="map-bottom-overlay">
                      {routeCoordinates.length > 1 && (
                        <div className="route-elev-legend">
                          <div className="legend-items">
                            <span className="legend-item climb">
                              <span className="legend-color-dot climb" /> Подъём
                            </span>
                            <span className="legend-item descent">
                              <span className="legend-color-dot descent" /> Спуск
                            </span>
                            <span className="legend-item flat">
                              <span className="legend-color-dot flat" /> Равнина
                            </span>
                          </div>
                        </div>
                      )}

                      {isMapExpanded && finishPoint && !routeLoading && routeDistance > 0 && (
                        <div className="map-expanded-route-bar">
                          <div className="expanded-route-metrics">
                            <div className="expanded-metric-main">
                              <span><strong>{routeDistance}</strong> км</span>
                              <span className="dot-sep">·</span>
                              <span><strong>{routeDuration}</strong> мин</span>
                            </div>
                            {routeElevation && (routeElevation.ascent > 0 || routeElevation.descent > 0) && (
                              <div className="expanded-metric-elev">
                                {routeElevation.ascent > 0 && (
                                  <span className="text-ascent">▲+{routeElevation.ascent} м</span>
                                )}
                                {routeElevation.descent > 0 && (
                                  <span className="text-descent">▼-{routeElevation.descent} м</span>
                                )}
                              </div>
                            )}
                          </div>
                          <button
                            type="button"
                            className="expanded-route-go-btn"
                            onClick={() => {
                              setIsMapExpanded(false)
                              setIsCockpitOpen(true)
                              if (!tracking) startTracking()
                            }}
                          >
                            <Gauge size={14} /> В спидометр
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Эргономичная стойка кнопок справа снизу: Зум (+ / −), Весь маршрут, Найти меня */}
                  <div className="map-controls-stack">
                    <div className="map-zoom-group">
                      <button
                        type="button"
                        className="map-ctrl-btn"
                        onClick={() => mainMapRef.current?.zoomIn()}
                        title="Приблизить"
                        aria-label="Приблизить карту"
                      >
                        <Plus size={18} />
                      </button>
                      <button
                        type="button"
                        className="map-ctrl-btn"
                        onClick={() => mainMapRef.current?.zoomOut()}
                        title="Отдалить"
                        aria-label="Отдалить карту"
                      >
                        <Minus size={18} />
                      </button>
                    </div>

                    {routeCoordinates.length > 1 && (
                      <>
                        <button
                          type="button"
                          className={`map-ctrl-btn map-compass-btn ${autoRotateMap ? 'active' : ''}`}
                          onClick={() => setAutoRotateMap(prev => !prev)}
                          title={autoRotateMap ? 'Поворот по маршруту (нажми для север сверху)' : 'Север сверху (нажми для поворота по маршруту)'}
                          aria-label="Переключить поворот карты по маршруту"
                        >
                          <Compass
                            size={17}
                            style={{
                              transform: `rotate(${autoRotateMap && activeRouteBearing !== null ? -activeRouteBearing : 0}deg)`,
                              transition: 'transform 0.45s ease'
                            }}
                          />
                        </button>
                        <button
                          type="button"
                          className="map-ctrl-btn map-fit-btn"
                          onClick={fitWholeRouteOnMap}
                          title="Показать весь маршрут"
                          aria-label="Показать весь маршрут"
                        >
                          <Expand size={17} />
                        </button>
                      </>
                    )}

                    <button
                      type="button"
                      className={`map-locate-fab ${locating ? 'locating' : ''} ${currentLocation ? 'located' : ''}`}
                      onClick={handleLocateMe}
                      title="Найти меня"
                      aria-label="Найти моё местоположение"
                    >
                      {locating ? (
                        <Loader2 size={22} className="spin-icon" />
                      ) : (
                        <Navigation size={22} className="locate-arrow-icon" />
                      )}
                    </button>
                  </div>

                  {/* Ошибка геолокации (если доступ запрещен) */}
                  {locationError && (
                    <div className="map-locate-error-banner">
                      <AlertTriangle size={14} />
                      <span>{locationError}</span>
                      <button type="button" onClick={() => setLocationError('')} aria-label="Закрыть">
                        <X size={13} />
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* ── СЕКЦИЯ: ПОПУЛЯРНЫЕ МАРШРУТЫ ── */}
              <section className="home-popular-routes-section">
                <div className="home-section-header">
                  <div className="home-section-title-wrap">
                    <span className="home-section-emoji">🔥</span>
                    <h2>Популярные маршруты</h2>
                  </div>
                </div>

                <div className="popular-routes-grid">
                  {POPULAR_ROUTES.map(route => {
                    const isMountain = route.theme === 'mountain'
                    return (
                      <div key={route.id} className={`popular-route-card ${route.theme}`}>
                        <div className="popular-card-banner">
                          <div className="popular-card-icon-bubble">
                            {isMountain ? <Mountain size={28} /> : <Award size={28} />}
                          </div>
                          <div className="popular-card-badges">
                            <span className="badge-diff">{route.diff}</span>
                            <span className="badge-elev">{route.elevationGain}</span>
                          </div>
                        </div>

                        <div className="popular-card-body">
                          <h3 className="popular-card-title">{route.title}</h3>
                          <span className="popular-card-tag">{route.badge}</span>

                          <button
                            type="button"
                            className="popular-card-btn"
                            onClick={() => handleSelectPopularRoute(route.coords, route.title)}
                          >
                            <Navigation size={15} />
                            <span>Поехать</span>
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </section>

              {/* ── СЕКЦИЯ: СТАТИСТИКА ── */}
              <section className="home-user-stats-section">
                <div className="home-section-header">
                  <div className="home-section-title-wrap">
                    <h2>Статистика</h2>
                  </div>
                </div>

                <div className="user-stats-cards-grid">
                  <div className="user-stat-card">
                    <div className="stat-card-icon-wrap dist">
                      <Route size={22} />
                    </div>
                    <div className="stat-card-main">
                      <span className="stat-card-val">{userStats.totalKm.toFixed(1)}</span>
                      <span className="stat-card-unit">км</span>
                    </div>
                    <span className="stat-card-label">Дистанция</span>
                  </div>

                  <div className="user-stat-card">
                    <div className="stat-card-icon-wrap rides">
                      <Bike size={22} />
                    </div>
                    <div className="stat-card-main">
                      <span className="stat-card-val">{userStats.ridesCount}</span>
                    </div>
                    <span className="stat-card-label">Поездки</span>
                  </div>

                  <div className="user-stat-card">
                    <div className="stat-card-icon-wrap time">
                      <Clock size={22} />
                    </div>
                    <div className="stat-card-main">
                      <span className="stat-card-val">{userStats.hoursDisplay}</span>
                    </div>
                    <span className="stat-card-label">В пути</span>
                  </div>
                </div>
              </section>

              {/* Модальное окно фильтров и слоёв карты */}
              {showFiltersModal && (
                <div className="filters-modal-overlay" onClick={() => setShowFiltersModal(false)}>
                  <div className="filters-modal-sheet" onClick={e => e.stopPropagation()}>
                    <div className="filters-modal-header">
                      <div className="filters-modal-title">
                        <SlidersHorizontal size={18} color="#00e676" />
                        <h3>Слои карты</h3>
                      </div>
                      <button
                        type="button"
                        className="modal-close-icon-btn"
                        onClick={() => setShowFiltersModal(false)}
                        aria-label="Закрыть"
                      >
                        <X size={20} />
                      </button>
                    </div>

                    <div className="filters-modal-body">
                      <div className="tile-provider-picker">
                        <span className="tile-provider-label">Источник карты</span>
                        <div className="tile-provider-pills">
                          {Object.values(TILE_PROVIDERS).map(tp => (
                            <button
                              key={tp.id}
                              type="button"
                              className={`tile-provider-btn ${tileProviderId === tp.id ? 'active' : ''}`}
                              onClick={() => {
                                setTileProviderId(tp.id)
                                tileErrorStreakRef.current = 0
                                setMapTilesWarning('')
                              }}
                            >
                              {tp.name}
                            </button>
                          ))}
                        </div>
                      </div>

                      <label className="filter-card-item">
                        <input
                          type="checkbox"
                          checked={filters.park}
                          onChange={() => toggleFilter('park')}
                        />
                        <div className="filter-card-info">
                          <span className="filter-card-icon park"><TreePine size={18} /></span>
                          <div className="filter-card-text">
                            <strong>Парки</strong>
                            <small>{places.filter(p => p.type === 'park').length} на карте</small>
                          </div>
                        </div>
                      </label>

                      <label className="filter-card-item">
                        <input
                          type="checkbox"
                          checked={filters.place}
                          onChange={() => toggleFilter('place')}
                        />
                        <div className="filter-card-info">
                          <span className="filter-card-icon place"><MapPin size={18} /></span>
                          <div className="filter-card-text">
                            <strong>Места</strong>
                            <small>{places.filter(p => p.type === 'place').length} на карте</small>
                          </div>
                        </div>
                      </label>

                      <label className="filter-card-item">
                        <input
                          type="checkbox"
                          checked={filters.bike}
                          onChange={() => toggleFilter('bike')}
                        />
                        <div className="filter-card-info">
                          <span className="filter-card-icon bike"><Bike size={18} /></span>
                          <div className="filter-card-text">
                            <strong>Велосервисы</strong>
                            <small>{places.filter(p => p.type === 'bike').length} на карте</small>
                          </div>
                        </div>
                      </label>

                      <label className="filter-card-item">
                        <input
                          type="checkbox"
                          checked={filters.danger}
                          onChange={() => toggleFilter('danger')}
                        />
                        <div className="filter-card-info">
                          <span className="filter-card-icon danger"><AlertTriangle size={18} /></span>
                          <div className="filter-card-text">
                            <strong>Опасные зоны</strong>
                            <small>{places.filter(p => p.type === 'danger').length} на карте</small>
                          </div>
                        </div>
                      </label>

                      <label className="filter-card-item">
                        <input
                          type="checkbox"
                          checked={filters.flag}
                          onChange={() => toggleFilter('flag')}
                        />
                        <div className="filter-card-info">
                          <span className="filter-card-icon flag"><Flag size={18} /></span>
                          <div className="filter-card-text">
                            <strong>Флагштоки</strong>
                            <small>{places.filter(p => p.type === 'flag').length} на карте</small>
                          </div>
                        </div>
                      </label>
                    </div>

                    <div className="filters-modal-footer">
                      <button
                        type="button"
                        className="green-button"
                        style={{ width: '100%', margin: 0, justifyContent: 'center', padding: '12px', fontSize: '14px', fontWeight: 700 }}
                        onClick={() => setShowFiltersModal(false)}
                      >
                        Применить
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}

          {activeTab === 'Спидометр' && (
            <Suspense fallback={<div className="tab-page"><div className="vq-card">Загрузка спидометра...</div></div>}>
              <SpeedometerTab
                speed={speed}
                maxSpeed={maxSpeed}
                tracking={tracking}
                rideSeconds={rideSeconds}
                movingSeconds={movingSeconds}
                pausedSeconds={pausedSeconds}
                rideDistanceKm={rideDistanceKm}
                gpsStatus={gpsStatus}
                gpsAccuracyM={gpsAccuracyM}
                isOnline={isOnline}
                locationError={locationError}
                stopConfirming={stopConfirming}
                startTracking={startTracking}
                handleStopClick={handleStopClick}
                resetTrip={cancelActiveRide}
                onOpenCockpit={() => setIsCockpitOpen(true)}
              />
            </Suspense>
          )}

          {activeTab === 'Маршруты' && (
            <Suspense fallback={<div className="tab-page"><div className="vq-card">Загрузка маршрутов...</div></div>}>
              <RoutesTab
                savedRoutes={savedRoutes}
                onOpenRoute={openSavedRoute}
                onDeleteRoute={deleteSavedRoute}
                onSwitchToMap={() => setActiveTab('Карта')}
                popularRoutes={POPULAR_ROUTES}
                onSelectPopularRoute={(dest, name) => {
                  handleSelectPopularRoute(dest, name)
                  setActiveTab('Карта')
                }}
              />
            </Suspense>
          )}

          {activeTab === 'Профиль' && (
            <Suspense fallback={<div className="tab-page"><div className="vq-card">Загрузка профиля...</div></div>}>
              <ProfileTab
                currentUser={currentUser}
                serverStats={serverStats}
                bikeTypes={BIKE_TYPES}
                theme={theme}
                onToggleTheme={toggleTheme}
                authMode={authMode}
                setAuthMode={setAuthMode}
                authError={authError}
                setAuthError={setAuthError}
                authSuccess={authSuccess}
                setAuthSuccess={setAuthSuccess}
                loginLoading={loginLoading}
                twoFactorChallenge={twoFactorChallenge}
                setTwoFactorChallenge={setTwoFactorChallenge}
                twoFactorCode={twoFactorCode}
                setTwoFactorCode={setTwoFactorCode}
                twoFactorLoading={twoFactorLoading}
                twoFactorError={twoFactorError}
                twoFactorInfo={twoFactorInfo}
                handleLogin={handleLogin}
                handleConfirm2FA={handleConfirm2FA}
                handleResend2FA={handleResend2FA}
                regUsername={regUsername}
                setRegUsername={setRegUsername}
                regName={regName}
                setRegName={setRegName}
                regEmail={regEmail}
                setRegEmail={setRegEmail}
                regPassword={regPassword}
                setRegPassword={setRegPassword}
                regBikeModel={regBikeModel}
                setRegBikeModel={setRegBikeModel}
                showPassword={showPassword}
                setShowPassword={setShowPassword}
                handleRegister={handleRegister}
                verifyCode={verifyCode}
                setVerifyCode={setVerifyCode}
                verifyLoading={verifyLoading}
                handleConfirmRegistration={handleConfirmRegistration}
                resetStep={resetStep}
                setResetStep={setResetStep}
                resetEmail={resetEmail}
                setResetEmail={setResetEmail}
                resetCode={resetCode}
                setResetCode={setResetCode}
                resetNewPassword={resetNewPassword}
                setResetNewPassword={setResetNewPassword}
                resetRepeatPassword={resetRepeatPassword}
                setResetRepeatPassword={setResetRepeatPassword}
                resetLoading={resetLoading}
                showResetPassword={showResetPassword}
                setShowResetPassword={setShowResetPassword}
                handleSendResetCode={handleSendResetCode}
                handleConfirmPasswordReset={handleConfirmPasswordReset}
                editName={editName}
                setEditName={setEditName}
                editBikeModel={editBikeModel}
                setEditBikeModel={setEditBikeModel}
                profileSavedMsg={profileSavedMsg}
                profileError={profileError}
                saveUsername={saveUsername}
                trustedDevices={trustedDevices}
                onRevokeDevice={handleRevokeTrustedDevice}
                onLogout={handleLogout}
                activeRouteMeta={
                  startPoint && finishPoint && routeDistance > 0
                    ? {
                      startPoint: 'Точка А',
                      finishPoint: 'Точка Б',
                      distance: Number(routeDistance),
                      time: Number(routeDuration),
                      summary: routeSummary || 'Маршрут по Бишкеку'
                    }
                    : null
                }
                onSearchRouteFromChat={(payload) => {
                  setActiveTab('Карта')
                  if (payload?.finishPoint) {
                    setSearchOpen(true)
                    setAddressQuery(payload.finishPoint)
                  }
                }}
                onRoutesImported={(importedSettings) => {
                  loadUserRoutes(currentUser)
                  if (importedSettings?.routeMode && ['bikelanes', 'comfortable', 'fast'].includes(importedSettings.routeMode)) {
                    setRouteMode(importedSettings.routeMode)
                  }
                }}
              />
            </Suspense>
          )}
        </div>
      </main>

      {isCockpitOpen && (
        <div className="cockpit-overlay">
          {/* Карта под спидометром во весь экран */}
          <div className="cockpit-map-wrap">
            <RotatedMapViewport bearingDeg={activeRouteBearing} className="cockpit-rotator-viewport">
              {({ stageSize, fitPad }) => (
                <MapContainer
                  center={currentLocation || (routeCoordinates.length > 0 ? routeCoordinates[0] : BISHKEK)}
                  zoom={16}
                  minZoom={10}
                  maxZoom={19}
                  scrollWheelZoom={true}
                  zoomControl={false}
                  attributionControl={true}
                  className="cockpit-leaflet"
                >
                  <TileLayer
                    key={`cockpit-tile-${tileProviderId}`}
                    url={getTileProviderConfig(tileProviderId).url}
                    attribution={getTileProviderConfig(tileProviderId).attribution}
                    maxZoom={getTileProviderConfig(tileProviderId).maxZoom}
                    keepBuffer={3}
                    updateWhenIdle={true}
                    updateWhenZooming={false}
                    eventHandlers={{
                      tileerror: handleTileError,
                      tileload: handleTileLoad
                    }}
                  />
                  <MapRotationController stageSize={stageSize} />
                  <MapCenter position={currentLocation} trigger={centerTrigger} followActive={tracking} hasRoute={routeCoordinates.length > 1} />

                  {/* Сеть официальных велодорожек Бишкека (зелёные) */}
                  {BIKE_LANES.map(lane => (
                    <Polyline
                      key={`cockpit-lane-${lane.id}`}
                      positions={lane.coordinates}
                      pathOptions={{
                        color: '#10b981',
                        weight: 6,
                        opacity: 0.85
                      }}
                    />
                  ))}

                  {/* Маршрут (если проложен) */}
                  {routeCoordinates.length > 1 && (
                    <>
                      <Polyline
                        positions={routeCoordinates}
                        pathOptions={{
                          color: '#0f172a',
                          weight: 10,
                          opacity: 0.35,
                          lineCap: 'round',
                          lineJoin: 'round'
                        }}
                      />
                      {routeElevation && routeElevation.coloredSegments && routeElevation.coloredSegments.length > 0 ? (
                        routeElevation.coloredSegments.map((seg, sIdx) => {
                          const segCoords = (seg.coords && Array.isArray(seg.coords) && seg.coords.length >= 2)
                            ? seg.coords
                            : (seg.from && seg.to ? [seg.from, seg.to] : null)
                          if (!segCoords) return null
                          return (
                            <Polyline
                              key={`cockpit-seg-${sIdx}`}
                              positions={segCoords}
                              pathOptions={{
                                color: seg.color || '#4f46e5',
                                weight: 6,
                                opacity: 0.98,
                                lineCap: 'round',
                                lineJoin: 'round'
                              }}
                            />
                          )
                        })
                      ) : (
                        <Polyline
                          positions={routeCoordinates}
                          pathOptions={{
                            color: '#4f46e5',
                            weight: 6,
                            opacity: 0.98,
                            lineCap: 'round',
                            lineJoin: 'round'
                          }}
                        />
                      )}
                      {startPoint && (
                        <Marker position={startPoint} icon={startIcon}>
                          <Popup>Точка А — старт</Popup>
                        </Marker>
                      )}
                      {midPoint && (
                        <Marker position={midPoint} icon={midIcon}>
                          <Popup>Точка Б</Popup>
                        </Marker>
                      )}
                      {finishPoint && (
                        <Marker position={finishPoint} icon={midPoint ? finishIconC : finishIconB}>
                          <Popup>Точка В — финиш</Popup>
                        </Marker>
                      )}
                      <MapRouteFit coordinates={routeCoordinates} suppressUntilRef={suppressRouteFitUntilRef} fitPad={fitPad} disabled={tracking} />
                    </>
                  )}

                  {/* Живой маршрут движения, который строится прямо при поездке */}
                  {recordedTrack.length > 1 && (
                    <>
                      <Polyline
                        positions={recordedTrack}
                        pathOptions={{
                          color: '#0891b2',
                          weight: 10,
                          opacity: 0.45,
                          lineCap: 'round',
                          lineJoin: 'round'
                        }}
                      />
                      <Polyline
                        positions={recordedTrack}
                        pathOptions={{
                          color: '#06b6d4',
                          weight: 6,
                          opacity: 0.98,
                          lineCap: 'round',
                          lineJoin: 'round'
                        }}
                      />
                    </>
                  )}

                  {/* Текущее местоположение велосипедиста */}
                  {currentLocation && (
                    <Marker position={currentLocation} icon={myLocationIcon}>
                      <Popup>
                        <strong>Вы здесь</strong><br />
                        Текущая скорость: {speed} км/ч
                      </Popup>
                    </Marker>
                  )}
                </MapContainer>
              )}
            </RotatedMapViewport>

            {/* Плавающая кнопка центрирования на мне в спидометре */}
            <button
              type="button"
              className={`cockpit-locate-fab ${locating ? 'locating' : ''} ${currentLocation ? 'located' : ''}`}
              onClick={handleLocateMe}
              title="Найти меня"
              aria-label="Найти моё местоположение"
            >
              {locating ? (
                <Loader2 size={22} className="spin-icon" />
              ) : (
                <Navigation size={22} className="locate-arrow-icon" />
              )}
            </button>
          </div>

          {/* Контейнер HUD (спидометр + подсказки поворотов в едином потоке без наложений) */}
          <div className="cockpit-hud-shell">
            {/* Плавающий спидометр и приборная панель сверху */}
            <div className="cockpit-hud-topbar">
              <div className="cockpit-topbar-left-actions">
                <button
                  type="button"
                  className="cockpit-exit-btn"
                  onClick={() => setIsCockpitOpen(false)}
                  title="Закрыть окно спидометра"
                >
                  <X size={20} />
                </button>
                <button
                  type="button"
                  className={`cockpit-wake-btn ${keepScreenAwake ? 'active' : ''}`}
                  onClick={() => setKeepScreenAwake(prev => !prev)}
                  title={keepScreenAwake ? 'Экран не гаснет' : 'Автоотключение экрана'}
                >
                  <SunMedium size={18} />
                  <span className="cockpit-wake-text">Экран</span>
                </button>
                {routeCoordinates.length > 1 && (
                  <button
                    type="button"
                    className={`cockpit-compass-btn ${autoRotateMap ? 'active' : ''}`}
                    onClick={() => setAutoRotateMap(prev => !prev)}
                    title={autoRotateMap ? 'Карта по направлению маршрута' : 'Север сверху'}
                    aria-label="Переключить поворот карты по маршруту"
                  >
                    <Compass
                      size={18}
                      style={{
                        transform: `rotate(${autoRotateMap && activeRouteBearing !== null ? -activeRouteBearing : 0}deg)`,
                        transition: 'transform 0.45s ease'
                      }}
                    />
                  </button>
                )}
              </div>

              {/* Главный блок спидометра */}
              <div className="cockpit-speedo-card">
                <div className="cockpit-speed-val-wrap">
                  <span className="cockpit-speed-number">{speed}</span>
                  <span className="cockpit-speed-unit">км/ч</span>
                  <span className={`cockpit-gps-dot ${gpsStatus}`} title={`GPS: ${gpsStatus}${gpsAccuracyM ? ` (~${Math.round(gpsAccuracyM)} м)` : ''}`}>
                    <Wifi size={12} />
                  </span>
                </div>

                <div className="cockpit-divider-v" />

                <div className={`cockpit-meta-grid ${routeElevation && routeElevation.ascent > 0 ? 'has-ascent' : ''}`}>
                  <div className="cockpit-meta-item">
                    <span className="meta-item-label">ВРЕМЯ</span>
                    <span className="meta-item-val">{formatRideTime(rideSeconds)}</span>
                  </div>
                  <div className="cockpit-meta-item">
                    <span className="meta-item-label">
                      {routeCoordinates.length > 1 && currentLocation ? 'ОСТАЛОСЬ' : (tracking || rideDistanceKm > 0) ? 'ПРОЕХАНО' : routeDistance > 0 ? 'МАРШРУТ' : 'ДИСТАНЦИЯ'}
                    </span>
                    <span className="meta-item-val">
                      {routeCoordinates.length > 1 && currentLocation
                        ? `${getRemainingDistanceKm(routeCoordinates, currentLocation, routeDistance)} км`
                        : (tracking || rideDistanceKm > 0)
                          ? `${rideDistanceKm.toFixed(2)} км`
                          : routeDistance > 0
                            ? `${routeDistance} км`
                            : '0.00 км'}
                    </span>
                  </div>
                  <div className="cockpit-meta-item">
                    <span className="meta-item-label">МАКС.</span>
                    <span className="meta-item-val text-amber">{maxSpeed} км/ч</span>
                  </div>
                  {routeCoordinates.length > 1 && routeDuration > 0 && (() => {
                    const remKmVal = currentLocation
                      ? Number(getRemainingDistanceKm(routeCoordinates, currentLocation, routeDistance))
                      : Number(routeDistance)
                    const totalKmVal = Math.max(0.1, Number(routeDistance) || 1)
                    const estEtaMin = speed >= 5 && remKmVal > 0
                      ? Math.max(1, Math.round((remKmVal / Math.max(8, speed)) * 60))
                      : Math.max(1, Math.round(Number(routeDuration) * Math.min(1, Math.max(0.05, remKmVal / totalKmVal))))
                    const etaTimeStr = new Date(Date.now() + estEtaMin * 60000).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
                    return (
                      <div className="cockpit-meta-item">
                        <span className="meta-item-label">ПРИБЫТИЕ</span>
                        <span className="meta-item-val">~{estEtaMin} м ({etaTimeStr})</span>
                      </div>
                    )
                  })()}
                  {routeElevation && routeElevation.ascent > 0 && (
                    <div className="cockpit-meta-item">
                      <span className="meta-item-label">ПОДЪЁМ</span>
                      <span className="meta-item-val text-emerald">+{routeElevation.ascent} м</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Кнопка Старт / Стоп поездки */}
              <div className="cockpit-ride-toggle">
                {!tracking ? (
                  (rideSeconds > 0 || recordedTrack.length > 0) ? (
                    <div className="cockpit-paused-actions">
                      <button
                        type="button"
                        className="cockpit-btn-start"
                        onClick={() => startTracking(true)}
                        title="Продолжить запись поездки"
                      >
                        <Play size={18} />
                        <span>ПРОДОЛЖИТЬ</span>
                      </button>
                      <button
                        type="button"
                        className="cockpit-btn-reset"
                        onClick={cancelActiveRide}
                        title="Сбросить поездку и начать заново"
                      >
                        <RotateCcw size={16} />
                        <span>СБРОС</span>
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="cockpit-btn-start"
                      onClick={() => startTracking(false)}
                      title="Запустить поездку и замер скорости"
                    >
                      <Play size={18} />
                      <span>СТАРТ</span>
                    </button>
                  )
                ) : (
                  <button
                    type="button"
                    className={`cockpit-btn-stop ${stopConfirming ? 'confirming-active' : ''}`}
                    onClick={handleStopClick}
                    title={stopConfirming ? 'Нажмите ещё раз для подтверждения остановки' : 'Остановить поездку'}
                  >
                    {stopConfirming ? (
                      <>
                        <AlertTriangle size={18} className="pulse-icon" />
                        <span>СТОП?</span>
                      </>
                    ) : (
                      <>
                        <Square size={18} />
                        <span>СТОП</span>
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {/* НА КАРТЕ СЛЕВА — ЖИВЫЕ ПОДСКАЗКИ ПОВОРОТОВ */}
            {activeNavTurn && activeNavTurn.nextStep ? (
              <div className="cockpit-left-turns-panel">
                {/* Главный ближайший поворот */}
                <div className="cockpit-next-turn-box">
                  <div className="turn-arrow-circle">
                    {renderStepIcon(activeNavTurn.nextStep, 28)}
                  </div>
                  <div className="turn-text-info">
                    <div className="turn-distance-badge">
                      {activeNavTurn.arrived
                        ? 'Вы прибыли'
                        : `через ${activeNavTurn.distMeters >= 1000 ? (activeNavTurn.distMeters / 1000).toFixed(1) + ' км' : activeNavTurn.distMeters + ' м'}`}
                    </div>
                    <div className="turn-street-title">
                      {formatStepInstruction(activeNavTurn.nextStep)}
                    </div>
                    {isBikeLaneStreet(activeNavTurn.nextStep?.name) && (
                      <div className="turn-bikelane-pill">
                        <Bike size={12} /> Велодорожка
                      </div>
                    )}
                  </div>
                </div>

                {/* Список следующих поворотов */}
                {activeNavTurn.upcomingSteps.length > 0 && (
                  <div className="cockpit-upcoming-turns-box">
                    <div className="upcoming-header-label">Далее:</div>
                    {activeNavTurn.upcomingSteps.map((step, uIdx) => (
                      <div key={`u-step-${uIdx}`} className="upcoming-turn-row">
                        <div className="upcoming-turn-icon">
                          {renderStepIcon(step, 16)}
                        </div>
                        <div className="upcoming-turn-details">
                          <span className="upcoming-turn-instruction">{formatStepInstruction(step)}</span>
                          <span className="upcoming-turn-dist">
                            {step.distance >= 1000 ? `${(step.distance / 1000).toFixed(1)} км` : `${Math.round(step.distance)} м`}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}

      {/* Модальное окно двухэтапной регистрации (подтверждение email) */}
      {rideSavedModal && (
        <div className="ride-saved-modal-backdrop" onClick={() => setRideSavedModal(null)}>
          <div className="ride-saved-card" onClick={e => e.stopPropagation()}>
            <div className="ride-saved-badge-icon">
              <Award size={38} color="#f59e0b" />
            </div>
            <h3>{rideSavedModal.savedOffline ? 'Поездка сохранена локально' : 'Поездка сохранена'}</h3>
            {rideSavedModal.savedOffline && (
              <p style={{ margin: '4px 0 10px', fontSize: 13, color: '#6b7280', textAlign: 'center' }}>
                Сервер недоступен — запись в защищённой очереди и синхронизируется автоматически при появлении сети.
              </p>
            )}

            <div className="ride-saved-metrics-row">
              <div className="saved-metric-cell">
                <span className="saved-metric-label">Дистанция</span>
                <strong className="saved-metric-val">{rideSavedModal.distance} км</strong>
              </div>
              <div className="saved-metric-cell">
                <span className="saved-metric-label">Время</span>
                <strong className="saved-metric-val">{formatRideTime(rideSavedModal.seconds)}</strong>
              </div>
              <div className="saved-metric-cell">
                <span className="saved-metric-label">Макс.</span>
                <strong className="saved-metric-val text-amber">{rideSavedModal.maxSpeed} км/ч</strong>
              </div>
            </div>

            <div className="ride-saved-actions">
              <button
                type="button"
                className="green-button"
                style={{ width: '100%', justifyContent: 'center', padding: '12px', fontSize: '14px', fontWeight: 800 }}
                onClick={() => {
                  setRideSavedModal(null)
                  setIsCockpitOpen(false)
                  setActiveTab('Маршруты')
                }}
              >
                К маршрутам
              </button>
              <button
                type="button"
                className="grey-button"
                style={{ width: '100%', justifyContent: 'center', padding: '10px', fontSize: '13px' }}
                onClick={() => setRideSavedModal(null)}
              >
                Закрыть
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Модальное окно ошибки сохранения поездки (без ложного подтверждения + экспорт JSON) */}
      {unsavedRideFallback && (
        <div className="ride-saved-modal-backdrop" onClick={() => setUnsavedRideFallback(null)}>
          <div className="ride-saved-card" onClick={e => e.stopPropagation()}>
            <div className="ride-saved-badge-icon">
              <AlertTriangle size={38} color="#dc2626" />
            </div>
            <h3>Не удалось сохранить поездку</h3>
            <p style={{ margin: '6px 0 12px', fontSize: 13, color: '#6b7280', textAlign: 'center' }}>
              {unsavedRideFallback.error}. Данные текущей поездки сохранены в памяти — скачайте файл или повторите отправку при появлении связи.
            </p>
            <div className="ride-saved-actions">
              <button
                type="button"
                className="green-button"
                style={{ width: '100%', justifyContent: 'center', padding: '12px', fontSize: 14, fontWeight: 800 }}
                onClick={() => {
                  try {
                    const blob = new Blob([JSON.stringify(unsavedRideFallback.ride, null, 2)], { type: 'application/json' })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = `${unsavedRideFallback.ride.id || 'ride'}.json`
                    a.click()
                    setTimeout(() => URL.revokeObjectURL(url), 1000)
                  } catch { }
                }}
              >
                Скачать поездку (JSON)
              </button>
              <button
                type="button"
                className="grey-button"
                style={{ width: '100%', justifyContent: 'center', padding: '10px', fontSize: 13 }}
                onClick={async () => {
                  try {
                    const res = await apiSaveRoute(unsavedRideFallback.ride)
                    if (res && (res.ok || res.route?.id)) {
                      try { localStorage.removeItem('veloquest_active_ride') } catch { }
                      setUnsavedRideFallback(null)
                      setRouteSavedToast(true)
                      setTimeout(() => setRouteSavedToast(false), 3500)
                      loadUserRoutes(currentUser)
                      loadUserStats(currentUser)
                    }
                  } catch (retryErr) {
                    setUnsavedRideFallback(prev => prev ? { ...prev, error: retryErr.message || 'Сервер по-прежнему недоступен' } : null)
                  }
                }}
              >
                Повторить отправку на сервер
              </button>
              <button
                type="button"
                className="grey-button"
                style={{ width: '100%', justifyContent: 'center', padding: '10px', fontSize: 13 }}
                onClick={() => setUnsavedRideFallback(null)}
              >
                Закрыть
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Всплывающее уведомление о сохранении маршрута */}
      {routeSavedToast && (
        <div className="route-saved-toast">
          <CheckCircle2 size={18} color="#10b981" />
          <span>Маршрут сохранён</span>
        </div>
      )}

      {/* Уведомление о доступном обновлении PWA */}
      {swUpdateAvailable && (
        <div className="restored-ride-banner" style={{ bottom: restoredRideToast ? '148px' : '84px' }}>
          <div className="restored-ride-content">
            <span className="restored-ride-badge">Обновление VeloQuest</span>
            <span className="restored-ride-desc">
              {swUpdateBlockedMsg || 'Доступна новая стабильная версия приложения'}
            </span>
          </div>
          <div className="restored-ride-actions">
            <button
              type="button"
              className="restored-ride-btn open"
              disabled={tracking || finishingRideRef.current}
              onClick={() => {
                if (tracking || finishingRideRef.current) {
                  setSwUpdateBlockedMsg('Сначала завершите или остановите текущий заезд')
                  return
                }
                setSwUpdateBlockedMsg('')
                window.dispatchEvent(new CustomEvent('vq-sw-apply-update'))
                setSwUpdateAvailable(false)
              }}
            >
              Обновить
            </button>
            <button
              type="button"
              className="restored-ride-close"
              onClick={() => {
                setSwUpdateBlockedMsg('')
                setSwUpdateAvailable(false)
              }}
              aria-label="Скрыть уведомление об обновлении"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}

      {/* Всплывающее уведомление о восстановлении активной поездки после перезагрузки */}
      {restoredRideToast && (
        <div className="restored-ride-banner">
          <div className="restored-ride-content">
            <span className="restored-ride-badge">Поездка</span>
            <span className="restored-ride-desc">
              {rideDistanceKm > 0 ? `${rideDistanceKm.toFixed(2)} км · ` : ''}{formatRideTime(rideSeconds)}
            </span>
          </div>
          <div className="restored-ride-actions">
            {!isCockpitOpen && (
              <button
                type="button"
                className="restored-ride-btn open"
                onClick={() => {
                  setIsCockpitOpen(true)
                  setRestoredRideToast(false)
                }}
              >
                В спидометр
              </button>
            )}
            <button
              type="button"
              className="restored-ride-btn cancel"
              onClick={cancelActiveRide}
              title="Сбросить текущую поездку"
            >
              Сбросить
            </button>
            <button
              type="button"
              className="restored-ride-close"
              onClick={() => setRestoredRideToast(false)}
              title="Закрыть уведомление"
            >
              <X size={15} />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

export default App
