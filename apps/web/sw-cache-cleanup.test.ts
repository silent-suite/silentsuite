// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { IDBFactory } from 'fake-indexeddb'
import { afterEach, describe, expect, it, vi } from 'vitest'

const source = readFileSync(path.join(__dirname, 'public/sw-cache-cleanup.js'), 'utf8')
const ORIGIN = 'https://app.example.invalid'
const HTML = 'text/html; charset=utf-8'

type Stored = { build: string; contentType: string }
type Page = { status?: number; type?: string; redirected?: boolean; contentType?: string; build?: string }
type Fetch = (url: string, init: RequestInit) => Promise<unknown>

/** Cache Storage as the worker sees it: cache name to URL to entry. An entry is a URL (an HTML page) or [URL, content type]. */
function fakeCaches(initial: Record<string, Array<string | [string, string]>>, fail: { delete?: string; keys?: string; entry?: string; match?: string } = {}) {
  const store = new Map(Object.entries(initial).map(([name, entries]) => [name, new Map<string, Stored>(entries.map((entry) => {
    const [url, contentType] = typeof entry === 'string' ? [entry, HTML] : entry
    return [url, { build: 'old', contentType }]
  }))]))
  const open = async (name: string) => {
    if (!store.has(name)) store.set(name, new Map())
    const cache = store.get(name)!
    return {
      keys: async () => {
        if (fail.keys === name) throw new Error('synthetic storage failure')
        return [...cache.keys()].map((url) => new Request(url))
      },
      match: async (request: Request | string) => {
        if (fail.match === (typeof request === 'string' ? request : request.url)) throw new Error('synthetic storage failure')
        const entry = cache.get(typeof request === 'string' ? request : request.url)
        return entry && { headers: new Headers({ 'Content-Type': entry.contentType }) }
      },
      delete: async (request: Request) => {
        if (fail.entry === request.url) throw new Error('synthetic storage failure')
        return cache.delete(request.url)
      },
      put: async (url: string, response: { build: string; headers: Headers }) => {
        cache.set(url, { build: response.build, contentType: response.headers.get('Content-Type') ?? '' })
      },
    }
  }
  const caches = {
    has: async (name: string) => store.has(name),
    open: vi.fn(open),
    delete: vi.fn(async (name: string) => {
      if (fail.delete === name) throw new Error('synthetic storage failure')
      return store.delete(name)
    }),
  }
  const contents = () => Object.fromEntries([...store].map(([name, cache]) => [name, Object.fromEntries([...cache].map(([url, { build }]) => [url, { build }]))]))
  return { caches, contents }
}

type FetchEvent = { request: Request; waitUntil: (p: Promise<unknown>) => void; respondWith: (r: unknown) => void }

/** Runs the worker script against a fake scope and returns its activate and fetch listeners. */
function load(caches: unknown, { fetch = () => new Promise(() => {}), indexedDB = new IDBFactory(), serviceWorker }: { fetch?: Fetch; indexedDB?: unknown; serviceWorker?: { state: string } } = {}) {
  const listeners: Record<string, (event: never) => void> = {}
  const self = { location: new URL(`${ORIGIN}/sw.js`), serviceWorker, addEventListener: (type: string, fn: (event: never) => void) => { listeners[type] = fn } }
  runInNewContext(source, { self, caches, fetch, indexedDB, URL, AbortController, setTimeout, clearTimeout })
  return {
    /** Fires activate and waits only for what activation waits for. */
    async activate() {
      let pending: Promise<unknown> = Promise.resolve()
      ;(listeners.activate as (event: { waitUntil: (p: Promise<unknown>) => void }) => void)({ waitUntil: (p) => { pending = p } })
      await pending
    },
    /** Fires fetch; returns what the listener asked the event to wait for, if anything. */
    fetch(request: Request) {
      let pending: Promise<unknown> | undefined
      const respondWith = vi.fn()
      ;(listeners.fetch as (event: FetchEvent) => void)({ request, respondWith, waitUntil: (p) => { pending = p } })
      expect(respondWith).not.toHaveBeenCalled()
      return pending
    },
    /** Fires message; returns what the listener asked the event to wait for, if anything. */
    message(data: unknown) {
      let pending: Promise<unknown> | undefined
      ;(listeners.message as (event: { data: unknown; waitUntil: (p: Promise<unknown>) => void }) => void)({ data, waitUntil: (p) => { pending = p } })
      return pending
    },
  }
}

