// Геокодинг адресов строго по городу Бишкек (с поддержкой точного поиска по номерам домов, дробям, корпусам и микрорайонам)
import { fetchBestBikeRoute } from './src/routeProviders.js'

export const BISHKEK_BOUNDS = {
  minLat: 42.74,
  maxLat: 42.97,
  minLon: 74.43,
  maxLon: 74.74
}

const BISHKEK_CITY_CENTER = [42.86, 74.59]
const geocodeCache = new Map()
const routeCache = new Map()
const CACHE_TTL_MS = 10 * 60 * 1000

const OUTER_VILLAGES = [
  'новопавловка',
  'пригородное',
  'маевка',
  'лебединовка',
  'аламудун',
  'сокулук',
  'ленинское',
  'мраморное',
  'военно-антоновка',
  'гэс-5',
  'кант'
]

const BISHKEK_STREET_ALIASES = [
  { match: /(советск|советской)/iu, targets: ['улица Байтик Баатыра', 'улица Жусупа Абдрахманова'] },
  { match: /(белинск|мира)/iu, targets: ['проспект Чингиза Айтматова', 'проспект Манаса'] },
  { match: /дзержинск/iu, targets: ['бульвар Эркиндик'] },
  { match: /правд/iu, targets: ['улица Ибраимова'] },
  { match: /(карла\s+маркса|маркса)/iu, targets: ['улица Юнусалиева'] },
  { match: /южн[а-я]*\s+магистрал/iu, targets: ['проспект Аалы Токомбаева', 'проспект Абсамата Масалиева'] },
  { match: /(алма-?атинск|алматинк)/iu, targets: ['улица 7 Апреля', 'улица Шабдан Баатыра'] },
  { match: /молод[а-я]*\s+гвард/iu, targets: ['бульвар Молодой Гвардии'] },
  { match: /\bчуй\b/iu, targets: ['проспект Чуй'] },
  { match: /\bманас[а]?\b/iu, targets: ['проспект Манаса'] },
  { match: /айтматов[а]?/iu, targets: ['проспект Чингиза Айтматова'] },
  { match: /токомбаев[а]?/iu, targets: ['проспект Аалы Токомбаева'] },
  { match: /жибек[\s-]+жолу/iu, targets: ['проспект Жибек Жолу'] },
  { match: /абдрахманов[а]?/iu, targets: ['улица Жусупа Абдрахманова'] },
  { match: /байтик[\s-]+баатыр[а]?/iu, targets: ['улица Байтик Баатыра'] },
  { match: /\bбаха\b/iu, targets: ['улица Баха', 'улица Дооронбека Садырбаева'] }
]

const MICRODISTRICT_ALIASES = [
  { match: /^(\d{1,2})(?:-?[йя])?\s*(?:мкр-?н?|м-н|микрорайон)?$/iu, format: m => `${m[1]} микрорайон` },
  { match: /^(?:мкр-?н?|м-н|микрорайон)\s*(\d{1,2})(?:-?[йя])?$/iu, format: m => `${m[1]} микрорайон` },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?асанбай$/iu, format: () => 'Асанбай микрорайон' },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?джал[\s-]*(\d{1,2})$/iu, format: m => `Джал-${m[1]} микрорайон` },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?джал$/iu, format: () => 'микрорайон Джал' },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?восток[\s-]*(\d+)$/iu, format: m => `Восток-${m[1]} микрорайон` },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?аламедин[\s-]*(\d+)$/iu, format: m => `Аламедин-${m[1]} микрорайон` },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?кок[\s-]*жар$/iu, format: () => 'Кок-Жар микрорайон' },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?тунгуч$/iu, format: () => 'Тунгуч микрорайон' },
  { match: /^(?:(?:мкр-?н?|м-н|микрорайон)\s*)?улан(?:[\s-]*(\d))?$/iu, format: m => (m[1] ? `Улан-${m[1]} микрорайон` : 'микрорайон Улан') }
]

