/**
 * Service-worker routes placed ahead of next-pwa's default runtime caching
 * (withNextPwaDefaults below joins the two).
 *
 * All cross-origin GETs use NetworkOnly before any default cache route, including
 * requests to user-configured servers and external assets. No options means no
 * cache name or fallback plugin. Keep the explicit Google and Microsoft routes
 * below for their existing exports and tests.
 */
// Match by origin, including user-configured servers, before any default route.
const crossOriginNetworkOnly = {
  urlPattern: ({ sameOrigin }) => !sameOrigin,
  handler: 'NetworkOnly',
  method: 'GET',
}

// Self-hosted installs serve the sync server from the app's own origin. Its replies
// must not land in next-pwa's default "apis" cache: Cache Storage keeps each request
// with its Authorization header, and the replies are per account. `/api/v1/` anywhere
// in the path also covers a server configured under a base path on this origin.
const sameOriginApiNetworkOnly = {
  urlPattern: ({ sameOrigin, url }) => sameOrigin && (url.pathname.startsWith('/api/') || url.pathname.includes('/api/v1/')),
  handler: 'NetworkOnly',
  method: 'GET',
}

// Match the paths the native server sees after URL decoding on self-hosted installs.
const outboundCalDAVNetworkOnly = {
  urlPattern: ({ sameOrigin, url }) => {
    if (!sameOrigin) return false
    try {
      return /^\/(?:api\/v1\/outbound-caldav|outbound-caldav|\.well-known\/(?:caldav|carddav))(?:\/|$)/.test(decodeURIComponent(url.pathname))
    } catch {
      return false
    }
  },
  handler: 'NetworkOnly',
  method: 'GET',
}

// Opening the start page or a page of the signed-in app (not the sign-in pages or
// /admin) tries the network first. After 3 seconds without an answer, or on a network
// error, the page comes from "app-shell", so the app can start offline. The server
// renders these pages without account data, which the browser decrypts and draws.
// Only a page asked for without a query string is stored, because the server writes
// query values into the page; the key is the path, so /notes?x opens from /notes.
// Each good load replaces a page. sw-cache-cleanup.js renews them for a new build, and
// stores a page opened inside the app, which loads its RSC data instead of the page. A
// worker that has learned a newer build replaced it stores nothing. This narrows, but does
// not close, the window in which a load it was still serving puts back a page of its build
// after the new worker dropped them; the next good load replaces that page.
// The start page / only redirects to /calendar (app/page.tsx, app/(app)/page.tsx), and a
// stored copy would do it through an RSC request, which "pages-rsc" sends to the network
// with no time limit. So when the network fails for /, or gives no answer in 3 seconds,
// this route answers with that redirect, whether / is stored or not, and /calendar then
// goes through this route as well.
const appShellNetworkFirst = {
  urlPattern: ({ request, sameOrigin, url }) => sameOrigin && request.mode === 'navigate' && (url.pathname === '/' || /^\/(?:calendar|contacts|tasks|notes|settings)(?:\/|$)/.test(url.pathname)),
  handler: 'NetworkFirst',
  method: 'GET',
  options: {
    cacheName: 'app-shell',
    networkTimeoutSeconds: 3,
    // About one entry per page of the app, with no age limit.
    expiration: { maxEntries: 24 },
    // workbox-build writes these into sw.js on one line: keep each a single expression.
    plugins: [{
      cacheKeyWillBeUsed: async ({ request }) => new URL(request.url).origin + new URL(request.url).pathname,
      cacheWillUpdate: async ({ request, response }) => (
        new URL(request.url).search === ''
        && response.status === 200
        && response.type === 'basic'
        && !response.redirected
        && (response.headers.get('Content-Type') || '').startsWith('text/html')
        && !(self.serviceWorker && self.serviceWorker.state === 'redundant')
      ) ? response : null,
      cachedResponseWillBeUsed: async ({ request, cachedResponse }) => new URL(request.url).pathname === '/' ? Response.redirect(new URL('/calendar', request.url).href, 302) : cachedResponse,
    }],
  },
}

// Every other page of this site (the sign-in pages, /admin, the sign-in return pages)
// comes from the network only and is never stored. Offline, the options let next-pwa
// add its fallback, so the offline page shows.
const otherPagesNetworkOnly = {
  urlPattern: ({ request, sameOrigin }) => sameOrigin && request.mode === 'navigate',
  handler: 'NetworkOnly',
  method: 'GET',
  options: {},
}

