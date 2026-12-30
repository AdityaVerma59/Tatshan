// Minimal service worker: it exists so browsers treat Tatshan Share as an installable app.
// It caches nothing and never touches requests, so files and pages are always fresh.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
