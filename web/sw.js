/* 허머앤서머 · Hummer & Summer — Network-First service worker */
const CACHE = 'hummer-summer-v6';
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/style.css',
  './js/app.js',
  './js/theory.js',
  './js/glyphs.js',
  './js/pitch.js',
  './js/basic-pitch-engine.js',
  './js/quantize.js',
  './js/reflow.js',
  './js/notation.js',
  './js/editor.js',
  './js/project.js',
  './js/lyrics.js',
  './js/player.js',
  './js/recorder.js',
  './js/export.js',
  './js/storage.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  // Basic Pitch AI runtime + model weights, bundled locally (no CDN): the
  // studio transcribes hums offline with the same engine.
  './vendor/basic-pitch/basic-pitch.bundle.js',
  './vendor/basic-pitch/manifest.json',
  './vendor/basic-pitch/model/model.json',
  './vendor/basic-pitch/model/group1-shard1of1.bin'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then(cache => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Network first, falling back to the cache (offline studio).
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        if (request.mode === 'navigate') {
          const shell = await caches.match('./index.html');
          if (shell) return shell;
        }
        return new Response('offline', { status: 503, statusText: 'offline' });
      })
  );
});
