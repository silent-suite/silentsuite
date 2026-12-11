// @vitest-environment node
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(path.join(__dirname, 'next.config.js'))
// Loaded by Node itself: the pinned next-pwa's own default runtime caching rules.
const nextPwaDefaults = (require('@ducanh2912/next-pwa') as { runtimeCaching: unknown[] }).runtimeCaching
type Rule = { urlPattern: RegExp | ((ctx: { url: URL; sameOrigin: boolean; request: Request }) => boolean) | string; handler: string; method?: string; options?: { cacheName?: string } }

/** The options next.config.js hands to next-pwa, captured without building. */
function pwaOptions(): { extendDefaultRuntimeCaching?: boolean; workboxOptions?: { importScripts?: string[]; runtimeCaching?: Rule[]; skipWaiting?: boolean; clientsClaim?: boolean; exclude?: RegExp[] } } {
  const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown }
  const original = loader._load
  let captured: unknown
  loader._load = function (request: string, ...rest: unknown[]) {
    if (request === '@ducanh2912/next-pwa') {
      return { default: (options: unknown) => { captured = options; return (config: unknown) => config } }
    }
    return original.call(this, request, ...rest)
  }
  try {
    delete require.cache[require.resolve('./next.config.js')]
    require('./next.config.js')
  } finally {
    loader._load = original
  }
  return captured as ReturnType<typeof pwaOptions>
}

/** Workbox picks the first registered route that matches; next-pwa registers ours before its defaults. */
function firstMatch(rules: Rule[], href: string): Rule | undefined {
  const url = new URL(href)
  const sameOrigin = url.origin === 'https://app.silentsuite.io'
  const request = new Request(href, { headers: { Authorization: 'Bearer x' } })
  return rules.find((rule) => {
    if (rule.method && rule.method !== 'GET') return false
    if (typeof rule.urlPattern === 'string') return url.href === new URL(rule.urlPattern || '/', 'https://app.silentsuite.io').href
    if (rule.urlPattern instanceof RegExp) {
      const match = rule.urlPattern.exec(url.href)
      // Workbox ignores a cross-origin RegExp match that does not start at index 0.
      return Boolean(match) && (sameOrigin || match!.index === 0)
    }
    return rule.urlPattern({ url, sameOrigin, request })
  })
}

describe('service worker never caches Google import traffic (#48)', () => {
  const options = pwaOptions()
  const routes = [...(options.workboxOptions?.runtimeCaching ?? []), ...(nextPwaDefaults as Rule[])]

  it('puts cross-origin GETs first, as NetworkOnly without a cache, ahead of the defaults', () => {
    expect(options.extendDefaultRuntimeCaching).toBe(true)
    expect(options.workboxOptions?.importScripts).toEqual(['/sw-cache-cleanup.js', '/notification-worker.js'])
    const ours = options.workboxOptions!.runtimeCaching!
    expect(ours[0]).toMatchObject({ handler: 'NetworkOnly', method: 'GET' })
    expect(ours[0]!.options).toBeUndefined()
    // skipWaiting / clientsClaim are left at next-pwa's defaults (true): a new worker takes over open pages.
    expect(options.workboxOptions!.skipWaiting).toBeUndefined()
    expect(options.workboxOptions!.clientsClaim).toBeUndefined()
  })

  it.each([
    'https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=250',
    'https://www.googleapis.com/calendar/v3/calendars/me%40example.com/events?pageToken=p2',
    'https://people.googleapis.com/v1/people/me/connections?pageSize=1000',
  ])('%s is NetworkOnly', (href) => {
    expect(firstMatch(nextPwaDefaults as Rule[], href)?.options?.cacheName).toBe('cross-origin')
    expect(firstMatch(routes, href)).toMatchObject({ handler: 'NetworkOnly' })
    expect(firstMatch(routes, href)?.options).toBeUndefined()
  })

  it.each([
    'https://server.silentsuite.io/api/v1/collection/',
    'https://fonts.googleapis.com/css2?family=Inter',
    'https://evil.example/?u=https://www.googleapis.com/',
  ])('uses NetworkOnly for any cross-origin GET: %s', (href) => {
    expect(firstMatch(routes, href)?.handler).toBe('NetworkOnly')
    expect(firstMatch(routes, href)?.options).toBeUndefined()
  })
})