export function isInsideBishkek(lat, lon, addr = null) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false
  if (lat < BISHKEK_BOUNDS.minLat || lat > BISHKEK_BOUNDS.maxLat) return false
  if (lon < BISHKEK_BOUNDS.minLon || lon > BISHKEK_BOUNDS.maxLon) return false

  if (addr) {
    const cityVal = String(addr.city || addr.town || '').toLowerCase()
    if (cityVal && !cityVal.includes('бишкек') && !cityVal.includes('bishkek')) {
      return false
    }
  }
  return true
}

function normalizeHouseStr(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/№/g, '')
    .replace(/\b(?:дом|д\.?|корп\.?|корпус|к\.?|стр\.?|строение)\b/giu, ' ')
    .replace(/\s*\/\s*/g, '/')
    .replace(/[\s,]+/g, ' ')
    .trim()
}

function splitHouseParts(normHouse) {
  const clean = normalizeHouseStr(normHouse)
  if (!clean) return { full: '', base: '', sub: '' }
  const m = clean.match(/^(\d+)(?:[/\s-]*([а-яёa-z0-9]+))?/iu)
  if (!m) return { full: clean, base: clean, sub: '' }
  return {
    full: clean.replace(/\s+/g, '/'),
    base: m[1],
    sub: (m[2] || '').toLowerCase()
  }
}

