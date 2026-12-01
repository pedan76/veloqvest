
import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import {
  MapContainer,
  TileLayer,
  Marker,
  Popup,
  Tooltip,
  Polyline,
  useMapEvents,
  useMap
} from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import './index.css'

import {
  Map,
  Route,
  Compass,
  Users,
  User,
  MapPin,
  Locate,
  TreePine,
  Bike,
  AlertTriangle,
  Heart,
  Save,
  Trash2,
  Navigation,
  Play,
  Square,
  Gauge,
  Clock,
  ChevronRight,
  Send,
  PenLine,
  Zap,
  Plus,
  CornerUpRight,
  CornerUpLeft,
  ArrowUp,
  CheckCircle2,
  Loader2,
  ListOrdered,
  ShieldCheck,
  Sparkles,
  Footprints,
  TrendingUp,
  TrendingDown,
  Mountain,
  Activity,
  LogIn,
  UserPlus,
  LogOut,
  Mail,
  Lock,
  Phone,
  Calendar,
  Award,
  Check,
  Database,
  Eye,
  EyeOff,
  ChevronDown,
  Flag,
  SlidersHorizontal,
  X,
  Layers,
  MessageCircle,
  Share2,
  ExternalLink,
  ArrowLeft,
  Search,
  AtSign,
  SunMedium,
  RotateCcw,
  Minus,
  Maximize2,
  Minimize2,
  Expand
} from 'lucide-react'

// Популярные типы и модели велосипедов для выбора
const BIKE_TYPES = [
  {
    group: 'Популярные категории', options: [
      'Горный MTB',
      'Городской',
      'Гравийный',
      'Шоссейный',
      'Электровелосипед',
      'Складной',
      'Гибрид',
      'BMX'
    ]
  },
  {
    group: 'Популярные бренды в Бишкеке', options: [
      'Giant Escape / ATX / Talon',
      'Merida Big.Nine / Crossway',
      'Trek Marlin / FX',
      'Trinx M100 / Majestic',
      'Format / Forward',
      'Author / Kellys',
      'Cube Aim / Nature',
      'Specialized Rockhopper / Sirrus',
      'Scott Aspect / Sub Cross',
      'Другой велосипед'
    ]
  }
]

import {
  apiRegister,
  apiLogin,
  apiVerify2FA,
  apiResend2FA,
  apiSendCode,
  apiVerifyCode,
  apiResetPassword,
  apiUpdateProfile,
  apiGetRoutes,
  apiGetUserStats,
  apiSaveRoute,
  apiDeleteRoute,
  checkDbStatus
} from './api'

const BISHKEK = [42.8746, 74.5698]

async function fetchBishkekAddresses(query, signal) {
  const cleanQ = String(query || '').trim()
  if (cleanQ.length < 2) return []

  const lower = cleanQ.toLowerCase()
  const localMatches = places
    .filter(p => p.name.toLowerCase().includes(lower))
    .slice(0, 4)
    .map(p => ({
      id: `local_${p.id}`,
      title: p.name,
      subtitle: 'Бишкек',
      coords: p.position
    }))

  let serverMatches = []
  try {
    const res = await fetch(`/api/geocode?q=${encodeURIComponent(cleanQ)}`, { signal })
    if (res.ok) {
      const data = await res.json()
      if (Array.isArray(data.results)) {
        serverMatches = data.results
      }
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err
  }

  const combined = [...serverMatches, ...localMatches]
  const seen = new Set()
  const deduped = []
  for (const item of combined) {
    const key = `${item.title.toLowerCase()}|${item.coords[0].toFixed(4)},${item.coords[1].toFixed(4)}`
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(item)
    }
    if (deduped.length >= 8) break
  }
  return deduped
}

// Популярные маршруты для первой страницы
const POPULAR_ROUTES = [
  {
    id: 'flagpole_mountain',
    title: 'Горный флагшток Боз-Болток',
    badge: 'Горы · Подъём ~400 м',
    description: 'Культовый горный заезд от вашего местоположения к гигантскому Государственному Флагштоку на горе Боз-Болток, высота 1200 м. Лучшая панорама на весь Бишкек!',
    coords: [42.7483, 74.5950],
    diff: 'Сложный',
    elevationGain: '+410 м',
    theme: 'mountain'
  },
  {
    id: 'bishkek_arena',
    title: 'Bishkek Arena',
    badge: 'Спорт · 55k зрителей · с. Орок',
    description: 'Маршрут от вашего местоположения к новому главному стадиону страны через велосипедную инфраструктуру Южной магистрали.',
    coords: [42.8120, 74.5120],
    diff: 'Средний',
    elevationGain: '+85 м',
    theme: 'stadium'
  }
]

const places = [
  // ── ПАРКИ И ЗЕЛЁНЫЕ ЗОНЫ (park) ──────────────────────────
  {
    id: 1,
    name: 'Парк Панфилова',
    type: 'park',
    position: [42.8778, 74.6088],
    description: 'Исторический парк в центре Бишкека с тенистыми аллеями и фонтанами. Спокойный асфальт для прогулок.'
  },
  {
    id: 2,
    name: 'Парк Ынтымак-1 и Ынтымак-2',
    type: 'park',
    position: [42.8340, 74.5870],
    description: 'Главный вейв-парк столицы с широкими аллеями, гладким асфальтом, скейт-парком и выделенной велополосой.'
  },
  {
    id: 3,
    name: 'Парк Победы им. Д. Асанова — Южные ворота',
    type: 'park',
    position: [42.8275, 74.6120],
    description: 'Зелёный парк на юге города с гладкими аллеями и прямым выездом на велодорожку по Южной магистрали.'
  },
  {
    id: 4,
    name: 'Парк Ататюрка',
    type: 'park',
    position: [42.8398, 74.5992],
    description: 'Уютный тенистый парк с грунтовыми и асфальтированными дорожками. Отличная прохлада в жаркие дни.'
  },
  {
    id: 5,
    name: 'Ботанический сад им. Э. Гареева',
    type: 'park',
    position: [42.8530, 74.6315],
    description: 'Огромная природная территория с гравийными и лесными тропами — идеальное место для кросс-кантри MTB.'
  },
  {
    id: 6,
    name: 'Парк Здоровья',
    type: 'park',
    position: [42.8385, 74.5855],
    description: 'Специализированная спортивная зона с велодорожкой, беговыми тропами и тренажёрами на открытом воздухе.'
  },
  {
    id: 7,
    name: 'Дубовый парк им. Ч. Айтматова',
    type: 'park',
    position: [42.8770, 74.6065],
    description: 'Старейший парк в сердце Бишкека со скульптурами под открытым небом и вековыми дубовыми аллеями.'
  },
  {
    id: 8,
    name: 'Карагачевая роща',
    type: 'park',
    position: [42.9030, 74.6210],
    description: 'Обширный природный лесопарк на севере Бишкека с озёрами Комсомольское и Пионерское, трассами для MTB.'
  },
  {
    id: 9,
    name: 'Бульвар Эркиндик',
    type: 'park',
    position: [42.8680, 74.6080],
    description: 'Живописная пешеходная аллея от ж/д вокзала до площади Ала-Тоо, любимый зелёный маршрут горожан.'
  },
  {
    id: 10,
    name: 'Парк Молодёжный',
    type: 'park',
    position: [42.8940, 74.5750],
    description: 'Тихий парк на северо-западе города вдоль реки Ала-Арча с просторными дорожками без автомобилей.'
  },
  {
    id: 11,
    name: 'Сквер Тоголока Молдо',
    type: 'park',
    position: [42.8805, 74.5960],
    description: 'Уютный сквер с новым асфальтом и лавочками, удобная связка при движении по центру.'
  },

  // ── ОПАСНЫЕ ЗОНЫ И СЛОЖНЫЕ УЧАСТКИ (danger) ──────────────
  {
    id: 12,
    name: 'Развязка ул. 7 Апреля / пр. Чуй',
    type: 'danger',
    position: [42.8758, 74.6385],
    description: 'Высокая скорость машин, съезды без светофоров, плотный поток маршруток. Велосипедистам рекомендуется спешиваться.'
  },
  {
    id: 13,
    name: 'Круговое кольцо ул. Ахунбаева / ул. 7 Апреля',
    type: 'danger',
    position: [42.8420, 74.6365],
    description: 'Сложный круговой разъезд с плохим обзором. Водители часто не замечают велосипедистов при съезде.'
  },
  {
    id: 14,
    name: 'Перекрёсток пр. Жибек Жолу / пр. Манаса',
    type: 'danger',
    position: [42.8845, 74.5865],
    description: 'Тяжёлый грузовой трафик, колеи на асфальте, отсутствие обочины и загазованность. Держитесь тротуара!'
  },
  {
    id: 15,
    name: 'Мост по ул. Л. Толстого / Байтик Баатыра',
    type: 'danger',
    position: [42.8640, 74.6105],
    description: 'Опасные продольные решётки ливнёвок, сужение дороги под ж/д путями. Рекомендуется осторожность.'
  },
  {
    id: 16,
    name: 'Район Ошского рынка — ул. Киевская / Бейшеналиевой',
    type: 'danger',
    position: [42.8745, 74.5720],
    description: 'Хаотичный поток пешеходов, тележек и такси, разбитый асфальт. Высокий риск падений и кражи велосипеда.'
  },
  {
    id: 17,
    name: 'Спуск к БЧК по ул. Алма-Атинской',
    type: 'danger',
    position: [42.9050, 74.6390],
    description: 'Крутой уклон дороги, плохая освещённость в сумерках, высокая скорость автотранспорта на объездную.'
  },
  {
    id: 18,
    name: 'Кольцо пр. Ч. Айтматова / ул. А. Токомбаева',
    type: 'danger',
    position: [42.8330, 74.5910],
    description: 'Скоростной транспортный узел. Пересекайте перекрёсток строго по подземному или регулируемому переходу!'
  },
  {
    id: 19,
    name: 'Район Западного автовокзала',
    type: 'danger',
    position: [42.8750, 74.5510],
    description: 'Внезапные маневры междугородних микроавтобусов, припаркованные вторым рядом машины, закрытый обзор.'
  },
  {
    id: 20,
    name: 'Ж/Д переезд ул. Льва Толстого / ул. Ауэзова',
    type: 'danger',
    position: [42.8610, 74.6720],
    description: 'Рельсы пересекают дорогу под острым углом, отсутствует резиновый велонастил. Сбавляйте скорость!'
  },

  // ── ВЕЛОТОЧКИ, МАСТЕРСКИЕ И ПИТ-СТОПЫ (bike) ─────────────
  {
    id: 21,
    name: 'Велосервис и прокат в парке Ынтымак',
    type: 'bike',
    position: [42.8335, 74.5880],
    description: 'Общественный насос для подкачки шин, базовый инструмент, прокат шлемов и городских/горных велосипедов.'
  },
  {
    id: 22,
    name: 'Веломастерская & Магазин Gergert Sport',
    type: 'bike',
    position: [42.8560, 74.6180],
    description: 'Крупный велоцентр на ул. Горького: комплексное ТО, настройка переключателей, прокачка тормозов, запчасти.'
  },
  {
    id: 23,
    name: 'Веломастерская «Эдельвейс»',
    type: 'bike',
    position: [42.8575, 74.6095],
    description: 'Проверенная мастерская на ул. Байтик Баатыра: ремонт камер, исправление восьмёрок, смазка цепей.'
  },
  {
    id: 24,
    name: 'Пит-стоп райдеров «Bike & Coffee» — Южные ворота',
    type: 'bike',
    position: [42.8285, 74.6110],
    description: 'Удобная точка сбора: велопарковка, питьевая вода, кофе, бесплатная подкачка перед выездом в горы.'
  },
  {
    id: 25,
    name: 'Веломагазин & Сервис «Ride Shop»',
    type: 'bike',
    position: [42.8450, 74.5878],
    description: 'Мастерская на пр. Ч. Айтматова: аксессуары, шлемы, велокомпьютеры, настройка трансмиссии.'
  },
  {
    id: 26,
    name: 'Велоточка «Velo.kg Центр»',
    type: 'bike',
    position: [42.8755, 74.5970],
    description: 'Быстрый ремонт проколов в центре города, камеры всех диаметров, велозамки и фонари.'
  },

  // ── ДОСТОПРИМЕЧАТЕЛЬНОСТИ И ФЛАГШТОКИ (place / flag) ───────
  {
    id: 27,
    name: 'Главный флагшток Кыргызстана — пл. Ала-Тоо',
    type: 'flag',
    icon: '🇰🇬',
    position: [42.87639, 74.60389],
    description: 'Главный государственный флагшток Кыргызской Республики на площади Ала-Тоо, почётный караул'
  },
  {
    id: 28,
    name: 'Флагшток на горе Боз-Болток — Панорама',
    type: 'flag',
    icon: '🚩',
    position: [42.79586, 74.60859],
    description: '75-метровый государственный флагшток на горе Боз-Болток. Популярная вершина для велоподъёмов с панорамой на город'
  },
  {
    id: 29,
    name: 'Площадь Ала-Тоо',
    type: 'place',
    position: [42.8766, 74.6037],
    description: 'Центральная площадь столицы с Историческим музеем, фонтанами и памятником Манасу.'
  },
  {
    id: 30,
    name: 'Площадь Победы',
    type: 'place',
    position: [42.8785, 74.6165],
    description: 'Мемориальный комплекс в виде юрты, широкие плиточные площадки для вечернего катания.'
  },
  {
    id: 31,
    name: 'Национальная филармония им. Т. Сатылганова',
    type: 'place',
    position: [42.8760, 74.5875],
    description: 'Памятник Манасу и Семетею, просторная площадь с фонтанами — традиционное место встречи райдеров.'
  },
  {
    id: 32,
    name: 'Панорама Бишкека — 12-й микрорайон',
    type: 'place',
    position: [42.8020, 74.6350],
    description: 'Смотровая площадка в предгорьях с захватывающим панорамным видом на весь ночной Бишкек.'
  }
]

