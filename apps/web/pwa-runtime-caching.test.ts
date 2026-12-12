// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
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
      return { default: (options: unknown) => { captured = options; return (config: unknown) => config }, runtimeCaching: nextPwaDefaults }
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

// next.config.js passes our routes, then next-pwa's defaults in next-pwa's order
// (withNextPwaDefaults in pwa-runtime-caching.js), so the routes it passes are the whole list.
const ownRoutes = (require('./pwa-runtime-caching.js') as { runtimeCachingBeforeDefaults: Rule[] }).runtimeCachingBeforeDefaults
const passedDefaults = (options: ReturnType<typeof pwaOptions>): Rule[] => options.workboxOptions!.runtimeCaching!.slice(ownRoutes.length)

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
  const routes = options.workboxOptions?.runtimeCaching ?? []

  it('passes next-pwa\'s defaults after ours, in next-pwa\'s order, and changes only three page caches', () => {
    const passed = options.workboxOptions!.runtimeCaching!
    expect(passed.slice(0, ownRoutes.length).every((route, index) => route === ownRoutes[index])).toBe(true)
    const ourCaches = new Set(ownRoutes.map((route) => route.options?.cacheName).filter(Boolean))
    const expected = (nextPwaDefaults as Rule[]).filter((route) => !ourCaches.has(route.options?.cacheName))
    const changed = ['pages-rsc-prefetch', 'pages-rsc', 'pages']
    expect(expected.map((route) => route.options?.cacheName).filter((name) => changed.includes(name!))).toEqual(changed)
    const defaults = passed.slice(ownRoutes.length)
    expect(defaults).toHaveLength(expected.length)
    defaults.forEach((route, index) => {
      const original = expected[index]!
      if (!changed.includes(original.options?.cacheName ?? '')) return expect(route).toBe(original)
      type WithPlugins = Rule & { options: { plugins?: unknown[] } }
      const { plugins, ...rest } = (route as WithPlugins).options
      expect(route).toMatchObject({ urlPattern: original.urlPattern, handler: original.handler })
      expect({ ...rest }).toEqual(Object.fromEntries(Object.entries((original as WithPlugins).options).filter(([key]) => key !== 'plugins')))
      expect(plugins).toEqual([...((original as WithPlugins).options.plugins ?? []), { cacheWillUpdate: expect.any(Function) }])
    })
  })

  it('leaves out a default whose cache one of ours uses, and keeps a default\'s own plugins', () => {
    const { withNextPwaDefaults } = require('./pwa-runtime-caching.js') as { withNextPwaDefaults: (defaults: Rule[]) => Rule[] }
    const own = { cacheWillUpdate: async () => null }
    const joined = withNextPwaDefaults([
      { urlPattern: '/a', handler: 'CacheFirst', options: { cacheName: 'app-shell' } },
      { urlPattern: '/b', handler: 'NetworkFirst', options: { cacheName: 'pages', plugins: [own] } } as unknown as Rule,
      { urlPattern: '/c', handler: 'NetworkFirst', options: { cacheName: 'other' } },
    ])
    const tail = joined.slice(ownRoutes.length) as Array<Rule & { options: { plugins?: unknown[] } }>
    expect(tail.map((route) => route.urlPattern)).toEqual(['/b', '/c'])
    expect(tail[0]!.options.plugins).toEqual([own, { cacheWillUpdate: expect.any(Function) }])
    expect(tail[1]!.options.plugins).toBeUndefined()
  })

  it('puts cross-origin GETs first, as NetworkOnly without a cache, ahead of the defaults', () => {
    expect(options.extendDefaultRuntimeCaching).toBe(false)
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
  const routes = ours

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
  const routes = options.workboxOptions?.runtimeCaching ?? []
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
    expect(firstMatch(routes, href)).toBe(firstMatch(passedDefaults(options), href))
  })
})

describe('same-origin outbound CalDAV requests bypass runtime caches', () => {
  const options = pwaOptions()
  const routes = options.workboxOptions?.runtimeCaching ?? []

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
    expect(firstMatch(routes, href)).toBe(firstMatch(passedDefaults(options), href))
  })
})

describe('same-origin sync server requests bypass runtime caches', () => {
  const options = pwaOptions()
  const routes = options.workboxOptions?.runtimeCaching ?? []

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
    expect(firstMatch(routes, href)).toBe(firstMatch(passedDefaults(options), href))
  })
})

