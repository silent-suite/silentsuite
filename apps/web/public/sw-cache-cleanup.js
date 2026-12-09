// Remove entries left by earlier workers when the network-only routes take over:
// "cross-origin" for other origins, "apis" for a sync server on this origin, and
// sync server replies under a base path, which the default route kept in "pages".
// app/lib/notification-alarms.ts does the same on sign-out.
async function dropSyncEntries(name) {
  if (!(await caches.has(name))) return
  const cache = await caches.open(name)
  const requests = await cache.keys()
  await Promise.all(requests.filter((request) => new URL(request.url).pathname.includes('/api/v1/')).map((request) => cache.delete(request)))
}

self.addEventListener('activate', (event) => {
  // Storage errors must still allow the updated worker to activate.
  event.waitUntil(Promise.all([
    ...['cross-origin', 'apis'].map((name) => caches.delete(name).catch(() => {})),
    dropSyncEntries('pages').catch(() => {}),
  ]))
})
