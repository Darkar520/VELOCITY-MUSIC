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

const CACHE = 'velocity-v134';
const modeCache = 'velocity-connection';
let mode = caches.open(modeCache).then(c => c.match('/manual-offline')).then(Boolean, () => false);
self.velocityManualOffline = () => mode;
async function onlineFetch(request, options) {
  if (await mode) throw new Error('Modo offline');
  return fetch(request, options);
}
const ARTWORK_CACHE = self.VelocityOfflineArtwork.CACHE;
const APP_SHELL = ['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'];

// The initial document loads its JS/CSS before the first worker controls it.
// Commit the HTML only after its matching build is available on disk.
async function cacheShell(response) {
  if (!response.ok || !/text\/html/i.test(response.headers.get('content-type') || '')) throw Error('invalid_shell');
  const html = await response.clone().text();
  const urls = [...new Set(Array.from(html.matchAll(/(?:src|href)=["'](\/assets\/[\w.-]+\.(?:js|css))["']/g), m => m[1]))];
  if (!urls.some(url => url.endsWith('.js'))) throw Error('missing_entry');
  const cache = await caches.open(CACHE);
  await Promise.all(urls.map(async url => {
    if (await cache.match(url)) return;
    const asset = await onlineFetch(url);
    const type = asset.headers.get('content-type') || '';
    if (!asset.ok || !(url.endsWith('.js') ? /javascript/i : /text\/css/i).test(type)) throw Error('invalid_asset');
    await cache.put(url, asset);
  }));
  await cache.put('/', response);
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    await cacheShell(await onlineFetch('/', {cache:'no-cache'}));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  // Optional icons must not block the handover to the offline artwork route.
  const icons = caches.open(CACHE).then(cache => cache.addAll(APP_SHELL)).catch(() => {});
  event.waitUntil(Promise.all([
    icons,
    caches.keys()
      .then(async (keys) => {
        // Shell versions are disposable; album images are not. Preserve old
        // list-size images before removing their shell, including libraries
        // whose IDB records still contain remote URLs after a failed fetch.
        const artwork = await caches.open(ARTWORK_CACHE);
        for (const key of keys.filter(k => /^velocity-v\d+$/.test(k) && k !== CACHE)) {
          const old = await caches.open(key);
          let requests;
          try {
            requests = await old.keys();
            for (const request of requests) {
              if (new URL(request.url).pathname !== '/img') continue;
              const response = await old.match(request);
              if (response?.ok && /^image\//i.test(response.headers.get('content-type') || '')) await artwork.put(request, response);
            }
            await caches.delete(key);
           } catch {
            // Reuse the activation scan if the copy ran out of space.
            if (requests) self.VelocityOfflineArtwork.retainLegacy(key,requests);
          }
        }
      })
      .then(() => self.clients.claim())
      .then(() => self.clients.matchAll({ type: 'window' }))
      .then((clients) => {
        // Notificar a todos los tabs que hay versión nueva.
        clients.forEach((c) => c.postMessage({ type: 'vm-updated' }));
      }),
  ]));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin === self.location.origin && url.pathname.startsWith('/auth/')) return;
  // Let Android's download manager handle the signed package directly.
  if (url.origin === self.location.origin && url.pathname === '/android-releases.json') return;
  if (url.origin === self.location.origin && url.pathname.startsWith('/downloads/') && url.pathname.endsWith('.apk')) return;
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
      if (cached) { fallbackResponses.add(cached); return cached; }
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
    const fresh = onlineFetch(request).then(res => {
      if (!res.ok) throw Error('navigation_failed');
      return res;
    });
    if (url.pathname === '/' || url.pathname === '/index.html') {
      event.waitUntil(fresh.then(res => cacheShell(res.clone())).catch(() => {}));
    }
    event.respondWith(fresh.catch(async () => (await caches.open(CACHE)).match('/')));
    return;
  }

  // Assets con hash e íconos: cache-first (son inmutables).
  // The module loader and install fetch can send different Origin headers.
  // Only same-origin, content-hashed static bundles are invariant under Vary.
  const hashed = /^\/assets\/[\w.-]+-[\w-]+\.(js|css)$/.test(url.pathname);
  event.respondWith(
    caches.match(request, {ignoreVary:hashed}).then((cached) => {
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
