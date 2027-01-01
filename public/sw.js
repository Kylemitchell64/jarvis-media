// The installed app without its server: with Tailscale off nothing answers, so
// the one page kept on the device says so. Nothing else is cached.
const CACHE = 'jarvis-offline';
const PAGE = '/offline.html';

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll([PAGE, '/offline.js'])));
  self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.mode === 'navigate') event.respondWith(fetch(request).catch(() => caches.match(PAGE)));
  else if (url.pathname === '/offline.js') event.respondWith(fetch(request).catch(() => caches.match(url.pathname)));
});