async function activate(caches: unknown, fetch?: Fetch) {
  await load(caches, { fetch }).activate()
}

/** A page as the worker's fetch returns it. */
function page({ status = 200, type = 'basic', redirected = false, contentType = HTML, build = 'new' }: Page = {}) {
  return { status, type, redirected, build, headers: new Headers({ 'Content-Type': contentType }) }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('service worker activation cleanup', () => {
  it('deletes the legacy cross-origin, same-origin API and start-page caches', async () => {
    const { caches, contents } = fakeCaches({ 'cross-origin': [], apis: [], 'start-url': [`${ORIGIN}/`], images: [], 'workbox-precache': [] })
    await activate(caches)
    expect(caches.delete.mock.calls).toEqual([['cross-origin'], ['apis'], ['start-url']])
    expect(Object.keys(contents())).toEqual(['images', 'workbox-precache'])
  })

  it('drops sync server replies under a base path from "pages"', async () => {
    const { caches, contents } = fakeCaches({ pages: [[`${ORIGIN}/sync/api/v1/collection/`, 'application/msgpack'], [`${ORIGIN}/site.webmanifest`, 'application/manifest+json']] })
    await activate(caches)
    expect(Object.keys(contents().pages!)).toEqual([`${ORIGIN}/site.webmanifest`])
  })

  it('still activates when a delete rejects', async () => {
    const { caches } = fakeCaches({ 'cross-origin': [], apis: [] }, { delete: 'cross-origin' })
    await expect(activate(caches)).resolves.toBeUndefined()
    expect(caches.delete).toHaveBeenCalledWith('apis')
  })

  it('leaves the contacts map cache, and its expiration records, as they are', async () => {
    const chunks = ['countries', 'cities', 'outlines', 'engine', 'library', 'worker']
      .map((name) => `${ORIGIN}/_next/static/chunks/contacts-map-${name}.0123abcd.js`)
    const { caches, contents } = fakeCaches({
      'contacts-map-data': chunks.map((url): [string, string] => [url, 'application/javascript']),
      pages: [`${ORIGIN}/calendar`],
    })
    const indexedDB = await expirationDatabase(chunks.map((url) => ({ cacheName: 'contacts-map-data', url })))
    await load(caches, { indexedDB }).activate()
    expect(caches.delete).not.toHaveBeenCalledWith('contacts-map-data')
    expect(Object.keys(contents()['contacts-map-data']!)).toEqual(chunks)
    expect(await recordIds(indexedDB)).toEqual(chunks.map((url) => `contacts-map-data|${url}`).sort())
  })
})

/** The Workbox expiration database, as next-pwa's expiration plugin creates it. */
async function expirationDatabase(records: Array<{ cacheName: string; url: string }>) {
  const factory = new IDBFactory()
  await new Promise<void>((resolve, reject) => {
    const open = factory.open('workbox-expiration', 1)
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('cache-entries', { keyPath: 'id' })
      store.createIndex('cacheName', 'cacheName', { unique: false })
      store.createIndex('timestamp', 'timestamp', { unique: false })
      for (const { cacheName, url } of records) store.put({ id: `${cacheName}|${url}`, cacheName, url, timestamp: 1 })
    }
    open.onsuccess = () => { open.result.close(); resolve() }
    open.onerror = () => reject(open.error)
  })
  return factory
}

async function recordIds(factory: IDBFactory) {
  return new Promise<string[]>((resolve, reject) => {
    const open = factory.open('workbox-expiration')
    open.onsuccess = () => {
      const all = open.result.transaction('cache-entries').objectStore('cache-entries').getAllKeys()
      all.onsuccess = () => { open.result.close(); resolve((all.result as string[]).sort()) }
    }
    open.onerror = () => reject(open.error)
  })
}

