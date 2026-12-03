import { describe, expect, it } from 'vitest'
import countryData from '../data/countries.json'
import cityData from '../data/cities.json'
import {
  aggregate,
  buildCityIndex,
  buildCountryIndex,
  countryLabel,
  normalise,
  resolveCity,
  resolveCountry,
  type CityRow,
  type CountryEntry,
} from '../resolve'

const countries = (countryData as { countries: CountryEntry[] }).countries
const rows = cityData.cities as unknown as CityRow[]
const countryIndex = buildCountryIndex(countries, [])
const cityIndex = buildCityIndex(rows)
const cityName = (id: number | null) => (id === null ? null : rows[id]![1])

describe('normalise', () => {
  it('folds case, accents, dots, commas and spacing only', () => {
    expect(normalise('  ÖSTERREICH ')).toBe('osterreich')
    expect(normalise('U.S.A.')).toBe('usa')
    expect(normalise('Saint   Denis')).toBe('saint denis')
    expect(normalise('St.-Denis')).toBe('st-denis')
    expect(normalise('')).toBe('')
  })
})

describe('resolveCountry', () => {
  it.each([
    ['DE', 'DE'], ['de', 'DE'], ['DEU', 'DE'], ['Germany', 'DE'], ['Deutschland', 'DE'], ['germania', 'DE'],
    ['Österreich', 'AT'], ['Osterreich', 'AT'], ['Italia', 'IT'], ['UK', 'GB'], ['United Kingdom', 'GB'],
    ['United States', 'US'], ['USA', 'US'], ['France', 'FR'], ['Réunion', 'RE'], ['RE', 'RE'], ['Singapore', 'SG'],
    ['GUF', 'GF'], ['GLP', 'GP'], ['MTQ', 'MQ'], ['REU', 'RE'], ['SJM', 'SJ'], ['MYT', 'YT'], ['FRA', 'FR'], ['NOR', 'NO'],
  ])('matches %s exactly', (value, code) => {
    expect(resolveCountry(countryIndex, value)).toBe(code)
  })

  it.each(['', '   ', 'Germanyy', 'Somaliland', 'Bouvet Island', 'Europe', 'Earth', '-99'])('leaves %j unresolved', (value) => {
    expect(resolveCountry(countryIndex, value)).toBeNull()
  })

  it('drops a key that two countries share instead of choosing one', () => {
    const index = buildCountryIndex([
      { code: 'AA', names: ['Twin'], lon: 0, lat: 0 },
      { code: 'BB', names: ['Twin'], lon: 1, lat: 1 },
    ], [])
    expect(resolveCountry(index, 'Twin')).toBeNull()
    expect(resolveCountry(index, 'AA')).toBe('AA')
  })

  it('labels a country canonically in the UI locale', () => {
    const germany = countries.find((entry) => entry.code === 'DE')!
    expect(countryLabel(germany, 'en')).toBe('Germany')
    expect(countryLabel(germany, 'it')).toBe('Germania')
  })
})

describe('resolveCity', () => {
  it.each([
    ['DE', 'München', 'Munich'], ['DE', 'Köln', 'Cologne'], ['IT', 'Milano', 'Milan'], ['AT', 'Wien', 'Vienna'],
    ['CH', 'Zurich', 'Zürich'], ['MT', 'Valletta', 'Valletta'], ['SG', 'Singapore', 'Singapore'],
  ])('matches %s %s exactly', (code, value, name) => {
    expect(cityName(resolveCity(cityIndex, code, value))).toBe(name)
  })

  it('needs the right country and a single match', () => {
    expect(resolveCity(cityIndex, 'AT', 'München')).toBeNull()
    expect(resolveCity(cityIndex, 'US', 'Springfield')).toBeNull()
    expect(resolveCity(cityIndex, 'US', 'Portland')).toBeNull()
    expect(resolveCity(cityIndex, 'DE', '')).toBeNull()
  })

  it('matches only spellings the source lists, never near misses', () => {
    // Réunion's capital is listed as "St.-Denis" and "Saint-Denis"; nothing else matches.
    expect(cityName(resolveCity(cityIndex, 'RE', 'Saint-Denis'))).toBe('St.-Denis')
    expect(cityName(resolveCity(cityIndex, 'RE', 'St.-Denis'))).toBe('St.-Denis')
    expect(resolveCity(cityIndex, 'RE', 'Saint Denis')).toBeNull()
    expect(resolveCity(cityIndex, 'RE', 'St Denis')).toBeNull()
    expect(resolveCity(cityIndex, 'DE', 'Munchen Stadt')).toBeNull()
  })

  it('has no place without a valid country code', () => {
    expect(rows.some(([code]) => !/^[A-Z]{2}$/.test(code))).toBe(false)
    expect(rows.some((row) => row.slice(1).includes('Pristina'))).toBe(false)
  })
})

describe('aggregate', () => {
  const address = (country: string, city = '') => ({ country, city })

  it('counts a contact once per country and per city, and as unplaced only when no country resolved', () => {
    const counts = aggregate([
      { addresses: [address('DE', 'München'), address('Narnia'), address('Germany', 'Springfield'), address('Deutschland', 'Munich')] },
      { addresses: [address('DE', 'Köln'), address('Italia', 'Milano')] },
      { addresses: [address('Narnia', 'München')] },
      { addresses: [] },
    ], countryIndex, cityIndex)
    expect(Object.fromEntries(counts.countries)).toEqual({ DE: 2, IT: 1 })
    expect(Object.fromEntries([...counts.cities].map(([id, n]) => [cityName(id), n]))).toEqual({ Munich: 1, Cologne: 1, Milan: 1 })
    expect(counts.unplaced).toBe(2)
    expect(counts.total).toBe(4)
  })

  it('keeps the country when the city is missing, unknown or ambiguous', () => {
    const counts = aggregate([
      { addresses: [address('US', '')] },
      { addresses: [address('US', 'Nowhere Town')] },
      { addresses: [address('US', 'Springfield')] },
    ], countryIndex, cityIndex)
    expect(counts.countries.get('US')).toBe(3)
    expect(counts.cities.size).toBe(0)
    expect(counts.unplaced).toBe(0)
  })

  it('does not count cities without a city index', () => {
    const counts = aggregate([{ addresses: [address('DE', 'München')] }], countryIndex, null)
    expect(counts.cities.size).toBe(0)
  })

  it('never reads any other address field', () => {
    const guarded = (country: string, city: string) => {
      const value = { country, city }
      for (const field of ['street', 'postalCode', 'state', 'poBox', 'extended', 'type']) {
        Object.defineProperty(value, field, { enumerable: true, get: () => { throw new Error(`read ${field}`) } })
      }
      return value
    }
    const counts = aggregate([{ addresses: [guarded('DE', 'München')] }], countryIndex, cityIndex)
    expect(counts.countries.get('DE')).toBe(1)
  })
})
