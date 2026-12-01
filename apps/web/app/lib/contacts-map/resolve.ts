// Local, exact-match place lookup for the experimental contacts map (#50).
// Only an address's country and city are read; nothing here touches the network.
import type { Contact } from '@silentsuite/core'

/** Drawn latitudes; must match NORTH / SOUTH in scripts/build-contacts-map-data.mjs. */
export const MAP_NORTH = 84
export const MAP_SOUTH = -58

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
  width: number
  height: number
  /** SVG path of the land, in tenths of a degree from the top-left corner. */
  land: string
  countries: CountryEntry[]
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

/** Map coordinates matching the generated land path. */
export function project(lon: number, lat: number): { x: number; y: number } {
  const clamped = Math.min(MAP_NORTH, Math.max(MAP_SOUTH, lat))
  return { x: Math.round((lon + 180) * 10), y: Math.round((MAP_NORTH - clamped) * 10) }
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

export interface MapCounts {
  /** Contacts per country code; a contact counts once per country. */
  countries: Map<string, number>
  /** Contacts per city row id; empty unless a city index was given. */
  cities: Map<number, number>
  /** Contacts with no address that resolved to a country. */
  unplaced: number
  total: number
}

export function aggregate(
  contacts: ReadonlyArray<{ addresses: readonly AddressPlace[] }>,
  countryIndex: CountryIndex,
  cityIndex: Map<string, number> | null,
): MapCounts {
  const countries = new Map<string, number>()
  const cities = new Map<number, number>()
  let unplaced = 0
  for (const contact of contacts) {
    const contactCountries = new Set<string>()
    const contactCities = new Set<number>()
    for (const address of contact.addresses) {
      const { country, city } = address
      const code = resolveCountry(countryIndex, country ?? '')
      if (!code) continue
      contactCountries.add(code)
      const cityId = cityIndex ? resolveCity(cityIndex, code, city ?? '') : null
      if (cityId !== null) contactCities.add(cityId)
    }
    if (contactCountries.size === 0) unplaced += 1
    for (const code of contactCountries) countries.set(code, (countries.get(code) ?? 0) + 1)
    for (const id of contactCities) cities.set(id, (cities.get(id) ?? 0) + 1)
  }
  return { countries, cities, unplaced, total: contacts.length }
}

/** Canonical country label in the UI locale, never the contact's own text. */
export function countryLabel(entry: CountryEntry, locale: string): string {
  return regionNames(locale, 'long')?.of(entry.code) ?? regionNames('en', 'long')?.of(entry.code) ?? entry.names[0] ?? entry.code
}
