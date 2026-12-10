// Offline support removed: Pakdasht is online-only now.
// This stub unregisters the old service worker and deletes its caches,
// so browsers fetch a fresh app on every load.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.map(key => caches.delete(key))))
      .then(() => self.registration.unregister())
  );
});
