// Offline support: keeps a copy of the app on the phone so it opens without internet.
// Raise the version number (here AND the ?v= in index.html) after changing any file.
// Your journal entries are NOT in here – they live in the browser's database on your phone.
const CACHE = 'journal-v14';
const FILES = [
  './',
  'index.html',
  'styles.css?v=14',
  'app.js?v=14',
  'videos.js?v=14',
  'map.js?v=14',
  'place.js?v=14',
  'pages.js?v=14',
  'map-data.json?v=1',
  'manifest.webmanifest',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

// Save a fresh copy of every file (bypassing the browser's own cache).
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache =>
    cache.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))
  ));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('journal-') && k !== CACHE).map(k => caches.delete(k))))
  );
  self.clients.claim();
});

// Online: get the newest file (wait at most 3 seconds) and keep a copy.
// Offline or slow: use the saved copy.
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // The map data is large and only changes together with its ?v= number: no need to ask for it again.
    if (url.pathname.endsWith('/map-data.json')) {
      const saved = await cache.match(event.request);
      if (saved) return saved;
    }
    const network = fetch(event.request, { cache: 'no-cache' }).then(response => {
      if (response.ok) cache.put(event.request, response.clone());
      return response;
    });
    const timeout = new Promise(resolve => setTimeout(resolve, 3000));
    try {
      const response = await Promise.race([network, timeout]);
      if (response) return response;
    } catch (e) {
      // offline - fall through to the saved copy
    }
    const cached = (await cache.match(event.request))
      || (await cache.match(event.request, { ignoreSearch: true }));
    return cached || network;
  })());
});
