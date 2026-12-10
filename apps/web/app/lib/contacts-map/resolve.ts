// Local, exact-match place lookup for the experimental contacts map (#50).
// Only an address's country and city are read; nothing here touches the network.
import type { Contact } from '@silentsuite/core'

export interface CountryEntry {
  /** ISO 3166-1 alpha-2. */
  code: string
  a3?: string
  /** Natural Earth names; display names come from Intl. */
  names: string[]
  lon: number
  lat: number
}

export interface CountryData {
  countries: CountryEntry[]
}

/** Polygons of rings; each ring is [lon, lat, dlon, dlat, ...] in hundredths of a degree (see data/README.md). */
export interface OutlineData {
  polygons: number[][][]
}

/** [country code, display name, lon, lat, ...other names] */
export type CityRow = [string, string, number, number, ...string[]]

/** The only address fields the map may read. */
export type AddressPlace = Pick<Contact['addresses'][number], 'country' | 'city'>

export function normalise(value: string): string {
  return value
    .normalize('NFKC')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[.,]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Decodes the bundled outlines into GeoJSON polygon coordinates. */
export function outlinePolygons(data: OutlineData): number[][][][] {
  return data.polygons.map((rings) => rings.map((ring) => {
    const points: number[][] = []
    let x = 0
    let y = 0
    for (let i = 0; i + 1 < ring.length; i += 2) {
      x += ring[i]!
      y += ring[i + 1]!
      points.push([x / 100, y / 100])
    }
    return points
  }))
}

const AMBIGUOUS = Symbol('ambiguous')

/** Keeps only keys that name exactly one target; a shared key resolves to nothing. */
function uniqueKeys<T>(pairs: Iterable<[string, T]>): Map<string, T> {
  const seen = new Map<string, T | typeof AMBIGUOUS>()
  for (const [key, target] of pairs) {
    if (!key) continue
    const current = seen.get(key)
    if (current === undefined) seen.set(key, target)
    else if (current !== target) seen.set(key, AMBIGUOUS)
  }
  const result = new Map<string, T>()
  for (const [key, target] of seen) if (target !== AMBIGUOUS) result.set(key, target as T)
  return result
}

function regionNames(locale: string, style: 'long' | 'short'): Intl.DisplayNames | null {
  try {
    return new Intl.DisplayNames([locale], { type: 'region', style, fallback: 'none' })
  } catch {
    return null
  }
}

export interface CountryIndex {
  keys: Map<string, string>
  codes: Set<string>
}

/** Region-name languages always used, matching the city name fields. The UI and browser languages are added on top,
 *  so a name in another language matches only in a browser set to it. */
export const BASE_NAME_LOCALES = ['en', 'de', 'fr', 'es', 'it'] as const

/** Country keys: ISO codes, Natural Earth names and region names in the base and given locales. */
export function buildCountryIndex(countries: CountryEntry[], locales: readonly string[]): CountryIndex {
  const namers = [...new Set([...BASE_NAME_LOCALES, ...locales])]
    .flatMap((locale) => [regionNames(locale, 'long'), regionNames(locale, 'short')])
    .filter((namer): namer is Intl.DisplayNames => namer !== null)
  const pairs: Array<[string, string]> = []
  for (const entry of countries) {
    const names = [entry.code, entry.a3 ?? '', ...entry.names]
    for (const namer of namers) names.push(namer.of(entry.code) ?? '')
    for (const name of names) pairs.push([normalise(name), entry.code])
  }
  return { keys: uniqueKeys(pairs), codes: new Set(countries.map((entry) => entry.code)) }
}

export function resolveCountry(index: CountryIndex, value: string): string | null {
  return index.keys.get(normalise(value)) ?? null
}

/** City keys are scoped to their country; a name two places share in one country resolves to nothing. */
export function buildCityIndex(rows: readonly CityRow[]): Map<string, number> {
  const pairs: Array<[string, number]> = []
  rows.forEach(([code, display, , , ...rest], id) => {
    for (const name of [display, ...rest]) {
      const key = normalise(name)
      if (key) pairs.push([`${code}\u0000${key}`, id])
    }
  })
  return uniqueKeys(pairs)
}

export function resolveCity(index: Map<string, number>, code: string, value: string): number | null {
  const key = normalise(value)
  return key ? index.get(`${code}\u0000${key}`) ?? null : null
}

/** One place a contact is shown at. */
export interface Placement {
  /** Index into the contacts given to placeContacts. */
  contact: number
  /** ISO 3166-1 alpha-2. */
  country: string
  /** City row id, or null when the contact sits at the country's marker. */
  city: number | null
}

/**
 * Where each contact goes on the map: once per matched city, and once at the country's marker for a country where
 * none of its addresses matched a city. Contacts with no country that resolves are left out.
 */
export function placeContacts(
  contacts: ReadonlyArray<{ addresses: readonly AddressPlace[] }>,
  countryIndex: CountryIndex,
  cityIndex: Map<string, number> | null,
): Placement[] {
  const placements: Placement[] = []
  contacts.forEach((contact, index) => {
    const cities = new Map<number, string>()
    const countries = new Set<string>()
    for (const address of contact.addresses) {
      const { country, city } = address
      const code = resolveCountry(countryIndex, country ?? '')
      if (!code) continue
      countries.add(code)
      const cityId = cityIndex ? resolveCity(cityIndex, code, city ?? '') : null
      if (cityId !== null) cities.set(cityId, code)
    }
    for (const [cityId, code] of cities) placements.push({ contact: index, country: code, city: cityId })
    const withCity = new Set(cities.values())
    for (const code of countries) if (!withCity.has(code)) placements.push({ contact: index, country: code, city: null })
  })
  return placements
}

/** Canonical country label in the UI locale, never the contact's own text. */
export function countryLabel(entry: CountryEntry, locale: string): string {
  return regionNames(locale, 'long')?.of(entry.code) ?? regionNames('en', 'long')?.of(entry.code) ?? entry.names[0] ?? entry.code
}
