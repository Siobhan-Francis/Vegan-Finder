/* Plnty service worker: offline app shell, background checks for new places, notification clicks. */
importScripts('js/shared.js');

const CACHE = 'plnty-v3';
const SHELL = [
  './', 'index.html', 'config.js', 'css/styles.css', 'js/app.js', 'js/shared.js', 'js/maps.js', 'manifest.webmanifest',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'vendor/fonts/inter-latin-wght-normal.woff2', 'vendor/fonts/fraunces-latin-wght-normal.woff2',
  'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

// App shell: network first (so updates show up), cache as fallback when offline.
// Map data and tiles are always fetched live and never served stale from here.
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    try {
      const res = await fetch(event.request);
      if (res.ok) (await caches.open(CACHE)).put(event.request, res.clone());
      return res;
    } catch {
      return (await caches.match(event.request, { ignoreSearch: true })) || caches.match('index.html');
    }
  })());
});

async function backgroundCheck() {
  const result = await self.Plnty.checkForNewPlaces();
  if (result.skipped || !result.newPlaces.length) return;
  for (const n of self.Plnty.notificationsFor(result.newPlaces)) {
    await self.registration.showNotification(n.title, n.options);
  }
  for (const client of await self.clients.matchAll({ type: 'window' })) {
    client.postMessage({ type: 'alerts-updated' });
  }
}

// Installed PWAs in Chromium browsers: runs roughly twice a day even when the app is closed.
self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'plnty-new-places') event.waitUntil(backgroundCheck().catch(() => {}));
});

// Optional: a push server can send {"type":"check"} to trigger a check right away.
self.addEventListener('push', (event) => {
  event.waitUntil(backgroundCheck().catch(() => {}));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const placeId = event.notification.data && event.notification.data.placeId;
  event.waitUntil((async () => {
    let lat, lon;
    if (placeId) {
      const log = (await self.Plnty.kvGet('alertLog')) || [];
      const hit = log.find((e) => e.id === placeId);
      if (hit) ({ lat, lon } = hit);
    }
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clients.length) {
      const c = clients[0];
      await c.focus();
      c.postMessage(placeId ? { type: 'open-place', placeId, lat, lon } : { type: 'alerts-updated' });
      return;
    }
    const q = placeId ? `?place=${encodeURIComponent(placeId)}&lat=${lat}&lon=${lon}` : '?tab=updates';
    await self.clients.openWindow('./' + q);
  })());
});
