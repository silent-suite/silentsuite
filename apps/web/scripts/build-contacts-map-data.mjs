#!/usr/bin/env node
// Builds the bundled data for the experimental contacts map from pinned Natural Earth files.
// Usage: node scripts/build-contacts-map-data.mjs <dir with the three GeoJSON files>
// Not part of the build or CI. Provenance and pins: app/lib/contacts-map/data/README.md.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PINS = {
  'ne_110m_admin_0_countries.geojson': '6866c877d39cba9c357620878839b336d569f8c662d3cfab4cb1dbe2d39c977f',
  'ne_10m_admin_0_countries.geojson': '239eec57ac17f100a11e2536cffc56752c318b50ae765b0918ff7aab4ce8f255',
  'ne_10m_populated_places.geojson': '9b8e3de09048ef00dfc70357dbb9fa324493f214b5e0ae4daf1aa79a8d10116b',
}
// Must match MAP_NORTH / MAP_SOUTH in app/lib/contacts-map/resolve.ts.
const NORTH = 84
const SOUTH = -58
// ISO 3166-1 alpha-3 for the codes that have places but no admin-0 unit (Natural Earth codes them under FRA/NOR).
const PLACE_ONLY_ALPHA3 = { GF: 'GUF', GP: 'GLP', MQ: 'MTQ', RE: 'REU', SJ: 'SJM', YT: 'MYT' }
const CITY_NAME_FIELDS = ['NAME', 'NAMEASCII', 'NAME_EN', 'NAME_DE', 'NAME_FR', 'NAME_ES', 'NAME_IT']

const sourceDir = process.argv[2]
if (!sourceDir) {
  console.error('usage: build-contacts-map-data.mjs <source dir>')
  process.exit(2)
}
const outDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../app/lib/contacts-map/data')

function load(name) {
  const bytes = readFileSync(path.join(sourceDir, name))
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== PINS[name]) throw new Error(`${name}: sha256 ${digest} does not match the pin`)
  return JSON.parse(bytes.toString('utf8')).features
}

const validCode = (code) => typeof code === 'string' && /^[A-Z]{2}$/.test(code)
const round1 = (n) => Math.round(n * 10) / 10

// Tenths of a degree from the top-left corner: equirectangular, integers only.
function point([lon, lat]) {
  const clamped = Math.min(NORTH, Math.max(SOUTH, lat))
  return `${Math.round((lon + 180) * 10)} ${Math.round((NORTH - clamped) * 10)}`
}

function ringPath(ring) {
  const out = []
  let last = ''
  for (const coordinate of ring) {
    const p = point(coordinate)
    if (p !== last) out.push(p)
    last = p
  }
  return out.length >= 3 ? `M${out.join('L')}Z` : ''
}

function land(features) {
  const parts = []
  for (const feature of features) {
    if (feature.properties.ISO_A2_EH === 'AQ') continue // Antarctica lies outside the drawn latitudes.
    const { type, coordinates } = feature.geometry
    const polygons = type === 'Polygon' ? [coordinates] : coordinates
    for (const polygon of polygons) for (const ring of polygon) parts.push(ringPath(ring))
  }
  return parts.filter(Boolean).join('')
}

function countries(adminFeatures, places) {
  // A code that appears more than once (FR, AU, BR, KZ) keeps its most populous record.
  const byCode = new Map()
  for (const { properties: p } of adminFeatures) {
    if (!validCode(p.ISO_A2_EH)) continue
    const current = byCode.get(p.ISO_A2_EH)
    if (!current || p.POP_EST > current.POP_EST) byCode.set(p.ISO_A2_EH, p)
  }
  const entries = [...byCode.values()].map((p) => ({
    code: p.ISO_A2_EH,
    ...(/^[A-Z]{3}$/.test(p.ISO_A3_EH ?? '') ? { a3: p.ISO_A3_EH } : {}),
    names: [...new Set([p.NAME, p.NAME_LONG].filter((n) => typeof n === 'string' && n.trim()))],
    lon: round1(p.LABEL_X),
    lat: round1(p.LABEL_Y),
  }))
  // Codes that have places but no admin-0 unit (GF, GP, MQ, RE, SJ, YT) sit at their most prominent place.
  const extra = new Map()
  for (const { properties: p } of places) {
    if (!validCode(p.ISO_A2) || byCode.has(p.ISO_A2)) continue
    const current = extra.get(p.ISO_A2)
    if (!current || p.SCALERANK < current.SCALERANK || (p.SCALERANK === current.SCALERANK && p.NAME < current.NAME)) extra.set(p.ISO_A2, p)
  }
  for (const [code, p] of extra) {
    const a3 = PLACE_ONLY_ALPHA3[code]
    if (!a3) throw new Error(`${code}: no alpha-3 for a place-only code`)
    entries.push({ code, a3, names: [], lon: round1(p.LONGITUDE), lat: round1(p.LATITUDE) })
  }
  return entries.sort((a, b) => (a.code < b.code ? -1 : 1))
}

function cities(places) {
  const rows = []
  for (const { properties: p } of places) {
    if (!validCode(p.ISO_A2)) continue // -99 places (Pristina, Hargeisa, ...) never join a country.
    const names = [...new Set(CITY_NAME_FIELDS.map((field) => p[field]).filter((n) => typeof n === 'string' && n.trim()))]
    if (names.length === 0) continue
    rows.push([p.ISO_A2, names[0], round1(p.LONGITUDE), round1(p.LATITUDE), ...names.slice(1)])
  }
  // Plain code-unit order, so the output does not depend on the ICU version.
  const key = (row) => JSON.stringify(row.slice(0, 4))
  return rows.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
}

const places = load('ne_10m_populated_places.geojson')
const countryData = {
  width: 3600,
  height: (NORTH - SOUTH) * 10,
  land: land(load('ne_110m_admin_0_countries.geojson')),
  countries: countries(load('ne_10m_admin_0_countries.geojson'), places),
}
const lines = (items) => items.map((item) => JSON.stringify(item)).join(',\n')
writeFileSync(
  path.join(outDir, 'countries.json'),
  `{"width":${countryData.width},"height":${countryData.height},\n"land":${JSON.stringify(countryData.land)},\n"countries":[\n${lines(countryData.countries)}\n]}\n`,
)
writeFileSync(path.join(outDir, 'cities.json'), `{"cities":[\n${lines(cities(places))}\n]}\n`)
console.log('wrote countries.json and cities.json')
