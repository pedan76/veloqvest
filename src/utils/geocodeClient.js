import { places } from '../data/bishkekPlaces.js'

export async function fetchBishkekAddresses(query, signal, nearCoord = null) {
  const cleanQ = String(query || '').trim()
  if (cleanQ.length < 2) return []

  const lower = cleanQ.toLowerCase()
  const localMatches = places
    .filter(p => p.name.toLowerCase().includes(lower))
    .slice(0, /\d/.test(cleanQ) ? 2 : 4)
    .map(p => ({
      id: `local_${p.id}`,
      title: p.name,
      subtitle: 'Бишкек',
      coords: p.position
    }))

  let serverMatches = []
  try {
    const nearParam = Array.isArray(nearCoord) && nearCoord.length === 2
      ? `&near=${encodeURIComponent(`${nearCoord[0].toFixed(4)},${nearCoord[1].toFixed(4)}`)}`
      : ''
    const res = await fetch(`/api/geocode?q=${encodeURIComponent(cleanQ)}${nearParam}`, { signal })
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