describe('service worker activation drops the pages next-pwa kept in "pages"', () => {
  const kept: [string, string] = [`${ORIGIN}/site.webmanifest`, 'application/manifest+json']
  const pages: Array<string | [string, string]> = [
    `${ORIGIN}/calendar`,
    `${ORIGIN}/login`,
    `${ORIGIN}/verify-email?token=synthetic`,
    [`${ORIGIN}/notes?note=synthetic`, HTML],
    [`${ORIGIN}/data.bin?v=synthetic`, 'application/octet-stream'],
    kept,
  ]

  it('drops every page and every entry with a query string, and keeps the rest', async () => {
    const { caches, contents } = fakeCaches({ pages })
    await activate(caches)
    expect(Object.keys(contents().pages!)).toEqual([kept[0]])
  })

  const others = [
    { cacheName: 'app-shell', url: `${ORIGIN}/notes` },
    { cacheName: 'static-image-assets', url: `${ORIGIN}/a.png?v=1` },
  ]
  const otherIds = [`app-shell|${ORIGIN}/notes`, `static-image-assets|${ORIGIN}/a.png?v=1`]

  it('drops the expiration records of every "pages" entry that is gone, and keeps the rest', async () => {
    const sync = `${ORIGIN}/sync/api/v1/collection/`
    const { caches } = fakeCaches({ pages: [...pages, [sync, 'application/msgpack']] })
    const indexedDB = await expirationDatabase([
      ...pages.map((entry) => ({ cacheName: 'pages', url: typeof entry === 'string' ? entry : entry[0] })),
      { cacheName: 'pages', url: sync },
      { cacheName: 'pages', url: `${ORIGIN}/gone?code=synthetic` },
      { cacheName: 'pages', url: `${ORIGIN}/gone.json` },
      ...others,
    ])
    await load(caches, { indexedDB }).activate()
    expect(await recordIds(indexedDB)).toEqual([otherIds[0], `pages|${kept[0]}`, otherIds[1]])
  })

  it('drops every "pages" record when there is no "pages" cache', async () => {
    const { caches } = fakeCaches({})
    const indexedDB = await expirationDatabase([{ cacheName: 'pages', url: `${ORIGIN}/login?reason=synthetic` }, { cacheName: 'pages', url: kept[0] }, ...others])
    await load(caches, { indexedDB }).activate()
    expect(await recordIds(indexedDB)).toEqual(otherIds)
  })

  it('creates no expiration database when there is none', async () => {
    const { caches } = fakeCaches({ pages })
    const indexedDB = new IDBFactory()
    await load(caches, { indexedDB }).activate()
    expect(await indexedDB.databases()).toEqual([])
  })

  it('still drops the entries, fetches the app pages again, and activates, when the database cannot be opened', async () => {
    const { caches, contents } = fakeCaches({ pages })
    const fetch = vi.fn(() => new Promise(() => {}))
    const indexedDB = { open: () => { throw new Error('synthetic storage failure') } }
    await expect(load(caches, { fetch, indexedDB }).activate()).resolves.toBeUndefined()
    expect(Object.keys(contents().pages!)).toEqual([kept[0]])
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/calendar`])
  })

  const unused = [
    { cacheName: 'cross-origin', url: 'https://sync.example.invalid/api/v1/collection/?stoken=synthetic' },
    { cacheName: 'apis', url: `${ORIGIN}/api/v1/collection/synthetic/item/?stoken=synthetic` },
    { cacheName: 'start-url', url: `${ORIGIN}/` },
  ]

  it('drops the expiration records of the caches it deletes', async () => {
    const { caches } = fakeCaches({ 'cross-origin': [], apis: [], 'start-url': [] })
    const indexedDB = await expirationDatabase([...unused, ...others])
    await load(caches, { indexedDB }).activate()
    expect(await recordIds(indexedDB)).toEqual(otherIds)
  })

  it('still drops those records, and keeps the "pages" ones, when reading "pages" fails', async () => {
    const { caches } = fakeCaches({ pages }, { keys: 'pages' })
    const indexedDB = await expirationDatabase([...unused, { cacheName: 'pages', url: `${ORIGIN}/login?reason=synthetic` }, ...others])
    await expect(load(caches, { indexedDB }).activate()).resolves.toBeUndefined()
    expect(await recordIds(indexedDB)).toEqual([otherIds[0], `pages|${ORIGIN}/login?reason=synthetic`, otherIds[1]])
  })

  it('leaves a database without the records store as it is', async () => {
    const { caches } = fakeCaches({ pages })
    const indexedDB = new IDBFactory()
    await new Promise<void>((resolve) => {
      const open = indexedDB.open('workbox-expiration', 1)
      open.onsuccess = () => { open.result.close(); resolve() }
    })
    await expect(load(caches, { indexedDB }).activate()).resolves.toBeUndefined()
    expect(await indexedDB.databases()).toEqual([{ name: 'workbox-expiration', version: 1 }])
  })

  it('fetches the app pages it drops again into "app-shell", once each, and no other page', async () => {
    const { caches, contents } = fakeCaches({
      pages: [
        `${ORIGIN}/`,
        `${ORIGIN}/calendar`,
        `${ORIGIN}/settings/security`,
        `${ORIGIN}/login`,
        `${ORIGIN}/notes?note=synthetic`,
        `${ORIGIN}/notesx`,
        'https://evil.example/notes',
        [`${ORIGIN}/settings/api/v1/collection/`, 'application/msgpack'],
      ],
      'app-shell': [`${ORIGIN}/calendar`],
    })
    const fetch = vi.fn(async () => page())
    await load(caches, { fetch }).activate()
    await settle()
    expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([`${ORIGIN}/`, `${ORIGIN}/calendar`, `${ORIGIN}/settings/security`])
    expect(contents()['app-shell']).toEqual({ [`${ORIGIN}/`]: { build: 'new' }, [`${ORIGIN}/calendar`]: { build: 'new' }, [`${ORIGIN}/settings/security`]: { build: 'new' } })
  })

  it('goes on past an entry it cannot delete, and keeps that entry\'s record for the next activation', async () => {
    const stuck = `${ORIGIN}/login?reason=synthetic`
    const { caches, contents } = fakeCaches({ pages: [`${ORIGIN}/calendar`, stuck, `${ORIGIN}/settings`, kept] }, { entry: stuck })
    const indexedDB = await expirationDatabase([`${ORIGIN}/calendar`, stuck, `${ORIGIN}/settings`, kept[0]].map((url) => ({ cacheName: 'pages', url })))
    const fetch = vi.fn(() => new Promise(() => {}))
    await expect(load(caches, { fetch, indexedDB }).activate()).resolves.toBeUndefined()
    expect(Object.keys(contents().pages!)).toEqual([stuck, kept[0]])
    expect(await recordIds(indexedDB)).toEqual([`pages|${stuck}`, `pages|${kept[0]}`].sort())
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/calendar`, `${ORIGIN}/settings`])
  })

  it('goes on past an entry it cannot read, and keeps it unless its address alone drops it', async () => {
    const unreadable = `${ORIGIN}/unreadable.bin`
    const { caches, contents } = fakeCaches({ pages: [`${ORIGIN}/calendar`, [unreadable, 'application/octet-stream'], `${ORIGIN}/settings`, kept] }, { match: unreadable })
    await expect(load(caches).activate()).resolves.toBeUndefined()
    expect(Object.keys(contents().pages!)).toEqual([unreadable, kept[0]])
  })
})

