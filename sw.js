/* App shell + seed cache. ETA/API responses are never cached. */
const CACHE = "bus-pwa-v1";
const SHELL = ["./", "index.html", "style.css", "app.js", "manifest.webmanifest",
  "data/stop-codes.json", "icons/icon-192.png", "icons/icon-512.png",
  "icons/icon-maskable-512.png"];
self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(keys =>
    Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.hostname === "data.etabus.gov.hk") return; // live ETA: network only
  if (url.origin === location.origin) {
    // stale-while-revalidate for shell/seed so updates land next open
    e.respondWith(caches.open(CACHE).then(async c => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; })
        .catch(() => hit);
      return hit || net;
    }));
  }
  // Leaflet CDN + OSM tiles: browser HTTP cache handles them.
});