function cleanStreetPrefix(raw) {
  return String(raw || '')
    .replace(/,\s*(?:г\.?|город)?\s*(?:бишкек|bishkek)\b/giu, '')
    .replace(/\b(?:ул\.?|улица|пр\.?|пр-т|проспект|бул\.?|бульвар|пер\.?|переулок|көчөсү|проспекти)\b/giu, ' ')
    .replace(/[,]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeMicrodistrictName(rawStreet) {
  const s = rawStreet.trim()
  for (const rule of MICRODISTRICT_ALIASES) {
    const m = s.match(rule.match)
    if (m) return rule.format(m)
  }
  return s.replace(/\b(?:мкр-?н?|м-н)\b/giu, 'микрорайон').replace(/\s+/g, ' ').trim()
}

export function parseBishkekAddressQuery(rawQuery) {
  const cleaned = String(rawQuery || '')
    .replace(/,\s*(?:г\.?|город)?\s*(?:бишкек|bishkek)\b/giu, '')
    .replace(/\b(?:кв\.?|квартира|подъезд|этаж|офис)\s*\d*\b/giu, '')
    .replace(/\s+/g, ' ')
    .trim()

  const normalizedHousePrefix = cleaned
    .replace(/[,\s]+(?:дом|д\.?)\s*№?\s*/giu, ' ')
    .replace(/№\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  let streetRaw = normalizedHousePrefix
  let house = ''

  // Не отрываем число от "7 микрорайон", "Восток-5", "Джал 23", "7 Апреля" без номера дома
  const isPureNamedDistrictOrStreet =
    /^(?:\d{1,2}\s*(?:мкр-?н?|м-н|микрорайон|апреля)|(?:мкр-?н?|м-н|микрорайон)\s*\d{1,2}|(?:(?:мкр-?н?|м-н|микрорайон)\s*)?(?:джал|восток|аламедин|улан)[\s-]*\d{1,2})$/iu.test(
      normalizedHousePrefix
    )

  if (!isPureNamedDistrictOrStreet) {
    // Не используем ASCII \b — с кириллическими буквами дома (17а, 21б) работает только явная граница строки/символа
    const m = normalizedHousePrefix.match(
      /^(.*?)[,\s]+(\d{1,4}(?:\s*\/\s*\d{1,3}[а-яёa-z]?|\s+[а-яёa-z](?![а-яёa-z0-9])|[а-яёa-z]{1,2}(?![а-яёa-z0-9]))?(?:\s*(?:блок|корп\.?|к|стр\.?)\s*[а-яёa-z0-9]+)?)$/iu
    )
    if (m && m[1].trim().length >= 2) {
      streetRaw = m[1].replace(/[,\s]+$/g, '').trim()
      house = m[2].replace(/\s*\/\s*/g, '/').trim()
    }
  }

  const normalizedStreet = normalizeMicrodistrictName(streetRaw)
  const coreStreet = cleanStreetPrefix(normalizedStreet)
  const streetVariants = [normalizedStreet]
  if (coreStreet && coreStreet.toLowerCase() !== normalizedStreet.toLowerCase()) {
    streetVariants.push(coreStreet)
  }

  // Номерные улицы Бишкека ("8 Линия улица" <-> "8-я линия", "1 Линия" <-> "1-я линия")
  const ordMatch = coreStreet.match(/^(\d{1,2})(?:-?[йя])?\s+(линия|марта|апреля|мая)$/iu)
  if (ordMatch) {
    const num = ordMatch[1]
    const noun = ordMatch[2].toLowerCase()
    const forms = noun === 'линия' ? [`${num}-я линия`, `${num} линия`] : [`${num} ${noun}`]
    for (const f of forms) {
      if (!streetVariants.some(v => v.toLowerCase() === f.toLowerCase())) {
        streetVariants.push(f)
      }
    }
  }

  for (const alias of BISHKEK_STREET_ALIASES) {
    if (alias.match.test(normalizedStreet) || alias.match.test(coreStreet)) {
      for (const target of alias.targets) {
        if (!streetVariants.some(v => v.toLowerCase() === target.toLowerCase())) {
          streetVariants.push(target)
        }
      }
    }
  }

  const tokens = cleanStreetPrefix(streetVariants.join(' '))
    .toLowerCase()
    .split(/\s+/)
    .map(t => t.replace(/-?(?:я|й|е|го)$/iu, ''))
    .filter(t => t.length >= 2 || /^\d+$/.test(t))

  return {
    raw: cleaned,
    street: normalizedStreet,
    coreStreet,
    house,
    houseParts: splitHouseParts(house),
    streetVariants: streetVariants.slice(0, 4),
    streetTokens: [...new Set(tokens)]
  }
}

async function fetchJsonAbort(url, headers = {}, timeoutMs = 3800) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers, signal: controller.signal })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

function buildSubtitle({ isBuilding, house, road, district, city }) {
  const parts = []
  if (house) parts.push('Точный дом')
  else if (isBuilding) parts.push('Здание')
  if (district && !road.toLowerCase().includes(district.toLowerCase())) {
    parts.push(district)
  }
  const cleanCity = city && city.toLowerCase().includes('бишкек') ? 'Бишкек' : city || 'Бишкек'
  parts.push(cleanCity)
  return parts.join(' · ')
}

function formatNominatimResult(item) {
  const addr = item.address || {}
  const areaRoad = addr.quarter || addr.suburb || addr.neighbourhood || addr.residential || ''
  const road =
    addr.road ||
    addr.pedestrian ||
    addr.footway ||
    addr.path ||
    addr.residential ||
    addr.neighbourhood ||
    areaRoad ||
    ''
  const house = addr.house_number || ''
  const name = item.name && item.name !== road ? item.name : ''
  const district = addr.suburb || addr.quarter || addr.city_district || ''
  const cityRaw = addr.city || addr.town || addr.village || ''

  let title = ''
  if (name && road && house) {
    title = `${road}, ${house} · ${name}`
  } else if (road && house) {
    title = `${road}, ${house}`
  } else if (name && road) {
    title = `${name} · ${road}`
  } else if (name) {
    title = house ? `${name}, ${house}` : name
  } else if (road) {
    title = road
  } else {
    title = String(item.display_name || '').split(',').slice(0, 2).join(', ').trim()
  }

  const osmType = String(item.type || item.addresstype || item.class || '').toLowerCase()
  const isBuilding = Boolean(house || ['building', 'house', 'apartments', 'commercial', 'shop', 'office', 'yes'].includes(osmType))

  return {
    id: `osm_${item.place_id}`,
    title,
    subtitle: buildSubtitle({ isBuilding, house, road: title, district, city: cityRaw }),
    coords: [parseFloat(item.lat), parseFloat(item.lon)],
    _meta: {
      road,
      house,
      city: cityRaw,
      district,
      osmType,
      isBuilding,
      displayName: String(item.display_name || '')
    }
  }
}

function formatPhotonResult(feature, idx) {
  const props = feature.properties || {}
  const coords = feature.geometry?.coordinates || []
  const lon = Number(coords[0])
  const lat = Number(coords[1])

  const city = String(props.city || props.county || '').trim()
  if (city && !city.toLowerCase().includes('бишкек') && !city.toLowerCase().includes('bishkek')) {
    return null
  }
  if (!isInsideBishkek(lat, lon)) return null

  const road = props.street || props.district || ''
  const house = props.housenumber || ''
  const name = props.name && props.name !== road ? props.name : ''

  let title = ''
  if (name && road && house) {
    title = `${road}, ${house} · ${name}`
  } else if (road && house) {
    title = `${road}, ${house}`
  } else if (name && road) {
    title = `${name} · ${road}`
  } else if (name) {
    title = house ? `${name}, ${house}` : name
  } else if (road) {
    title = road
  } else {
    return null
  }

  const district = props.district || ''
  const osmType = String(props.osm_value || props.osm_key || '').toLowerCase()
  const isBuilding = Boolean(house || ['building', 'house', 'apartments', 'commercial', 'yes'].includes(osmType))

  return {
    id: `ph_${props.osm_id || idx}_${lat.toFixed(4)}`,
    title,
    subtitle: buildSubtitle({ isBuilding, house, road: title, district, city }),
    coords: [lat, lon],
    _meta: {
      road,
      house,
      city,
      district,
      osmType,
      isBuilding,
      displayName: `${title} ${district} ${city}`
    }
  }
}

async function queryNominatimFree(qStr, timeoutMs = 3800) {
  const params = new URLSearchParams({
    format: 'jsonv2',
    addressdetails: '1',
    'accept-language': 'ru',
    countrycodes: 'kg',
    bounded: '1',
    viewbox: `${BISHKEK_BOUNDS.minLon},${BISHKEK_BOUNDS.maxLat},${BISHKEK_BOUNDS.maxLon},${BISHKEK_BOUNDS.minLat}`,
    limit: '10',
    q: qStr
  })

  const data = await fetchJsonAbort(
    `https://nominatim.openstreetmap.org/search?${params.toString()}`,
    {
      Accept: 'application/json',
      'User-Agent': 'VeloQuestBishkek/1.0 (https://github.com/pedan76/veloqvest)'
    },
    timeoutMs
  )
  if (!Array.isArray(data)) return []

  return data
    .filter(item => isInsideBishkek(parseFloat(item.lat), parseFloat(item.lon), item.address))
    .map(formatNominatimResult)
}

async function queryNominatimStructured(streetStr, houseStr, timeoutMs = 3800) {
  if (!streetStr || !houseStr) return []
  const params = new URLSearchParams({
    format: 'jsonv2',
    addressdetails: '1',
    'accept-language': 'ru',
    country: 'Кыргызстан',
    city: 'Бишкек',
    street: `${houseStr} ${streetStr}`,
    limit: '8'
  })

  const data = await fetchJsonAbort(
    `https://nominatim.openstreetmap.org/search?${params.toString()}`,
    {
      Accept: 'application/json',
      'User-Agent': 'VeloQuestBishkek/1.0 (https://github.com/pedan76/veloqvest)'
    },
    timeoutMs
  )
  if (!Array.isArray(data)) return []

  return data
    .filter(item => isInsideBishkek(parseFloat(item.lat), parseFloat(item.lon), item.address))
    .map(formatNominatimResult)
}

async function queryPhoton(qStr, timeoutMs = 3500) {
  const params = new URLSearchParams({
    q: qStr,
    lat: String(BISHKEK_CITY_CENTER[0]),
    lon: String(BISHKEK_CITY_CENTER[1]),
    limit: '10'
  })
  const data = await fetchJsonAbort(
    `https://photon.komoot.io/api/?${params.toString()}`,
    {
      Accept: 'application/json',
      'User-Agent': 'VeloQuestBishkek/1.0'
    },
    timeoutMs
  )
  if (!data || !Array.isArray(data.features)) return []
  return data.features.map(formatPhotonResult).filter(Boolean)
}

function approxKm(c1, c2) {
  const dLat = (c1[0] - c2[0]) * 111.32
  const dLon = (c1[1] - c2[1]) * 81.6
  return Math.sqrt(dLat * dLat + dLon * dLon)
}

function scoreAddressCandidate(cand, parsed, nearCoord = null) {
  const meta = cand._meta || {}
  const candCity = String(meta.city || '').toLowerCase()
  const fullText = `${cand.title} ${meta.road || ''} ${meta.displayName || ''}`.toLowerCase()
  let score = 0

  // 1. Принадлежность городу Бишкек (без пригородных сёл вроде Пригородного/Маевки/Лебединовки)
  if (candCity.includes('бишкек') || candCity.includes('bishkek')) {
    score += 300
  }
  const userWantedVillage = OUTER_VILLAGES.some(v => parsed.raw.toLowerCase().includes(v))
  if (!userWantedVillage) {
    const isOuterVillage = OUTER_VILLAGES.some(v => fullText.includes(v))
    if (isOuterVillage) score -= 350
  }

  // 2. Совпадение номера дома (ключевой приоритет!)
  const candHouse = splitHouseParts(meta.house)
  if (parsed.house) {
    const qH = parsed.houseParts
    if (candHouse.full) {
      if (candHouse.full === qH.full) {
        score += 650
      } else if (candHouse.base === qH.base && !qH.sub) {
        score += candHouse.sub ? 300 : 650
      } else if (candHouse.base === qH.base) {
        score += 180
      } else {
        score -= 260
      }
    } else {
      score -= 300
    }
  } else if (candHouse.full) {
    score += 40
  }

  // 3. Совпадение улицы / микрорайона (проверяем только название улицы без номера дома, чтобы дом 8 не путался с "8 Линия")
  const rawRoadOnly = meta.road || String(cand.title || '').replace(/[,·].*$/, '')
  const candRoadClean = cleanStreetPrefix(rawRoadOnly)
    .toLowerCase()
    .replace(/(^|\s)(\d+)-(?:я|й|е|го)(?=\s|$)/giu, '$1$2')
  const candRoadTokens = candRoadClean.split(/\s+/).filter(Boolean)
  let tokenHits = 0
  let numericStreetMiss = false
  for (const tok of parsed.streetTokens) {
    if (/^\d+$/.test(tok)) {
      if (candRoadTokens.includes(tok)) {
        score += 240
        tokenHits += 1
      } else {
        numericStreetMiss = true
      }
    } else if (candRoadClean.includes(tok)) {
      tokenHits += 1
    } else if (tok.length >= 6 && candRoadClean.includes(tok.slice(0, -2))) {
      // Например, "киевская" -> основа "киев" ("улица Киев", "Киев көчөсү")
      tokenHits += 0.8
    }
  }
  if (parsed.streetTokens.length > 0 && tokenHits === 0) {
    score -= 950
  }
  score += tokenHits * 160
  if (numericStreetMiss) score -= 240
  if (parsed.coreStreet && candRoadClean.includes(parsed.coreStreet.toLowerCase())) {
    score += 140
  }

  // 4. Тип объекта и штраф за совершенно другой номер дома
  if (parsed.house && candHouse.full && candHouse.base !== parsed.houseParts.base) {
    score -= 220
  }
  if (meta.isBuilding) score += 70
  if (meta.osmType === 'bus_stop' || meta.osmType === 'construction') score -= 120

  // 5. Близость к пользователю или к центру Бишкека
  const refCenter = Array.isArray(nearCoord) && nearCoord.length === 2 ? nearCoord : BISHKEK_CITY_CENTER
  const distKm = approxKm(cand.coords, refCenter)
  score -= Math.min(40, distKm * 2.2)

  return score
}

export async function searchBishkekAddressesServer(query, nearCoord = null) {
  const cleanQ = String(query || '').trim().slice(0, 120)
  if (cleanQ.length < 2) return []

  const parsed = parseBishkekAddressQuery(cleanQ)
  const nearKey = Array.isArray(nearCoord) ? `|${nearCoord[0].toFixed(2)},${nearCoord[1].toFixed(2)}` : ''
  const cacheKey = `${cleanQ.toLowerCase()}${nearKey}`
  const cached = geocodeCache.get(cacheKey)
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.results
  }

  const tasks = []
  const primaryStreetQuery = parsed.house ? `${parsed.street} ${parsed.house}` : parsed.street

  // 1. Основной запрос в Nominatim и Photon параллельно
  tasks.push(queryNominatimFree(primaryStreetQuery.toLowerCase().includes('бишкек') ? primaryStreetQuery : `${primaryStreetQuery}, Бишкек`))
  tasks.push(queryPhoton(`${primaryStreetQuery}, Бишкек`))

  // 2. Альтернативные варианты названий улиц и поиск по базовому номеру (17а -> 17)
  if (parsed.house && parsed.houseParts.sub && parsed.houseParts.base) {
    const baseStreetCandidates = [...new Set([parsed.coreStreet || parsed.street, ...parsed.streetVariants])]
    for (const sVar of baseStreetCandidates.slice(0, 3)) {
      tasks.push(queryPhoton(`${sVar} ${parsed.houseParts.base}, Бишкек`))
    }
  }
  for (let i = 1; i < parsed.streetVariants.length; i++) {
    const variantQuery = parsed.house ? `${parsed.streetVariants[i]} ${parsed.house}` : parsed.streetVariants[i]
    tasks.push(queryPhoton(`${variantQuery}, Бишкек`))
    // В Nominatim отправляем только официальный alias ("Байтик Баатыра", "8-я линия" и т.п.), без дубликатов
    if (parsed.streetVariants[i].toLowerCase() !== parsed.coreStreet.toLowerCase()) {
      tasks.push(queryNominatimFree(`${variantQuery}, Бишкек`))
    }
  }

  const settled = await Promise.allSettled(tasks)
  let rawCandidates = []
  for (const r of settled) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      rawCandidates.push(...r.value)
    }
  }

  // 3. Точный структурированный дозапрос в Nominatim, только если основной поиск не нашёл точный дом на нужной улице
  if (parsed.house) {
    const hasExactStreetAndHouse = rawCandidates.some(c => {
      const ch = splitHouseParts(c._meta?.house)
      const roadText = cleanStreetPrefix(c._meta?.road || c.title).toLowerCase()
      const streetOk = parsed.streetTokens.some(t => roadText.includes(t))
      return streetOk && ch.base === parsed.houseParts.base
    })
    if (!hasExactStreetAndHouse) {
      const structRes = await queryNominatimStructured(parsed.streetVariants[parsed.streetVariants.length - 1], parsed.house)
      rawCandidates.push(...structRes)
    }
  }

  // Сортируем по точности совпадения дома, улицы и принадлежности Бишкеку
  const scoredAll = rawCandidates
    .map(cand => ({ cand, score: scoreAddressCandidate(cand, parsed, nearCoord) }))
    .sort((a, b) => b.score - a.score)

  const hasStrongMatch = scoredAll.some(x => x.score >= 200)
  const filteredScored = hasStrongMatch ? scoredAll.filter(x => x.score >= 0) : scoredAll

  // Дедупликация близких точек (~40 м) с одинаковым домом
  const deduped = []
  for (const { cand } of filteredScored) {
    const ch = splitHouseParts(cand._meta?.house).full
    const isDup = deduped.some(existing => {
      const eh = splitHouseParts(existing._meta?.house).full
      if (ch !== eh) return false
      if (approxKm(cand.coords, existing.coords) < 0.045) return true
      return existing.title.toLowerCase() === cand.title.toLowerCase() && approxKm(cand.coords, existing.coords) < 0.12
    })
    if (!isDup) {
      deduped.push(cand)
    }
    if (deduped.length >= 8) break
  }

  const results = deduped.map(({ _meta, ...publicItem }) => publicItem)

  if (geocodeCache.size >= 250) {
    const oldestKey = geocodeCache.keys().next().value
    if (oldestKey) geocodeCache.delete(oldestKey)
  }
  geocodeCache.set(cacheKey, { ts: Date.now(), results })

  return results
}

