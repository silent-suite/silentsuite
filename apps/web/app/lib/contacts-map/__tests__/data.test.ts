import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import countryData from '../data/countries.json'
import cityData from '../data/cities.json'
import outlineData from '../data/outlines.json'
import { outlinePolygons, type CityRow, type CountryData, type OutlineData } from '../resolve'

const data = countryData as CountryData
const rows = cityData.cities as unknown as CityRow[]
const here = path.resolve(__dirname, '..')
const webRoot = path.resolve(here, '../../..')

describe('bundled contacts map data', () => {
  it('stays within its size budget', () => {
    expect(statSync(path.join(here, 'data/countries.json')).size).toBeLessThanOrEqual(30_000)
    expect(statSync(path.join(here, 'data/outlines.json')).size).toBeLessThanOrEqual(600_000)
    expect(statSync(path.join(here, 'data/cities.json')).size).toBeLessThanOrEqual(500_000)
  })

  it('has one entry per valid ISO code, with label points on the map', () => {
    const codes = data.countries.map((entry) => entry.code)
    expect(new Set(codes).size).toBe(codes.length)
    for (const entry of data.countries) {
      expect(entry.code).toMatch(/^[A-Z]{2}$/)
      expect(entry.lon).toBeGreaterThanOrEqual(-180)
      expect(entry.lon).toBeLessThanOrEqual(180)
      expect(entry.lat).toBeGreaterThanOrEqual(-90)
      expect(entry.lat).toBeLessThanOrEqual(90)
    }
  })

  it('decodes the outlines into closed rings within the Mercator latitudes', () => {
    const polygons = outlinePolygons(outlineData as OutlineData)
    expect(polygons.length).toBeGreaterThan(1000)
    for (const rings of polygons) {
      for (const ring of rings) {
        expect(ring.length).toBeGreaterThanOrEqual(4)
        expect(ring[0]).toEqual(ring[ring.length - 1])
        for (const [lon, lat] of ring) {
          expect(Math.abs(lon!)).toBeLessThanOrEqual(180)
          expect(Math.abs(lat!)).toBeLessThanOrEqual(85)
        }
      }
    }
    // Spot check: a point on Iceland's outline lies in Iceland.
    const iceland = polygons.find((rings) => rings[0]!.every(([lon, lat]) => lon! > -25 && lon! < -13 && lat! > 63 && lat! < 67))
    expect(iceland).toBeDefined()
  })

  it('keeps the main record for codes the source repeats', () => {
    const pick = (code: string) => {
      const { names, lon, lat } = data.countries.find((entry) => entry.code === code)!
      return { name: names[0], lon, lat }
    }
    // Not Clipperton, Baikonur, Brazilian I. or Australia's dependencies.
    expect(pick('FR')).toEqual({ name: 'France', lon: 2.6, lat: 46.7 })
    expect(pick('KZ')).toEqual({ name: 'Kazakhstan', lon: 68.7, lat: 49.1 })
    expect(pick('BR')).toEqual({ name: 'Brazil', lon: -49.6, lat: -12.1 })
    expect(pick('AU')).toEqual({ name: 'Australia', lon: 134, lat: -24.1 })
  })

  it('includes small countries and overseas regions as markers', () => {
    const codes = new Set(data.countries.map((entry) => entry.code))
    for (const code of ['SG', 'MT', 'MC', 'VA', 'LI', 'AD', 'SM', 'GF', 'GP', 'MQ', 'RE', 'YT', 'SJ']) expect(codes).toContain(code)
    for (const code of ['BQ', 'BV', 'CC', 'CX', 'TK']) expect(codes).not.toContain(code)
  })

  it('has well-formed city rows', () => {
    expect(rows.length).toBeGreaterThan(7000)
    for (const [code, name, lon, lat] of rows) {
      expect(code).toMatch(/^[A-Z]{2}$/)
      expect(name.trim()).not.toBe('')
      expect(Math.abs(lon)).toBeLessThanOrEqual(180)
      expect(Math.abs(lat)).toBeLessThanOrEqual(90)
    }
  })
})

describe('contacts map shipping code', () => {
  // Shipping code and generated data only: not the provenance README or these tests.
  const engine = path.join(webRoot, 'app/components/contacts-map-engine.ts')
  // The one URL the map code builds: MapLibre's worker file from the package, emitted with the app's own assets.
  const WORKER_LINE = "setWorkerUrl(new URL('maplibre-gl/dist/maplibre-gl-worker.mjs', import.meta.url).href)"
  const files = [
    path.join(webRoot, 'app/components/ContactsMap.tsx'),
    engine,
    ...readdirSync(here).filter((name) => name.endsWith('.ts')).map((name) => path.join(here, name)),
    ...readdirSync(path.join(here, 'data')).filter((name) => name.endsWith('.json')).map((name) => path.join(here, 'data', name)),
  ]
  const forbidden = [
    'fetch', 'XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource', 'new Image', 'new URL',
    'http://', 'https://', 'url(', '@import', 'insertRule', '<style', 'src=', 'href=',
  ]

  it.each(files.map((file) => [path.relative(webRoot, file), file]))('%s makes no requests and loads no resources', (_name, file) => {
    const text = readFileSync(file, 'utf8').replace(WORKER_LINE, '')
    for (const word of forbidden) expect(text, `${word} in ${file}`).not.toContain(word)
  })

  it('builds only the worker URL, once, from the package', () => {
    expect(readFileSync(engine, 'utf8').split(WORKER_LINE)).toHaveLength(2)
  })

  it('gives MapLibre a style with no tile, glyph or sprite source', () => {
    const text = readFileSync(engine, 'utf8')
    expect(text).not.toMatch(/\b(?:glyphs|sprite|tiles|url)\s*:/)
    expect(text).not.toMatch(/type: '(?:raster|vector|raster-dem|image|video)'/)
  })
})
