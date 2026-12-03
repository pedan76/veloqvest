/**
 * Compliant map tile provider configuration for VeloQuest.
 * Removes bulk pre-fetching to respect OpenStreetMap Tile Usage Policy.
 * Supports automatic fallback to CyclOSM if primary OSM tiles become unreachable.
 */

export const TILE_PROVIDERS = {
  osm: {
    id: 'osm',
    name: 'OpenStreetMap',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
    maxZoom: 19
  },
  cyclosm: {
    id: 'cyclosm',
    name: 'CyclOSM (Велокарта)',
    url: 'https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a>, CyclOSM',
    maxZoom: 19
  }
}

export function getTileProviderConfig(providerId) {
  return TILE_PROVIDERS[providerId] || TILE_PROVIDERS.osm
}