// Сеть официальных велодорожек Бишкека
const BIKE_LANES = [
  {
    id: 'tokombaeva',
    name: 'Велодорожка по Южной магистрали',
    street: 'ул. Аалы Токомбаева / пр. Масалиева',
    distanceKm: '7.2',
    surface: 'Выделенный асфальт с разметкой',
    coordinates: [
      [42.8258, 74.6468],
      [42.8265, 74.6415],
      [42.8272, 74.6360],
      [42.8280, 74.6290],
      [42.8288, 74.6225],
      [42.8300, 74.6145],
      [42.8312, 74.6070],
      [42.8322, 74.5985],
      [42.8335, 74.5900],
      [42.8342, 74.5825],
      [42.8350, 74.5760],
      [42.8355, 74.5700],
      [42.8360, 74.5650]
    ]
  },
  {
    id: 'aitmatov',
    name: 'Велодорожка по пр. Чингиза Айтматова',
    street: 'пр. Чингиза Айтматова',
    distanceKm: '4.8',
    surface: 'Обособленная велодорожка до центра',
    coordinates: [
      [42.8335, 74.5900],
      [42.8390, 74.5892],
      [42.8445, 74.5885],
      [42.8495, 74.5880],
      [42.8540, 74.5875],
      [42.8590, 74.5872],
      [42.8640, 74.5870],
      [42.8680, 74.5869],
      [42.8715, 74.5868],
      [42.8760, 74.5866]
    ]
  },
  {
    id: 'baitik',
    name: 'Велодорожка по ул. Байтик Баатыра / Абдрахманова',
    street: 'ул. Байтик Баатыра — ул. Абдрахманова',
    distanceKm: '5.6',
    surface: 'Асфальтированная дорожка вдоль парков',
    coordinates: [
      [42.8312, 74.6070],
      [42.8370, 74.6075],
      [42.8425, 74.6080],
      [42.8480, 74.6082],
      [42.8535, 74.6085],
      [42.8590, 74.6088],
      [42.8645, 74.6090],
      [42.8700, 74.6095],
      [42.8755, 74.6100],
      [42.8810, 74.6102],
      [42.8845, 74.6105]
    ]
  },
  {
    id: 'chuy',
    name: 'Велополоса по проспекту Чуй',
    street: 'пр. Чуй — центр',
    distanceKm: '4.2',
    surface: 'Центральная выделенная велополоса',
    coordinates: [
      [42.8750, 74.5750],
      [42.8753, 74.5810],
      [42.8756, 74.5865],
      [42.8758, 74.5910],
      [42.8760, 74.5950],
      [42.8763, 74.5995],
      [42.8766, 74.6037],
      [42.8768, 74.6095],
      [42.8770, 74.6150],
      [42.8773, 74.6195],
      [42.8775, 74.6240]
    ]
  },
  {
    id: 'erkindik',
    name: 'Велопешеходная аллея Эркиндик',
    street: 'бульвар Эркиндик',
    distanceKm: '2.1',
    surface: 'Парковая аллея, плитка и асфальт',
    coordinates: [
      [42.8655, 74.6055],
      [42.8685, 74.6052],
      [42.8715, 74.6050],
      [42.8745, 74.6048],
      [42.8770, 74.6045],
      [42.8805, 74.6042],
      [42.8835, 74.6040]
    ]
  },
  {
    id: 'toktogul',
    name: 'Велополоса по ул. Токтогула',
    street: 'ул. Токтогула',
    distanceKm: '2.6',
    surface: 'Обособленная полоса с разметкой',
    coordinates: [
      [42.8705, 74.5865],
      [42.8708, 74.5910],
      [42.8710, 74.5960],
      [42.8712, 74.6005],
      [42.8715, 74.6048],
      [42.8718, 74.6105],
      [42.8720, 74.6160]
    ]
  },
  {
    id: 'yntymak_loop',
    name: 'Кольцевая дорожка парка Ынтымак и Здоровья',
    street: 'Парк Ынтымак-1, Ынтымак-2, Парк Здоровья',
    distanceKm: '3.1',
    surface: 'Парковый гладкий асфальт',
    coordinates: [
      [42.8335, 74.5900],
      [42.8315, 74.5940],
      [42.8300, 74.5990],
      [42.8310, 74.6020],
      [42.8330, 74.6030],
      [42.8350, 74.6015],
      [42.8360, 74.5960],
      [42.8350, 74.5920],
      [42.8335, 74.5900]
    ]
  },
  {
    id: 'manas',
    name: 'Велодорожка по пр. Манаса',
    street: 'пр. Манаса',
    distanceKm: '1.4',
    surface: 'Асфальтированная выделенная полоса',
    coordinates: [
      [42.8756, 74.5865],
      [42.8720, 74.5865],
      [42.8680, 74.5866],
      [42.8630, 74.5868]
    ]
  },
  {
    id: 'mederova',
    name: 'Велополоса по ул. Медерова',
    street: 'ул. Медерова',
    distanceKm: '2.5',
    surface: 'Выделенная полоса вдоль улицы',
    coordinates: [
      [42.8540, 74.5875],
      [42.8541, 74.5930],
      [42.8542, 74.5980],
      [42.8543, 74.6030],
      [42.8545, 74.6085],
      [42.8547, 74.6140],
      [42.8548, 74.6190]
    ]
  }
]

const markerIcons = {
  park: '🌳',
  place: '📍',
  bike: '🚲',
  danger: '⚠️',
  flag: '🇰🇬'
}

