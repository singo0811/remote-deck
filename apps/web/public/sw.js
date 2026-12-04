const CACHE_NAME = 'remotedeck-shell-v5';
const SHELL_ASSETS = [
  './',
  './index.html',
  './app.js',
  './app.css',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/ws') return;

  const isDynamicShell =
    event.request.mode === 'navigate' ||
    url.pathname === '/' ||
    url.pathname === '/download' ||
    url.pathname === '/download/' ||
    /\.(?:html|js|css|webmanifest)$/i.test(url.pathname);

  if (isDynamicShell) {
    event.respondWith(
      fetch(event.request)
        .then((res) => {
          if (res && res.ok && res.status === 200 && !url.search) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(event.request).then(
            (cached) => cached || new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }),
          ),
        ),
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((res) => {
          if (res && res.ok && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(event.request, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached || new Response('Offline', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } }));
      return cached || network;
    }),
  );
});
