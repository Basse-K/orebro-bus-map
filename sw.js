// Minimal service worker: it only lets the browser offer "Install app".
// It does not cache anything, so the map is always live.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
