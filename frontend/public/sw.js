// ═══════════════════════════════════════════════════════════════
// Service Worker de Velocity Music (PWA).
//
// Estrategia:
//  - App shell (navegación e index.html): network-first con fallback a caché,
//    para que la app abra aunque no haya internet.
//  - Assets con hash (/assets/*.js, *.css, íconos): cache-first (inmutables).
//  - Peticiones a /api/ (streaming, auth, catálogo): SIEMPRE red, nunca caché.
//  - Background Fetch guarda el audio en la misma IndexedDB que offline.js.
// ═══════════════════════════════════════════════════════════════

self.importScripts('/offline-artwork.js', '/downloads-db.js', '/downloads-worker.js');

const CACHE = 'velocity-v109';
const modeCache = 'velocity-connection';
let mode = caches.open(modeCache).then(c => c.match('/manual-offline')).then(Boolean, () => false);
self.velocityManualOffline = () => mode;
async function onlineFetch(request, options) {
  if (await mode) throw new Error('Modo offline');
  return fetch(request, options);
}
const ARTWORK_CACHE = self.VelocityOfflineArtwork.CACHE;
const APP_SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    mode.then(manual => manual ? undefined : caches.open(CACHE).then(c => c.addAll(APP_SHELL))).catch(() => {})
  );
  // Activar inmediatamente sin esperar que los tabs viejos se cierren.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(async (keys) => {
        // Shell versions are disposable; album images are not. Preserve old
        // list-size images before removing their shell, including libraries
        // whose IDB records still contain remote URLs after a failed fetch.
        const artwork = await caches.open(ARTWORK_CACHE);
        for (const key of keys.filter(k => /^velocity-v\d+$/.test(k) && k !== CACHE)) {
          const old = await caches.open(key);
          try {
            for (const request of await old.keys()) {
              if (new URL(request.url).pathname !== '/img') continue;
              const response = await old.match(request);
              if (response?.ok && /^image\//i.test(response.headers.get('content-type') || '')) await artwork.put(request, response);
            }
            await caches.delete(key);
          } catch { /* retain the old cache if copying failed; retry on update */ }
        }
      })
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window' }))
      .then((clients) => {
        // Notificar a todos los tabs que hay versión nueva.
        clients.forEach((c) => c.postMessage({ type: 'vm-updated' }));
      })
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    // Never cache authenticated requests or signed ranges.
    event.respondWith(onlineFetch(request).catch(() => Response.error()));
    return;
  }
  if (url.pathname.startsWith('/offline-artwork/')) {
    event.respondWith(
      Promise.resolve().then(() => self.VelocityOfflineArtwork.respond(decodeURIComponent(url.pathname.slice('/offline-artwork/'.length)), self.VelocityDownloadDB.createStore()))
        .catch(() => new Response(null, { status: 404 }))
    );
    return;
  }
  if (url.pathname === '/img') {
    const fallbackResponses = new WeakSet();
    const fallbackImage = async () => {
      const response = await self.VelocityOfflineArtwork.cached(request.url);
      if (response) fallbackResponses.add(response);
      return response;
    };
    const image = (async () => {
      // Online, fetch the requested resolution instead of enlarging thumbnails.
      // Offline, retain the largest available image of this exact resource.
      const cached = await self.VelocityOfflineArtwork.cached(request.url, { allowSmaller: false });
      if (cached) return cached;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const response = await onlineFetch(request, { signal: controller.signal });
        if (response.ok) return response;
        return await fallbackImage() || response;
      } catch (error) {
        const fallback = await fallbackImage();
        if (fallback) return fallback;
        throw error;
      }
      finally { clearTimeout(timer); }
    })();
    event.respondWith(image.catch(() => new Response(null, { status: 503 })));
    event.waitUntil(image.then(async response => {
        if (fallbackResponses.has(response)) return;
      if (response?.ok && /^image\//i.test(response.headers.get('content-type') || '')) {
        // Clone before yielding: respondWith may start consuming the original
        // body while CacheStorage.open awaits disk. Cloning after that await
        // throws and silently leaves every successfully displayed image uncached.
        const copy = response.clone();
        const cache = await caches.open(ARTWORK_CACHE);
        await cache.put(request, copy);
        await self.VelocityOfflineArtwork.remember(ARTWORK_CACHE,request.url);
      }
    }).catch(() => {}));
    return;
  }

  // Navegación (cargar la app): network-first, con fallback al shell cacheado.
  if (request.mode === 'navigate') {
    event.respondWith(
      onlineFetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match('/').then((r) => r || caches.match(request)))
    );
    return;
  }

  // Assets con hash e íconos: cache-first (son inmutables).
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return onlineFetch(request).then((res) => {
        // Cachear solo respuestas OK del mismo origen.
        if (res && res.status === 200 && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
    })
  );
});

// Permite que la app fuerce la activación de una nueva versión.
self.addEventListener('message', (event) => {
  if (event.data?.type === 'vm-offline') {
    const manual = !!event.data.manual;
    mode = Promise.resolve(manual);
    event.waitUntil(caches.open(modeCache).then(cache => manual
      ? cache.put('/manual-offline', new Response('1'))
      : cache.delete('/manual-offline')));
  }
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});