describe('service worker never caches Microsoft import traffic (#48)', () => {
  const options = pwaOptions()
  const ours = options.workboxOptions?.runtimeCaching ?? []
  const routes = [...ours, ...(nextPwaDefaults as Rule[])]

  it('registers a NetworkOnly Graph route without a cache, ahead of the defaults', () => {
    const graph = ours.find((rule) => rule.urlPattern instanceof RegExp && rule.urlPattern.test('https://graph.microsoft.com/v1.0/me'))
    expect(graph).toMatchObject({ handler: 'NetworkOnly', method: 'GET' })
    expect(graph!.options).toBeUndefined()
  })

  it.each([
    'https://graph.microsoft.com/v1.0/me/calendars',
    'https://graph.microsoft.com/v1.0/me/calendars/AAMk%3D/events?$select=subject&$top=100',
    'https://graph.microsoft.com/v1.0/me/contactFolders?$skiptoken=abc',
  ])('%s is NetworkOnly', (href) => {
    expect(firstMatch(nextPwaDefaults as Rule[], href)?.options?.cacheName).toBe('cross-origin')
    expect(firstMatch(routes, href)).toMatchObject({ handler: 'NetworkOnly' })
    expect(firstMatch(routes, href)?.options).toBeUndefined()
  })

  it('also uses NetworkOnly for look-alike hosts', () => {
    for (const href of ['https://graph.microsoft.com.evil.example/v1.0/me', 'https://evil.example/?u=https://graph.microsoft.com/']) {
      expect(firstMatch(routes, href)?.handler).toBe('NetworkOnly')
    }
  })

  it('has no route for non-GET requests, so the token POST to login.microsoftonline.com is never handled', () => {
    for (const rule of routes) expect(rule.method ?? 'GET').toBe('GET')
  })
})

describe('cross-origin requests precede all runtime cache defaults', () => {
  const options = pwaOptions()
  const routes = [...(options.workboxOptions?.runtimeCaching ?? []), ...(nextPwaDefaults as Rule[])]
  it.each([
    'https://api.silentsuite.io/auth/session',
    'https://api.silentsuite.io/subscription',
    'https://api.silentsuite.io/subscription/payment-flows/current',
    'https://api.silentsuite.io/api/v1/collection/',
    'https://selfhost.example.invalid:8443/api/v1/collection/',
    'http://localhost:8000/api/v1/collection/',
    'https://app.silentsuite.io.evil.example/api/session',
    'https://cdn.example.invalid/image.png',
  ])('%s is NetworkOnly without a cache or fallback plugin', (href) => {
    const route = firstMatch(routes, href)
    expect(route).toMatchObject({ handler: 'NetworkOnly', method: 'GET' })
    expect(route?.options).toBeUndefined()
  })
  it.each([
    'https://app.silentsuite.io/_next/static/chunks/app.js',
    'https://app.silentsuite.io/icon-192.svg',
    'https://app.silentsuite.io/calendar',
  ])('keeps the same-origin route for %s', (href) => {
    expect(firstMatch(routes, href)).toBe(firstMatch(nextPwaDefaults as Rule[], href))
  })
})

describe('same-origin outbound CalDAV requests bypass runtime caches', () => {
  const options = pwaOptions()
  const routes = [...(options.workboxOptions?.runtimeCaching ?? []), ...(nextPwaDefaults as Rule[])]

  it.each([
    '/api/v1/outbound-caldav',
    '/api/v1/outbound-caldav/capability',
    '/api/v1/outbound-caldav/grants',
    '/api/v1/outbound-caldav/grants/synthetic-grant/state',
    '/api/v1/outbound%2Dcaldav/grants',
    '/outbound-caldav/',
    '/outbound-caldav/calendars/synthetic-grant/full/event.ics',
    '/outbound-caldav/calendars/synthetic-grant/bookings/event.ics',
    '/outbound-caldav/addressbooks/synthetic-grant/contacts-1/person.vcf',
    '/outbound-caldav/notes/synthetic-grant/notes-2/meeting-4f2ac9.md',
    '/.well-known/caldav',
    '/.well-known/carddav',
    '/.well-known/%63arddav',
  ])('uses NetworkOnly for %s', (pathname) => {
    const href = `https://app.silentsuite.io${pathname}`
    expect(firstMatch(nextPwaDefaults as Rule[], href)?.handler).toBe('NetworkFirst')
    const route = firstMatch(routes, href)
    expect(route).toMatchObject({ handler: 'NetworkOnly', method: 'GET' })
    expect(route?.options).toBeUndefined()
  })

  it.each([
    '/outbound-caldav-help',
    '/.well-known/caldav-other',
    '/.well-known/carddav-other',
  ])('keeps the existing route for %s', (pathname) => {
    const href = `https://app.silentsuite.io${pathname}`
    expect(firstMatch(routes, href)).toBe(firstMatch(nextPwaDefaults as Rule[], href))
  })
})

