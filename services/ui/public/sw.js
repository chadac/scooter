// Pass-through service worker: it makes the app installable and caches nothing, so
// appUpdate.ts stays the only thing that decides when a new build loads.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