describe('service worker activation drops page data with query values', () => {
  const RSC = 'text/x-component'
  const pageData = {
    'pages-rsc': [[`${ORIGIN}/login?returnTo=%2Fcalendar&_rsc=synthetic`, RSC], [`${ORIGIN}/notes?note=synthetic&_rsc=synthetic`, RSC], [`${ORIGIN}/notes?_rsc=synthetic`, RSC]] as [string, string][],
    'pages-rsc-prefetch': [[`${ORIGIN}/verify-email?token=synthetic&_rsc=synthetic`, RSC], [`${ORIGIN}/signup?_rsc=synthetic`, RSC]] as [string, string][],
  }

  it('drops every entry whose address has a value other than _rsc, and keeps the rest', async () => {
    const { caches, contents } = fakeCaches(pageData)
    const fetch = vi.fn(async () => page())
    await load(caches, { fetch }).activate()
    await settle()
    expect(Object.keys(contents()['pages-rsc']!)).toEqual([`${ORIGIN}/notes?_rsc=synthetic`])
    expect(Object.keys(contents()['pages-rsc-prefetch']!)).toEqual([`${ORIGIN}/signup?_rsc=synthetic`])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('drops the expiration records of the entries it drops', async () => {
    const { caches } = fakeCaches(pageData)
    const indexedDB = await expirationDatabase([
      ...Object.entries(pageData).flatMap(([cacheName, entries]) => entries.map(([url]) => ({ cacheName, url }))),
      { cacheName: 'pages-rsc', url: `${ORIGIN}/gone?returnTo=%2Fnotes&_rsc=synthetic` },
      { cacheName: 'pages-rsc-prefetch', url: `${ORIGIN}/gone?_rsc=synthetic` },
    ])
    await load(caches, { indexedDB }).activate()
    expect(await recordIds(indexedDB)).toEqual([`pages-rsc-prefetch|${ORIGIN}/signup?_rsc=synthetic`, `pages-rsc|${ORIGIN}/notes?_rsc=synthetic`])
  })

  it('keeps those records when reading the cache fails', async () => {
    const { caches } = fakeCaches(pageData, { keys: 'pages-rsc' })
    const login = `${ORIGIN}/login?returnTo=%2Fcalendar&_rsc=synthetic`
    const indexedDB = await expirationDatabase([{ cacheName: 'pages-rsc', url: login }])
    await expect(load(caches, { indexedDB }).activate()).resolves.toBeUndefined()
    expect(await recordIds(indexedDB)).toEqual([`pages-rsc|${login}`])
  })
})

describe('a change of language fetches the kept pages again', () => {
  afterEach(() => { vi.useRealTimers() })
  const shell = [`${ORIGIN}/`, `${ORIGIN}/notes`, `${ORIGIN}/settings/account`]

  it('stores each kept page again, and keeps one that fails as it was', async () => {
    const { caches, contents } = fakeCaches({ 'app-shell': [...shell, 'https://evil.example/notes'] })
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/notes')) throw new TypeError('synthetic network error')
      return page()
    })
    await load(caches, { fetch }).message({ type: 'REFRESH_APP_SHELL' })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(shell)
    expect(fetch.mock.calls.every(([, init]) => (init as RequestInit).credentials === 'same-origin')).toBe(true)
    expect(contents()['app-shell']).toEqual({
      [`${ORIGIN}/`]: { build: 'new' },
      [`${ORIGIN}/notes`]: { build: 'old' },
      [`${ORIGIN}/settings/account`]: { build: 'new' },
      'https://evil.example/notes': { build: 'old' },
    })
  })

  it.each([
    ['another message', { type: 'SCHEDULE_ALARMS' }],
    ['no data', undefined],
  ])('does nothing for %s', async (_name, data) => {
    const { caches } = fakeCaches({ 'app-shell': shell })
    const fetch = vi.fn(async () => page())
    expect(load(caches, { fetch }).message(data)).toBeUndefined()
    await settle()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fetches nothing when no page is kept', async () => {
    const fetch = vi.fn(async () => page())
    await load(fakeCaches({}).caches, { fetch }).message({ type: 'REFRESH_APP_SHELL' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('gives up after 10 seconds without an answer', async () => {
    vi.useFakeTimers()
    const { caches, contents } = fakeCaches({ 'app-shell': [`${ORIGIN}/notes`] })
    const signals: AbortSignal[] = []
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signals.push(init.signal!)
      init.signal!.addEventListener('abort', () => reject(new DOMException('synthetic abort', 'AbortError')))
    }))
    const pending = load(caches, { fetch }).message({ type: 'REFRESH_APP_SHELL' })!
    await vi.advanceTimersByTimeAsync(9999)
    expect(signals.map((signal) => signal.aborted)).toEqual([false])
    await vi.advanceTimersByTimeAsync(1)
    expect(signals.map((signal) => signal.aborted)).toEqual([true])
    await expect(pending).resolves.toBeUndefined()
    expect(contents()['app-shell']).toEqual({ [`${ORIGIN}/notes`]: { build: 'old' } })
  })
})

describe('service worker activation renews the app pages', () => {
  const shell = [`${ORIGIN}/`, `${ORIGIN}/notes`, `${ORIGIN}/settings/security`]

  it('drops the earlier build\'s pages before activation ends, without waiting for the network', async () => {
    const { caches, contents } = fakeCaches({ 'app-shell': shell })
    const fetch = vi.fn(() => new Promise(() => {}))
    await activate(caches, fetch)
    expect(contents()['app-shell']).toBeUndefined()
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(shell)
    expect(fetch.mock.calls.every(([, init]) => (init as RequestInit).credentials === 'same-origin')).toBe(true)
  })

  it('stores each page again from this build under the same key', async () => {
    const { caches, contents } = fakeCaches({ 'app-shell': shell })
    await activate(caches, async () => page())
    await settle()
    expect(contents()['app-shell']).toEqual(Object.fromEntries(shell.map((url) => [url, { build: 'new' }])))
  })

  it.each([
    ['a network error', () => Promise.reject(new TypeError('synthetic network failure'))],
    ['a 404', async () => page({ status: 404 })],
    ['a 500', async () => page({ status: 500 })],
    ['a followed redirect', async () => page({ redirected: true })],
    ['a response of another type', async () => page({ type: 'opaqueredirect', status: 0 })],
    ['a 200 HTML response of another type', async () => page({ type: 'cors' })],
    ['a JSON body', async () => page({ contentType: 'application/json' })],
  ])('stores nothing on %s', async (_label, fetch) => {
    const { caches, contents } = fakeCaches({ 'app-shell': [`${ORIGIN}/notes`] })
    await activate(caches, fetch)
    await settle()
    expect(contents()['app-shell'] ?? {}).toEqual({})
  })

  it('stores nothing once a newer worker has replaced this one', async () => {
    const { caches, contents } = fakeCaches({ 'app-shell': [`${ORIGIN}/notes`] })
    const fetch = vi.fn(async () => page())
    await load(caches, { fetch, serviceWorker: { state: 'redundant' } }).activate()
    await settle()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(contents()['app-shell'] ?? {}).toEqual({})
  })

  it('never fetches an entry from another origin', async () => {
    const { caches } = fakeCaches({ 'app-shell': ['https://evil.example/notes', `${ORIGIN}/notes`] })
    const fetch = vi.fn(async () => page())
    await activate(caches, fetch)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${ORIGIN}/notes`])
  })

  it('still drops the pages, and activates, when reading them fails', async () => {
    const { caches, contents } = fakeCaches({ 'app-shell': shell }, { keys: 'app-shell' })
    const fetch = vi.fn(async () => page())
    await expect(activate(caches, fetch)).resolves.toBeUndefined()
    expect(contents()['app-shell']).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('a page opened inside the app is kept in "app-shell"', () => {
  afterEach(() => { vi.useRealTimers() })

  /** The request Next's router sends when it moves to a page: its RSC data. */
  const move = (pathname: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Request(`${ORIGIN}${pathname}${pathname.includes('?') ? '&' : '?'}_rsc=synthetic`, { method, headers: { RSC: '1', ...headers } })

  it('fetches the page itself once, in the background, and stores it under its path', async () => {
    const { caches, contents } = fakeCaches({})
    const fetch = vi.fn(async () => page())
    const pending = load(caches, { fetch }).fetch(move('/contacts?view=synthetic'))
    await pending
    expect(fetch.mock.calls.map(([url, init]) => [url, (init as RequestInit).credentials])).toEqual([[`${ORIGIN}/contacts`, 'same-origin']])
    expect(contents()['app-shell']).toEqual({ [`${ORIGIN}/contacts`]: { build: 'new' } })
  })

  it.each([
    ['a prefetch', move('/notes', { 'Next-Router-Prefetch': '1' })],
    ['a segment prefetch', move('/notes', { 'Next-Router-Segment-Prefetch': '/_tree' })],
    ['a request without RSC data', new Request(`${ORIGIN}/notes`)],
    ['a server action', move('/notes', { 'Next-Action': 'synthetic' }, 'POST')],
    ['another origin', new Request('https://evil.example/notes?_rsc=synthetic', { headers: { RSC: '1' } })],
    ['a sign-in page', move('/login?returnTo=%2Fnotes')],
    ['/admin', move('/admin')],
    ['a path that only starts like a page', move('/notesx')],
  ])('leaves %s alone', async (_label, request) => {
    const { caches } = fakeCaches({})
    const fetch = vi.fn(async () => page())
    expect(load(caches, { fetch }).fetch(request)).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fetches nothing when the page is already kept', async () => {
    const { caches } = fakeCaches({ 'app-shell': [`${ORIGIN}/notes`] })
    const fetch = vi.fn(async () => page())
    await load(caches, { fetch }).fetch(move('/notes'))
    expect(fetch).not.toHaveBeenCalled()
  })

  it('fetches once for two moves to the same page at the same time', async () => {
    const { caches } = fakeCaches({})
    let answer: (value: unknown) => void = () => {}
    const fetch = vi.fn(() => new Promise((resolve) => { answer = resolve }))
    const worker = load(caches, { fetch })
    const first = worker.fetch(move('/notes'))
    expect(worker.fetch(move('/notes'))).toBeUndefined()
    await settle()
    answer(page())
    await first
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a network error', () => Promise.reject(new TypeError('synthetic network failure'))],
    ['a 404', async () => page({ status: 404 })],
    ['a followed redirect', async () => page({ redirected: true })],
    ['a response of another type', async () => page({ type: 'opaqueredirect', status: 0 })],
    ['a 200 HTML response of another type', async () => page({ type: 'cors' })],
    ['a JSON body', async () => page({ contentType: 'application/json' })],
  ])('stores nothing on %s, and the wait ends', async (_label, fetch) => {
    const { caches, contents } = fakeCaches({})
    await expect(load(caches, { fetch }).fetch(move('/notes'))).resolves.toBeUndefined()
    expect(contents()['app-shell'] ?? {}).toEqual({})
  })

  it('gives up after 10 seconds without an answer', async () => {
    vi.useFakeTimers()
    const { caches, contents } = fakeCaches({})
    const signals: AbortSignal[] = []
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signals.push(init.signal!)
      init.signal!.addEventListener('abort', () => reject(new DOMException('synthetic abort', 'AbortError')))
    }))
    const pending = load(caches, { fetch }).fetch(move('/notes'))!
    await vi.advanceTimersByTimeAsync(9999)
    expect(signals.map((signal) => signal.aborted)).toEqual([false])
    await vi.advanceTimersByTimeAsync(1)
    expect(signals.map((signal) => signal.aborted)).toEqual([true])
    await expect(pending).resolves.toBeUndefined()
    expect(contents()['app-shell'] ?? {}).toEqual({})
  })

  it('takes every page of the signed-in app except /admin, and no sign-in page, like the "app-shell" route', async () => {
    const pages = (dir: string): string[] => readdirSync(path.join(__dirname, dir), { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'page.tsx')
      .map((file) => '/' + path.dirname(file).split(path.sep).filter((part) => part !== '.' && !/^\(.*\)$/.test(part)).join('/'))
    const kept = async (pathname: string) => {
      const fetch = vi.fn(async () => page())
      await load(fakeCaches({}).caches, { fetch }).fetch(move(pathname))
      return fetch.mock.calls.length === 1
    }
    const app = pages('app/(app)')
    expect(app).toEqual(expect.arrayContaining(['/', '/notes', '/admin']))
    for (const pathname of app) expect([pathname, await kept(pathname)]).toEqual([pathname, pathname !== '/admin'])
    const signIn = pages('app/(auth)')
    expect(signIn).toContain('/login')
    for (const pathname of signIn) expect([pathname, await kept(pathname)]).toEqual([pathname, false])
  })
})