const GOOGLE_API_URL = /^https:\/\/(?:www|people)\.googleapis\.com\//

const googleApiNetworkOnly = {
  urlPattern: GOOGLE_API_URL,
  handler: 'NetworkOnly',
  method: 'GET',
}

/**
 * Microsoft Graph, for the Microsoft import (#48), likewise. The Microsoft sign-in endpoint
 * (login.microsoftonline.com) is only POSTed to, and runtime caching handles GET only.
 */
const MICROSOFT_GRAPH_URL = /^https:\/\/graph\.microsoft\.com\//

const microsoftGraphNetworkOnly = {
  urlPattern: MICROSOFT_GRAPH_URL,
  handler: 'NetworkOnly',
  method: 'GET',
}

/**
 * The experimental contacts map's bundled place data, map library with its stylesheet, and its worker (#50).
 * Not precached, so installs with the map off never download them; cached on first use so the map still opens
 * offline afterwards.
 */
const CONTACTS_MAP_DATA_CHUNK = /\/_next\/static\/(?:chunks\/contacts-map-(?:countries|cities|outlines|engine|library|worker)\.[0-9a-f]+\.js|css\/contacts-map-library\.[0-9a-f]+\.css)$/

const contactsMapDataCacheFirst = {
  urlPattern: CONTACTS_MAP_DATA_CHUNK,
  handler: 'CacheFirst',
  method: 'GET',
  // Content-hashed names: a new build gets new entries, and the oldest are dropped. Room for the seven
  // files of two builds, so an update cannot evict files the running build still needs.
  options: { cacheName: 'contacts-map-data', expiration: { maxEntries: 14 } },
}

const runtimeCachingBeforeDefaults = [
  crossOriginNetworkOnly,
  sameOriginApiNetworkOnly,
  outboundCalDAVNetworkOnly,
  appShellNetworkFirst,
  otherPagesNetworkOnly,
  googleApiNetworkOnly,
  microsoftGraphNetworkOnly,
  contactsMapDataCacheFirst,
]

// Three of next-pwa's caches never store an address with query values, nor a redirected
// answer, whose body came from another address. "pages" takes every other request of this
// site and stores no HTML either (page loads take the routes above); "pages-rsc" and
// "pages-rsc-prefetch" take the page data the app loads when it moves between pages,
// whose `_rsc` value Next adds itself.
// workbox-build writes these into sw.js on one line: keep each a single expression.
const queryFreePages = {
  cacheWillUpdate: async ({ request, response }) => (response.status === 200 && new URL(request.url).search === '' && !(response.headers.get('Content-Type') || '').startsWith('text/html') && !response.redirected) ? response : null,
}
const queryFreePageData = {
  cacheWillUpdate: async ({ request, response }) => (response.status === 200 && [...new URL(request.url).searchParams.keys()].every((key) => key === '_rsc') && !response.redirected) ? response : null,
}
const QUERY_FREE_PLUGINS = { pages: queryFreePages, 'pages-rsc': queryFreePageData, 'pages-rsc-prefetch': queryFreePageData }

/**
 * Our routes, then next-pwa's defaults in next-pwa's order, as extendDefaultRuntimeCaching
 * would join them (a default whose cache one of ours uses is left out). next.config.js
 * passes this whole list instead, so the defaults keep their place and three of them get
 * the plugins above.
 */
function withNextPwaDefaults(defaults) {
  const ourCaches = new Set(runtimeCachingBeforeDefaults.map((route) => route.options && route.options.cacheName).filter(Boolean))
  return [
    ...runtimeCachingBeforeDefaults,
    ...defaults
      .filter((route) => !(route.options && ourCaches.has(route.options.cacheName)))
      .map((route) => {
        const plugin = route.options && QUERY_FREE_PLUGINS[route.options.cacheName]
        return plugin ? { ...route, options: { ...route.options, plugins: [...(route.options.plugins || []), plugin] } } : route
      }),
  ]
}

module.exports = {
  GOOGLE_API_URL,
  MICROSOFT_GRAPH_URL,
  CONTACTS_MAP_DATA_CHUNK,
  runtimeCachingBeforeDefaults,
  withNextPwaDefaults,
}