describe('contacts map data and library are cached on first use, not on install (#50)', () => {
  const options = pwaOptions()
  const routes = options.workboxOptions?.runtimeCaching ?? []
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

describe('pages of the signed-in app open offline from "app-shell"', () => {
  type ShellPlugin = {
    cacheKeyWillBeUsed: (input: { request: Request; mode: string }) => Promise<string>
    cacheWillUpdate: (input: { request: Request; response: Response }) => Promise<Response | null>
    cachedResponseWillBeUsed: (input: { request: Request; cachedResponse?: Response }) => Promise<Response | undefined>
  }
  type ShellRule = Rule & { options: { cacheName: string; networkTimeoutSeconds?: number; expiration?: Record<string, number>; plugins: ShellPlugin[] } }
  const options = pwaOptions()
  const ours = options.workboxOptions?.runtimeCaching ?? []
  const routes = ours
  const shell = ours.find((rule) => rule.options?.cacheName === 'app-shell') as ShellRule

  // workbox-build writes every route into sw.js as source text (plugin functions on one
  // line). Run its own converter on our routes and evaluate that text with stand-in Workbox
  // classes, so a route that would not parse, or leans on anything outside itself, fails here.
  type Written = { matcher: unknown; handler: { name: string; options: { cacheName?: string; networkTimeoutSeconds?: number; plugins?: unknown[] } }; method: string }
  const workbox = createRequire(require.resolve('@ducanh2912/next-pwa'))
  const { runtimeCachingConverter } = workbox('workbox-build/build/lib/runtime-caching-converter') as { runtimeCachingConverter: (registry: unknown, rules: Rule[]) => string[] }
  const { ModuleRegistry } = workbox('workbox-build/build/lib/module-registry') as { ModuleRegistry: new () => unknown }
  const code = runtimeCachingConverter(new ModuleRegistry(), ours).join('')
  const written: Written[] = []
  // The worker's own global: `self.serviceWorker.state` turns "redundant" once a newer build's
  // worker has taken over.
  const workerSelf: { serviceWorker?: { state: string } } = { serviceWorker: { state: 'activated' } }
  const scope: Record<string, unknown> = { URL, Response, self: workerSelf }
  for (const name of new Set(code.match(/\bworkbox_[a-z_]+_[A-Za-z]+\b/g))) {
    scope[name] = name.endsWith('_registerRoute')
      ? (matcher: unknown, handler: Written['handler'], method: string) => { written.push({ matcher, handler, method }) }
      : function (this: { name: string; options: unknown }, options: unknown) { this.name = name; this.options = options }
  }
  runInNewContext(code, scope)
  const writtenShell = written.find((route) => route.handler.options?.cacheName === 'app-shell')!
  const matcher = writtenShell.matcher as (ctx: { url: URL; sameOrigin: boolean; request: { mode: string; headers: Headers } }) => boolean
  const plugin = writtenShell.handler.options.plugins!.find((p) => typeof (p as ShellPlugin).cacheWillUpdate === 'function') as ShellPlugin
  const cacheKey = plugin.cacheKeyWillBeUsed
  const willUpdate = plugin.cacheWillUpdate
  const navigation = (href: string) => ({ url: href, mode: 'navigate', headers: new Headers() }) as unknown as Request
  // A same-origin page as a worker's fetch returns it (Node's own Response has type "default").
  const html = (init: { status?: number; type?: string; redirected?: boolean; contentType?: string | null } = {}) => {
    const contentType = init.contentType === undefined ? 'text/html; charset=utf-8' : init.contentType
    return {
      status: init.status ?? 200,
      type: init.type ?? 'basic',
      redirected: init.redirected ?? false,
      headers: new Headers(contentType === null ? {} : { 'Content-Type': contentType }),
    } as unknown as Response
  }

  /** The first route Workbox would pick for a request of this mode. */
  function routeFor(href: string, mode: 'navigate' | 'cors', headers: Record<string, string> = {}) {
    const url = new URL(href)
    const sameOrigin = url.origin === 'https://app.silentsuite.io'
    const request = { mode, headers: new Headers(headers) } as unknown as Request
    return routes.find((rule) => {
      if (rule.method && rule.method !== 'GET') return false
      if (typeof rule.urlPattern === 'string') return url.href === new URL(rule.urlPattern || '/', 'https://app.silentsuite.io').href
      if (rule.urlPattern instanceof RegExp) {
        const match = rule.urlPattern.exec(url.href)
        return Boolean(match) && (sameOrigin || match!.index === 0)
      }
      return rule.urlPattern({ url, sameOrigin, request })
    })
  }

  // The route right after "app-shell": every other page load of this site.
  const others = routeFor('https://app.silentsuite.io/login', 'navigate')!

  it('is network first with a 3-second timeout, one entry per page and no age limit', () => {
    expect(shell).toMatchObject({ handler: 'NetworkFirst', method: 'GET' })
    expect(shell.options.networkTimeoutSeconds).toBe(3)
    expect(shell.options.expiration).toEqual({ maxEntries: 24 })
    expect(shell.options.plugins).toHaveLength(1)
  })

  it('is written into sw.js as code that runs, with every other route', () => {
    expect(written).toHaveLength(ours.length)
    expect(writtenShell.method).toBe('GET')
    expect(writtenShell.handler).toMatchObject({ name: 'workbox_strategies_NetworkFirst', options: { cacheName: 'app-shell', networkTimeoutSeconds: 3 } })
    expect(writtenShell.handler.options.plugins).toEqual([
      expect.objectContaining({ name: 'workbox_expiration_ExpirationPlugin', options: { maxEntries: 24 } }),
      expect.objectContaining({ cacheKeyWillBeUsed: expect.any(Function), cacheWillUpdate: expect.any(Function), cachedResponseWillBeUsed: expect.any(Function) }),
    ])
  })

  it('answers / from the cache with a redirect to /calendar, stored or not, and other pages as stored', async () => {
    const fromCache = plugin.cachedResponseWillBeUsed
    const stored = new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
    for (const cachedResponse of [stored, undefined]) {
      const answer = (await fromCache({ request: new Request('https://app.silentsuite.io/'), cachedResponse }))!
      expect([answer.status, answer.headers.get('Location')]).toEqual([302, 'https://app.silentsuite.io/calendar'])
    }
    expect(await fromCache({ request: new Request('https://app.silentsuite.io/calendar'), cachedResponse: stored })).toBe(stored)
    expect(await fromCache({ request: new Request('https://app.silentsuite.io/calendar'), cachedResponse: undefined })).toBeUndefined()
    expect(await fromCache({ request: new Request('https://app.silentsuite.io/settings/'), cachedResponse: stored })).toBe(stored)
  })

  it('redirects / where both start pages redirect', async () => {
    const answer = (await plugin.cachedResponseWillBeUsed({ request: new Request('https://app.silentsuite.io/'), cachedResponse: undefined }))!
    const target = new URL(answer.headers.get('Location')!).pathname
    for (const file of ['app/page.tsx', 'app/(app)/page.tsx']) {
      const redirects = [...readFileSync(path.join(__dirname, file), 'utf8').matchAll(/\bredirect\(\s*'([^']*)'\s*\)/g)].map((m) => m[1])
      expect([file, redirects]).toEqual([file, [target]])
    }
  })

  it.each([
    ['pages', 'https://app.silentsuite.io/site.webmanifest', ['https://app.silentsuite.io/site.webmanifest?v=synthetic', 'https://app.silentsuite.io/data?_rsc=synthetic']],
    ['pages-rsc', 'https://app.silentsuite.io/notes?_rsc=synthetic', ['https://app.silentsuite.io/notes?note=synthetic&_rsc=synthetic', 'https://app.silentsuite.io/login?returnTo=%2Fcalendar&_rsc=synthetic']],
    ['pages-rsc-prefetch', 'https://app.silentsuite.io/signup?_rsc=synthetic', ['https://app.silentsuite.io/verify-email?token=synthetic&_rsc=synthetic']],
  ])('"%s" stores %s, and nothing whose address has query values', async (cacheName, stored, refused) => {
    const route = written.find((entry) => entry.handler.options?.cacheName === cacheName)!
    const willUpdate = (route.handler.options.plugins as Array<Partial<ShellPlugin>>).find((p) => typeof p.cacheWillUpdate === 'function')!.cacheWillUpdate!
    const ok = new Response('', { status: 200, headers: { 'Content-Type': 'text/x-component' } })
    const request = (href: string) => ({ url: href }) as Request
    expect(await willUpdate({ request: request(stored), response: ok })).toBe(ok)
    expect(await willUpdate({ request: request(stored), response: new Response('', { status: 404 }) })).toBeNull()
    const redirected = { status: 200, redirected: true, headers: new Headers({ 'Content-Type': 'text/x-component' }) } as unknown as Response
    expect(await willUpdate({ request: request(stored), response: redirected })).toBeNull()
    for (const href of refused) expect([href, await willUpdate({ request: request(href), response: ok })]).toEqual([href, null])
  })

  it('"pages" stores no HTML, which only a script would ask it for', async () => {
    const route = written.find((entry) => entry.handler.options?.cacheName === 'pages')!
    const willUpdate = (route.handler.options.plugins as Array<Partial<ShellPlugin>>).find((p) => typeof p.cacheWillUpdate === 'function')!.cacheWillUpdate!
    const request = { url: 'https://app.silentsuite.io/login' } as Request
    expect(await willUpdate({ request, response: new Response('', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }) })).toBeNull()
    const json = new Response('', { status: 200, headers: { 'Content-Type': 'application/json' } })
    expect(await willUpdate({ request, response: json })).toBe(json)
    const untyped = new Response(null, { status: 200 })
    untyped.headers.delete('Content-Type')
    expect(await willUpdate({ request, response: untyped })).toBe(untyped)
  })

  it('turns off next-pwa\'s start-page route, which would come first and has no timeout', () => {
    const all = options as Record<string, unknown>
    expect(all.cacheStartUrl).toBe(false)
    expect(all.dynamicStartUrl).toBe(false)
  })

  it.each([
    '/',
    '/calendar',
    '/contacts',
    '/tasks',
    '/notes',
    '/notes?note=synthetic-note',
    '/settings',
    '/settings/security',
  ])('takes the navigation to %s', (pathname) => {
    expect(routeFor(`https://app.silentsuite.io${pathname}`, 'navigate')).toBe(shell)
    expect(matcher({ url: new URL(`https://app.silentsuite.io${pathname}`), sameOrigin: true, request: { mode: 'navigate', headers: new Headers() } })).toBe(true)
  })

  it.each([
    '/login',
    '/login?reason=unlock',
    '/signup/success',
    '/verify-email',
    '/confirm-login-email',
    '/admin',
    '/offline',
    '/invite',
    '/notesx',
    '/api/v1/collection/',
  ])('leaves the navigation to %s to the other routes', (pathname) => {
    expect(routeFor(`https://app.silentsuite.io${pathname}`, 'navigate')).not.toBe(shell)
  })

  it('takes no script request for a page, and no other origin', () => {
    expect(routeFor('https://app.silentsuite.io/notes', 'cors')).toBe(firstMatch(passedDefaults(options), 'https://app.silentsuite.io/notes'))
    expect(routeFor('https://app.silentsuite.io/notes', 'cors', { RSC: '1' })?.options?.cacheName).toBe('pages-rsc')
    expect(routeFor('https://evil.example/notes', 'navigate')?.handler).toBe('NetworkOnly')
    expect(matcher({ url: new URL('https://evil.example/notes'), sameOrigin: false, request: { mode: 'navigate', headers: new Headers() } })).toBe(false)
  })

  it('covers every page of the signed-in app except /admin, and no sign-in page', () => {
    const pages = (dir: string): string[] => readdirSync(path.join(__dirname, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'page.tsx')
      .map((file) => '/' + path.dirname(file).split(path.sep).filter((part) => part !== '.' && !/^\(.*\)$/.test(part)).join('/'))
    const app = pages('app/(app)')
    expect(app).toEqual(expect.arrayContaining(['/', '/notes', '/admin']))
    for (const pathname of app) {
      const expected = pathname !== '/admin'
      expect([pathname, routeFor(`https://app.silentsuite.io${pathname}`, 'navigate') === shell]).toEqual([pathname, expected])
    }
    const signIn = [...pages('app/(auth)'), ...pages('app/offline').map((p) => `/offline${p === '/' ? '' : p}`)]
    expect(signIn).toContain('/login')
    for (const pathname of signIn) expect([pathname, routeFor(`https://app.silentsuite.io${pathname}`, 'navigate') === others]).toEqual([pathname, true])
    expect(routeFor('https://app.silentsuite.io/admin', 'navigate')).toBe(others)
  })

  it('sends every other page load of the site to the network only, with options so next-pwa adds its offline page', () => {
    expect(others).toMatchObject({ handler: 'NetworkOnly', method: 'GET', options: {} })
    expect(others.options).not.toHaveProperty('cacheName')
    expect(ours.indexOf(others)).toBe(ours.indexOf(shell) + 1)
    expect(written[ours.indexOf(others)]).toMatchObject({ method: 'GET', handler: { name: 'workbox_strategies_NetworkOnly' } })
  })

  it.each([
    '/login',
    '/login?returnTo=%2Fnotes',
    '/signup?email_verification_token=synthetic',
    '/verify-email?token=synthetic',
    '/confirm-login-email',
    '/admin',
    '/oauth/google-callback.html?code=synthetic',
    '/notesx',
  ])('sends the page load of %s to the network only', (pathname) => {
    expect(routeFor(`https://app.silentsuite.io${pathname}`, 'navigate')).toBe(others)
  })

  it('leaves requests that are not page loads, and other origins, to the other routes', () => {
    expect(routeFor('https://app.silentsuite.io/login', 'cors')).toBe(firstMatch(passedDefaults(options), 'https://app.silentsuite.io/login'))
    expect(routeFor('https://app.silentsuite.io/login', 'cors', { RSC: '1' })?.options?.cacheName).toBe('pages-rsc')
    expect(routeFor('https://evil.example/login', 'navigate')).toBe(ours[0])
  })

  it('keys each page by its path, without the query string', async () => {
    for (const mode of ['read', 'write']) {
      expect(await cacheKey({ request: navigation('https://app.silentsuite.io/notes?note=synthetic-note&q=word'), mode })).toBe('https://app.silentsuite.io/notes')
      expect(await cacheKey({ request: navigation('https://app.silentsuite.io/settings/security'), mode })).toBe('https://app.silentsuite.io/settings/security')
    }
  })

  it('stores a plain 200 HTML page asked for without a query string', async () => {
    const response = html()
    expect(await willUpdate({ request: navigation('https://app.silentsuite.io/notes'), response })).toBe(response)
  })

  it.each([
    ['a query string', 'https://app.silentsuite.io/settings/subscription?payment_intent=synthetic', html()],
    ['a 404', 'https://app.silentsuite.io/settings/unknown', html({ status: 404 })],
    ['a 500', 'https://app.silentsuite.io/notes', html({ status: 500 })],
    ['a JSON body', 'https://app.silentsuite.io/notes', html({ contentType: 'application/json' })],
    ['no content type', 'https://app.silentsuite.io/notes', html({ contentType: null })],
    ['a redirect the browser has not followed', 'https://app.silentsuite.io/notes', html({ status: 0, type: 'opaqueredirect' })],
    ['a followed redirect', 'https://app.silentsuite.io/notes', html({ redirected: true })],
    ['a response from another origin', 'https://app.silentsuite.io/notes', html({ type: 'cors' })],
  ])('stores nothing for %s', async (_label, href, response) => {
    expect(await willUpdate({ request: navigation(href), response })).toBeNull()
  })

  it('stores nothing once a newer build\'s worker has replaced this one', async () => {
    const request = navigation('https://app.silentsuite.io/notes')
    const response = html()
    try {
      workerSelf.serviceWorker = { state: 'redundant' }
      expect(await willUpdate({ request, response })).toBeNull()
      workerSelf.serviceWorker = { state: 'activating' }
      expect(await willUpdate({ request, response })).toBe(response)
      // A browser without `self.serviceWorker` stores as before.
      delete workerSelf.serviceWorker
      expect(await willUpdate({ request, response })).toBe(response)
    } finally {
      workerSelf.serviceWorker = { state: 'activated' }
    }
  })

  it('renders those pages from no request data but the language cookie on the server', () => {
    // The pages draw account data only in the browser. A server read of a cookie or
    // header could put request data into a stored page, so the only one allowed is the
    // language preference that i18n/request.ts reads.
    const files = ['app', 'i18n', 'src'].flatMap((dir) => readdirSync(path.join(__dirname, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.(?:ts|tsx|js|mjs)$/.test(file) && !/(?:^|[\\/])__tests__[\\/]|\.test\.[jt]sx?$/.test(file))
      .map((file) => path.join(dir, file)))
    const readers = files.filter((file) => /from\s+['"]next\/headers['"]/.test(readFileSync(path.join(__dirname, file), 'utf8')))
    expect(readers.map((file) => file.split(path.sep).join('/'))).toEqual(['i18n/request.ts'])
    const request = readFileSync(path.join(__dirname, 'i18n/request.ts'), 'utf8')
    expect(request.match(/\b(?:cookies|headers|draftMode)\(\)[^\n]*/g)).toEqual(['cookies()).get(LOCALE_COOKIE)?.value)'])
    // The middleware reads a cookie only on /admin, which this route leaves alone.
    expect(readFileSync(path.join(__dirname, 'middleware.ts'), 'utf8')).toContain("matcher: ['/admin', '/admin/:path*']")
  })
})