describe('same-origin sync server requests bypass runtime caches', () => {
  const options = pwaOptions()
  const routes = [...(options.workboxOptions?.runtimeCaching ?? []), ...(nextPwaDefaults as Rule[])]

  it.each([
    '/api/v1/collection/',
    '/api/v1/collection/synthetic-col/item/?limit=50',
    '/api/v1/authentication/is_etebase/',
    '/api/v1/outbound-caldav-other',
    '/api/local',
    '/sync/api/v1/collection/',
  ])('uses NetworkOnly for %s', (pathname) => {
    const href = `https://app.silentsuite.io${pathname}`
    expect(firstMatch(nextPwaDefaults as Rule[], href)?.handler).toBe('NetworkFirst')
    const route = firstMatch(routes, href)
    expect(route).toMatchObject({ handler: 'NetworkOnly', method: 'GET' })
    expect(route?.options).toBeUndefined()
  })

  it.each([
    '/apis',
    '/notes/api-notes',
  ])('keeps the existing route for %s', (pathname) => {
    const href = `https://app.silentsuite.io${pathname}`
    expect(firstMatch(routes, href)).toBe(firstMatch(nextPwaDefaults as Rule[], href))
  })
})

describe('contacts map data and library are cached on first use, not on install (#50)', () => {
  const options = pwaOptions()
  const routes = [...(options.workboxOptions?.runtimeCaching ?? []), ...(nextPwaDefaults as Rule[])]
  const excluded = (name: string) => options.workboxOptions!.exclude!.some((pattern) => pattern.test(name))

  const MAP_CHUNKS = ['countries', 'cities', 'outlines', 'engine', 'library', 'worker']

  it('keeps next-pwa’s default precache exclusions and adds only the contacts map chunks', () => {
    expect(options.workboxOptions!.exclude!.map(String)).toEqual([
      String(/\/_next\/static\/.*(?<!\.p)\.woff2/), String(/\.map$/), String(/^manifest.*\.js$/),
      String(/contacts-map-(?:countries|cities|outlines|engine|library|worker)\./),
    ])
    for (const name of MAP_CHUNKS) expect(excluded(`static/chunks/contacts-map-${name}.0123abcd.js`)).toBe(true)
    expect(excluded('static/css/contacts-map-library.0123abcd.css')).toBe(true)
    expect(excluded('static/css/b929557758205abd.css')).toBe(false)
    expect(excluded('static/chunks/1100.5ae8184a951e100d.js')).toBe(false)
    expect(excluded('static/chunks/app/(app)/contacts/page-855e007039250542.js')).toBe(false)
  })

  it.each(MAP_CHUNKS.map((name) => `https://app.silentsuite.io/_next/static/chunks/contacts-map-${name}.5ae8184a951e100d.js`))('%s is cached on first use in its own cache', (href) => {
    expect(firstMatch(routes, href)).toMatchObject({ handler: 'CacheFirst', options: { cacheName: 'contacts-map-data' } })
  })

  it('caches the map stylesheet on first use, with room for two builds of every map file', () => {
    expect(firstMatch(routes, 'https://app.silentsuite.io/_next/static/css/contacts-map-library.5ae8184a951e100d.css'))
      .toMatchObject({ handler: 'CacheFirst', options: { cacheName: 'contacts-map-data', expiration: { maxEntries: 14 } } })
    expect(firstMatch(routes, 'https://app.silentsuite.io/_next/static/css/b929557758205abd.css')?.options?.cacheName).not.toBe('contacts-map-data')
  })

  it('leaves other chunks to the defaults', () => {
    expect(firstMatch(routes, 'https://app.silentsuite.io/_next/static/chunks/1100.5ae8184a951e100d.js')?.options?.cacheName).toBe('next-static-js-assets')
    expect(firstMatch(routes, 'https://evil.example/_next/static/chunks/contacts-map-cities.5ae8184a951e100d.js')?.handler).toBe('NetworkOnly')
  })
})