function makeIcon(type, customIcon) {
  return L.divIcon({
    className: 'custom-marker',
    html: `<div class="map-pin ${type}">${customIcon || markerIcons[type] || type}</div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18]
  })
}

const startIcon = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin start">A</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

const midIcon = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin mid">Б</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

const finishIconB = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin finish">Б</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

const finishIconC = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin finish">В</div>',
  iconSize: [36, 36],
  iconAnchor: [18, 18]
})

const finishIcon = finishIconB

const myLocationIcon = L.divIcon({
  className: 'custom-marker',
  html: `
    <div class="my-location">
      <div class="my-location-dot"></div>
    </div>
  `,
  iconSize: [28, 28],
  iconAnchor: [14, 14]
})

function MapClick({ onPick }) {
  const map = useMap()
  useMapEvents({
    click(event) {
      const container = map.getContainer()
      const deg = Number(container?.parentElement?.dataset?.rotationDeg || 0)
      if (Math.abs(deg % 360) >= 0.01 && event.originalEvent && container) {
        const rect = container.getBoundingClientRect()
        const cx = (rect.left + rect.right) / 2
        const cy = (rect.top + rect.bottom) / 2
        const dx = event.originalEvent.clientX - cx
        const dy = event.originalEvent.clientY - cy
        const rad = (-deg * Math.PI) / 180
        const cos = Math.cos(rad)
        const sin = Math.sin(rad)
        const pt = new L.Point(
          container.clientWidth / 2 + (dx * cos - dy * sin),
          container.clientHeight / 2 + (dx * sin + dy * cos)
        )
        const latlng = map.containerPointToLatLng(pt)
        onPick([latlng.lat, latlng.lng])
        return
      }
      onPick([event.latlng.lat, event.latlng.lng])
    }
  })

  return null
}

function calculateBearingDeg(from, to) {
  if (!from || !to) return 0
  const toRad = deg => (deg * Math.PI) / 180
  const lat1 = toRad(from[0])
  const lat2 = toRad(to[0])
  const dLon = toRad(to[1] - from[1])
  const y = Math.sin(dLon) * Math.cos(lat2)
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon)
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
}

function getRouteForwardBearing(routeCoordinates, currentLocation) {
  if (!Array.isArray(routeCoordinates) || routeCoordinates.length < 2) return null

  let startIdx = 0
  let originPt = routeCoordinates[0]

  if (currentLocation) {
    let bestSegIdx = 0
    let minDistKm = Infinity
    for (let i = 0; i < routeCoordinates.length - 1; i++) {
      const m = pointToSegmentMetricsKm(currentLocation, routeCoordinates[i], routeCoordinates[i + 1])
      if (m.distKm < minDistKm) {
        minDistKm = m.distKm
        bestSegIdx = i
      }
    }
    if (minDistKm <= 0.35) {
      startIdx = bestSegIdx
      originPt = routeCoordinates[bestSegIdx]
    }
  }

  let accKm = 0
  let targetPt = routeCoordinates[Math.min(startIdx + 1, routeCoordinates.length - 1)]
  for (let i = startIdx; i < routeCoordinates.length - 1; i++) {
    accKm += calculateDistance(routeCoordinates[i], routeCoordinates[i + 1])
    targetPt = routeCoordinates[i + 1]
    if (accKm >= 0.08) break
  }

  if (calculateDistance(originPt, targetPt) < 0.005 && routeCoordinates.length >= 2) {
    return calculateBearingDeg(
      routeCoordinates[routeCoordinates.length - 2],
      routeCoordinates[routeCoordinates.length - 1]
    )
  }

  return calculateBearingDeg(originPt, targetPt)
}

function MapRotationController({ stageSize }) {
  const map = useMap()

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        map.invalidateSize({ animate: false })
      } catch { }
    }, 30)
    return () => clearTimeout(timer)
  }, [stageSize, map])

  useEffect(() => {
    const container = map.getContainer()
    const draggable = map.dragging && map.dragging._draggable
    if (!draggable) return

    const onPreDrag = () => {
      const deg = Number(container?.parentElement?.dataset?.rotationDeg || 0)
      if (Math.abs(deg % 360) < 0.01) return
      const scaleX = draggable._parentScale?.x || 1
      const scaleY = draggable._parentScale?.y || 1
      const screenDx = (draggable._newPos.x - draggable._startPos.x) * scaleX
      const screenDy = (draggable._newPos.y - draggable._startPos.y) * scaleY
      const rad = (-deg * Math.PI) / 180
      const cos = Math.cos(rad)
      const sin = Math.sin(rad)
      draggable._newPos.x = draggable._startPos.x + (screenDx * cos - screenDy * sin)
      draggable._newPos.y = draggable._startPos.y + (screenDx * sin + screenDy * cos)
    }

    draggable.on('predrag', onPreDrag)
    return () => {
      draggable.off('predrag', onPreDrag)
    }
  }, [map])

  return null
}

function RotatedMapViewport({ bearingDeg, className = '', children }) {
  const viewportRef = useRef(null)
  const stageRef = useRef(null)
  const continuousAngleRef = useRef(0)
  const [boxSize, setBoxSize] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const updateSize = () => {
      setBoxSize(prev =>
        prev.width === el.clientWidth && prev.height === el.clientHeight
          ? prev
          : { width: el.clientWidth, height: el.clientHeight }
      )
    }
    updateSize()
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(updateSize)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', updateSize)
    return () => window.removeEventListener('resize', updateSize)
  }, [])

  const isRotated = bearingDeg !== null && bearingDeg !== undefined
  const stageSize = isRotated && boxSize.width > 0 && boxSize.height > 0
    ? Math.ceil(Math.hypot(boxSize.width, boxSize.height)) + 24
    : 0
  const fitPad = stageSize > 0
    ? Math.max(44, Math.round((stageSize - Math.min(boxSize.width, boxSize.height)) / 2) + 32)
    : 50

  useEffect(() => {
    const targetCss = isRotated ? -bearingDeg : 0
    const rawDiff = targetCss - continuousAngleRef.current
    const delta = ((((rawDiff % 360) + 360) % 360) + 180) % 360 - 180
    const nextAngle = continuousAngleRef.current + delta
    continuousAngleRef.current = nextAngle

    const stageEl = stageRef.current
    if (stageEl) {
      stageEl.dataset.rotationDeg = nextAngle.toFixed(1)
      stageEl.style.transform = `translate(-50%, -50%) rotate(${nextAngle.toFixed(1)}deg)`
      stageEl.style.setProperty('--map-counter-rotation', `${(-nextAngle).toFixed(1)}deg`)
    }
  }, [bearingDeg, isRotated])

  const stageStyle = stageSize > 0
    ? { width: `${stageSize}px`, height: `${stageSize}px` }
    : { width: '100%', height: '100%' }

  return (
    <div ref={viewportRef} className={`map-rotator-viewport ${className}`}>
      <div ref={stageRef} className="map-rotator-stage" style={stageStyle}>
        {typeof children === 'function'
          ? children({ stageSize, fitPad })
          : children}
      </div>
    </div>
  )
}

function MapCenter({ position, trigger, followActive = false, hasRoute = false }) {
  const map = useMap()
  const prevTriggerRef = useRef(trigger)
  const didInitialCenterRef = useRef(false)
  const userDraggedRef = useRef(false)

  useEffect(() => {
    const onDragStart = () => {
      userDraggedRef.current = true
    }
    map.on('dragstart', onDragStart)
    return () => {
      map.off('dragstart', onDragStart)
    }
  }, [map])

  useEffect(() => {
    if (!position) return

    const triggerChanged = trigger !== prevTriggerRef.current
    prevTriggerRef.current = trigger

    if (triggerChanged && trigger > 0) {
      userDraggedRef.current = false
      didInitialCenterRef.current = true
      map.stop()
      map.flyTo(position, Math.max(map.getZoom(), 18), { duration: 0.65, easeLinearity: 0.35 })
      return
    }

    if (!didInitialCenterRef.current) {
      didInitialCenterRef.current = true
      if (!hasRoute) {
        map.setView(position, Math.max(map.getZoom(), 16), { animate: false })
      }
      return
    }

    if (followActive && !userDraggedRef.current) {
      map.panTo(position, { animate: true, duration: 0.4 })
    }
  }, [position, trigger, followActive, hasRoute, map])

  return null
}

function MapRouteFit({ coordinates, suppressUntilRef, fitPad = 50 }) {
  const map = useMap()
  const prevKeyRef = useRef('')

  useEffect(() => {
    if (coordinates && coordinates.length > 1) {
      const first = coordinates[0]
      const last = coordinates[coordinates.length - 1]
      const routeKey = `${coordinates.length}:${first?.[0]},${first?.[1]}:${last?.[0]},${last?.[1]}`
      if (routeKey === prevKeyRef.current) return
      prevKeyRef.current = routeKey
      if (suppressUntilRef?.current && Date.now() < suppressUntilRef.current) {
        return
      }
      try {
        const bounds = L.latLngBounds(coordinates)
        map.fitBounds(bounds, { padding: [fitPad, fitPad], maxZoom: 16 })
      } catch (e) {
        // ignore
      }
    } else {
      prevKeyRef.current = ''
    }
  }, [coordinates, map, suppressUntilRef, fitPad])

  return null
}

function MapController({ mapRef, expanded }) {
  const map = useMap()

  useEffect(() => {
    mapRef.current = map
  }, [map, mapRef])

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        map.invalidateSize({ animate: true })
      } catch { }
    }, 80)
    return () => clearTimeout(timer)
  }, [expanded, map])

  return null
}

function validatePasswordStandard(password) {
  if (!password || typeof password !== 'string') return false
  if (/[а-яёА-ЯЁ]/.test(password)) return false // русские буквы запрещены
  const hasMinLength = password.length >= 8
  const hasNumber = /\d/.test(password)
  const hasUppercase = /[A-Z]/.test(password)
  return hasMinLength && hasNumber && hasUppercase
}

function PasswordChecklist({ password }) {
  const pass = password || ''
  const hasMinLength = pass.length >= 8
  const hasUppercase = /[A-Z]/.test(pass)
  const hasNumber = /\d/.test(pass)
  const hasNoCyrillic = !/[а-яёА-ЯЁ]/.test(pass)

  const score = [hasMinLength, hasUppercase, hasNumber, hasNoCyrillic && pass.length > 0].filter(Boolean).length

  return (
    <div className="password-checklist-box">
      <div className="password-strength-bar-wrap">
        <div className={`password-strength-bar level-${Math.min(3, Math.floor((score / 4) * 3))}`} />
        <span className="password-strength-label">
          {score <= 1 && 'Слишком простой'}
          {score === 2 && 'Слабый пароль'}
          {score === 3 && 'Хороший пароль'}
          {score === 4 && 'Надёжный пароль 👍'}
        </span>
      </div>
      <div className="password-rules-list">
        <div className={`password-rule-item ${hasMinLength ? 'met' : ''}`}>
          {hasMinLength ? <Check size={12} strokeWidth={3} className="rule-icon check" /> : <span className="rule-dot" />}
          <span>Минимум 8 символов</span>
        </div>
        <div className={`password-rule-item ${hasUppercase ? 'met' : ''}`}>
          {hasUppercase ? <Check size={12} strokeWidth={3} className="rule-icon check" /> : <span className="rule-dot" />}
          <span>Заглавная латинская буква A-Z</span>
        </div>
        <div className={`password-rule-item ${hasNumber ? 'met' : ''}`}>
          {hasNumber ? <Check size={12} strokeWidth={3} className="rule-icon check" /> : <span className="rule-dot" />}
          <span>Хотя бы одна цифра</span>
        </div>
        <div className={`password-rule-item ${hasNoCyrillic && pass.length > 0 ? 'met' : (pass && !hasNoCyrillic ? 'error' : '')}`}>
          {hasNoCyrillic && pass.length > 0 ? (
            <Check size={12} strokeWidth={3} className="rule-icon check" />
          ) : pass && !hasNoCyrillic ? (
            <X size={12} strokeWidth={3} className="rule-icon error" color="#ef4444" />
          ) : (
            <span className="rule-dot" />
          )}
          <span>Без русских букв, только латиница</span>
        </div>
      </div>
      {pass && !hasNoCyrillic && (
        <div className="password-cyrillic-warning">
          ⚠️ В пароле обнаружены русские буквы! Переключите раскладку на английский язык.
        </div>
      )}
    </div>
  )
}

const BIKE_LANE_KEYWORDS = [
  'токомбаев', 'масалиев', 'южная', 'айтматов', 'мира',
  'байтик', 'баатыр', 'абдрахманов', 'советск', 'чуй',
  'эркиндик', 'дзержинск', 'токтогул', 'ынтымак', 'здоровь',
  'парк', 'манас', 'медеров'
]

function isBikeLaneStreet(name) {
  if (!name) return false
  const lower = name.toLowerCase()
  return BIKE_LANE_KEYWORDS.some(k => lower.includes(k))
}

function formatStepInstruction(step) {
  if (step.instruction) return step.instruction
  const type = step.maneuver?.type || ''
  const modifier = step.maneuver?.modifier || ''
  const name = step.name ? step.name.trim() : ''
  const isBike = step.isBike !== undefined ? step.isBike : isBikeLaneStreet(name)

  const roadText = isBike
    ? (name ? `по велодорожке ${name}` : 'по выделенной велодорожке')
    : (name ? `по тротуару вдоль ${name}` : 'по безопасному тротуару')

  if (type === 'depart') {
    return isBike
      ? `Выезд на велодорожку ${name || ''}`.trim()
      : `Старт: по тротуару ${name || ''}`.trim()
  }
  if (type === 'arrive') return `Прибытие в пункт назначения ${name || ''}`.trim()
  if (type === 'roundabout') return `Круговое движение ${roadText}`.trim()

  let action = 'Прямо'
  if (modifier === 'left') action = 'Поверните налево'
  else if (modifier === 'slight left') action = 'Плавный поворот налево'
  else if (modifier === 'sharp left') action = 'Крутой поворот налево'
  else if (modifier === 'right') action = 'Поверните направо'
  else if (modifier === 'slight right') action = 'Плавный поворот направо'
  else if (modifier === 'sharp right') action = 'Крутой поворот направо'
  else if (modifier === 'uturn') action = 'Развернитесь'

  return `${action} ${roadText}`.trim()
}

function renderStepIcon(step, size = 16) {
  const modifier = step?.maneuver?.modifier || ''
  const type = step?.maneuver?.type || ''

  if (type === 'arrive') return <CheckCircle2 size={size} className="step-icon arrive" />
  if (modifier.includes('right')) return <CornerUpRight size={size} className="step-icon right" />
  if (modifier.includes('left')) return <CornerUpLeft size={size} className="step-icon left" />
  return <ArrowUp size={size} className="step-icon straight" />
}

function formatRideTime(totalSec) {
  const hrs = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hrs > 0) {
    return `${hrs}:${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`
  }
  return `${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`
}

function calculateDistance(a, b) {
  if (!a || !b) return 0

  const R = 6371
  const rad = value => value * Math.PI / 180

  const dLat = rad(b[0] - a[0])
  const dLon = rad(b[1] - a[1])

  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a[0])) *
    Math.cos(rad(b[0])) *
    Math.sin(dLon / 2) ** 2

  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x))
}

function toLocalKmXY(point, origin, cosLat) {
  const ky = 111.32
  const kx = 111.32 * cosLat
  return [(point[1] - origin[1]) * kx, (point[0] - origin[0]) * ky]
}

function pointToSegmentMetricsKm(point, segA, segB) {
  const cosLat = Math.cos(((segA[0] + segB[0]) * 0.5 * Math.PI) / 180)
  const [px, py] = toLocalKmXY(point, segA, cosLat)
  const [bx, by] = toLocalKmXY(segB, segA, cosLat)
  const lenSq = bx * bx + by * by
  if (lenSq < 1e-9) {
    return { distKm: Math.hypot(px, py), t: 0 }
  }
  const tRaw = (px * bx + py * by) / lenSq
  const tClamped = Math.max(0, Math.min(1, tRaw))
  const projX = tClamped * bx
  const projY = tClamped * by
  return { distKm: Math.hypot(px - projX, py - projY), t: tRaw }
}

function segmentsIntersectKm(a, b, c, d, origin, cosLat) {
  const [ax, ay] = toLocalKmXY(a, origin, cosLat)
  const [bx, by] = toLocalKmXY(b, origin, cosLat)
  const [cx, cy] = toLocalKmXY(c, origin, cosLat)
  const [dx, dy] = toLocalKmXY(d, origin, cosLat)

  const cross = (ux, uy, vx, vy) => ux * vy - uy * vx
  const d1 = cross(dx - cx, dy - cy, ax - cx, ay - cy)
  const d2 = cross(dx - cx, dy - cy, bx - cx, by - cy)
  const d3 = cross(bx - ax, by - ay, cx - ax, cy - ay)
  const d4 = cross(bx - ax, by - ay, dx - ax, dy - ay)
  const eps = 1e-9

  if (((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
      ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))) {
    return true
  }

  const onSeg = (px, py, qx, qy, rx, ry) =>
    Math.abs(cross(qx - px, qy - py, rx - px, ry - py)) <= eps &&
    rx >= Math.min(px, qx) - eps && rx <= Math.max(px, qx) + eps &&
    ry >= Math.min(py, qy) - eps && ry <= Math.max(py, qy) + eps

  return onSeg(cx, cy, dx, dy, ax, ay) ||
    onSeg(cx, cy, dx, dy, bx, by) ||
    onSeg(ax, ay, bx, by, cx, cy) ||
    onSeg(ax, ay, bx, by, dx, dy)
}

// Умный поиск опорных точек по сети велодорожек Бишкека
// Использует велодорожки только когда маршрут проходит через них или рядом с ними без лишнего крюка
function findBikeLaneWaypoints(start, finish) {
  if (!start || !finish) return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  const directDist = calculateDistance(start, finish)
  if (directDist < 0.35) return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }

  const cosLat = Math.cos(((start[0] + finish[0]) * 0.5 * Math.PI) / 180)
  const [, dLatKm] = toLocalKmXY(finish, start, cosLat)
  const [dLonKm] = toLocalKmXY(finish, start, cosLat)
  const manhattanDist = Math.abs(dLatKm) + Math.abs(dLonKm)
  const gridRefDist = Math.max(directDist, manhattanDist)
  const directGridBaseline = Math.max(directDist, manhattanDist * 0.88)

  // Проверяем, пересекает ли прямой коридор А-Б велодорожки или проходит рядом с ними
  let corridorIntersects = false
  let minCorridorDist = Infinity
  for (const lane of BIKE_LANES) {
    const coords = lane.coordinates
    for (let i = 0; i < coords.length - 1; i++) {
      const p1 = coords[i]
      const p2 = coords[i + 1]
      if (!corridorIntersects && segmentsIntersectKm(start, finish, p1, p2, start, cosLat)) {
        corridorIntersects = true
        minCorridorDist = 0
        break
      }
      const d = Math.min(
        pointToSegmentMetricsKm(p1, start, finish).distKm,
        pointToSegmentMetricsKm(p2, start, finish).distKm,
        pointToSegmentMetricsKm(start, p1, p2).distKm,
        pointToSegmentMetricsKm(finish, p1, p2).distKm
      )
      if (d < minCorridorDist) minCorridorDist = d
    }
    if (corridorIntersects) break
  }

  // Если весь маршрут далеко в стороне от велодорожек (> 650 м) и не пересекает их — не делаем крюк
  if (!corridorIntersects && minCorridorDist > 0.65) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const nodes = []
  const adj = []

  BIKE_LANES.forEach(lane => {
    let prevIdx = null
    lane.coordinates.forEach(pt => {
      const idx = nodes.length
      nodes.push({ coord: pt, laneId: lane.id, laneName: lane.name })
      adj.push([])
      if (prevIdx !== null) {
        const d = calculateDistance(nodes[prevIdx].coord, pt)
        // Небольшой приоритет велодорожкам (0.72), только когда они действительно по пути
        adj[prevIdx].push({ to: idx, weight: d * 0.72, d })
        adj[idx].push({ to: prevIdx, weight: d * 0.72, d })
      }
      prevIdx = idx
    })
  })

  // Пересадки между пересекающимися велодорожками (< 180 м)
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      if (nodes[i].laneId !== nodes[j].laneId) {
        const d = calculateDistance(nodes[i].coord, nodes[j].coord)
        if (d <= 0.18) {
          adj[i].push({ to: j, weight: d * 0.85, d })
          adj[j].push({ to: i, weight: d * 0.85, d })
        }
      }
    }
  }

  const S = nodes.length
  nodes.push({ coord: start, laneId: 'start', laneName: 'Старт — тротуар' })
  adj.push([])

  const F = nodes.length
  nodes.push({ coord: finish, laneId: 'finish', laneName: 'Финиш — тротуар' })
  adj.push([])

  // Прямой путь А -> Б по тротуарам без искусственного завышения цены
  adj[S].push({ to: F, weight: directGridBaseline * 1.12, d: directDist })

  // Подключение к велодорожкам только по направлению маршрута, без увода назад/в сторону
  const maxApproachDist = corridorIntersects
    ? Math.max(0.55, directDist * 0.85)
    : Math.min(1.5, Math.max(0.45, directDist * 0.55))

  for (let i = 0; i < S; i++) {
    const proj = pointToSegmentMetricsKm(nodes[i].coord, start, finish)
    const dS = calculateDistance(start, nodes[i].coord)
    if (dS <= maxApproachDist && (proj.t >= -0.15 || dS <= 0.35)) {
      adj[S].push({ to: i, weight: dS + 0.12, d: dS })
    }
    const dF = calculateDistance(nodes[i].coord, finish)
    if (dF <= maxApproachDist && (proj.t <= 1.15 || dF <= 0.35)) {
      adj[i].push({ to: F, weight: dF + 0.12, d: dF })
    }
  }

  // Поиск оптимального пути по графу (Дейкстра)
  const dist = new Array(nodes.length).fill(Infinity)
  const prev = new Array(nodes.length).fill(null)
  const visited = new Array(nodes.length).fill(false)
  dist[S] = 0

  for (let iter = 0; iter < nodes.length; iter++) {
    let u = -1
    let minD = Infinity
    for (let i = 0; i < nodes.length; i++) {
      if (!visited[i] && dist[i] < minD) {
        minD = dist[i]
        u = i
      }
    }
    if (u === -1 || u === F) break
    visited[u] = true

    for (const edge of adj[u]) {
      if (dist[u] + edge.weight < dist[edge.to]) {
        dist[edge.to] = dist[u] + edge.weight
        prev[edge.to] = u
      }
    }
  }

  const path = []
  let curr = F
  while (curr !== null) {
    path.unshift(curr)
    curr = prev[curr]
  }

  // Если путь прямой (без велодорожек)
  if (path.length <= 2) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const bikePoints = path
    .map(idx => nodes[idx])
    .filter(p => p.laneId !== 'start' && p.laneId !== 'finish')

  // Минимум 2 точки на велодорожке, чтобы не заезжать ради одного перекрёстка
  if (bikePoints.length < 2) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  // Расчет километража на велодорожках и длины подходов
  let bikeLaneDist = 0
  for (let i = 0; i < bikePoints.length - 1; i++) {
    bikeLaneDist += calculateDistance(bikePoints[i].coord, bikePoints[i + 1].coord)
  }

  const approachDist = calculateDistance(start, bikePoints[0].coord)
  const exitDist = calculateDistance(bikePoints[bikePoints.length - 1].coord, finish)
  const totalGraphDist = approachDist + bikeLaneDist + exitDist

  // Отсекаем случайные короткие касания (< 200 м) и чрезмерные крюки
  if (bikeLaneDist < 0.2) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const maxAllowedDist = corridorIntersects
    ? gridRefDist * 1.25 + 0.25
    : gridRefDist * 1.18 + 0.15

  if (totalGraphDist > maxAllowedDist) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  if (!corridorIntersects && bikeLaneDist < (approachDist + exitDist) * 0.45) {
    return { waypoints: [], usedLanes: [], bikeLaneDist: 0 }
  }

  const usedLanes = [...new Set(bikePoints.map(p => p.laneName))]

  // Выбор ключевых контрольных точек для OSRM
  const rawWaypoints = []
  rawWaypoints.push(bikePoints[0].coord)

  let lastLane = bikePoints[0].laneId
  for (let i = 1; i < bikePoints.length - 1; i++) {
    if (bikePoints[i].laneId !== lastLane) {
      rawWaypoints.push(bikePoints[i].coord)
      lastLane = bikePoints[i].laneId
    } else if (i % 3 === 0) {
      rawWaypoints.push(bikePoints[i].coord)
    }
  }

  if (bikePoints.length > 1) {
    rawWaypoints.push(bikePoints[bikePoints.length - 1].coord)
  }

  // Удаление дубликатов и слишком близких точек (< 50м)
  const waypoints = []
  for (const pt of rawWaypoints) {
    if (waypoints.length === 0) {
      waypoints.push(pt)
    } else {
      const last = waypoints[waypoints.length - 1]
      if (calculateDistance(last, pt) > 0.05) {
        waypoints.push(pt)
      }
    }
  }

  return {
    waypoints,
    bikePoints,
    usedLanes,
    bikeLaneDist: Number(bikeLaneDist.toFixed(2))
  }
}

// Построение детальных пошаговых инструкций по велодорожкам
function buildBikeRouteSteps(start, finish, bikePoints) {
  if (!bikePoints || bikePoints.length === 0) return []
  const steps = []
  const entry = bikePoints[0]
  const exit = bikePoints[bikePoints.length - 1]

  const distToEntry = calculateDistance(start, entry.coord) * 1000
  if (distToEntry > 40) {
    steps.push({
      instruction: `Старт: движение по тротуару к велодорожке ${entry.laneName}`,
      name: entry.laneName,
      distance: distToEntry,
      maneuver: { type: 'depart', modifier: 'straight' },
      isBike: false
    })
  }

  steps.push({
    instruction: `Выезд на велодорожку ${entry.laneName}`,
    name: entry.laneName,
    distance: 25,
    maneuver: { type: 'turn', modifier: 'slight right' },
    isBike: true
  })

  let curLane = entry.laneId
  let curLaneName = entry.laneName
  let curDist = 0

  for (let i = 0; i < bikePoints.length - 1; i++) {
    const d = calculateDistance(bikePoints[i].coord, bikePoints[i + 1].coord) * 1000
    if (bikePoints[i + 1].laneId !== curLane) {
      if (curDist > 0) {
        steps.push({
          instruction: `Движение прямо по велодорожке ${curLaneName}`,
          name: curLaneName,
          distance: curDist,
          maneuver: { type: 'continue', modifier: 'straight' },
          isBike: true
        })
      }
      steps.push({
        instruction: `Поворот на велодорожку ${bikePoints[i + 1].laneName}`,
        name: bikePoints[i + 1].laneName,
        distance: d,
        maneuver: { type: 'turn', modifier: 'right' },
        isBike: true
      })
      curLane = bikePoints[i + 1].laneId
      curLaneName = bikePoints[i + 1].laneName
      curDist = 0
    } else {
      curDist += d
    }
  }

  if (curDist > 0) {
    steps.push({
      instruction: `Движение прямо по велодорожке ${curLaneName}`,
      name: curLaneName,
      distance: curDist,
      maneuver: { type: 'continue', modifier: 'straight' },
      isBike: true
    })
  }

  const distFromExit = calculateDistance(exit.coord, finish) * 1000
  if (distFromExit > 40) {
    steps.push({
      instruction: 'Съезд с велодорожки на безопасный тротуар',
      name: 'тротуар',
      distance: distFromExit,
      maneuver: { type: 'turn', modifier: 'slight right' },
      isBike: false
    })
  }

  steps.push({
    instruction: 'Прибытие в пункт назначения',
    name: 'финиш',
    distance: 0,
    maneuver: { type: 'arrive', modifier: '' },
    isBike: false
  })

  return steps
}

// ── РАСЧЁТ ПЕРЕПАДОВ ВЫСОТ И РЕЛЬЕФА БИШКЕКА ──────────────────────────
function getBishkekElevation(lat, lon) {
  const base = 753
  const dLat = 42.8765 - lat
  const dLon = lon - 74.6037
  return Math.round(base + dLat * 2950 + dLon * 90)
}

function getStreetForCoord(coord) {
  if (!coord) return 'тротуар'
  let closestName = 'городской тротуар'
  let minDist = Infinity
  for (const lane of BIKE_LANES) {
    for (const pt of lane.coordinates) {
      const d = calculateDistance(coord, pt)
      if (d < minDist) {
        minDist = d
        closestName = lane.name
      }
    }
  }
  return minDist <= 0.35 ? closestName : 'тротуар'
}

function analyzeElevationProfile(coords, elevs) {
  if (!coords || coords.length < 2 || !elevs || elevs.length !== coords.length) {
    return { ascent: 0, descent: 0, minElev: 0, maxElev: 0, avgGrade: 0, maxGrade: 0, profile: [], segments: [] }
  }

  let totalAscent = 0
  let totalDescent = 0
  let minElev = elevs[0]
  let maxElev = elevs[0]
  let maxGrade = 0

  const profile = []
  let cumDist = 0
  profile.push({
    coord: coords[0],
    elev: elevs[0],
    dist: 0,
    grade: 0,
    street: getStreetForCoord(coords[0])
  })

  for (let i = 1; i < coords.length; i++) {
    const d = calculateDistance(coords[i - 1], coords[i])
    cumDist += d
    const dElev = elevs[i] - elevs[i - 1]
    if (dElev > 0) totalAscent += dElev
    else totalDescent += Math.abs(dElev)

    minElev = Math.min(minElev, elevs[i])
    maxElev = Math.max(maxElev, elevs[i])

    const grade = d > 0.03 ? Number(((dElev / (d * 1000)) * 100).toFixed(1)) : 0
    maxGrade = Math.max(maxGrade, Math.abs(grade))

    profile.push({
      coord: coords[i],
      elev: elevs[i],
      dist: Number(cumDist.toFixed(2)),
      grade,
      street: getStreetForCoord(coords[i])
    })
  }

  // Группировка в сегменты: где происходят подъёмы и спуски
  const rawSegments = []
  let curType = null
  let segStartIdx = 0

  for (let i = 1; i < profile.length; i++) {
    const dDist = profile[i].dist - profile[i - 1].dist
    const dElev = profile[i].elev - profile[i - 1].elev
    const grade = dDist > 0.04 ? (dElev / (dDist * 1000)) * 100 : 0

    let type = 'flat'
    if (grade > 1.2) type = 'climb'
    else if (grade < -1.2) type = 'descent'

    if (curType === null) {
      curType = type
      segStartIdx = 0
    } else if (type !== curType) {
      const segDist = profile[i - 1].dist - profile[segStartIdx].dist
      const segElevDiff = profile[i - 1].elev - profile[segStartIdx].elev
      const segGrade = segDist > 0.06 ? Number(((segElevDiff / (segDist * 1000)) * 100).toFixed(1)) : 0
      rawSegments.push({
        id: `seg-${rawSegments.length}`,
        type: curType,
        startDist: profile[segStartIdx].dist,
        endDist: profile[i - 1].dist,
        distKm: Number(segDist.toFixed(2)),
        elevDiff: Math.round(segElevDiff),
        grade: segGrade,
        startElev: profile[segStartIdx].elev,
        endElev: profile[i - 1].elev,
        locationName: profile[Math.floor((segStartIdx + i - 1) / 2)].street,
        coords: coords.slice(segStartIdx, i),
        startCoord: profile[segStartIdx].coord,
        endCoord: profile[i - 1].coord
      })
      curType = type
      segStartIdx = i - 1
    }
  }

  if (curType !== null && segStartIdx < profile.length - 1) {
    const segDist = profile[profile.length - 1].dist - profile[segStartIdx].dist
    const segElevDiff = profile[profile.length - 1].elev - profile[segStartIdx].elev
    const segGrade = segDist > 0.06 ? Number(((segElevDiff / (segDist * 1000)) * 100).toFixed(1)) : 0
    rawSegments.push({
      id: `seg-${rawSegments.length}`,
      type: curType,
      startDist: profile[segStartIdx].dist,
      endDist: profile[profile.length - 1].dist,
      distKm: Number(segDist.toFixed(2)),
      elevDiff: Math.round(segElevDiff),
      grade: segGrade,
      startElev: profile[segStartIdx].elev,
      endElev: profile[profile.length - 1].elev,
      locationName: profile[Math.floor((segStartIdx + profile.length - 1) / 2)].street,
      coords: coords.slice(segStartIdx),
      startCoord: profile[segStartIdx].coord,
      endCoord: profile[profile.length - 1].coord
    })
  }

  // Фильтруем ощутимые участки (длина от 200м или перепад от 5м)
  const segments = rawSegments.filter(s => s.distKm >= 0.2 || Math.abs(s.elevDiff) >= 5).map(s => ({
    ...s,
    startKm: s.startDist,
    endKm: s.endDist,
    lengthKm: s.distKm,
    diff: s.elevDiff,
    street: s.locationName || 'Улица Бишкека'
  }))
  const avgGrade = cumDist > 0 ? Number(((totalAscent / (cumDist * 1000)) * 100).toFixed(1)) : 0

  return {
    ascent: Math.round(totalAscent),
    descent: Math.round(totalDescent),
    minElev: Math.round(minElev),
    maxElev: Math.round(maxElev),
    avgGrade,
    maxGrade: Number(maxGrade.toFixed(1)),
    profile,
    segments,
    allSegments: rawSegments.map(s => ({
      ...s,
      startKm: s.startDist,
      endKm: s.endDist,
      lengthKm: s.distKm,
      diff: s.elevDiff,
      street: s.locationName || 'Улица Бишкека'
    }))
  }
}

async function fetchElevationData(coords) {
  if (!coords || coords.length < 2) {
    return { ascent: 0, descent: 0, minElev: 0, maxElev: 0, avgGrade: 0, maxGrade: 0, profile: [], segments: [] }
  }

  const step = Math.max(1, Math.floor(coords.length / 32))
  const sampleIndices = []
  for (let i = 0; i < coords.length; i += step) {
    sampleIndices.push(i)
  }
  if (sampleIndices[sampleIndices.length - 1] !== coords.length - 1) {
    sampleIndices.push(coords.length - 1)
  }

  const sampledCoords = sampleIndices.map(idx => coords[idx])
  let elevations = null

  try {
    const lats = sampledCoords.map(c => c[0].toFixed(5)).join(',')
    const lons = sampledCoords.map(c => c[1].toFixed(5)).join(',')
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2800)
    const res = await fetch(url, { signal: controller.signal })
    clearTimeout(timer)
    if (res.ok) {
      const data = await res.json()
      if (Array.isArray(data.elevation) && data.elevation.length === sampledCoords.length) {
        elevations = data.elevation.map(Math.round)
      }
    }
  } catch (e) {
    // fallback to local model
  }

  if (!elevations) {
    elevations = sampledCoords.map(c => getBishkekElevation(c[0], c[1]))
  }

  // Строим высоты для КАЖДОЙ исходной точки маршрута методом линейной интерполяции
  // чтобы линия на карте имела плавный переход цветов на каждом повороте
  const allElevations = new Array(coords.length)
  for (let s = 0; s < sampleIndices.length - 1; s++) {
    const idxA = sampleIndices[s]
    const idxB = sampleIndices[s + 1]
    const elevA = elevations[s]
    const elevB = elevations[s + 1]
    const span = idxB - idxA

    for (let j = idxA; j <= idxB; j++) {
      const t = span > 0 ? (j - idxA) / span : 0
      allElevations[j] = Math.round(elevA + t * (elevB - elevA))
    }
  }
  allElevations[0] = elevations[0]
  allElevations[coords.length - 1] = elevations[elevations.length - 1]

  // Создаем попарные отрезки маршрута с определением подъема, спуска или плоского участка
  const coloredSegments = []
  for (let i = 0; i < coords.length - 1; i++) {
    const pt1 = coords[i]
    const pt2 = coords[i + 1]
    const dKm = calculateDistance(pt1, pt2)
    const e1 = allElevations[i] ?? getBishkekElevation(pt1[0], pt1[1])
    const e2 = allElevations[i + 1] ?? getBishkekElevation(pt2[0], pt2[1])
    const diff = e2 - e1
    const grade = dKm > 0.005 ? (diff / (dKm * 1000)) * 100 : 0

    let slopeType = 'flat'
    // Цвета: НЕ красный!
    // Подъём: Тёплый солнечный оранжево-янтарный (#f59e0b)
    // Спуск: Яркий лазурно-бирюзовый (#06b6d4)
    // Равнина: Насыщенный сине-фиолетовый / индиго (#6366f1)
    let color = '#6366f1'

    if (grade >= 1.0 || diff >= 1) {
      slopeType = 'climb'
      color = '#f59e0b'
    } else if (grade <= -1.0 || diff <= -1) {
      slopeType = 'descent'
      color = '#06b6d4'
    }

    coloredSegments.push({
      coords: [pt1, pt2],
      slopeType,
      color,
      grade: Number(grade.toFixed(1)),
      diff: Math.round(diff),
      startElev: e1,
      endElev: e2
    })
  }

  const analysis = analyzeElevationProfile(sampledCoords, elevations)
  return {
    ...analysis,
    coloredSegments
  }
}

const elevHoverIcon = L.divIcon({
  className: 'custom-marker',
  html: '<div class="map-pin elev-pulse">⛰️</div>',
  iconSize: [32, 32],
  iconAnchor: [16, 16]
})

function ElevationProfileChart({
  elevation,
  hoveredPoint,
  onHoverPoint
}) {
  if (!elevation || !elevation.profile || elevation.profile.length < 2) return null

  const profile = elevation.profile
  const width = 500
  const height = 110
  const padding = { top: 12, bottom: 22, left: 38, right: 14 }
  const plotW = width - padding.left - padding.right
  const plotH = height - padding.top - padding.bottom

  const maxDist = profile[profile.length - 1].dist || 1
  const minE = Math.floor(elevation.minElev / 10) * 10
  const maxE = Math.ceil(elevation.maxElev / 10) * 10
  const spanE = Math.max(20, maxE - minE)

  const points = profile.map(p => {
    const x = padding.left + (p.dist / maxDist) * plotW
    const y = padding.top + plotH - ((p.elev - minE) / spanE) * plotH
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })

  const lineD = `M ${points.join(' L ')}`
  const areaD = `${lineD} L ${padding.left + plotW},${height - padding.bottom} L ${padding.left},${height - padding.bottom} Z`

  function handleMouseMove(e) {
    const rect = e.currentTarget.getBoundingClientRect()
    const mouseX = e.clientX - rect.left
    const svgX = (mouseX / rect.width) * width
    if (svgX < padding.left || svgX > padding.left + plotW) return

    const pct = (svgX - padding.left) / plotW
    const targetDist = pct * maxDist

    let closest = profile[0]
    let minDiff = Infinity
    for (const pt of profile) {
      const diff = Math.abs(pt.dist - targetDist)
      if (diff < minDiff) {
        minDiff = diff
        closest = pt
      }
    }
    onHoverPoint(closest)
  }

  let hoverSvgX = null
  let hoverSvgY = null
  if (hoveredPoint) {
    hoverSvgX = padding.left + (hoveredPoint.dist / maxDist) * plotW
    hoverSvgY = padding.top + plotH - ((hoveredPoint.elev - minE) / spanE) * plotH
  }

  return (
    <div className="elevation-chart-container">
      <div className="elevation-chart-header">
        <div className="elev-chart-title">
          <Activity size={14} />
          <strong>Профиль высот маршрута</strong>
        </div>
        <div className="elev-chart-badges">
          <span className="gain-tag"><TrendingUp size={12} /> +{elevation.ascent} м</span>
          <span className="loss-tag"><TrendingDown size={12} /> -{elevation.descent} м</span>
        </div>
      </div>

      <div className="elevation-svg-wrapper">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="elevation-svg"
          onMouseMove={handleMouseMove}
          onMouseLeave={() => onHoverPoint(null)}
        >
          <defs>
            <linearGradient id="elevAreaGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#10b981" stopOpacity="0.4" />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0.04" />
            </linearGradient>
          </defs>

          {/* Линии сетки */}
          <line
            x1={padding.left}
            y1={padding.top}
            x2={padding.left + plotW}
            y2={padding.top}
            stroke="#e2e8f0"
            strokeDasharray="3 3"
          />
          <line
            x1={padding.left}
            y1={height - padding.bottom}
            x2={padding.left + plotW}
            y2={height - padding.bottom}
            stroke="#cbd5e1"
          />

          {/* Подписи высоты по Y */}
          <text x={padding.left - 6} y={padding.top + 4} textAnchor="end" fontSize="9" fill="#94a3b8" fontWeight="700">
            {maxE}м
          </text>
          <text x={padding.left - 6} y={height - padding.bottom} textAnchor="end" fontSize="9" fill="#94a3b8" fontWeight="700">
            {minE}м
          </text>

          {/* Заливка области */}
          <path d={areaD} fill="url(#elevAreaGrad)" />

          {/* Линия рельефа */}
          <path
            d={lineD}
            fill="none"
            stroke="#059669"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Подписи дистанции по X */}
          <text x={padding.left} y={height - 6} fontSize="9" fill="#94a3b8" fontWeight="600">
            0 км
          </text>
          <text x={padding.left + plotW / 2} y={height - 6} textAnchor="middle" fontSize="9" fill="#94a3b8" fontWeight="600">
            {(maxDist / 2).toFixed(1)} км
          </text>
          <text x={padding.left + plotW} y={height - 6} textAnchor="end" fontSize="9" fill="#94a3b8" fontWeight="600">
            {maxDist.toFixed(1)} км
          </text>

          {/* Курсор при наведении */}
          {hoverSvgX !== null && (
            <>
              <line
                x1={hoverSvgX}
                y1={padding.top}
                x2={hoverSvgX}
                y2={height - padding.bottom}
                stroke="#0f172a"
                strokeWidth="1.5"
                strokeDasharray="2 2"
              />
              <circle
                cx={hoverSvgX}
                cy={hoverSvgY}
                r="4.5"
                fill="#ffc72c"
                stroke="#18181b"
                strokeWidth="2"
              />
            </>
          )}
        </svg>

        {/* Интерактивная подсказка */}
        {hoveredPoint && (
          <div className="elevation-tooltip-floating">
            <span className="tooltip-elev">⛰️ <strong>{hoveredPoint.elev} м</strong></span>
            <span className="tooltip-dist">📏 {hoveredPoint.dist} км · {hoveredPoint.street}</span>
            {hoveredPoint.grade !== 0 && (
              <span className={`tooltip-grade ${hoveredPoint.grade > 0 ? 'climb' : 'descent'}`}>
                {hoveredPoint.grade > 0 ? `🔺 +${hoveredPoint.grade}% подъём` : `🔻 ${hoveredPoint.grade}% спуск`}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

const NAV_ITEMS = [
  { key: 'Карта', icon: Map, label: 'Карта' },
  { key: 'Маршруты', icon: Route, label: 'Маршруты' },
  { key: 'Спидометр', icon: Gauge, label: 'Спидометр' },
  { key: 'Профиль', icon: User, label: 'Профиль' },
]

function App() {
  const [activeTab, setActiveTab] = useState('Карта')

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
        const items = await fetchBishkekAddresses(q, controller.signal)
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
  const activeRouteBearing = useMemo(() => {
    if (!autoRotateMap) return null
    return getRouteForwardBearing(routeCoordinates, currentLocation)
  }, [autoRotateMap, routeCoordinates, currentLocation])
  const [routeDistance, setRouteDistance] = useState(0)
  const [routeDuration, setRouteDuration] = useState(0)
  const [routeSteps, setRouteSteps] = useState([])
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

    // 2. Fallback: расчет по локальным поездкам
    const validRides = (savedRoutes || []).filter(r => (Number(r.distance) || 0) >= 0.1)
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

  // Автоматическая загрузка и синхронизация маршрутов текущего аккаунта из базы данных SQLite
  const loadUserRoutes = useCallback(async (userOverride = null) => {
    const activeUser = userOverride || currentUser

    // Читаем локальный чёрный список удалённых маршрутов
    let localDeleted = []
    try {
      localDeleted = JSON.parse(localStorage.getItem('veloquest_deleted_routes') || '[]').map(String)
    } catch { }

    const combinedDeletedSet = new Set(localDeleted)

    if (activeUser && activeUser.id) {
      try {
        const resData = await apiGetRoutes(activeUser.id)
        const allDbRoutes = Array.isArray(resData) ? resData : (resData?.routes || [])
        const serverDeletedIds = Array.isArray(resData?.deletedRouteIds) ? resData.deletedRouteIds.map(String) : []

        // Синхронизируем список удалённых между всеми устройствами (ПК, телефон)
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

        // Исключаем удалённые маршруты
        const validDbRoutes = allDbRoutes.filter(r => !combinedDeletedSet.has(String(r.id)))

        setSavedRoutes(validDbRoutes)
        try {
          localStorage.setItem('veloquest_saved_routes_' + activeUser.id, JSON.stringify(validDbRoutes))
        } catch { }

        // Подчищаем гостевой кэш, если там были удалённые id
        try {
          const guest = JSON.parse(localStorage.getItem('veloquest_saved_routes_guest') || '[]')
          if (Array.isArray(guest)) {
            const cleanGuest = guest.filter(r => !combinedDeletedSet.has(String(r.id)))
            localStorage.setItem('veloquest_saved_routes_guest', JSON.stringify(cleanGuest))
          }
        } catch { }
        return
      } catch (e) {
        console.warn('Не удалось загрузить маршруты из SQLite, используем локальные:', e.message)
      }
    }

    // Fallback на localStorage если аккаунт гостевой или оффлайн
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

  // Синхронизация точной статистики аккаунта из базы данных SQLite
  const loadUserStats = useCallback(async (userOverride = null) => {
    const activeUser = userOverride || currentUser
    if (!activeUser || !activeUser.id) return
    try {
      const stats = await apiGetUserStats(activeUser.id)
      if (stats) {
        setServerStats(stats)
        try {
          localStorage.setItem('veloquest_stats_' + activeUser.id, JSON.stringify(stats))
        } catch { }
      }
    } catch (e) { }
  }, [currentUser])

  // 1. Загрузка маршрутов и статистики при смене пользователя
  useEffect(() => {
    loadUserRoutes()
    loadUserStats()
  }, [loadUserRoutes, loadUserStats])

  // 2. Автоматическая синхронизация при открытии вкладки "Маршруты"
  useEffect(() => {
    if (activeTab === 'Маршруты') {
      loadUserRoutes()
      loadUserStats()
    }
  }, [activeTab, loadUserRoutes, loadUserStats])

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

  // Вспомогательная функция расчета одного участка маршрута (по велодорожкам или тротуарам)
  async function calculateLeg(pFrom, pTo) {
    const bikeResult = findBikeLaneWaypoints(pFrom, pTo)

    if (bikeResult.bikePoints && bikeResult.bikePoints.length > 0) {
      const entryPoint = bikeResult.bikePoints[0].coord
      const exitPoint = bikeResult.bikePoints[bikeResult.bikePoints.length - 1].coord

      // 1. Подъезд от старта к началу велодорожки (по тротуару)
      let approachCoords = [pFrom]
      const distToEntry = calculateDistance(pFrom, entryPoint)
      if (distToEntry > 0.04) {
        try {
          const appUrl = `https://router.project-osrm.org/route/v1/bicycle/${pFrom[1]},${pFrom[0]};${entryPoint[1]},${entryPoint[0]}?overview=full&geometries=geojson`
          const res = await fetch(appUrl)
          if (res.ok) {
            const data = await res.json()
            if (data.routes && data.routes[0]) {
              approachCoords = data.routes[0].geometry.coordinates.map(([lon, lat]) => [lat, lon])
            }
          }
        } catch (e) {
          approachCoords = [pFrom, entryPoint]
        }
      }

      // 2. Съезд от конца велодорожки к финишу (по тротуару)
      let exitCoords = [pTo]
      const distFromExit = calculateDistance(exitPoint, pTo)
      if (distFromExit > 0.04) {
        try {
          const exitUrl = `https://router.project-osrm.org/route/v1/bicycle/${exitPoint[1]},${exitPoint[0]};${pTo[1]},${pTo[0]}?overview=full&geometries=geojson`
          const res = await fetch(exitUrl)
          if (res.ok) {
            const data = await res.json()
            if (data.routes && data.routes[0]) {
              exitCoords = data.routes[0].geometry.coordinates.map(([lon, lat]) => [lat, lon])
            }
          }
        } catch (e) {
          exitCoords = [exitPoint, pTo]
        }
      }

      // 3. Точные координаты велодорожек (идеальное наложение точка-в-точку на зелёную линию)
      const exactBikeCoords = bikeResult.bikePoints.map(p => p.coord)
      const merged = [...approachCoords, ...exactBikeCoords, ...exitCoords]
      const cleanCoords = []
      for (const pt of merged) {
        if (cleanCoords.length === 0) {
          cleanCoords.push(pt)
        } else {
          const last = cleanCoords[cleanCoords.length - 1]
          if (calculateDistance(last, pt) > 0.003) {
            cleanCoords.push(pt)
          }
        }
      }

      const steps = buildBikeRouteSteps(pFrom, pTo, bikeResult.bikePoints)
      return {
        coords: cleanCoords,
        steps,
        usedLanes: bikeResult.usedLanes || [],
        bikeLaneDist: parseFloat(bikeResult.bikeLaneDist || 0),
        summary: (bikeResult.usedLanes || []).join(' → ')
      }
    } else {
      // Маршрут по тротуарам через OSRM
      const url = `https://router.project-osrm.org/route/v1/bicycle/${pFrom[1]},${pFrom[0]};${pTo[1]},${pTo[0]}?overview=full&geometries=geojson&steps=true`
      const res = await fetch(url)
      if (!res.ok) throw new Error('Ошибка OSRM')
      const data = await res.json()
      if (!data.routes || data.routes.length === 0) throw new Error('Маршрут не найден')

      const route = data.routes[0]
      const coords = route.geometry.coordinates.map(([lon, lat]) => [lat, lon])
      const steps = route.legs ? route.legs.flatMap(l => l.steps || []) : []
      const summary = route.legs ? route.legs.map(l => l.summary).filter(Boolean).join(', ') : ''

      return {
        coords,
        steps,
        usedLanes: [],
        bikeLaneDist: 0,
        summary
      }
    }
  }

  // Автоматический расчёт умного веломаршрута (поддержка 2 или 3 точек)
  useEffect(() => {
    if (skipNextRecalcRef.current) {
      skipNextRecalcRef.current = false
      return
    }
    setIsRouteSaved(false)
    if (!startPoint || !finishPoint) {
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

    let isCancelled = false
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
          // Расчёт маршрута из 3 точек: A -> Б -> В
          const leg1 = await calculateLeg(startPoint, midPoint)
          const leg2 = await calculateLeg(midPoint, finishPoint)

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
          // Расчёт классического маршрута из 2 точек: A -> Б
          const leg = await calculateLeg(startPoint, finishPoint)
          cleanCoords = leg.coords
          allSteps = leg.steps
          usedLanes = leg.usedLanes
          bikeLaneDistNum = leg.bikeLaneDist
          summary = leg.summary
        }

        // Расчет полной дистанции
        let totalDist = 0
        for (let i = 0; i < cleanCoords.length - 1; i++) {
          totalDist += calculateDistance(cleanCoords[i], cleanCoords[i + 1])
        }
        const distKm = totalDist.toFixed(2)
        const durMin = Math.max(1, Math.ceil((totalDist / 15) * 60))

        // Высотный профиль маршрута
        const elevData = await fetchElevationData(cleanCoords)

        // Обогащаем шаги данными об уклоне и высоте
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

        if (isCancelled) return
        setRouteCoordinates(cleanCoords)
        setRouteDistance(distKm)
        setRouteDuration(durMin)
        setRouteSteps(enrichedSteps)
        setRouteSummary(summary)
        setUsedBikeLanes(usedLanes)
        setBikeLaneDistance(bikeLaneDistNum > 0 ? bikeLaneDistNum.toFixed(1) : 0)
        setRouteElevation(elevData)
        setRouteLoading(false)
      } catch (err) {
        if (isCancelled) return
        const pts = midPoint ? [startPoint, midPoint, finishPoint] : [startPoint, finishPoint]
        let directDist = 0
        for (let i = 0; i < pts.length - 1; i++) {
          directDist += calculateDistance(pts[i], pts[i + 1])
        }
        const directTime = Math.max(1, Math.ceil((directDist / 14) * 60))
        const fallbackElev = await fetchElevationData(pts)

        setRouteCoordinates(pts)
        setRouteDistance(directDist.toFixed(2))
        setRouteDuration(directTime)
        setRouteSteps([])
        setRouteSummary(midPoint ? 'Прямой ориентир через точку Б' : 'Прямой ориентир')
        setUsedBikeLanes([])
        setBikeLaneDistance(0)
        setRouteElevation(fallbackElev)
        setRouteError('Сервер маршрутов временно недоступен, показан прямой ориентир')
        setRouteLoading(false)
      }
    }

    calculateSafeRoute()

    return () => {
      isCancelled = true
    }
  }, [startPoint, midPoint, finishPoint])

  const [menuOpen, setMenuOpen] = useState(false)
  const [speed, setSpeed] = useState(0)
  const [maxSpeed, setMaxSpeed] = useState(0)
  const [tracking, setTracking] = useState(false)
  const [watchId, setWatchId] = useState(null)
  const [prevPos, setPrevPos] = useState(null)
  const [prevTime, setPrevTime] = useState(null)
  const [rideSeconds, setRideSeconds] = useState(0)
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

  // Таймер времени текущей поездки
  useEffect(() => {
    let interval = null
    if (tracking) {
      interval = setInterval(() => {
        setRideSeconds(s => s + 1)
      }, 1000)
    }
    return () => {
      if (interval) clearInterval(interval)
    }
  }, [tracking])

  // Автоматически определяем местоположение при запуске, чтобы точка А всегда была готова
  useEffect(() => {
    if (!navigator.geolocation) return
    navigator.geolocation.getCurrentPosition(
      pos => {
        const coords = [pos.coords.latitude, pos.coords.longitude]
        setCurrentLocation(prev => prev || coords)
        setStartPoint(prev => prev || coords)
      },
      () => { },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 10000 }
    )
  }, [])

  function locateMe(onSuccess = null, { centerMap = true } = {}) {
    if (!navigator.geolocation) {
      setLocationError('Браузер не поддерживает геолокацию.')
      return
    }

    setLocating(true)
    setLocationError('')

    navigator.geolocation.getCurrentPosition(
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
      {
        enableHighAccuracy: true,
        timeout: 20000,
        maximumAge: 0
      }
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
    try {
      const mapEl = mainMapRef.current.getContainer()
      const viewportEl = mapEl?.parentElement?.parentElement
      const pad = viewportEl && mapEl && mapEl.clientWidth > viewportEl.clientWidth
        ? Math.max(50, Math.round((mapEl.clientWidth - Math.min(viewportEl.clientWidth, viewportEl.clientHeight)) / 2) + 32)
        : 50
      const bounds = L.latLngBounds(routeCoordinates)
      mainMapRef.current.fitBounds(bounds, { padding: [pad, pad], maxZoom: 16 })
    } catch { }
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
      navigator.geolocation.getCurrentPosition(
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
        { enableHighAccuracy: true, timeout: 6000, maximumAge: 5000 }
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
      const items = await fetchBishkekAddresses(q)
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
            navigator.geolocation.getCurrentPosition(resolve, reject, {
              enableHighAccuracy: true,
              timeout: 6000
            })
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

    // Сохраняем в базу данных SQLite (если пользователь авторизован)
    if (currentUser && currentUser.id) {
      try {
        const savedDbRoute = await apiSaveRoute(route)
        if (savedDbRoute) {
          setSavedRoutes(previous => [savedDbRoute, ...previous.filter(r => r.id !== savedDbRoute.id)])
          try {
            const localKey = 'veloquest_saved_routes_' + currentUser.id
            const cur = JSON.parse(localStorage.getItem(localKey) || '[]')
            localStorage.setItem(localKey, JSON.stringify([savedDbRoute, ...cur.filter(r => r.id !== savedDbRoute.id)]))
          } catch { }
          setRouteSavedToast(true)
          setTimeout(() => setRouteSavedToast(false), 3500)
          return
        }
      } catch (err) {
        console.warn('Ошибка сохранения маршрута в SQLite, сохраняем локально:', err.message)
      }
    }

    // Резервное сохранение в localStorage
    setSavedRoutes(previous => {
      const next = [route, ...previous.filter(r => r.id !== route.id)]
      try {
        localStorage.setItem('veloquest_saved_routes_' + (currentUser?.id || 'guest'), JSON.stringify(next))
      } catch { }
      return next
    })
    setRouteSavedToast(true)
    setTimeout(() => setRouteSavedToast(false), 3500)
  }

  async function deleteSavedRoute(routeId) {
    const idStr = String(routeId)

    // 1. Помещаем в постоянный чёрный список удалённых, чтобы маршрут не воскресал
    try {
      const deletedList = JSON.parse(localStorage.getItem('veloquest_deleted_routes') || '[]')
      if (!deletedList.includes(idStr)) {
        localStorage.setItem('veloquest_deleted_routes', JSON.stringify([...deletedList, idStr]))
      }
    } catch { }

    // 2. Немедленно удаляем из локального стейта и из localStorage
    setSavedRoutes(prev => {
      const filtered = prev.filter(r => String(r.id) !== idStr)
      try {
        if (currentUser?.id) {
          localStorage.setItem('veloquest_saved_routes_' + currentUser.id, JSON.stringify(filtered))
        }
        localStorage.setItem('veloquest_saved_routes_guest', JSON.stringify(filtered))
      } catch { }
      return filtered
    })

    // 3. Отправляем запрос на удаление в БД SQLite
    if (currentUser && currentUser.id) {
      try {
        await apiDeleteRoute(routeId, currentUser.id)
        loadUserStats(currentUser)
      } catch (e) {
        console.warn('Ошибка удаления из SQLite:', e.message)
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
    setStartPoint(route.start)
    setMidPoint(route.mid || null)
    setFinishPoint(route.finish)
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
    } catch { }

    setProfileSavedMsg('Данные профиля и тип велосипеда сохранены!')
    setTimeout(() => setProfileSavedMsg(''), 3000)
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

      if (res.user) {
        setCurrentUser(res.user)
        setUsername(res.user.name)
        setEditName(res.user.name)
        setEditBikeModel(res.user.bikeModel || '')
        localStorage.setItem('veloquest_user', JSON.stringify(res.user))
        setAuthSuccess('Пароль успешно обновлён! Вы вошли в защищённый аккаунт. 🎉')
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
    if (loggedUser.stats) {
      setServerStats(loggedUser.stats)
      try {
        localStorage.setItem('veloquest_stats_' + loggedUser.id, JSON.stringify(loggedUser.stats))
      } catch { }
    }
    setUsername(loggedUser.name)
    setEditName(loggedUser.name)
    setEditBikeModel(loggedUser.bikeModel || '')
    localStorage.setItem('veloquest_user', JSON.stringify(loggedUser))
    loadUserRoutes(loggedUser)
    loadUserStats(loggedUser)
    setAuthSuccess(message)
    setRegPassword('')

    // Автомиграция маршрутов, сохранённых в гостевом режиме
    try {
      const guestRoutes = JSON.parse(localStorage.getItem('veloquest_saved_routes_guest') || '[]')
      if (Array.isArray(guestRoutes) && guestRoutes.length > 0) {
        for (const r of guestRoutes) {
          const toSave = { ...r, userId: loggedUser.id }
          apiSaveRoute(toSave).catch(() => { })
        }
        localStorage.removeItem('veloquest_saved_routes_guest')
        loadUserRoutes(loggedUser)
        loadUserStats(loggedUser)
      }
    } catch { }
  }

  // Обработка входа существующего пользователя из базы данных SQLite
  async function handleLogin(e) {
    if (e && e.preventDefault) e.preventDefault()
    setAuthError('')
    setAuthSuccess('')

    if (!regEmail.trim()) {
      setAuthError('Введите email для входа.')
      return
    }
    if (!regPassword) {
      setAuthError('Введите пароль.')
      return
    }

    setLoginLoading(true)
    try {
      const loginRes = await apiLogin({
        email: regEmail.trim(),
        password: regPassword
      })

      if (loginRes && loginRes.requires2FA) {
        setTwoFactorChallenge({
          challengeToken: loginRes.challengeToken,
          email: loginRes.email || regEmail.trim(),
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
          `С возвращением, ${loggedUser.name}! Все маршруты загружены из базы данных. 👋`
        )
        return
      }
    } catch (loginErr) {
      const errMsg = loginErr.message || 'Не удалось войти в аккаунт'
      if (errMsg.toLowerCase().includes('не найден')) {
        setAuthError(`Аккаунт с почтой «${regEmail.trim()}» ещё не зарегистрирован. Переключитесь на вкладку «Регистрация» выше и завершите создание профиля.`)
      } else {
        setAuthError(errMsg)
      }
    } finally {
      setLoginLoading(false)
    }
  }

  // Подтверждение 2FA-кода при входе с нового устройства
  async function handleConfirm2FA(e) {
    if (e && e.preventDefault) e.preventDefault()
    if (!twoFactorChallenge) return

    setTwoFactorError('')
    setTwoFactorInfo('')

    const cleanCode = twoFactorCode.trim()
    if (cleanCode.length < 6) {
      setTwoFactorError('Введите 6-значный код из письма.')
      return
    }

    setTwoFactorLoading(true)
    try {
      const loggedUser = await apiVerify2FA({
        challengeToken: twoFactorChallenge.challengeToken,
        code: cleanCode,
        trustDevice: true
      })

      if (loggedUser) {
        setTwoFactorChallenge(null)
        setTwoFactorCode('')
        setTwoFactorError('')
        setTwoFactorInfo('')
        completeLoginSuccess(
          loggedUser,
          `Устройство подтверждено! С возвращением, ${loggedUser.name}. 👋`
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

  // Выход из профиля
  function handleLogout() {
    setCurrentUser(null)
    setServerStats(null)
    setUsername('Велосипедист')
    setEditName('Велосипедист')
    setEditBikeModel('Горный MTB')
    setSavedRoutes([])
    try {
      localStorage.removeItem('veloquest_user')
      localStorage.removeItem('veloquest_active_ride')
    } catch { }
    setRestoredRideToast(false)
    setAuthMode('register')
    setAuthSuccess('')
    setAuthError('')
  }

  const startTracking = useCallback((isResume = false) => {
    if (!navigator.geolocation) return
    setTracking(true)
    setSpeed(0)
    setStopConfirming(false)

    if (!isResume) {
      setMaxSpeed(0)
      setRideSeconds(0)
      setRideDistanceKm(0)
      setPrevPos(null)
      setPrevTime(null)
      prevPosRef.current = null
      prevTimeRef.current = null
      setRecordedTrack([])
    } else {
      prevTimeRef.current = Date.now()
    }

    // Если уже был активный watchPosition — аккуратно останавливаем его перед новым запуском
    if (watchIdRef.current !== null) {
      try {
        navigator.geolocation.clearWatch(watchIdRef.current)
      } catch { }
      watchIdRef.current = null
    }

    // 1. При холодном старте сразу определяем текущее местоположение
    if (!isResume) {
      navigator.geolocation.getCurrentPosition(
        pos => {
          const startCoords = [pos.coords.latitude, pos.coords.longitude]
          setCurrentLocation(startCoords)
          setRecordedTrack([startCoords])
          setPrevPos(startCoords)
          setPrevTime(Date.now())
          prevPosRef.current = startCoords
          prevTimeRef.current = Date.now()
        },
        err => {
          console.warn('Ошибка начальной геолокации при старте:', err)
        },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 2000 }
      )
    }

    // 2. Непрерывное отслеживание движения и отрисовка маршрута в реальном времени
    try {
      const id = navigator.geolocation.watchPosition(
        pos => {
          const coords = [pos.coords.latitude, pos.coords.longitude]
          const now = Date.now()
          setCurrentLocation(coords)

          // Добавляем точку в маршрут движения (если сместились больше чем на 3 метра)
          setRecordedTrack(track => {
            if (track.length === 0) return [coords]
            const last = track[track.length - 1]
            const d = calculateDistance(last, coords)
            if (d >= 0.003) {
              return [...track, coords]
            }
            return track
          })

          if (pos.coords.speed !== null && pos.coords.speed !== undefined && pos.coords.speed >= 0) {
            const kmh = Math.round(pos.coords.speed * 3.6)
            setSpeed(kmh)
            setMaxSpeed(prev => Math.max(prev, kmh))
          }

          const lastPos = prevPosRef.current
          const lastTime = prevTimeRef.current

          if (lastPos && lastTime) {
            const dist = calculateDistance(lastPos, coords)
            if (dist > 0.003) {
              setRideDistanceKm(d => d + dist)
            }
            if (pos.coords.speed === null || pos.coords.speed === undefined) {
              const dt = (now - lastTime) / 3600000
              const kmh = dt > 0 ? Math.round(dist / dt) : 0
              setSpeed(kmh)
              setMaxSpeed(m => Math.max(m, kmh))
            }
          }
          prevPosRef.current = coords
          prevTimeRef.current = now
          setPrevPos(coords)
          setPrevTime(now)
        },
        err => {
          console.warn('Ошибка watchPosition:', err)
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 1500 }
      )
      watchIdRef.current = id
      setWatchId(id)
    } catch (e) {
      console.warn('Ошибка запуска watchPosition:', e)
    }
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
    setSpeed(0)
    setMaxSpeed(0)
    setRideSeconds(0)
    setRideDistanceKm(0)
    setPrevPos(null)
    setPrevTime(null)
    prevTimeRef.current = null
    prevPosRef.current = null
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
          if (typeof savedRide.rideSeconds === 'number' && savedRide.rideSeconds > 0) {
            setRideSeconds(savedRide.rideSeconds)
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
          tracking,
          isCockpitOpen,
          rideSeconds,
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
            tracking,
            isCockpitOpen,
            rideSeconds,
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
    window.addEventListener('beforeunload', handleSaveBeforeUnload)
    window.addEventListener('pagehide', handleSaveBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleSaveBeforeUnload)
      window.removeEventListener('pagehide', handleSaveBeforeUnload)
    }
  }, [
    tracking,
    isCockpitOpen,
    rideSeconds,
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

  // Завершение и автоматическое сохранение пройденного маршрута в базу данных
  async function finishAndSaveRide() {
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
    try {
      localStorage.removeItem('veloquest_active_ride')
    } catch { }

    const trackPoints = recordedTrack
    const totalDist = rideDistanceKm > 0
      ? parseFloat(rideDistanceKm.toFixed(2))
      : trackPoints.length > 1
        ? parseFloat(calculateDistance(trackPoints[0], trackPoints[trackPoints.length - 1]).toFixed(2))
        : 0

    const totalMinutes = Math.max(1, Math.round(rideSeconds / 60))
    const nowTimeStr = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    const nowDateStr = new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' })

    if (trackPoints.length >= 2 || totalDist > 0) {
      const startP = trackPoints[0] || currentLocation || BISHKEK
      const finishP = trackPoints[trackPoints.length - 1] || currentLocation || BISHKEK

      const currentMaxSpeed = Math.round(maxSpeed || 0)

      const savedRide = {
        id: 'ride_' + Date.now(),
        userId: currentUser?.id || 'guest',
        start: startP,
        mid: null,
        finish: finishP,
        distance: totalDist,
        time: totalMinutes,
        maxSpeed: currentMaxSpeed,
        coordinates: trackPoints.length > 0 ? trackPoints : [startP, finishP],
        steps: [],
        summary: `Заезд ${nowDateStr} в ${nowTimeStr} · макс. ${currentMaxSpeed} км/ч`,
        usedBikeLanes: [],
        bikeLaneDistance: 0,
        elevation: null,
        createdAt: `${nowDateStr} ${nowTimeStr}`
      }

      if (currentUser && currentUser.id) {
        try {
          const dbSaved = await apiSaveRoute(savedRide)
          const actualRide = dbSaved || savedRide
          setSavedRoutes(prev => [actualRide, ...prev.filter(r => r.id !== actualRide.id)])
          try {
            const localKey = 'veloquest_saved_routes_' + currentUser.id
            const currentLocal = JSON.parse(localStorage.getItem(localKey) || '[]')
            localStorage.setItem(localKey, JSON.stringify([actualRide, ...currentLocal.filter(r => r.id !== actualRide.id)]))
          } catch { }
          loadUserStats(currentUser)
        } catch (err) {
          console.warn('Ошибка сохранения заезда в SQLite:', err.message)
          setSavedRoutes(prev => [savedRide, ...prev.filter(r => r.id !== savedRide.id)])
          try {
            const localKey = 'veloquest_saved_routes_' + currentUser.id
            const currentLocal = JSON.parse(localStorage.getItem(localKey) || '[]')
            localStorage.setItem(localKey, JSON.stringify([savedRide, ...currentLocal.filter(r => r.id !== savedRide.id)]))
          } catch { }
        }
      } else {
        setSavedRoutes(prev => [savedRide, ...prev.filter(r => r.id !== savedRide.id)])
        try {
          const localKey = 'veloquest_saved_routes_guest'
          const currentLocal = JSON.parse(localStorage.getItem(localKey) || '[]')
          localStorage.setItem(localKey, JSON.stringify([savedRide, ...currentLocal.filter(r => r.id !== savedRide.id)]))
        } catch { }
      }

      setRideSavedModal({
        distance: totalDist,
        time: totalMinutes,
        seconds: rideSeconds,
        maxSpeed: maxSpeed
      })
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
              className={`topbar-wake-pill ${keepScreenAwake ? 'active' : ''}`}
              onClick={() => setKeepScreenAwake(prev => !prev)}
              title={keepScreenAwake ? 'Экран не гаснет' : 'Автоотключение экрана'}
            >
              <SunMedium size={14} />
              <span className="wake-pill-text">{keepScreenAwake ? 'Экран 🔆' : 'Авто'}</span>
            </button>
            <button
              type="button"
              className="topbar-cockpit-btn"
              onClick={() => setIsCockpitOpen(true)}
              title="Открыть спидометр и карту на весь экран"
              aria-label="Спидометр"
            >
              <Gauge size={15} />
              <span>Спидометр</span>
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
                placeholder="Введите адрес в Бишкеке (например: Чуй 150)..."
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
                      <span className="topbar-search-go">Маршрут</span>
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
              <h1>Карта Бишкека</h1>

              <div className="map-tools">

                <section className="map-panel">
                  {locationError && (
                    <p className="location-error">{locationError}</p>
                  )}

                  {currentLocation && (
                    <div className="location-detected-pill">
                      <span className="dot-green">●</span> Вы на карте
                    </div>
                  )}

                  <div className="map-quick-actions">
                    <button
                      type="button"
                      className="green-button locate-compact-btn"
                      style={{ flex: 1, margin: 0, padding: '8px 10px', fontSize: '12px', justifyContent: 'center' }}
                      onClick={handleLocateMe}
                      disabled={locating}
                      title="Обновить моё местоположение"
                    >
                      <Locate size={14} />
                      <span>{locating ? 'Ищем...' : 'Моё местоположение'}</span>
                    </button>

                    {finishPoint && (
                      <button
                        type="button"
                        className="grey-button reset-pill-btn"
                        style={{ margin: 0, padding: '8px 10px', fontSize: '12px' }}
                        onClick={clearRoute}
                      >
                        <Trash2 size={13} /> Сбросить
                      </button>
                    )}
                  </div>

                  {/* Кнопка добавления или удаления 3-й точки при готовом маршруте */}
                  {finishPoint && !midPoint && (
                    <button
                      type="button"
                      className="grey-button"
                      style={{ marginTop: '8px', border: '1.5px dashed #3b82f6', color: '#2563eb', fontWeight: 700 }}
                      onClick={() => {
                        setMidPoint(finishPoint)
                        setFinishPoint(null)
                        setIsSelectingThirdPoint(true)
                      }}
                    >
                      <Plus size={14} /> + Добавить 3-ю точку в маршрут
                    </button>
                  )}

                  {finishPoint && midPoint && (
                    <button
                      type="button"
                      className="grey-button"
                      style={{ marginTop: '8px', color: '#64748b' }}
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
                      <span>Прокладываем маршрут...</span>
                    </div>
                  )}

                  {/* Результат умного маршрута */}
                  {finishPoint && !routeLoading && routeDistance > 0 && (
                    <div className="route-result">
                      <div className="route-metrics">
                        <div>
                          <span className="route-metric-label">Расстояние</span>
                          <h2>{routeDistance} км</h2>
                        </div>
                        <div>
                          <span className="route-metric-label">Время в пути</span>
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

                      {routeError && (
                        <p className="route-error-text">{routeError}</p>
                      )}

                      <button
                        type="button"
                        className="green-button cockpit-launch-btn"
                        style={{ background: 'linear-gradient(135deg, #06b6d4 0%, #0284c7 100%)', color: '#ffffff', fontWeight: 800, padding: '12px 16px', fontSize: '14.5px' }}
                        onClick={() => {
                          if (!isRouteSaved && startPoint && finishPoint) {
                            saveRoute()
                          }
                          setIsCockpitOpen(true)
                          if (!tracking) startTracking()
                        }}
                      >
                        <Gauge size={16} /> 🚴 Запустить спидометр и поездку
                      </button>

                      <button
                        type="button"
                        className={`grey-button ${isRouteSaved ? 'saved-success-btn' : ''}`}
                        onClick={saveRoute}
                        disabled={isRouteSaved}
                        style={isRouteSaved ? {
                          background: '#f0fdf4',
                          color: '#15803d',
                          borderColor: '#86efac',
                          cursor: 'default',
                          opacity: 1
                        } : {}}
                      >
                        {isRouteSaved ? (
                          <>
                            <CheckCircle2 size={14} color="#16a34a" /> Маршрут сохранён
                          </>
                        ) : (
                          <>
                            <Save size={14} /> Сохранить маршрут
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
                      title="Слои и фильтры карты"
                    >
                      <SlidersHorizontal size={16} />
                      <span>Слои</span>
                    </button>

                    <button
                      type="button"
                      className="map-expand-fab"
                      onClick={() => setIsMapExpanded(prev => !prev)}
                      title={isMapExpanded ? 'Свернуть карту (Esc)' : 'Развернуть карту на весь экран'}
                      aria-label={isMapExpanded ? 'Свернуть карту' : 'Развернуть карту'}
                    >
                      {isMapExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                    </button>
                  </div>

                  {/* Компактная подсказка сверху слева, пока не выбрана точка прибытия Б */}
                  {!finishPoint && !isSelectingThirdPoint && (
                    <div className="map-picking-pill">
                      <span className="picking-dot-a">Б</span>
                      <span>Укажите точку назначения на карте</span>
                    </div>
                  )}

                  {/* Плавающий баннер ожидания клика 3-й точки */}
                  {isSelectingThirdPoint && (
                    <div className="picking-third-banner">
                      <MapPin size={16} />
                      <span style={{ fontSize: '12px', fontWeight: 700 }}>
                        Укажите финальную точку В на карте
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
                        maxZoom={19}
                        scrollWheelZoom={true}
                        zoomControl={false}
                        attributionControl={false}
                      >
                        <TileLayer
                          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                          maxZoom={19}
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
                            <strong>🚲 {lane.name}</strong>
                            <span>{lane.distanceKm} км · {lane.street}</span>
                          </div>
                        </Tooltip>
                        <Popup>
                          <div className="bikelane-popup">
                            <div className="bikelane-popup-header">
                              <span className="bikelane-badge-icon">🚲</span>
                              <strong>{lane.name}</strong>
                            </div>
                            <p className="bikelane-popup-street">{lane.street}</p>
                            <div className="bikelane-popup-meta">
                              <p>📏 Протяженность: <strong>{lane.distanceKm} км</strong></p>
                              <p>🛣️ Характеристика: <strong>{lane.surface}</strong></p>
                            </div>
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
                              if (!isRouteSaved && startPoint && finishPoint) {
                                saveRoute()
                              }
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
                          <p className="popular-card-desc">{route.description}</p>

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

              {/* ── СЕКЦИЯ: ТВОЯ СТАТИСТИКА ── */}
              <section className="home-user-stats-section">
                <div className="home-section-header">
                  <div className="home-section-title-wrap">
                    <span className="home-section-emoji">🚴</span>
                    <h2>Твоя статистика</h2>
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
                    <span className="stat-card-label">Километров</span>
                    <small className="stat-card-sub">общая дистанция</small>
                  </div>

                  <div className="user-stat-card">
                    <div className="stat-card-icon-wrap rides">
                      <Bike size={22} />
                    </div>
                    <div className="stat-card-main">
                      <span className="stat-card-val">{userStats.ridesCount}</span>
                      <span className="stat-card-unit">поездок</span>
                    </div>
                    <span className="stat-card-label">Поездок</span>
                    <small className="stat-card-sub">всего заездов</small>
                  </div>

                  <div className="user-stat-card">
                    <div className="stat-card-icon-wrap time">
                      <Clock size={22} />
                    </div>
                    <div className="stat-card-main">
                      <span className="stat-card-val">{userStats.hoursDisplay}</span>
                    </div>
                    <span className="stat-card-label">Часов в пути</span>
                    <small className="stat-card-sub">время катания</small>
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
                        <h3>Слои и метки карты</h3>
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
                      <p className="filters-modal-subtitle">
                        Включайте и отключайте категории меток на карте города:
                      </p>

                      <label className="filter-card-item">
                        <input
                          type="checkbox"
                          checked={filters.park}
                          onChange={() => toggleFilter('park')}
                        />
                        <div className="filter-card-info">
                          <span className="filter-card-icon park"><TreePine size={18} /></span>
                          <div className="filter-card-text">
                            <strong>Парки и зоны катания</strong>
                            <small>{places.filter(p => p.type === 'park').length} безопасных парков для отдыха</small>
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
                            <strong>Интересные места</strong>
                            <small>{places.filter(p => p.type === 'place').length} достопримечательностей</small>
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
                            <strong>Велоточки и сервисы</strong>
                            <small>{places.filter(p => p.type === 'bike').length} мастерских и прокатов</small>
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
                            <small>{places.filter(p => p.type === 'danger').length} сложных перекрёстков и зон</small>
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
                            <strong>Флагштоки Бишкека</strong>
                            <small>{places.filter(p => p.type === 'flag').length} ориентира города</small>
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
            <div className="speedo-tab-page">
              <div className="speedo-tab-header">
                <div>
                  <h1>Велосипедный спидометр</h1>
                </div>
              </div>

              {/* Главная карточка спидометра */}
              <div className="speedo-tab-card">
                <div className="speedo-tab-gauge-section">
                  <div className="speedo-tab-circle">
                    <span className="speedo-tab-speed-val">{speed}</span>
                    <span className="speedo-tab-speed-unit">км/ч</span>
                  </div>
                  <div className="speedo-tab-status-wrap">
                    {tracking ? (
                      <span className="speedo-status-badge live">
                        <span className="live-dot" /> Запись маршрута активна
                      </span>
                    ) : (
                      <span className="speedo-status-badge idle">
                        Готов к поездке
                      </span>
                    )}
                  </div>
                </div>

                <div className="speedo-tab-stats-grid">
                  <div className="speedo-stat-box">
                    <span className="speedo-stat-label">ВРЕМЯ</span>
                    <span className="speedo-stat-val">{formatRideTime(rideSeconds)}</span>
                  </div>
                  <div className="speedo-stat-box">
                    <span className="speedo-stat-label">ДИСТАНЦИЯ</span>
                    <span className="speedo-stat-val">
                      {rideDistanceKm > 0 ? `${rideDistanceKm.toFixed(2)} км` : routeDistance > 0 ? `${routeDistance} км` : '0.0 км'}
                    </span>
                  </div>
                  <div className="speedo-stat-box">
                    <span className="speedo-stat-label">МАКС. СКОРОСТЬ</span>
                    <span className="speedo-stat-val text-amber">{maxSpeed} км/ч</span>
                  </div>
                  <div className="speedo-stat-box">
                    <span className="speedo-stat-label">СРЕДНЯЯ СКОРОСТЬ</span>
                    <span className="speedo-stat-val">
                      {rideSeconds > 0 && rideDistanceKm > 0 ? (rideDistanceKm / (rideSeconds / 3600)).toFixed(1) : 0} км/ч
                    </span>
                  </div>
                </div>

                {/* Главная кнопка открытия полноэкранного режима */}
                <button
                  type="button"
                  className="speedo-fullscreen-primary-btn"
                  onClick={() => setIsCockpitOpen(true)}
                >
                  <Gauge size={24} color="#06b6d4" />
                  <div className="btn-text-col">
                    <strong>Открыть спидометр на весь экран</strong>
                  </div>
                  <ChevronRight size={20} className="btn-chevron" />
                </button>

                {/* Кнопки управления трекингом */}
                <div className="speedo-tab-actions-row">
                  {!tracking ? (
                    <button
                      type="button"
                      className="speedo-tab-start-btn"
                      onClick={() => {
                        startTracking()
                        setIsCockpitOpen(true)
                      }}
                    >
                      <Play size={18} /> Старт поездки
                    </button>
                  ) : (
                    <button
                      type="button"
                      className={`speedo-tab-stop-btn ${stopConfirming ? 'confirming-active' : ''}`}
                      onClick={handleStopClick}
                    >
                      {stopConfirming ? (
                        <>
                          <AlertTriangle size={18} /> Подтвердите стоп
                        </>
                      ) : (
                        <>
                          <Square size={18} /> Завершить поездку
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    className="speedo-tab-map-btn"
                    onClick={() => setActiveTab('Карта')}
                  >
                    <Map size={16} /> Карта
                  </button>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'Маршруты' && (
            <>
              <div className="routes-tab-header">
                <div>
                  <h1>Мои маршруты</h1>
                </div>
              </div>

              {savedRoutes.length === 0 && (
                <div className="feature-card">
                  <h3>Пока нет сохранённых маршрутов</h3>
                  <p>
                    Перейди на карту, выбери точки А и Б и сохрани свой маршрут.
                  </p>
                  <button
                    className="green-button"
                    onClick={() => setActiveTab('Карта')}
                  >
                    <Map size={14} /> Открыть карту
                  </button>
                </div>
              )}

              {savedRoutes.map((route, index) => {
                let maxSpeedVal = Number(route.maxSpeed || route.max_speed || 0)
                if (!maxSpeedVal && route.summary) {
                  const m = route.summary.match(/макс\.\s*(\d+(?:\.\d+)?)\s*км\/ч/i)
                  if (m) maxSpeedVal = parseFloat(m[1])
                }
                const isRide = String(route.id).startsWith('ride_') || maxSpeedVal > 0

                return (
                  <div className="feature-card saved-route-card" key={route.id}>
                    <div className="saved-route-header-row">
                      <h3><Route size={14} /> {isRide ? 'Заезд со спидометра' : `Маршрут №${savedRoutes.length - index}`}</h3>
                      <button
                        className="delete-route-mini-btn"
                        title="Удалить маршрут"
                        onClick={() => deleteSavedRoute(route.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>

                    <p>🚲 <strong>{isRide ? 'Записанная поездка GPS' : 'Велосипедный маршрут'}</strong></p>

                    {maxSpeedVal > 0 && (
                      <div className="saved-route-speed-pill">
                        <Zap size={13} color="#d97706" />
                        <span>Макс. скорость: <strong>{maxSpeedVal} км/ч</strong></span>
                      </div>
                    )}

                    {route.usedBikeLanes && route.usedBikeLanes.length > 0 && (
                      <div className="saved-route-bikelanes">
                        <Bike size={13} />
                        <span>По велодорожкам: <strong>{route.usedBikeLanes.join(', ')}</strong> · {route.bikeLaneDistance} км</span>
                      </div>
                    )}
                    {route.summary && <p><strong>Детали:</strong> {route.summary}</p>}
                    <p><strong>Дистанция:</strong> {route.distance} км</p>
                    <p><Clock size={12} /> <strong>Время:</strong> {route.time} мин.</p>
                    {route.elevation && route.elevation.ascent !== undefined && (
                      <p className="saved-route-elev-meta">
                        ⛰️ Рельеф: <span className="gain-text">▲+{route.elevation.ascent} м</span> · <span className="loss-text">▼-{route.elevation.descent} м</span>
                      </p>
                    )}
                    <div className="saved-route-card-actions">
                      <button
                        type="button"
                        className="green-button"
                        onClick={() => openSavedRoute(route)}
                        title="Показать маршрут на интерактивной карте"
                      >
                        <Map size={14} /> На карте
                      </button>
                      <button
                        type="button"
                        className="cockpit-launch-route-btn"
                        onClick={() => {
                          openSavedRoute(route)
                          setIsCockpitOpen(true)
                        }}
                        title="Запустить поездку по этому маршруту в спидометре"
                      >
                        <Gauge size={14} /> В спидометр
                      </button>
                    </div>
                  </div>
                )
              })}
            </>
          )}

          {activeTab === 'Профиль' && (
            <>
              <div className="profile-page-header">
                <div>
                  <h1>Мой профиль</h1>
                </div>
                {currentUser && (
                  <button className="logout-btn-header" onClick={handleLogout} title="Выйти из аккаунта">
                    <LogOut size={14} /> Выйти
                  </button>
                )}
              </div>

              {/* Если пользователь авторизован — показываем личный кабинет */}
              {currentUser ? (
                <div className="profile-dashboard-layout">
                  {/* Главная карточка профиля */}
                  <div className="feature-card profile-main-card">
                    <div className="profile-avatar-wrap">
                      <div className="profile-big-avatar">
                        <Bike size={44} />
                      </div>
                      <div className="profile-status-badge">
                        <Check size={12} /> В сети
                      </div>
                    </div>

                    <div className="profile-user-info">
                      <h2>{currentUser.name}</h2>
                      <span className="profile-username-tag">
                        @{currentUser.username || (currentUser.name ? currentUser.name.toLowerCase().replace(/[^a-zA-Z0-9]/g, '') : '')}
                      </span>
                      <p className="profile-email-text">
                        <Mail size={13} /> {currentUser.email || 'Велосипедист VeloQuest'}
                      </p>
                      {currentUser.phone && (
                        <p className="profile-phone-text">
                          <Phone size={13} /> {currentUser.phone}
                        </p>
                      )}
                      <p className="profile-reg-date">
                        <Calendar size={13} /> С нами с: {currentUser.registeredAt || '2026 г.'}
                      </p>
                      <div className="profile-bike-hero-badge">
                        <Bike size={16} color="#10b981" />
                        <span>Велосипед: <strong>{currentUser.bikeModel || currentUser.bike_model || editBikeModel || 'Горный MTB'}</strong></span>
                      </div>
                    </div>

                    {/* Статистика велосипедиста */}
                    <div className="profile-stats-grid">
                      <div className="profile-stat-box">
                        <span className="profile-stat-num">{userStats.ridesCount}</span>
                        <span className="profile-stat-label">Поездок</span>
                      </div>
                      <div className="profile-stat-box">
                        <span className="profile-stat-num">{userStats.totalKm.toFixed(1)} км</span>
                        <span className="profile-stat-label">Дистанция</span>
                      </div>
                      <div className="profile-stat-box">
                        <span className="profile-stat-num">{userStats.hoursDisplay}</span>
                        <span className="profile-stat-label">Время в пути</span>
                      </div>
                    </div>
                  </div>

                  {/* Карточка редактирования данных профиля */}
                  <div className="feature-card profile-edit-card">
                    <h3><PenLine size={16} /> Данные профиля</h3>

                    {profileSavedMsg && (
                      <div className="auth-alert success">
                        <CheckCircle2 size={15} />
                        <span>{profileSavedMsg}</span>
                      </div>
                    )}

                    {profileError && (
                      <div className="auth-alert error">
                        <AlertTriangle size={15} />
                        <span>{profileError}</span>
                      </div>
                    )}

                    {/* Неизменяемый Username профиля */}
                    <div className="form-group">
                      <label className="form-label">
                        <AtSign size={13} /> Username
                      </label>
                      <div className="readonly-username-wrap">
                        <span className="readonly-username-text">
                          @{currentUser?.username || (currentUser?.name ? currentUser.name.toLowerCase().replace(/[^a-zA-Z0-9]/g, '') : 'rider')}
                        </span>
                      </div>
                    </div>

                    {/* Отображаемое имя в профиле */}
                    <div className="form-group">
                      <label className="form-label">
                        <User size={13} /> Имя в профиле
                      </label>
                      <input
                        className="form-input"
                        value={editName}
                        onChange={event => setEditName(event.target.value)}
                        placeholder="Ваше имя"
                        maxLength={50}
                      />
                    </div>

                    <div className="form-group">
                      <label className="form-label">
                        <Bike size={13} /> Модель велосипеда
                      </label>
                      <div className="custom-select-wrapper">
                        <select
                          className="form-input form-select"
                          value={editBikeModel}
                          onChange={event => setEditBikeModel(event.target.value)}
                        >
                          {editBikeModel && !BIKE_TYPES.some(grp => grp.options.includes(editBikeModel)) && (
                            <optgroup label="Текущий велосипед">
                              <option value={editBikeModel}>{editBikeModel}</option>
                            </optgroup>
                          )}
                          {BIKE_TYPES.map(grp => (
                            <optgroup key={grp.group} label={grp.group}>
                              {grp.options.map(opt => (
                                <option key={opt} value={opt}>{opt}</option>
                              ))}
                            </optgroup>
                          ))}
                        </select>
                        <ChevronDown size={13} className="select-arrow-icon" />
                      </div>
                    </div>

                    <button
                      className="green-button"
                      onClick={saveUsername}
                      style={{ marginTop: '10px' }}
                    >
                      <Save size={14} /> Сохранить изменения
                    </button>
                  </div>
                </div>
              ) : (
                /* Если пользователь не авторизован — красивая форма регистрации / входа */
                <div className="auth-container">
                  <div className="feature-card auth-card">
                    {/* Переключатель: Регистрация / Вход */}
                    <div className="auth-tabs-toggle">
                      <button
                        type="button"
                        className={`auth-tab-btn ${authMode === 'register' ? 'active' : ''}`}
                        onClick={() => {
                          setAuthMode('register')
                          setAuthError('')
                          setAuthSuccess('')
                        }}
                      >
                        <UserPlus size={15} /> Регистрация
                      </button>
                      <button
                        type="button"
                        className={`auth-tab-btn ${authMode === 'login' ? 'active' : ''}`}
                        onClick={() => {
                          setAuthMode('login')
                          setAuthError('')
                          setAuthSuccess('')
                        }}
                      >
                        <LogIn size={15} /> Вход
                      </button>
                    </div>

                    {authError && (
                      <div className="auth-alert error">
                        <AlertTriangle size={15} />
                        <span>{authError}</span>
                      </div>
                    )}

                    {authSuccess && (
                      <div className="auth-alert success">
                        <CheckCircle2 size={15} />
                        <span>{authSuccess}</span>
                      </div>
                    )}

                    {authMode === 'register' && (
                      /* Форма регистрации с проверкой стандартов пароля */
                      <form className="auth-form" onSubmit={handleRegister}>
                        {/* Поле 1: Неизменяемый уникальный Username */}
                        <div className="form-group">
                          <label className="form-label">
                            <AtSign size={13} /> Уникальный Username *
                          </label>
                          <div className="username-prefix-input-wrap">
                            <span className="username-prefix-at">@</span>
                            <input
                              type="text"
                              className="form-input username-field"
                              placeholder="macomen, rider77, alex"
                              value={regUsername}
                              onChange={e => {
                                const filtered = e.target.value.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
                                setRegUsername(filtered)
                              }}
                              maxLength={25}
                              required
                            />
                          </div>
                          <small className="form-field-hint">
                            Только английские буквы и цифры. <strong>Нельзя изменить после регистрации.</strong>
                          </small>
                        </div>

                        {/* Поле 2: Отображаемое имя */}
                        <div className="form-group">
                          <label className="form-label">
                            <User size={13} /> Имя в профиле *
                          </label>
                          <input
                            type="text"
                            className="form-input"
                            placeholder="Например: Alex, Азамат"
                            value={regName}
                            onChange={e => setRegName(e.target.value)}
                            maxLength={50}
                            required
                          />
                        </div>

                        <div className="form-group">
                          <label className="form-label">
                            <Mail size={13} /> Электронная почта *
                          </label>
                          <input
                            type="email"
                            className="form-input"
                            placeholder="name@mail.com"
                            value={regEmail}
                            onChange={e => setRegEmail(e.target.value)}
                            required
                          />
                        </div>

                        <div className="form-group">
                          <label className="form-label">
                            <Lock size={13} /> Пароль *
                          </label>
                          <div className="password-input-wrapper">
                            <input
                              type={showPassword ? 'text' : 'password'}
                              className="form-input password-input"
                              placeholder="Минимум 8 символов, заглавная, цифра"
                              value={regPassword}
                              onChange={e => setRegPassword(e.target.value)}
                              required
                            />
                            <button
                              type="button"
                              className="password-toggle-btn"
                              onClick={() => setShowPassword(prev => !prev)}
                              title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                            >
                              {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                            </button>
                          </div>
                          {/* Интерактивный чек-лист требований к паролю */}
                          <PasswordChecklist password={regPassword} />
                        </div>

                        <div className="form-group">
                          <label className="form-label">
                            <Bike size={13} /> Тип / модель велосипеда
                          </label>
                          <div className="custom-select-wrapper">
                            <select
                              className="form-input form-select"
                              value={regBikeModel}
                              onChange={e => setRegBikeModel(e.target.value)}
                            >
                              {BIKE_TYPES.map(grp => (
                                <optgroup key={grp.group} label={grp.group}>
                                  {grp.options.map(opt => (
                                    <option key={opt} value={opt}>{opt}</option>
                                  ))}
                                </optgroup>
                              ))}
                            </select>
                            <ChevronDown size={13} className="select-arrow-icon" />
                          </div>
                        </div>

                        <button
                          type="submit"
                          className="green-button auth-submit-btn"
                          disabled={verifyLoading}
                        >
                          {verifyLoading ? <Loader2 size={16} className="spin-icon" /> : <ShieldCheck size={16} />}
                          <span>Продолжить</span>
                        </button>

                        <p className="auth-switch-note">
                          Уже есть аккаунт?{' '}
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => {
                              setAuthMode('login')
                              setAuthError('')
                              setAuthSuccess('')
                            }}
                          >
                            Войти
                          </button>
                        </p>
                      </form>
                    )}

                    {authMode === 'login' && (
                      /* Форма входа */
                      <form className="auth-form" onSubmit={handleLogin}>
                        <div className="form-group">
                          <label className="form-label">
                            <Mail size={13} /> Электронная почта
                          </label>
                          <input
                            type="email"
                            className="form-input"
                            placeholder="Твой email"
                            value={regEmail}
                            onChange={e => setRegEmail(e.target.value)}
                            required
                          />
                        </div>

                        <div className="form-group">
                          <div className="label-with-action-row">
                            <label className="form-label">
                              <Lock size={13} /> Пароль
                            </label>
                            <button
                              type="button"
                              className="forgot-password-link"
                              onClick={() => {
                                setAuthMode('forgot')
                                setResetStep(1)
                                setResetEmail(regEmail)
                                setAuthError('')
                                setAuthSuccess('')
                              }}
                            >
                              Забыли пароль?
                            </button>
                          </div>
                          <div className="password-input-wrapper">
                            <input
                              type={showPassword ? 'text' : 'password'}
                              className="form-input password-input"
                              placeholder="Твой пароль"
                              value={regPassword}
                              onChange={e => setRegPassword(e.target.value)}
                              required
                            />
                            <button
                              type="button"
                              className="password-toggle-btn"
                              onClick={() => setShowPassword(prev => !prev)}
                              title={showPassword ? 'Скрыть пароль' : 'Показать пароль'}
                            >
                              {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                            </button>
                          </div>
                        </div>

                        <button type="submit" className="green-button auth-submit-btn" disabled={loginLoading}>
                          {loginLoading ? <Loader2 size={15} className="spin-icon" /> : <LogIn size={15} />}
                          <span>{loginLoading ? 'Проверка...' : 'Войти в аккаунт'}</span>
                        </button>

                        <p className="auth-switch-note">
                          Впервые в VeloQuest?{' '}
                          <button
                            type="button"
                            className="text-link-btn"
                            onClick={() => {
                              setAuthMode('register')
                              setAuthError('')
                              setAuthSuccess('')
                            }}
                          >
                            Создать аккаунт
                          </button>
                        </p>
                      </form>
                    )}

                    {authMode === 'forgot' && (
                      /* Форма восстановления пароля через Gmail-код */
                      <div className="forgot-password-container">
                        <div className="forgot-header-badge">
                          <Mail size={22} color="#06b6d4" />
                          <div>
                            <h3 className="forgot-title">Восстановление пароля</h3>
                            <p className="forgot-subtitle">
                              {resetStep === 1
                                ? 'Введите email, чтобы получить 6-значный проверочный код'
                                : `Код отправлен на ${resetEmail}. Введите его и задайте новый пароль.`}
                            </p>
                          </div>
                        </div>

                        {resetStep === 1 ? (
                          <form className="auth-form" onSubmit={handleSendResetCode}>
                            <div className="form-group">
                              <label className="form-label">
                                <Mail size={13} /> Email аккаунта
                              </label>
                              <input
                                type="email"
                                className="form-input"
                                placeholder="name@gmail.com"
                                value={resetEmail}
                                onChange={e => setResetEmail(e.target.value)}
                                autoFocus
                                required
                              />
                            </div>

                            <button
                              type="submit"
                              className="green-button auth-submit-btn"
                              disabled={resetLoading}
                            >
                              {resetLoading ? <Loader2 size={16} className="spin-icon" /> : <Send size={15} />}
                              <span>Получить проверочный код</span>
                            </button>

                            <p className="auth-switch-note">
                              Вспомнили пароль?{' '}
                              <button
                                type="button"
                                className="text-link-btn"
                                onClick={() => {
                                  setAuthMode('login')
                                  setAuthError('')
                                  setAuthSuccess('')
                                }}
                              >
                                Вернуться ко входу
                              </button>
                            </p>
                          </form>
                        ) : (
                          <form className="auth-form" onSubmit={handleConfirmPasswordReset}>
                            <div className="email-sent-badge">
                              <Mail size={16} color="#0284c7" />
                              <div style={{ textAlign: 'left' }}>
                                <strong>Код отправлен на почту {resetEmail}</strong>
                                <small style={{ display: 'block', color: '#64748b', marginTop: '2px' }}>
                                  Откройте почту и введите 6-значный код ниже.
                                </small>
                              </div>
                            </div>

                            <div className="form-group">
                              <label className="form-label">
                                🔢 6-значный проверочный код из письма *
                              </label>
                              <input
                                type="text"
                                maxLength={6}
                                inputMode="numeric"
                                className="form-input verify-digits-input"
                                placeholder="000000"
                                value={resetCode}
                                onChange={e => setResetCode(e.target.value.replace(/\D/g, ''))}
                                autoFocus
                                required
                              />
                            </div>

                            <div className="form-group">
                              <label className="form-label">
                                <Lock size={13} /> Новый пароль *
                              </label>
                              <div className="password-input-wrapper">
                                <input
                                  type={showResetPassword ? 'text' : 'password'}
                                  className="form-input password-input"
                                  placeholder="Минимум 8 символов, заглавная, цифра"
                                  value={resetNewPassword}
                                  onChange={e => setResetNewPassword(e.target.value)}
                                  required
                                />
                                <button
                                  type="button"
                                  className="password-toggle-btn"
                                  onClick={() => setShowResetPassword(prev => !prev)}
                                  title={showResetPassword ? 'Скрыть пароль' : 'Показать пароль'}
                                >
                                  {showResetPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                                </button>
                              </div>
                              <PasswordChecklist password={resetNewPassword} />
                            </div>

                            <div className="form-group">
                              <label className="form-label">
                                <Lock size={13} /> Повторите новый пароль *
                              </label>
                              <input
                                type={showResetPassword ? 'text' : 'password'}
                                className="form-input"
                                placeholder="Повторите новый пароль"
                                value={resetRepeatPassword}
                                onChange={e => setResetRepeatPassword(e.target.value)}
                                required
                              />
                            </div>

                            <button
                              type="submit"
                              className="green-button auth-submit-btn"
                              disabled={resetLoading}
                            >
                              {resetLoading ? <Loader2 size={16} className="spin-icon" /> : <CheckCircle2 size={16} />}
                              <span>Сменить пароль и войти</span>
                            </button>

                            <div className="auth-extra-links">
                              <button
                                type="button"
                                className="text-link-btn"
                                onClick={() => handleSendResetCode()}
                              >
                                Отправить код повторно
                              </button>
                              <span className="dot-divider">·</span>
                              <button
                                type="button"
                                className="text-link-btn"
                                onClick={() => {
                                  setAuthMode('login')
                                  setResetStep(1)
                                  setAuthError('')
                                }}
                              >
                                Отмена
                              </button>
                            </div>
                          </form>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

        </div>
      </main>

      {/* ── ОТДЕЛЬНОЕ ПОЛНОЭКРАННОЕ ОКНО: СПИДОМЕТР И ПОЕЗДКА (ВЕЛОКОМПЬЮТЕР) ── */}
      {isCockpitOpen && (
        <div className="cockpit-overlay">
          {/* Карта под спидометром во весь экран */}
          <div className="cockpit-map-wrap">
            <RotatedMapViewport bearingDeg={activeRouteBearing} className="cockpit-rotator-viewport">
              {({ stageSize, fitPad }) => (
                <MapContainer
                  center={currentLocation || (routeCoordinates.length > 0 ? routeCoordinates[0] : BISHKEK)}
                  zoom={16}
                  maxZoom={19}
                  scrollWheelZoom={true}
                  zoomControl={false}
                  attributionControl={false}
                  className="cockpit-leaflet"
                >
                  <TileLayer
                    url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                    maxZoom={19}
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
                  <MapRouteFit coordinates={routeCoordinates} suppressUntilRef={suppressRouteFitUntilRef} fitPad={fitPad} />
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
                  <span className="cockpit-wake-text">{keepScreenAwake ? 'Экран вкл.' : 'Экран авто'}</span>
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
                </div>

                <div className="cockpit-divider-v" />

                <div className={`cockpit-meta-grid ${routeElevation && routeElevation.ascent > 0 ? 'has-ascent' : ''}`}>
                  <div className="cockpit-meta-item">
                    <span className="meta-item-label">ВРЕМЯ</span>
                    <span className="meta-item-val">{formatRideTime(rideSeconds)}</span>
                  </div>
                  <div className="cockpit-meta-item">
                    <span className="meta-item-label">
                      {(tracking || rideDistanceKm > 0) ? 'ПРОЕХАНО' : routeDistance > 0 ? 'МАРШРУТ' : 'ДИСТАНЦИЯ'}
                    </span>
                    <span className="meta-item-val">
                      {rideDistanceKm > 0 ? `${rideDistanceKm.toFixed(2)} км` : routeDistance > 0 ? `${routeDistance} км` : '0.0 км'}
                    </span>
                  </div>
                  <div className="cockpit-meta-item">
                    <span className="meta-item-label">МАКС.</span>
                    <span className="meta-item-val text-amber">{maxSpeed} км/ч</span>
                  </div>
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
                        <span>ПОДТВЕРДИТЕ СТОП</span>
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

            {/* НА КАРТЕ СЛЕВА — МЕТКИ О ПОВОРОТАХ */}
            {routeSteps && routeSteps.length > 1 ? (
              <div className="cockpit-left-turns-panel">
                {/* Главный ближайший поворот */}
                <div className="cockpit-next-turn-box">
                  <div className="turn-arrow-circle">
                    {renderStepIcon(routeSteps[1], 28)}
                  </div>
                  <div className="turn-text-info">
                    <div className="turn-distance-badge">
                      через {routeSteps[0].distance >= 1000 ? (routeSteps[0].distance / 1000).toFixed(1) + ' км' : Math.round(routeSteps[0].distance) + ' м'}
                    </div>
                    <div className="turn-street-title">
                      {formatStepInstruction(routeSteps[1])}
                    </div>
                    {isBikeLaneStreet(routeSteps[1]?.name) && (
                      <div className="turn-bikelane-pill">
                        <Bike size={12} /> Велодорожка
                      </div>
                    )}
                  </div>
                </div>

                {/* Список следующих поворотов */}
                {routeSteps.length > 2 && (
                  <div className="cockpit-upcoming-turns-box">
                    <div className="upcoming-header-label">Далее:</div>
                    {routeSteps.slice(2, 5).map((step, uIdx) => (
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
      {verifyModalOpen && (
        <div className="verify-modal-backdrop" onClick={() => setVerifyModalOpen(false)}>
          <div className="verify-modal-card" onClick={e => e.stopPropagation()}>
            <div className="verify-modal-badge">
              <Mail size={36} color="#06b6d4" />
            </div>
            <h3>Двухэтапная регистрация</h3>
            <p className="verify-modal-desc">
              Для защиты вашего профиля и возможности восстановления мы отправили 6-значный проверочный код на почту:
              <br />
              <strong>{regEmail}</strong>
            </p>

            <div className="email-sent-badge">
              <Mail size={16} color="#0284c7" />
              <div style={{ textAlign: 'left' }}>
                <strong>Письмо отправлено на {regEmail}</strong>
                <small style={{ display: 'block', color: '#64748b', marginTop: '2px' }}>
                  Проверьте «Входящие» или папку «Спам».
                </small>
              </div>
            </div>

            {authError && (
              <div className="auth-alert error">
                <AlertTriangle size={15} />
                <span>{authError}</span>
              </div>
            )}

            <form onSubmit={handleConfirmRegistration} className="verify-modal-form">
              <div className="form-group" style={{ marginBottom: '14px' }}>
                <label className="form-label" style={{ textAlign: 'center', display: 'block' }}>
                  Введите 6 цифр из письма:
                </label>
                <input
                  type="text"
                  maxLength={6}
                  inputMode="numeric"
                  className="form-input verify-digits-input"
                  placeholder="______"
                  value={verifyCode}
                  onChange={e => setVerifyCode(e.target.value.replace(/\D/g, ''))}
                  autoFocus
                  required
                />
              </div>

              <div className="verify-modal-actions">
                <button
                  type="submit"
                  className="green-button"
                  style={{ width: '100%', justifyContent: 'center', padding: '12px', fontSize: '14.5px', fontWeight: 800 }}
                  disabled={verifyLoading || verifyCode.length < 6}
                >
                  {verifyLoading ? <Loader2 size={16} className="spin-icon" /> : <ShieldCheck size={16} />}
                  <span>Подтвердить и завершить</span>
                </button>

                <div className="verify-footer-links">
                  <button
                    type="button"
                    className="text-link-btn"
                    onClick={() => handleRegister()}
                  >
                    Отправить код ещё раз
                  </button>
                  <span className="dot-divider">·</span>
                  <button
                    type="button"
                    className="text-link-btn text-muted"
                    onClick={() => setVerifyModalOpen(false)}
                  >
                    Отмена
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Модальное окно 2FA при входе с нового устройства */}
      {twoFactorChallenge && (
        <div className="verify-modal-backdrop" onClick={() => setTwoFactorChallenge(null)}>
          <div className="verify-modal-card" onClick={e => e.stopPropagation()}>
            <div className="verify-modal-badge">
              <ShieldCheck size={36} color="#06b6d4" />
            </div>
            <h3>Подтверждение входа</h3>
            <p className="verify-modal-desc">
              Введите 6-значный код, отправленный на почту:
              <br />
              <strong>{twoFactorChallenge.email}</strong>
            </p>

            {twoFactorError && (
              <div className="auth-alert error">
                <AlertTriangle size={15} />
                <span>{twoFactorError}</span>
              </div>
            )}

            {twoFactorInfo && !twoFactorError && (
              <div className="auth-alert success">
                <Mail size={15} />
                <span>{twoFactorInfo}</span>
              </div>
            )}

            <form onSubmit={handleConfirm2FA} className="verify-modal-form">
              <div className="form-group" style={{ marginBottom: '14px' }}>
                <label className="form-label" style={{ textAlign: 'center', display: 'block' }}>
                  Код из письма:
                </label>
                <input
                  type="text"
                  maxLength={6}
                  inputMode="numeric"
                  className="form-input verify-digits-input"
                  placeholder="______"
                  value={twoFactorCode}
                  onChange={e => setTwoFactorCode(e.target.value.replace(/\D/g, ''))}
                  autoFocus
                  required
                />
              </div>

              <div className="verify-modal-actions">
                <button
                  type="submit"
                  className="green-button"
                  style={{ width: '100%', justifyContent: 'center', padding: '12px', fontSize: '14.5px', fontWeight: 800 }}
                  disabled={twoFactorLoading || twoFactorCode.length < 6}
                >
                  {twoFactorLoading ? <Loader2 size={16} className="spin-icon" /> : <ShieldCheck size={16} />}
                  <span>Подтвердить и войти</span>
                </button>

                <div className="verify-footer-links">
                  <button
                    type="button"
                    className="text-link-btn"
                    disabled={twoFactorLoading}
                    onClick={handleResend2FA}
                  >
                    Отправить код ещё раз
                  </button>
                  <span className="dot-divider">·</span>
                  <button
                    type="button"
                    className="text-link-btn text-muted"
                    onClick={() => setTwoFactorChallenge(null)}
                  >
                    Отмена
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Модальное окно успешного сохранения поездки */}
      {rideSavedModal && (
        <div className="ride-saved-modal-backdrop" onClick={() => setRideSavedModal(null)}>
          <div className="ride-saved-card" onClick={e => e.stopPropagation()}>
            <div className="ride-saved-badge-icon">
              <Award size={38} color="#f59e0b" />
            </div>
            <h3>🎉 Поездка сохранена!</h3>
            <p className="ride-saved-subtitle">Маршрут добавлен в раздел «Мои маршруты».</p>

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
                <span className="saved-metric-label">Макс. скорость</span>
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
                Посмотреть в «Мои маршруты»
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

      {/* Всплывающее уведомление о сохранении маршрута */}
      {routeSavedToast && (
        <div className="route-saved-toast">
          <CheckCircle2 size={18} color="#10b981" />
          <span>Маршрут сохранён в ваших маршрутах!</span>
        </div>
      )}

      {/* Всплывающее уведомление о восстановлении активной поездки после перезагрузки */}
      {restoredRideToast && (
        <div className="restored-ride-banner">
          <div className="restored-ride-content">
            <span className="restored-ride-badge">🚴 Активная поездка</span>
            <span className="restored-ride-desc">
              Восстановлена после перезагрузки: {rideDistanceKm > 0 ? `${rideDistanceKm.toFixed(2)} км` : 'в процессе'}, {formatRideTime(rideSeconds)}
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