function parseCoordPair(raw) {
  const parts = String(raw || '').split(',').map(Number)
  if (
    parts.length !== 2 ||
    !Number.isFinite(parts[0]) ||
    !Number.isFinite(parts[1]) ||
    parts[0] < -90 || parts[0] > 90 ||
    parts[1] < -180 || parts[1] > 180
  ) {
    return null
  }
  return parts
}

export async function searchBikeRouteServer(fromCoord, toCoord, withSteps = false, mode = 'comfortable') {
  const cleanMode = ['bikelanes', 'comfortable', 'fast'].includes(mode) ? mode : 'comfortable'
  const key = `${fromCoord[0].toFixed(5)},${fromCoord[1].toFixed(5)}|${toCoord[0].toFixed(5)},${toCoord[1].toFixed(5)}|${withSteps ? 1 : 0}|${cleanMode}`
  const cached = routeCache.get(key)
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.route
  }

  const found = await fetchBestBikeRoute(fromCoord, toCoord, withSteps, 6000, null, cleanMode)

  if (found) {
    if (routeCache.size >= 200) {
      const oldestKey = routeCache.keys().next().value
      if (oldestKey) routeCache.delete(oldestKey)
    }
    routeCache.set(key, { ts: Date.now(), route: found })
  }
  return found
}

