// Remove entries left by earlier workers when the network-only routes take over:
// "cross-origin" for other origins, "apis" for a sync server on this origin.
self.addEventListener('activate', (event) => {
  // Storage errors must still allow the updated worker to activate.
  event.waitUntil(Promise.all(['cross-origin', 'apis'].map((name) => caches.delete(name).catch(() => {}))))
})