export async function handleGeocodeRoute({ pathname, url, req, res, sendJson, checkRateLimit, ip }) {
  if (pathname === '/api/geocode' && req.method === 'GET') {
    if (typeof checkRateLimit === 'function') {
      const rl = checkRateLimit(`geocode:${ip || 'unknown'}`, 45, 60 * 1000)
      if (!rl.allowed) {
        sendJson(res, 429, { ok: false, error: 'Слишком много поисковых запросов. Подождите немного.' })
        return true
      }
    }
    const q = String(url.searchParams.get('q') || '').slice(0, 180)
    const near = parseCoordPair(url.searchParams.get('near'))
    const results = await searchBishkekAddressesServer(q, near)
    sendJson(res, 200, { ok: true, results })
    return true
  }

  if (pathname === '/api/route' && req.method === 'GET') {
    if (typeof checkRateLimit === 'function') {
      const rl = checkRateLimit(`route:${ip || 'unknown'}`, 45, 60 * 1000)
      if (!rl.allowed) {
        sendJson(res, 429, { ok: false, error: 'Слишком много запросов маршрута. Подождите немного.' })
        return true
      }
    }
    const fromCoord = parseCoordPair(url.searchParams.get('from'))
    const toCoord = parseCoordPair(url.searchParams.get('to'))
    const withSteps = url.searchParams.get('steps') === '1' || url.searchParams.get('steps') === 'true'
    const mode = String(url.searchParams.get('mode') || 'comfortable').toLowerCase()
    if (!fromCoord || !toCoord) {
      sendJson(res, 400, { ok: false, error: 'Invalid coordinates' })
      return true
    }
    const route = await searchBikeRouteServer(fromCoord, toCoord, withSteps, mode)
    if (!route) {
      sendJson(res, 502, { ok: false, error: 'Routing providers unavailable' })
      return true
    }
    sendJson(res, 200, { ok: true, ...route })
    return true
  }

  return false
}
