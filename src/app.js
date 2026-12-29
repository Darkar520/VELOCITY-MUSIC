import { clientIpKey } from './lib/clientIp.js';
import { writableMetadata } from './lib/officialMusic.js';
import { PLAYBACK_START_MS } from '../shared/playbackBudget.js';
import cors from 'cors';
import express from 'express';
import compression from 'compression';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerMusicSearch } from './services/musicSearch.js';
import { translateLyrics } from './services/lyricsTranslation.js';
import { createRateLimiter } from './middleware/rateLimit.js';

import { StreamCache } from './services/streamCache.js';
import { searchTracks, MetadataError } from './services/metadataService.js';
import { resolve as resolveAudio, ResolveError } from './services/audioResolver.js';
import { createAudioPriority } from './services/audioPriority.js';
import { createStreamProxyHandler } from './services/streamProxy.js';
import { buildStatus } from './services/status.js';
import { isFullResolutionAllowed } from './services/resolutionMode.js';
import { createAuthService, AuthError } from './services/authService.js';
import { createAndroidLogin, verifiedGoogleNonce } from './services/androidLogin.js';
import { sendWelcomeEmail } from './services/mailer.js';
import { createRequireAuth } from './middleware/requireAuth.js';
import { installStationRoutes } from './services/stationRoutes.js';
import { installConnect } from './services/connectRoutes.js';
import { installTvLogin } from './services/tvLogin.js';
import { isGoogleArtHost } from '../shared/artworkHost.js';
import { checkAdminKey } from './middleware/adminAuth.js';
import { signStreamParams, verifyStreamParams } from './lib/streamSign.js';
import { directPlaybackExpiresAt, isTrustedDirectPlaybackUrl } from './lib/directPlaybackPolicy.js';
import { logServerError } from './lib/logError.js';
import {
  cleanLyricQuery,
  pickBestLyricsCandidate,
  plainFromSynced,
  lyricsOverlapRatio,
} from './lib/lyricsMatch.js';
import { createPlaylistService, PlaylistError } from './services/playlistService.js';
import { createFavoritesService, FavoritesError } from './services/favoritesService.js';
import { createHistoryService, HistoryError } from './services/historyService.js';
import { extractorStatus } from './services/extractorSetup.js';
import {
  setupDeezerProvider,
  createDeezerExtractor,
  createDeezerCatalog,
} from './services/deezerIntegration.js';
import { loadDeezerConfig, validateConfig } from './extractors/deezerConfig.js';

function extractPlaylistId(urlOrId) {
  const s = String(urlOrId || '').trim();
  if (!s) return null;
  try {
    if (s.includes('http://') || s.includes('https://')) {
      const urlObj = new URL(s);
      const listId = urlObj.searchParams.get('list');
      if (listId) return listId;
    }
  } catch {}
  return s;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Longitud mínima del secreto compartido (JWT + HMAC de stream) en producción.
 * 32 caracteres ≈ 128 bits si se genera aleatoriamente (`openssl rand -hex 32`).
 */
export const MIN_SECRET_LENGTH = 32;

/**
 * Crea la aplicación Express cableando todos los servicios.
 *
 * Todas las dependencias se inyectan para poder probar la app sin red ni
 * PostgreSQL. `getActiveMode()` devuelve el Resolution_Mode activo en cada
 * momento (lo fija el arranque tras la sonda de yt-dlp).
 */
export function createApp(deps = {}) {
  const {
    cache = new StreamCache(),
    catalogImpl,
    catalogTimeoutMs = 20000,
  resolveTimeoutMs = PLAYBACK_START_MS,
    extractorImpl,
    artistImpl = null,
    albumImpl = null,
    radioImpl = null,
    lyricsByIdImpl = null,
    searchAllImpl = null,
    searchMoreImpl = null,
    getActiveMode = () => 'degraded',
    setActiveMode = null,
    extractorProbe = null,
    extractorDiagnostics = null,
    getExtractorLoad = () => null,
    installExtractorImpl = null,
    // ── Integración Deezer opcional ──
    // Los overrides permiten probar el wiring sin crear clientes de red.
    deezerConfig = undefined,
    deezerProvider = undefined,
    deezerExtractorImpl = null,
    deezerCatalogImpl = null,
    deezerMetrics = null,
    deezerStats = null,
    startTime = Date.now(),
    userRepo,
    playlistRepo,
    favoritesRepo,
    historyRepo,
    savedAlbumsRepo,
    savedPlaylistsRepo,
    trackMetaRepo,
    songByIdImpl = null,
    statsRepo,
    trackRepo,
    jwtSecret,
    // ── Nuevos repos y servicios de trazabilidad ──
    errorRepo   = null,
    sessionRepo = null,
    observeAccess = null,
    syncSvc     = null,
    healthSvc   = null,
    nowPlayingSvc = null,
    // ── Servicio de revocación de tokens (logout real) ──
    revocationService = null,
    // Inyectable para probar el proxy de carátulas sin tocar la red.
    fetchImpl = globalThis.fetch,
    playbackMetrics = null,
    firstBlock = null,
    staticDir = path.join(__dirname, '..', 'public'),
  } = deps;

  const app = express();
  // ── trust proxy ───────────────────────────────────────────────
  // Detrás de Cloudflare/ngrok hay 1 hop de proxy. Limitar a 1 (en vez de
  // `true`) evita que un cliente malicioso pueda inyectar varias IPs en
  // X-Forwarded-For para falsear req.ip y evadir rate limits. Si en el futuro
  // se añaden más capas (CDN extra, balanceador), subir este número.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  // ── Cabeceras de seguridad ────────────────────────────────────
  // Se aplican a todas las respuestas. La CSP es deliberadamente permisiva
  // en img/media/font (la app carga portadas de YouTube Music y fuentes
  // inline de Tailwind) pero estricta en script-src ('self' solo — sin
  // 'unsafe-inline' ni 'unsafe-eval', ya que el build de Vite produce
  // assets con hash y el SW está en el mismo origen).
  // El HSTS solo se activa cuando la petición llega por HTTPS (en dev
  // detrás de localhost no se envía para no romper el ciclo de dev).
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'browsing-topics=(), camera=(), microphone=(), geolocation=()');
    // CSP — solo para respuestas HTML/JSON (no para audio, que no la necesita
    // y cuyo añadirla añadiría overhead en cada Range).
    const ct = String(req.headers.accept || '');
    if (ct.includes('text/html') || ct.includes('application/json') || req.path.startsWith('/api/')) {
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", // Tailwind/Vite inyectan estilos inline; Google Fonts via @import en constants.js
          "img-src 'self' data: blob: https:",
          "media-src 'self' https: blob: data:",
          "font-src 'self' data: https://fonts.gstatic.com", // archivos .woff2 de Google Fonts
          "connect-src 'self' https://oauth2.googleapis.com https://lrclib.net https://api.lyrics.ovh",
          "frame-ancestors 'self'",
          "base-uri 'self'",
          "form-action 'self' https://accounts.google.com",
        ].join('; '),
      );
    }
    // HSTS solo en HTTPS. En Cloudflare Tunnel llega como HTTPS al edge.
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
    }
    next();
  });
  // Compresión gzip para respuestas de texto (JSON/HTML/JS/CSS). NO comprime el
  // audio (audio/* no es comprimible) ni el proxy de streaming (rompería Range).
  app.use(compression({
    filter: (req, res) => {
      if (req.path === '/api/stream-proxy' || req.path === '/img') return false;
      return compression.filter(req, res);
    },
  }));
  // ── CORS ──────────────────────────────────────────────────────
  // En producción, si ALLOWED_ORIGIN no está configurado, se rechazan las
  // peticiones cross-origin (fail-closed). Antes el default era '*' lo cual
  // permitía que cualquier sitio web llamara a la API con credenciales.
  // En desarrollo (NODE_ENV !== 'production') se usa un allowlist explícito
  // de orígenes locales (Vite dev server + variantes) en vez de '*'.
  const DEV_ORIGINS = [
    'http://localhost:5173',     // Vite dev server (frontend)
    'http://localhost:3000',     // Backend sirviendo el build
    'http://127.0.0.1:5173',
    'http://127.0.0.1:3000',
  ];
  const corsOrigin = (() => {
    if (process.env.ALLOWED_ORIGIN) {
      // Soporta un solo origen o una lista separada por comas.
      const list = process.env.ALLOWED_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean);
      return list.length === 1 ? list[0] : list;
    }
    if (process.env.NODE_ENV === 'production') {
      console.warn('[security] ALLOWED_ORIGIN no configurado en producción. CORS rechazará peticiones cross-origin.');
      return false; // Rechazar todas las peticiones cross-origin en prod
    }
    return DEV_ORIGINS; // Dev: allowlist explícito (no '*')
  })();
  app.use(
    cors({
      origin: corsOrigin,
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Range', 'X-Admin-Key'],
      exposedHeaders: ['Content-Length', 'Content-Range', 'Accept-Ranges'],
    }),
  );
  app.use(express.json({ limit: '2mb' }));

  // ── Rate limiting por IP (protege endpoints costosos/sensibles) ──
  // No se aplica a /api/stream-proxy ni /img para no afectar la reproducción.
  const authLimiter = createRateLimiter({ windowMs: 5 * 60_000, max: 40, message: 'Demasiados intentos. Espera unos minutos.' });
  // Búsqueda/catálogo: 150/min era demasiado bajo. Un solo usuario activo
  // (búsqueda-al-escribir + feed + radio) supera 150/min y empieza a recibir
  // 429 → "No se pudo buscar" intermitente. Se sube a 600/min (10/s sostenido).
  const apiLimiter = createRateLimiter({ windowMs: 60_000, max: 600 });
  // Firma de stream: la reproducción NO debe compartir bucket con la búsqueda.
  // Cada play + prefetch de la siguiente pista consume firmas; con un límite
  // holgado propio se evita el 429 → "No se pudo obtener el audio".
  const streamSignLimiter = createRateLimiter({ windowMs: 60_000, max: 600, message: 'Demasiadas peticiones de reproducción. Espera un momento.' });
  // Admin endpoints: límite más estricto (30 req/min) para mitigar brute-force
  // de ADMIN_KEY aunque la comparación sea timing-safe.
  const adminLimiter = createRateLimiter({ windowMs: 60_000, max: 30, message: 'Demasiadas peticiones admin. Espera un minuto.' });
  // Configuración pública de auth (solo lectura): registrada antes de authLimiter
  // para que el polling de AuthScreen o múltiples dispositivos en la misma IP no
  // agoten la cuota anti-fuerza-bruta de /api/auth/login|register|guest|google.
  app.get('/api/auth/config', apiLimiter, (_req, res) => {
    res.json({
      googleClientId: process.env.GOOGLE_CLIENT_ID || '',
      // Client ID de Spotify (público en apps OAuth Implicit/PKCE). Sin secret.
      // El operador lo configura UNA vez en .env; el usuario final solo pega el enlace.
      spotifyClientId: process.env.SPOTIFY_CLIENT_ID || '',
    });
  });
  app.use('/api/auth', authLimiter);
  for (const p of ['/api/search', '/api/search/all', '/api/playlist', '/api/resolve', '/api/radio', '/api/artist', '/api/album', '/api/lyrics']) {
    app.use(p, apiLimiter);
  }
  app.use('/api/admin', adminLimiter);
  if (staticDir) app.use(express.static(staticDir, {
    setHeaders: (res, filePath) => {
      const p = filePath.replace(/\\/g, '/');
      // Assets con hash en el nombre → inmutables, caché de 1 año.
      if (/\/assets\/.+\.(js|css|woff2?|png|jpe?g|svg|gif|webp)$/i.test(p)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      // App shell y service worker → siempre revalidar para recibir versiones nuevas.
      } else if (/\/(index\.html|sw\.js|manifest\.webmanifest|downloads-db\.js|downloads-worker\.js|offline-artwork\.js)$/i.test(p)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      }
    },
  }));

  // ── Proxy de carátulas ──
  // Sirve imágenes de portada remotas desde el MISMO origen. Esto evita el
  // problema de CORS/caché que impedía mostrar la carátula en el reproductor
  // grande (la extracción de color hace una 2ª petición con crossOrigin que
  // envenenaba la caché), y permite que el service worker las cachee offline.
  // Allowlist estricta de hosts de imágenes (previene SSRF / proxy abierto).
  const COVER_HOSTS = /(^|\.)(googleusercontent\.com|ggpht\.com|ytimg\.com|mzstatic\.com)$/i;
  const YOUTUBE_VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;
  app.get('/img', async (req, res) => {
    let url;
    try { url = new URL(String(req.query.u || '')); } catch { return res.status(400).end(); }
    if (url.protocol !== 'https:' || !COVER_HOSTS.test(url.hostname)) return res.status(400).end();
    const sendCover = (type, data) => {
      res.setHeader('Content-Type', type);
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable'); // 30 días
      return res.end(data);
    };
    const fetchImage = async (target) => {
      try {
        const r = await fetchImpl(target, { headers: { 'User-Agent': 'VelocityMusic/1.0' } });
        if (!r.ok) return null;
        const type = r.headers.get('content-type') || 'image/jpeg';
        if (!type.startsWith('image/')) return { invalidType: true };
        return { type, data: Buffer.from(await r.arrayBuffer()) };
      } catch {
        return null;
      }
    };

    const primary = await fetchImage(url);
    if (primary?.data) return sendCover(primary.type, primary.data);

    // Older videos may not have a maximum-resolution thumbnail. Keep the
    // same recording and try its standard artwork, never a different ID.
    const video = url.hostname === 'i.ytimg.com' && url.pathname.match(/^\/vi\/([\w-]{11})\/maxresdefault\.jpg$/);
    if (video) {
      const fallback = await fetchImage('https://i.ytimg.com/vi/' + video[1] + '/hqdefault.jpg');
      if (fallback?.data) return sendCover(fallback.type, fallback.data);
    }

    // Algunas URLs de artwork `yt3.googleusercontent.com` que sigue entregando
    // ytmusic-api ya no son servidas por Google. Con el videoId usamos la
    // miniatura estable de YouTube como respaldo, sin aceptar URLs arbitrarias.
    const videoId = String(req.query.id || '').trim();
    const canUseYoutubeFallback = req.query.official !== '1' && isGoogleArtHost(url.hostname)
      && YOUTUBE_VIDEO_ID.test(videoId);
    if (canUseYoutubeFallback) {
      const fallback = await fetchImage(`https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`);
      if (fallback?.data) return sendCover(fallback.type, fallback.data);
    }

    return res.status(primary?.invalidType ? 415 : 502).end();
  });

  // Secreto compartido: JWT + firma HMAC de stream (mismo valor, propósitos distintos).
  const streamSecret = jwtSecret || process.env.JWT_SECRET || 'dev-secret-change-me';
  // Fail-closed en producción. El guard de authService solo comparaba el literal
  // `dev-secret-change-me`, así que un `JWT_SECRET=1234` lo pasaba y quedaba
  // firmando tokens JWT *y* las URLs de stream (mismo secreto, dos propósitos)
  // con material adivinable por fuerza bruta. Se exige además una longitud
  // mínima. Fuera de producción se permite cualquier valor (tests/dev).
  if (process.env.NODE_ENV === 'production') {
    if (streamSecret === 'dev-secret-change-me' || streamSecret.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `[security] JWT_SECRET débil o ausente: se requieren al menos ${MIN_SECRET_LENGTH} caracteres aleatorios en producción (firma JWT y HMAC de stream).`,
      );
    }
  }
  const authService = userRepo ? createAuthService({ userRepo, jwtSecret: streamSecret }) : null;
  const requireAuth = authService ? createRequireAuth(authService, userRepo, revocationService, observeAccess) : null;
  const disconnectScreens = requireAuth && installConnect(app, requireAuth, createRateLimiter({windowMs:60000,max:600}));
  if (requireAuth) installTvLogin(app,{requireAuth,authService,revocationService,observeAccess,statsRepo});
  // Auth opcional: devuelve el userId si hay un token válido, si no null (sin bloquear).
  const optionalUserId = (req) => {
    if (!authService) return null;
    const h = req.headers.authorization || '';
    const t = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (!t) return null;
    const r = authService.verifyToken(t);
    return r ? r.userId : null;
  };
  const playlistService = playlistRepo
    ? createPlaylistService({ playlistRepo, trackRepo })
    : null;
  const favoritesService = favoritesRepo
    ? createFavoritesService({ favoritesRepo, trackRepo })
    : null;
  const historyService = historyRepo ? createHistoryService({ historyRepo, trackRepo }) : null;

  // ── Deezer opcional ───────────────────────────────────────────
  // Se inicializa dentro de createApp porque server.js ya ha cargado el
  // entorno. Una configuración ausente o inválida nunca debe impedir que
  // arranquen YouTube Music y SoundCloud.
  const deezerOptions = deezerConfig === undefined ? loadDeezerConfig() : deezerConfig;
  const deezerConfigErrors = validateConfig(deezerOptions);
  const deezerEnabled = isObject(deezerOptions) && deezerOptions.enabled !== false;
  const hasDeezerOverride = typeof deezerExtractorImpl === 'function'
    || typeof deezerCatalogImpl === 'function'
    || deezerProvider !== undefined
    || (isObject(deezerOptions) && (
      typeof deezerOptions.providerFactory === 'function'
      || deezerOptions.provider !== undefined
      || deezerOptions.deezerProvider !== undefined
    ));
  // Sin ARL/configuración válida el proveedor queda degradado y no se crean
  // clientes de red por defecto. Los dobles explícitos siguen permitidos para
  // tests y para instalaciones que usan un gestor de credenciales propio.
  const canInitializeDeezer = deezerEnabled
    && (deezerConfigErrors.length === 0 || hasDeezerOverride);
  let deezerProviderInstance = null;
  if (canInitializeDeezer) {
    try {
      deezerProviderInstance = deezerProvider === undefined
        ? setupDeezerProvider(deezerOptions)
        : setupDeezerProvider(deezerProvider);
    } catch {
      // setupDeezerProvider ya es tolerante; este guard protege también a
      // futuros adaptadores inyectados que puedan fallar durante el arranque.
      deezerProviderInstance = null;
    }
  }

  const activeDeezerExtractor = canInitializeDeezer
    ? (typeof deezerExtractorImpl === 'function'
      ? deezerExtractorImpl
      : deezerProviderInstance ? createDeezerExtractor(deezerProviderInstance) : null)
    : null;
  const activeDeezerCatalog = canInitializeDeezer
    ? (typeof deezerCatalogImpl === 'function'
      ? deezerCatalogImpl
      : deezerProviderInstance ? createDeezerCatalog(deezerProviderInstance) : null)
    : null;
  const deezerConfigured = deezerConfigErrors.length === 0;
  const deezerAvailable = Boolean(deezerEnabled && deezerConfigured && (activeDeezerExtractor || activeDeezerCatalog));
  const deezerStatus = Object.freeze({
    enabled: deezerEnabled,
    configured: deezerConfigured,
    available: deezerAvailable,
    mode: !deezerEnabled ? 'disabled' : deezerAvailable ? 'full' : 'degraded',
    statistics: readDeezerStatistics(
      deezerStats,
      deezerMetrics,
      deezerOptions?.statistics,
      deezerOptions?.metrics,
      deezerProviderInstance?.statistics,
      deezerProviderInstance?.metrics,
    ),
    disclaimer: 'Uso exclusivamente educativo/testing y no comercial; respeta los términos de Deezer y la legislación aplicable.',
  });
  // Estado seguro para 9.3: no se conserva ni se expone ningún ARL/token/URL.
  app.locals.deezer = deezerStatus;
  app.locals.deezerStatus = deezerStatus;

  // Resolver compartido para /api/resolve y el proxy. `opts.forceRefresh` re-resuelve
  // ignorando la caché (para recuperarse de URLs de audio expiradas/403).
  const priority = createAudioPriority(playbackMetrics ? sample => console.log('[staging-queue]', JSON.stringify(sample)) : null);
  const doResolve = (params, opts = {}) => {
    const deadline = Date.now() + (opts.timeoutMs ?? resolveTimeoutMs);
    // The resolver owns the deadline. A later watchdog only releases stuck work.
    const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now() + 1500));
    const combined = opts.signal ? AbortSignal.any([signal, opts.signal]) : signal;
    const expired = () => new ResolveError(503, 'Se agotó el tiempo de resolución.', {
      code:'YT_EXTRACTOR_TIMEOUT', retryable:true,
    });
    const run = () => {
      if (Date.now() >= deadline) throw expired();
      return resolveAudio(params, {
        cache,
        mode: getActiveMode(),
        extractorImpl: opts.preferComplete && extractorImpl
          ? (args, options) => extractorImpl(args, {...options, preferComplete:true, refreshMetadata:!!opts.forceRefresh})
          : extractorImpl,
        deezerExtractorImpl: activeDeezerExtractor,
        catalogImpl,
        timeoutMs: Math.max(1, deadline - Date.now()),
        forceRefresh: !!opts.forceRefresh,
        signal: combined,
      });
    };
    return priority(opts.download ? 'download' : 'resolve', !!opts.background, combined, run)
      .catch(err => {
        if (combined.reason?.name === 'TimeoutError') throw expired();
        throw err;
      });
  };

  // Caché de búsqueda en memoria (resultados, no audio). TTL 5 minutos, máx 200 entradas.
  const searchCache = new Map();
  const SEARCH_CACHE_TTL = 5 * 60 * 1000;
  const SEARCH_CACHE_MAX = 200;
  const searchCacheSet = (key, val) => {
    // Evicción LRU: si supera el límite, borrar la entrada más antigua.
    if (searchCache.size >= SEARCH_CACHE_MAX) {
      const oldest = searchCache.keys().next().value;
      searchCache.delete(oldest);
    }
    searchCache.set(key, val);
  };

  // ---- Metadatos ----
  registerMusicSearch(app, deps.musicSearchImpl);
  app.get('/api/search', async (req, res) => {
    const qRaw = String(req.query.q ?? '').trim();
    const cacheKey = `${qRaw}|${req.query.limit ?? ''}`;
    const cached = searchCache.get(cacheKey);
    if (cached && Date.now() - cached.at < SEARCH_CACHE_TTL) {
      res.setHeader('X-Cache', 'HIT');
      return res.json({ results: cached.results });
    }
    const doSearch = () => searchTracks(qRaw, {
      limit: req.query.limit,
      catalogImpl,
      deezerCatalogImpl: activeDeezerCatalog,
      timeoutMs: catalogTimeoutMs,
    });
    let results;
    try {
      results = await doSearch();
    } catch (err) {
      if (err instanceof MetadataError) return res.status(err.status).json({ error: err.message });
      // Primer fallo puede ser cold-start del cliente de YTMusic (la inicialización
      // tarda varios segundos). Reintentar una vez con una pausa más generosa: si el
      // cliente ya terminó de inicializar, el segundo intento funciona sin que el usuario
      // vea el error.
      try {
        await new Promise((r) => setTimeout(r, 2000));
        results = await doSearch();
      } catch (err2) {
        if (err2 instanceof MetadataError) return res.status(err2.status).json({ error: err2.message });
        return res.status(502).json({ error: 'El catálogo de YouTube Music no está disponible.' });
      }
    }
    const deduped = dedupeTracks(results);
    searchCacheSet(cacheKey, { results: deduped, at: Date.now() });
    if (statsRepo) {
      statsRepo.incr('searches').catch(() => {});
      // Trazabilidad por usuario (si viene autenticado): qué buscó y cuándo.
      if (qRaw && typeof statsRepo.recordSearch === 'function') {
        const uid = optionalUserId(req);
        if (uid) statsRepo.recordSearch(uid, qRaw).catch(() => {});
      }
    }
    res.setHeader('X-Cache', 'MISS');
    return res.json({ results: deduped });
  });

  // ---- Letras (YouTube Music nativo + lrclib filtrado + lyrics.ovh) ----
  // lrclib search devolvía el primer hit y a menudo la letra de OTRA canción.
  // Ahora se puntúa por artist/title/duration y se rechaza si no cuadra.
  const lyricsCache = new Map();
  const LYRICS_CACHE_MAX = 500;
  const lyricsCacheSet = (key, val) => {
    if (lyricsCache.size >= LYRICS_CACHE_MAX) {
      const oldest = lyricsCache.keys().next().value;
      lyricsCache.delete(oldest);
    }
    lyricsCache.set(key, val);
  };
  const withTimeout = (p, ms) => {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), ms);
    });
    return Promise.race([p,deadline]).finally(()=>clearTimeout(timer));
  };
  app.get('/api/lyrics', async (req, res) => {
    const artist = String(req.query.artist || '').trim();
    const title = String(req.query.title || '').trim();
    const album = String(req.query.album || '').trim();
    const duration = String(req.query.duration || '').trim();
    const id = String(req.query.id || '').trim();
    const syncOnly = String(req.query.sync || '') === '1';
    if (!artist || !title) return res.status(400).json({ error: 'Se requieren artist y title.' });

    const cleanTitle = cleanLyricQuery(title);
    const key = `${id || ''}|${artist}|${title}`.toLowerCase();
    const cached = lyricsCache.get(key);
    if (cached && Date.now() - cached.at < 7 * 86400000) {
      if (!syncOnly || cached.data.synced) return res.json(cached.data);
    }

    const head = { 'User-Agent': 'VelocityMusic/1.0 (personal use)' };
    const queryMeta = { artist, title: cleanTitle || title, duration };
    const finish = (data) => { lyricsCacheSet(key, { data, at: Date.now() }); return res.json(data); };

    const packFromCandidate = (c) => {
      if (!c) return null;
      const synced = c.syncedLyrics || c.synced || null;
      const plain = c.plainLyrics || c.plain || (synced ? plainFromSynced(synced) : null);
      if (!synced && !plain) return null;
      return { source: 'lrclib', synced: synced || null, plain: plain || null };
    };

    // GET exacto de lrclib (artist+title+duration) — más fiable que search.
    const lrcGet = (ms) => (async () => {
      try {
        const u = new URL('https://lrclib.net/api/get');
        u.searchParams.set('artist_name', artist);
        u.searchParams.set('track_name', cleanTitle || title);
        if (album) u.searchParams.set('album_name', album);
        if (duration) u.searchParams.set('duration', String(Math.round(Number(duration) || duration)));
        const r = await withTimeout(fetch(u, { headers: head }), ms);
        if (!r.ok) return null;
        const d = await r.json();
        if (!d || !(d.syncedLyrics || d.plainLyrics)) return null;
        // Aun el GET puede devolver basura: puntuar.
        const scored = pickBestLyricsCandidate(queryMeta, [d], 45);
        return scored ? packFromCandidate(scored.candidate) : null;
      } catch { return null; }
    })();

    // SEARCH de lrclib: ranking estricto, NUNCA arr[0] a ciegas.
    const lrcSearch = (ms) => (async () => {
      try {
        const u = new URL('https://lrclib.net/api/search');
        u.searchParams.set('q', `${cleanTitle || title} ${artist}`);
        const r = await withTimeout(fetch(u, { headers: head }), ms);
        if (!r.ok) return null;
        const arr = await r.json();
        if (!Array.isArray(arr) || !arr.length) return null;
        const picked = pickBestLyricsCandidate(queryMeta, arr, 55);
        return picked ? packFromCandidate(picked.candidate) : null;
      } catch { return null; }
    })();

    const bestLrc = async (ms) => {
      const [g, se] = await Promise.all([lrcGet(ms), lrcSearch(ms)]);
      // Preferir el que tenga synced y, a igualdad, el GET.
      if (g?.synced) return g;
      if (se?.synced) return se;
      return g || se || null;
    };

    // ── Modo sync: lrclib primero + YT Music native como fallback ──
    if (syncOnly) {
      const lrc = await bestLrc(15000);
      if (lrc?.synced) return finish(lrc);
      if (lrc?.plain) return finish({ ...lrc, synced: null });
      // Fallback: YT Music nativo (sin sync) como última opción
      const ytSync = (id && typeof lyricsByIdImpl === 'function')
        ? await withTimeout(lyricsByIdImpl(id), 6000).then((p) => (p && p.trim() ? p.trim() : null)).catch(() => null)
        : null;
      if (ytSync) return finish({ source: 'youtube-music', synced: null, plain: ytSync });
      return res.status(404).json({ error: 'Sin letra sincronizada.' });
    }

    // ── Modo completo: lrclib + YT nativo + ovh + fallbacks ──
    const ytP = (id && typeof lyricsByIdImpl === 'function')
      ? withTimeout(lyricsByIdImpl(id), 6000).then((p) => (p && p.trim() ? p.trim() : null)).catch(() => null)
      : Promise.resolve(null);

    const lrc = await bestLrc(8000);
    if (lrc?.synced) return finish(lrc);

    const yt = await ytP;
    if (yt) {
      if (lrc?.plain && lyricsOverlapRatio(yt, lrc.plain) < 0.35) {
        return finish({ source: 'youtube-music', synced: null, plain: yt });
      }
      return finish({ source: 'youtube-music', synced: null, plain: yt });
    }
    if (lrc?.plain) return finish(lrc);

    // Fallback 1: lyrics.ovh
    try {
      const r = await withTimeout(
        fetch(`https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(cleanTitle || title)}`, { headers: head }),
        5000
      );
      if (r.ok) {
        const d = await r.json();
        if (d?.lyrics?.trim()) return finish({ source: 'lyrics.ovh', synced: null, plain: d.lyrics.trim() });
      }
    } catch {}

    // Fallback 2: lrclib con búsqueda más amplia (solo track_name)
    try {
      const u = new URL('https://lrclib.net/api/search');
      u.searchParams.set('track_name', cleanTitle || title);
      u.searchParams.set('artist_name', artist);
      const r = await withTimeout(fetch(u, { headers: head }), 6000);
      if (r.ok) {
        const arr = await r.json();
        if (Array.isArray(arr) && arr.length) {
          const picked = pickBestLyricsCandidate(queryMeta, arr, 35);
          if (picked) { const packed = packFromCandidate(picked.candidate); if (packed) return finish(packed); }
        }
      }
    } catch {}

    // Fallback 3: lrclib solo título (sin artista)
    try {
      const u = new URL('https://lrclib.net/api/search');
      u.searchParams.set('track_name', cleanTitle || title);
      const r = await withTimeout(fetch(u, { headers: head }), 5000);
      if (r.ok) {
        const arr = await r.json();
        if (Array.isArray(arr) && arr.length) {
          const picked = pickBestLyricsCandidate(queryMeta, arr, 30);
          if (picked) { const packed = packFromCandidate(picked.candidate); if (packed) return finish(packed); }
        }
      }
    } catch {}

    return res.status(404).json({ error: 'Letra no encontrada.' });
  });

  // ---- Búsqueda combinada (canciones + álbumes + artistas) ----
  app.post('/api/lyrics/translate', requireAuth || ((_req, res) => res.status(503).json({ error: 'Autenticación no disponible.' })), createRateLimiter({ windowMs: 60000, max: 60 }), async (req, res) => {
    try { return res.json(await translateLyrics(req.body?.lines)); }
    catch (error) { return res.status(error.status || 503).json({ error: error.message }); }
  });

  app.get('/api/search/all', async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'Falta el parámetro q.' });
    if (typeof searchAllImpl !== 'function') return res.status(501).json({ error: 'No disponible.' });
    const doSearchAll = () => withTimeout(searchAllImpl(q, 20), 20000);
    let data;
    try {
      data = await doSearchAll();
    } catch {
      // Primer fallo puede ser cold-start del cliente de YTMusic. Reintentar una
      // vez con pausa generosa: si el cliente ya inicializó, el segundo intento
      // funciona de inmediato.
      try {
        await new Promise((r) => setTimeout(r, 2000));
        data = await doSearchAll();
      } catch {
        return res.status(502).json({ error: 'No se pudo buscar.' });
      }
    }
    if (statsRepo) {
      statsRepo.incr('searches').catch(() => {});
      if (typeof statsRepo.recordSearch === 'function') {
        const uid = optionalUserId(req);
        if (uid) statsRepo.recordSearch(uid, q).catch(() => {});
      }
    }
    return res.json(data);
  });

  app.get('/api/search/more', async (req, res) => {
    const q = String(req.query.q || '').trim();
    const type = String(req.query.type || '');
    const continuation = String(req.query.continuation || '');
    if (!q) return res.status(400).json({ error: 'Falta el parámetro q.' });
    if (!['songs', 'albums', 'artists'].includes(type)) return res.status(400).json({ error: 'Tipo de resultado inválido.' });
    if (!continuation || continuation.length > 8192) return res.status(400).json({ error: 'Cursor de resultados inválido.' });
    if (typeof searchMoreImpl !== 'function') return res.status(501).json({ error: 'Paginación no disponible.' });
    try {
      return res.json(await withTimeout(searchMoreImpl(q, type, continuation), 20000));
    } catch {
      return res.status(502).json({ error: 'No se pudieron cargar más resultados.' });
    }
  });

  // ---- Artista (perfil: top canciones + álbumes reales) ----
  // Artistas y álbumes duran 45 min. La radio se renueva con la vista previa.
  const detailCache = new Map();
  const DETAIL_CACHE_TTL = 45 * 60 * 1000;
  const DETAIL_CACHE_MAX = 150;
  const detailCacheSet = (key, val) => {
    if (detailCache.size >= DETAIL_CACHE_MAX) {
      const oldest = detailCache.keys().next().value;
      detailCache.delete(oldest);
    }
    detailCache.set(key, { data: val, at: Date.now() });
  };
  const detailCacheGet = (key, ttl = DETAIL_CACHE_TTL) => {
    const e = detailCache.get(key);
    if (e && Date.now() - e.at < ttl) return e.data;
    if (e) detailCache.delete(key);
    return null;
  };

  app.get('/api/artist', async (req, res) => {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'Se requiere id de artista.' });
    if (typeof artistImpl !== 'function') return res.status(501).json({ error: 'No disponible.' });
    const cacheKey = `artist:${id}`;
    const cached = detailCacheGet(cacheKey);
    if (cached) { res.setHeader('X-Cache', 'HIT'); return res.json(cached); }
    try {
      const data = await withTimeout(artistImpl(id), 12000);
      detailCacheSet(cacheKey, data);
      res.setHeader('X-Cache', 'MISS');
      return res.json(data);
    } catch {
      return res.status(502).json({ error: 'No se pudo obtener el artista.' });
    }
  });

  // ---- Álbum (metadatos + pistas reales) ----
  app.get('/api/album', async (req, res) => {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'Se requiere id de álbum.' });
    if (typeof albumImpl !== 'function') return res.status(501).json({ error: 'No disponible.' });
    const cacheKey = `album:${id}`;
    const cached = detailCacheGet(cacheKey);
    if (cached) { res.setHeader('X-Cache', 'HIT'); return res.json(cached); }
    try {
      const data = await withTimeout(albumImpl(id), 12000);
      // Un álbum sin ninguna pista suele ser una respuesta incompleta del
      // proveedor, no un resultado estable. No envenenar la caché durante
      // 45 minutos: el siguiente intento debe poder recuperarse.
      if (Array.isArray(data?.tracks) && data.tracks.length > 0) {
        detailCacheSet(cacheKey, data);
      }
      res.setHeader('X-Cache', 'MISS');
      return res.json(data);
    } catch {
      return res.status(502).json({ error: 'No se pudo obtener el álbum.' });
    }
  });

  // ---- Radio / relacionadas (reproducción tipo Spotify) ----
  app.get('/api/radio', async (req, res) => {
    const id = String(req.query.id || '').trim();
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 100));
    if (!id) return res.status(400).json({ error: 'Se requiere id de pista.' });
    if (typeof radioImpl !== 'function') return res.status(501).json({ error: 'No disponible.' });
    const mode = req.query.mode ?? 'all';
    if (!['all','popular','discover','deep-cuts'].includes(mode)) return res.status(400).json({error:'Filtro de radio inválido.'});
    const cacheKey = `radio:${id}:${limit}:${mode}`;
    const cached = detailCacheGet(cacheKey, 5 * 60 * 1000);
    if (cached) { res.setHeader('X-Cache', 'HIT'); return res.json(cached); }
    try {
      const tracks = await withTimeout(radioImpl(id, limit, mode), 20000);
      const result = { tracks: Array.isArray(tracks) ? tracks : [] };
      if (result.tracks.length) detailCacheSet(cacheKey, result);
      res.setHeader('X-Cache', 'MISS');
      return res.json(result);
    } catch {
      return res.status(502).json({ error: 'No se pudo obtener la radio.' });
    }
  });

  // ---- Resolución de audio (requiere JWT: fetch del cliente, no <audio>) ----
  const trackDuration = query => {
    const n = Number(query.durationSeconds);
    return Number.isFinite(n) && n > 0 ? {durationSeconds:n} : {};
  };
  const resolveHandler = async (req, res) => {
    const mode = getActiveMode();
    const stream = String(req.query.stream || '').trim() || undefined;
    const videoId = String(req.query.id || '').trim() || undefined;
    const quality = String(req.query.quality || '').trim() || undefined;
    // En modo degraded sin URL explícita: rechazar resolución de pista completa (14.5).
    if (!isFullResolutionAllowed(mode) && !stream) {
      return res.status(503).json({
        error: 'La resolución de pistas completas no está disponible actualmente.',
      });
    }
    try {
      const result = await doResolve({
        artist: req.query.artist,
        title: req.query.title,
        stream,
        videoId,
        quality,
        ...trackDuration(req.query),
      }, {background:true});
      if (result.status === 302) {
        firstBlock?.warm(result.url);
        void firstBlock?.complete?.(result.url, {videoId, quality}, {priority, background:true});
        return res.redirect(302, result.url);
      }
      // Degradado en tiempo de petición.
      return res.status(503).json({ error: result.message });
    } catch (err) {
      if (err instanceof ResolveError) return res.status(err.status).json({ error: err.message });
      return res.status(502).json({ error: 'No se pudo resolver el audio.' });
    }
  };
  if (requireAuth) {
    app.get('/api/resolve', requireAuth, resolveHandler);
  } else {
    // Sin userRepo (tests mínimos / modo sin auth): resolve cerrado por seguridad.
    app.get('/api/resolve', (_req, res) => res.status(503).json({ error: 'Auth no configurada.' }));
  }

  // ---- Firma de URL de stream (JWT → exp+sig para <audio src>) ----
  // El elemento media no envía Authorization; el cliente pide firma y monta la URL.
  if (requireAuth) {
    installStationRoutes(app, {
      secret:streamSecret, requireAuth, userRepo, revocationService, limiter:streamSignLimiter,
      enabled:()=>process.env.VELOCITY_CONTINUOUS_RADIO !== '0',
      radio:radioImpl && ((...args)=>withTimeout(radioImpl(...args),20000)),
    });
    app.get('/api/stream-sign', requireAuth, streamSignLimiter, (req, res) => {
      const artist = String(req.query.artist || '').trim();
      const title = String(req.query.title || '').trim();
      if (!artist || !title) {
        return res.status(400).json({ error: 'Se requieren artist y title.' });
      }
      const params = {
        artist,
        title,
        id: String(req.query.id || '').trim() || undefined,
        quality: String(req.query.quality || '').trim() || undefined,
        stream: String(req.query.stream || '').trim() || undefined,
        ...trackDuration(req.query),
      };
      const { exp, sig } = signStreamParams(params, streamSecret);
      return res.json({ exp, sig });
    });

    // Sign only the playback parameters. Resolving every item here would
    // compete with the current song and exhaust short-lived provider URLs.
    // Each entry is validated on its own: an invalid one signs as null at its
    // position and never discards the rest of the queue. Clients page longer
    // queues in windows of at most QUEUE_SIGN_MAX entries.
    const QUEUE_SIGN_MAX = 100;
    const queueText = value => typeof value === 'string' && value.trim() && value.length <= 250 && !/[\r\n]/.test(value);
    const queueTrackValid = t => Boolean(t) && typeof t === 'object' &&
      ['artist','title','id','quality'].every(k => queueText(t[k])) &&
      (t.stream == null || (typeof t.stream === 'string' && t.stream.length <= 1500 && !/[\r\n]/.test(t.stream)));
    app.post('/api/stream-sign/queue', requireAuth, streamSignLimiter, (req, res) => {
      const tracks = req.body?.tracks;
      if (!Array.isArray(tracks) || !tracks.length || tracks.length > QUEUE_SIGN_MAX) {
        return res.status(400).json({error:'Cola inválida.'});
      }
      const invalid = [];
      const signatures = tracks.map((t, index) => {
        if (!queueTrackValid(t)) {
          invalid.push(index);
          return null;
        }
        return signStreamParams({
          artist:t.artist.trim(), title:t.title.trim(), id:t.id.trim(), quality:t.quality.trim(),
          stream:t.stream?.trim() || undefined, ...trackDuration(t),
        }, streamSecret);
      });
      res.set('Cache-Control','no-store').json({signatures, invalid});
    });

    // Prepara reproducción: resuelve antes de arrancar <audio> y solo firma
    // una pista con fuente real. A diferencia de /api/stream-sign, expone una
    // causa tipada si yt-dlp no logra resolverla, evitando spinners sin fin.
    app.get('/api/playback/prepare', requireAuth, streamSignLimiter, async (req, res) => {
      const metric = playbackMetrics?.startPrepare();
      if (metric) {
        const finishMetric = () => metric.finish(res.statusCode);
        res.once('finish', finishMetric);
        res.once('close', finishMetric);
      }
      const mode = getActiveMode();
      const params = {
        artist: String(req.query.artist || '').trim(),
        title: String(req.query.title || '').trim(),
        id: String(req.query.id || '').trim() || undefined,
        quality: String(req.query.quality || '').trim() || undefined,
        stream: String(req.query.stream || '').trim() || undefined,
        ...trackDuration(req.query),
      };
      const playbackMode = String(req.query.playbackMode || 'proxy');
      if (!['proxy', 'direct-experimental', 'auto'].includes(playbackMode)) {
        return res.status(400).json({
          error: 'Modo de transporte de audio inválido.',
          code: 'INVALID_PLAYBACK_MODE',
          retryable: false,
        });
      }
      // El catálogo/frontend llaman al identificador `id`, pero el resolver
      // distingue explícitamente `videoId` para evitar una búsqueda textual
      // ambigua. Pasar el ID real permite detectar Premium y buscar una subida
      // alternativa de la misma canción con metadata verificada.
      params.videoId = params.id;
      if (!params.artist || !params.title) {
        return res.status(400).json({
          error: 'Se requieren artista y título para reproducir esta pista.',
          code: 'INVALID_TRACK_METADATA',
          retryable: false,
        });
      }
      if (!isFullResolutionAllowed(mode) && !params.stream) {
        const unavailableCode = extractorDiagnostics?.failureCode === 'YT_DLP_BINARY_BROKEN'
          ? 'YT_DLP_BINARY_BROKEN'
          : extractorDiagnostics?.probeStatus === 'timeout'
          ? 'YT_DIAGNOSTICS_TIMEOUT'
          : extractorDiagnostics?.available === false
            ? 'YT_DLP_UNAVAILABLE'
          : extractorDiagnostics?.javascriptRuntime?.configured === false
            ? 'YT_RUNTIME_UNAVAILABLE'
            : 'RESOLUTION_MODE_DEGRADED';
        const unavailableMessage = unavailableCode === 'YT_DIAGNOSTICS_TIMEOUT'
          ? 'El servidor no pudo verificar yt-dlp dentro del plazo. Vuelve a intentarlo en un momento.'
          : unavailableCode === 'YT_DLP_BINARY_BROKEN'
            ? (extractorDiagnostics?.failureMessage || 'El extractor no pudo iniciar: el binario yt-dlp está incompleto o no hay espacio temporal suficiente en el servidor.')
          : unavailableCode === 'YT_DLP_UNAVAILABLE'
            ? 'El servidor no puede ejecutar yt-dlp ahora mismo.'
          : unavailableCode === 'YT_RUNTIME_UNAVAILABLE'
            ? 'El runtime JavaScript necesario para resolver audio no está disponible en el servidor.'
            : 'El extractor de audio no está disponible en este servidor ahora mismo.';
        return res.status(503).json({
          error: unavailableMessage,
          code: unavailableCode,
          retryable: true,
        });
      }
      const background = ['download','prefetch','url-only'].includes(req.query.purpose);
      const recovery = req.query.purpose === 'recovery';
    // Reserve a second for transport and a typed response to the browser.
    const timeoutMs = Math.min(resolveTimeoutMs, background ? 18000 : PLAYBACK_START_MS - 1000);
      const abortController = new AbortController();
      const abortOnDisconnect = () => abortController.abort();
      const onResponseClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      req.once('aborted', abortOnDisconnect);
      res.once('close', onResponseClose);
      try {
        const result = await doResolve(params, {
          background, download:req.query.purpose === 'download', preferComplete: recovery || req.query.purpose === 'download',
          timeoutMs,
          forceRefresh: recovery || req.query.refresh === '1',
          signal: abortController.signal,
        });
        if (res.destroyed) return;
        if (result.status === 302) {
          const { exp, sig } = signStreamParams(params, streamSecret);
          const provider = result.provider || 'youtube';
          const proxyQuery = new URLSearchParams({ transport: '2' });
          for (const key of ['artist', 'title', 'id', 'quality', 'stream','durationSeconds']) {
            if (params[key]) proxyQuery.set(key, String(params[key]));
          }
          proxyQuery.set('exp', String(exp));
          proxyQuery.set('sig', sig);
          const prepared = {
            exp,
            sig,
            provider,
            proxyUrl: `/api/stream-proxy?${proxyQuery.toString()}`,
          };
          if (
            playbackMode !== 'proxy'
            && (provider !== 'youtube' || playbackMode === 'direct-experimental')
            && isTrustedDirectPlaybackUrl(result.url, provider)
            && new URL(result.url).searchParams.get('ip') === clientIpKey(req)
          ) {
            const directExpiresAt = directPlaybackExpiresAt(result.url);
            if (directExpiresAt) {
              prepared.directUrl = result.url;
              prepared.directExpiresAt = directExpiresAt;
            }
          }
          if (req.query.purpose !== 'download' && req.query.purpose !== 'url-only') {
            firstBlock?.warm(result.url, sig);
            void firstBlock?.complete?.(result.url, params, {priority, background:req.query.purpose === 'prefetch'});
          }
          return res.json(prepared);
        }
        if (result.errorCode === 'YT_DLP_BINARY_BROKEN' && typeof setActiveMode === 'function') {
          // No mantener /api/status en `full` si el binario dejó de iniciar
          // después del arranque. El refresco se hace en background para que
          // el usuario reciba la causa tipada sin añadir otra espera.
          void Promise.resolve(setActiveMode()).catch(() => {});
        }
        return res.status(503).json({
          error: result.message,
          code: result.errorCode || 'NO_PLAYABLE_SOURCE',
          retryable: result.retryable !== false,
        });
      } catch (err) {
        if (res.destroyed) return;
        if (err instanceof ResolveError) {
          return res.status(err.status).json({
            error: err.message,
            code: err.code || (err.status === 404 ? 'NO_PLAYABLE_SOURCE' : 'RESOLUTION_FAILED'),
            retryable: err.retryable !== false,
          });
        }
        return res.status(502).json({
          error: 'El servidor encontró un error al preparar esta pista.',
          code: 'PLAYBACK_PREPARE_FAILED',
          retryable: true,
        });
      } finally {
        req.removeListener('aborted', abortOnDisconnect);
        res.removeListener('close', onResponseClose);
      }
    });
  }

  // ---- Proxy de streaming (firma HMAC en query; NO rate-limit; NO gzip) ----
  const streamProxyHandler = createStreamProxyHandler({
    resolveUrl: (params, opts) => doResolve(params, opts),
    priority, firstBlock, fetchImpl,
    playbackMetrics,
  });
  app.get('/api/stream-proxy', (req, res, next) => {
    if (!verifyStreamParams(req.query, streamSecret)) {
      return res.status(401).json({ error: 'Enlace de stream inválido o caducado.' });
    }
    return streamProxyHandler(req, res, next);
  });

  // ---- Estado ----
  app.get('/api/status', (req, res) => {
    res.json({
      ...buildStatus({
        resolutionMode: getActiveMode(),
        cacheSize: cache.size(),
        uptime: (Date.now() - startTime) / 1000,
      }),
      extractor: extractorDiagnostics
        ? { ...extractorDiagnostics, load: getExtractorLoad() }
        : null,
      deezer: { ...app.locals.deezerStatus },
      ...(process.env.VELOCITY_STAGING === '1' && playbackMetrics
        ? {
          playbackDiagnostics: {
            ...playbackMetrics.snapshot(),
            process: {
              cpu: process.cpuUsage(),
              memory: process.memoryUsage(),
            },
          },
        }
        : {}),
    });
  });

  // ---- Calidades de audio disponibles ----
  app.get('/api/qualities', (req, res) => {
    res.json({
      qualities: [
        { id: 'high',   label: 'Alta (objetivo Opus ~160kbps)',  selector: 'bestaudio[acodec=opus]/bestaudio' },
        { id: 'medium', label: 'Media (objetivo ~128kbps)', selector: 'bestaudio[ext=m4a]/bestaudio' },
        { id: 'low',    label: 'Baja (~64kbps)',        selector: 'worstaudio' },
      ],
      default: 'medium',
    });
  });

  // ---- Asistente de configuración del extractor (yt-dlp) ----
  app.get('/api/setup/extractor', async (req, res) => {
    try {
      const status = await extractorStatus(extractorProbe);
      return res.json(status);
    } catch {
      return res.status(500).json({ error: 'No se pudo determinar el estado del extractor.' });
    }
  });

  app.post('/api/setup/extractor/install', adminLimiter, async (req, res) => {
    // SIEMPRE con ADMIN_KEY — este endpoint descarga y coloca un BINARIO en el
    // host, así que es el más sensible de la API. Antes el control se aplicaba
    // solo si `NODE_ENV === 'production'`: un despliegue que no exporta esa
    // variable (habitual en Docker/PaaS, y de hecho este .env no la define; la
    // fija el guardián) lo dejaba abierto a Internet. Fail-closed: sin
    // ADMIN_KEY configurada el endpoint queda deshabilitado, igual que el panel
    // de admin.
    const ADMIN_KEY_INSTALL = process.env.ADMIN_KEY || '';
    if (ADMIN_KEY_INSTALL.length < 8) {
      return res.status(503).json({ error: 'Instalación deshabilitada (ADMIN_KEY no configurada).' });
    }
    const keyCheck = checkAdminKey(req, ADMIN_KEY_INSTALL);
    if (!keyCheck.ok) return res.status(keyCheck.status).json({ error: keyCheck.error });
    if (typeof installExtractorImpl !== 'function') {
      return res.status(501).json({ error: 'La instalación automática no está disponible.' });
    }
    try {
      const result = await installExtractorImpl();
      if (result.installed && typeof setActiveMode === 'function') {
        await setActiveMode();
      }
      return res.json({ ...result, resolutionMode: getActiveMode() });
    } catch (err) {
      return res
        .status(500)
        .json({ error: 'Fallo durante la instalación.', detail: String(err.message || err) });
    }
  });

  // ---- Autenticación ----
  if (authService) {
    app.post('/api/auth/register', async (req, res) => {
      try {
        const user = await authService.register(req.body || {});
        // Correo de bienvenida (best-effort, no bloquea la respuesta).
        sendWelcomeEmail(user.email, user.displayName).catch(() => {});
        return res.status(201).json(user);
      } catch (err) {
        if (err instanceof AuthError) return res.status(err.status).json({ error: err.message });
        return res.status(500).json({ error: 'Error de registro.' });
      }
    });
    // ---- Modo invitado (cuenta anónima efímera) ----
    app.post('/api/auth/guest', async (req, res) => {
      try {
        const result = await authService.guest();
        if (observeAccess) observeAccess(req, authService.verifyToken(result.token)?.userId, 'guest');
        if (statsRepo) statsRepo.incr('logins').catch(() => {});
        return res.json(result);
      } catch (err) {
        if (err instanceof AuthError) return res.status(err.status).json({ error: err.message });
        return res.status(500).json({ error: 'No se pudo crear la sesión de invitado.' });
      }
    });
    app.post('/api/auth/login', async (req, res) => {
      try {
        const result = await authService.login(req.body || {});
        if (observeAccess) observeAccess(req, authService.verifyToken(result.token)?.userId, 'login');
        if (statsRepo) statsRepo.incr('logins').catch(() => {});
        return res.json(result);
      } catch (err) {
        if (err instanceof AuthError) return res.status(err.status).json({ error: err.message });
        return res.status(500).json({ error: 'Error de inicio de sesión.' });
      }
    });
    // ---- Inicio de sesión con Google (verifica el ID token con Google) ----
    const androidLogin = createAndroidLogin();
    const finishGoogle = async (req, res, email) => {
      const result = await authService.googleAuth({ email });
      if (observeAccess) observeAccess(req, authService.verifyToken(result.token)?.userId, 'google');
      if (statsRepo) statsRepo.incr('logins').catch(() => {});
      if (result.created) sendWelcomeEmail(result.email, result.displayName).catch(() => {});
      return res.set('Cache-Control', 'no-store').json(result);
    };
    app.post('/api/auth/android/exchange', async (req, res) => {
      const email = androidLogin.consume(req.body || {});
      if (!email) return res.status(400).json({ error: 'El enlace caducó o no corresponde a esta app. Vuelve a entrar con Google.' });
      try { return await finishGoogle(req, res, email); }
      catch { return res.status(502).json({ error: 'No se pudo iniciar la sesión. Intenta de nuevo.' }); }
    });
    app.post('/api/auth/google', async (req, res) => {
      const clientId = process.env.GOOGLE_CLIENT_ID;
      if (!clientId) return res.status(501).json({ error: 'Inicio con Google no está configurado.' });
      const credential = (req.body || {}).credential;
      if (!credential) return res.status(400).json({ error: 'Falta el token de Google.' });
      try {
        // Verificación con timeout + 1 reintento (red intermitente / tokeninfo lento).
        const verifyOnce = async () => {
          const ac = new AbortController();
          const t = setTimeout(() => ac.abort(), 12000);
          try {
            const r = await fetch(
              'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential),
              { signal: ac.signal },
            );
            if (!r.ok) return { ok: false, status: 401, error: 'Token de Google inválido.' };
            const p = await r.json();
            if (p.aud !== clientId) return { ok: false, status: 401, error: 'Token de Google no válido para esta app.' };
            if (!(p.email_verified === true || p.email_verified === 'true')) {
              return { ok: false, status: 401, error: 'El correo de Google no está verificado.' };
            }
            const email = String(p.email || '').trim().toLowerCase();
            if (!email) return { ok: false, status: 401, error: 'Google no devolvió un correo.' };
            return { ok: true, email };
          } finally {
            clearTimeout(t);
          }
        };
        let verified;
        try {
          verified = await verifyOnce();
        } catch {
          try {
            verified = await verifyOnce();
          } catch {
            return res.status(502).json({ error: 'No se pudo contactar a Google. Reintenta.' });
          }
        }
        if (!verified.ok) return res.status(verified.status).json({ error: verified.error });
        if (req.body.android === true) {
          const nonce = verifiedGoogleNonce(credential, verified.email, clientId);
          const code = androidLogin.issue(verified.email, nonce);
          if (!code) return res.status(400).json({ error: 'Reinicia el acceso desde Velocity para Android.' });
          return res.set('Cache-Control','no-store').json({ code });
        }
        return await finishGoogle(req, res, verified.email);
      } catch (err) {
        if (err instanceof AuthError) return res.status(err.status).json({ error: err.message });
        console.error('[auth/google]', err?.message || err);
        return res.status(502).json({ error: 'No se pudo verificar con Google.' });
      }
    });

    // ---- Logout: revocar el token actual ----
    // El cliente pasa su JWT en Authorization header. El servidor extrae el
    // `jti` y lo añade a la lista de revocados hasta su `exp`. A partir de
    // este momento, cualquier petición con ese token recibe 401.
    if (revocationService) {
      // Rate limiter dedicado para logout: 10 req / 5 min por IP. Cota cómoda
      // para uso legítimo (rara vez se hace logout más de 10 veces en 5 min)
      // pero mitiga abuso si un token filtrado se usa para llenar la tabla
      // revoked_tokens. Registrado inline para que CodeQL lo detecte.
      const logoutLimiter = createRateLimiter({ windowMs: 5 * 60_000, max: 10, message: 'Demasiados logout. Espera unos minutos.' });
      app.post('/api/auth/logout', logoutLimiter, requireAuth, async (req, res) => {
        try {
          await revocationService.revokeToken(req.jti, req.tokenExp);
          disconnectScreens(req.userId, req.jti);
          return res.json({ ok: true });
        } catch (err) {
          return res.status(500).json({ error: 'No se pudo cerrar la sesión.' });
        }
      });

      // ---- Logout all: invalidar TODOS los tokens del usuario ----
      // Establece `tokens_invalid_before = now()` en el user record. Cualquier
      // token (incluido el actual) con `iat < tokens_invalid_before` será
      // rechazado por requireAuth. El cliente debe re-loguearse.
      // Límite estricto: 5 req / 5 min — operación sensible que invalida
      // todas las sesiones del usuario, no debe poder spammearse.
      const logoutAllLimiter = createRateLimiter({ windowMs: 5 * 60_000, max: 5, message: 'Demasiados logout-all. Espera unos minutos.' });
      app.post('/api/auth/logout-all', logoutAllLimiter, requireAuth, async (req, res) => {
        try {
          await revocationService.revokeAllTokens(req.userId);
          disconnectScreens(req.userId);
          // Revocar también el token actual para feedback inmediato.
          await revocationService.revokeToken(req.jti, req.tokenExp);
          return res.json({ ok: true });
        } catch (err) {
          return res.status(500).json({ error: 'No se pudieron cerrar todas las sesiones.' });
        }
      });
    }
  }

  // ---- Perfil del usuario (protegido) ----
  if (requireAuth && authService) {
    app.get('/api/me', requireAuth, async (req, res) => {
      try { return res.json(await authService.getProfile(req.userId)); }
      catch (err) { if (err instanceof AuthError) return res.status(err.status).json({ error: err.message }); return res.status(500).json({ error: 'Error.' }); }
    });
    app.post('/api/me', requireAuth, async (req, res) => {
      try { return res.json(await authService.updateProfile(req.userId, req.body || {})); }
      catch (err) { if (err instanceof AuthError) return res.status(err.status).json({ error: err.message }); return res.status(500).json({ error: 'Error.' }); }
    });
    app.delete('/api/me', requireAuth, async (req, res) => {
      try {
        const result = await authService.deleteAccount(req.userId);
        disconnectScreens(req.userId);
        return res.json(result);
      }
      catch (err) { if (err instanceof AuthError) return res.status(err.status).json({ error: err.message }); return res.status(500).json({ error: 'Error.' }); }
    });
  }

  // ---- Biblioteca (protegida) ----
  // IMPORTANTE: las rutas con path literal (/api/playlists/saved) deben
  // registrarse ANTES de las rutas con parámetro (:id), o Express captura
  // "saved" como si fuera un id de playlist normal.
  if (requireAuth && savedPlaylistsRepo) {
    app.get('/api/playlists/saved', requireAuth, wrap(async (req, res) => {
      res.json({ playlists: await savedPlaylistsRepo.list(req.userId) });
    }));
    app.post('/api/playlists/saved', requireAuth, wrap(async (req, res) => {
      await savedPlaylistsRepo.add(req.userId, (req.body || {}).playlist);
      res.status(201).json({ ok: true });
    }));
    app.delete('/api/playlists/saved/:playlistId', requireAuth, wrap(async (req, res) => {
      await savedPlaylistsRepo.remove(req.userId, req.params.playlistId);
      res.json({ ok: true });
    }));
  }

  if (requireAuth && playlistService) {
    app.get('/api/playlists', requireAuth, wrap(async (req, res) => {
      res.json({ playlists: await playlistService.list(req.userId) });
    }, PlaylistError));
    app.post('/api/playlists', requireAuth, wrap(async (req, res) => {
      const id = await playlistService.create(req.userId, (req.body || {}).name);
      res.status(201).json({ id });
    }, PlaylistError));
    app.get('/api/playlists/:id', requireAuth, wrap(async (req, res) => {
      res.json({ tracks: await playlistService.getTracks(req.userId, req.params.id) });
    }, PlaylistError));
    app.post('/api/playlists/:id/tracks', requireAuth, wrap(async (req, res) => {
      await playlistService.addTrack(req.userId, req.params.id, (req.body || {}).trackId);
      res.status(201).json({ ok: true });
    }, PlaylistError));
    app.delete('/api/playlists/:id/tracks/:trackId', requireAuth, wrap(async (req, res) => {
      await playlistService.removeTrack(req.userId, req.params.id, req.params.trackId);
      res.json({ ok: true });
    }, PlaylistError));
    app.delete('/api/playlists/:id', requireAuth, wrap(async (req, res) => {
      await playlistService.delete(req.userId, req.params.id);
      res.json({ ok: true });
    }, PlaylistError));
    app.post('/api/playlists/import', requireAuth, wrap(async (req, res) => {
      const { url } = req.body;
      if (!url) {
        return res.status(400).json({ error: 'La URL de la playlist es obligatoria.' });
      }
      const playlistId = extractPlaylistId(url);
      if (!playlistId) {
        return res.status(400).json({ error: 'URL de playlist inválida.' });
      }
      try {
        const load = deps.musicSearchImpl || (await import('./extractors/ytmusic.js')).musicSearch;
        const page = await load('playlist',{id:playlistId,hl:'es',gl:'US'},AbortSignal.timeout(15000));
        res.json({name:page.name || 'Playlist importada',tracks:page.tracks});
      } catch (err) {
        console.error('Error importing playlist:', err?.name || 'error');
        res.status(502).json({ error: 'No se pudo obtener la información de la playlist de YouTube Music.' });
      }
    }));
  }

  if (requireAuth && favoritesService) {
    app.get('/api/favorites', requireAuth, wrap(async (req, res) => {
      res.json({ favorites: await favoritesService.list(req.userId) });
    }, FavoritesError));
    app.post('/api/favorites', requireAuth, wrap(async (req, res) => {
      res.json(await favoritesService.add(req.userId, (req.body || {}).trackId));
    }, FavoritesError));
    app.delete('/api/favorites/:trackId', requireAuth, wrap(async (req, res) => {
      res.json(await favoritesService.remove(req.userId, req.params.trackId));
    }, FavoritesError));
  }

  if (requireAuth && historyService) {
    app.get('/api/history', requireAuth, wrap(async (req, res) => {
      res.json({ history: await historyService.list(req.userId) });
    }, HistoryError));
    app.post('/api/history', requireAuth, wrap(async (req, res) => {
      if (statsRepo) statsRepo.incr('plays').catch(() => {});
      if (userRepo && typeof userRepo.recordPlay === 'function') userRepo.recordPlay(req.userId).catch(() => {});
      const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
      const { trackId, playedAt } = req.body || {};
      const at = Number.isSafeInteger(playedAt) && playedAt > 0 && playedAt <= Date.now() ? playedAt : undefined;
      res.status(201).json(await historyService.record(req.userId, trackId, at, userAgent));
    }, HistoryError));
  }

  // ---- Álbumes guardados en biblioteca (protegido) ----
  if (requireAuth && savedAlbumsRepo) {
    app.get('/api/albums/saved', requireAuth, wrap(async (req, res) => {
      res.json({ albums: await savedAlbumsRepo.list(req.userId) });
    }));
    app.post('/api/albums/saved', requireAuth, wrap(async (req, res) => {
      await savedAlbumsRepo.add(req.userId, (req.body || {}).album);
      res.status(201).json({ ok: true });
    }));
    app.delete('/api/albums/saved/:albumId', requireAuth, wrap(async (req, res) => {
      await savedAlbumsRepo.remove(req.userId, req.params.albumId);
      res.json({ ok: true });
    }));
  }

  // ---- Salud de la base de datos (público) ----
  app.get('/api/health', async (req, res) => {
    const result = healthSvc
      ? await healthSvc(startTime)
      : { status: 'ok', db: 'n/a', latencyMs: null, uptime: Math.floor((Date.now() - startTime) / 1000) };
    return res.status(result.db === 'red' ? 503 : 200).json(result);
  });

  // ---- Eventos de trazabilidad ----
  const eventLimiter20 = createRateLimiter({ windowMs: 60_000, max: 20 });
  const eventLimiter10 = createRateLimiter({ windowMs: 60_000, max: 10 });

  app.post('/api/events/playback-error', eventLimiter20, async (req, res) => {
    const body = req.body || {};
    if (!body.trackId)   return res.status(400).json({ error: 'Falta el campo "trackId".' });
    if (!body.errorCode) return res.status(400).json({ error: 'Falta el campo "errorCode".' });
    playbackMetrics?.recordPlaybackError(body.errorCode);
    const userId = optionalUserId(req);
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
    if (errorRepo) {
      await errorRepo.recordError({ userId, trackId: body.trackId, errorCode: body.errorCode, errorMessage: body.errorMessage || '', userAgent }).catch(() => {});
      if (userId) errorRepo.checkAndFlagUser(userId).catch(() => {});
    }
    return res.status(201).json({ ok: true });
  });

  if (requireAuth && sessionRepo) {
    app.post('/api/events/session-start', requireAuth, eventLimiter10, wrap(async (req, res) => {
      const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
      const id = await sessionRepo.startSession({ userId: req.userId, userAgent });
      res.status(201).json({ ok: true, sessionId: id });
    }));
    app.post('/api/events/session-end', requireAuth, eventLimiter10, wrap(async (req, res) => {
      const result = await sessionRepo.endSession(req.userId);
      if (!result) return res.status(409).json({ error: 'No hay sesión activa que cerrar.' });
      res.json({ ok: true, durationSeconds: result.duration_seconds });
    }));
  }

  // ---- Sincronización completa de biblioteca ----
  if (requireAuth && syncSvc) {
    app.get('/api/sync/library', requireAuth, wrap(async (req, res) => {
      const library = await withTimeout(syncSvc.getLibrary(req.userId), 10_000);
      res.json(library);
    }));
    app.post('/api/sync/library', requireAuth, wrap(async (req, res) => {
      const result = await withTimeout(syncSvc.pushLibrary(req.userId, req.body || {}), 10_000);
      res.json(result);
    }));
  }

  // ---- Metadatos de pistas (sincronización entre dispositivos) ----
  // El frontend sube los metadatos de las pistas que el usuario reproduce,
  // guarda o añade a playlists, y los descarga (hidrata) en cualquier otro
  // dispositivo para renderizar su biblioteca sin depender de la caché local.
  if (requireAuth && trackMetaRepo) {
    app.post('/api/tracks', requireAuth, wrap(async (req, res) => {
      const rows = Array.isArray(req.body?.tracks) ? req.body.tracks.slice(0,500) : [];
      // Never trust a client-supplied ATV flag or artist name for a shared record.
      // Batch imports use observed catalog rows. Unseen IDs are resolved on read.
      const tracks = await Promise.all(rows.map(async t=>{
        if (typeof t?.id !== 'string') return null;
        if (!/^[\w-]{11}$/.test(t?.id)) return t;
        if (!songByIdImpl || (t.type && t.type !== 'song')) return null;
        const canonical = await withTimeout(songByIdImpl(t.id,{cachedOnly:rows.length>5}),4500).catch(()=>null);
        return canonical?.id === t.id ? canonical : null;
      }));
      await trackMetaRepo.upsertMany(tracks.filter(writableMetadata));
      res.status(201).json({ ok: true });
    }));
    app.get('/api/tracks', requireAuth, wrap(async (req, res) => {
      const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 300);
      if (!ids.length) return res.json({ tracks: [] });
      const found = await trackMetaRepo.getMany(ids);
      const foundIds = new Set(found.map((t) => t.id));
      // Recuperación: los IDs que no tenemos guardados, intentar resolverlos por
      // el catálogo (best-effort) y guardarlos para la próxima vez.
      const missing = ids.filter((id) => !foundIds.has(id));
      if (missing.length && typeof songByIdImpl === 'function') {
        const resolved = await Promise.all(
          missing.slice(0, 40).map((id) => withTimeout(songByIdImpl(id), 8000).catch(() => null)),
        );
        const ok = resolved.filter((t,i) => t?.id === missing[i] && t.title && writableMetadata(t));
        if (ok.length) { await trackMetaRepo.upsertMany(ok); found.push(...ok); }
      }
      res.json({ tracks: found });
    }));
  }

  // ---- Panel de trazabilidad / métricas (protegido por clave) ----
  // Uso: GET /api/admin/stats?key=TU_ADMIN_KEY
  // La clave se define con la variable de entorno ADMIN_KEY. SIN default: si no
  // está configurada, el panel queda DESHABILITADO (no se expone con clave débil).
  const ADMIN_KEY = process.env.ADMIN_KEY || '';
  const ADMIN_ENABLED = ADMIN_KEY.length >= 8;
  if (statsRepo && !ADMIN_ENABLED) {
    app.get('/api/admin/stats', (req, res) => res.status(503).json({ error: 'Panel de administración deshabilitado (ADMIN_KEY no configurada).' }));
  }
  if (statsRepo && ADMIN_ENABLED) {
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fmtDate = (t) => t ? new Date(t).toLocaleString('es') : '—';
    const STYLE = `body{font-family:system-ui,sans-serif;background:#04060a;color:#f4f7fb;margin:0;padding:24px}a{color:#10d9a0;text-decoration:none}a:hover{text-decoration:underline}
      h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:26px 0 10px;color:#cdd6e2}.sub{color:#8b97a8;margin:0 0 20px;font-size:13px}
      .cards{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:20px}.card{background:#10151e;border:1px solid #ffffff14;border-radius:14px;padding:16px 20px;min-width:120px}
      .card .n{font-size:28px;font-weight:800;color:#10d9a0}.card .l{font-size:11px;color:#8b97a8;text-transform:uppercase;letter-spacing:1px;margin-top:4px}
      table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:9px 12px;border-bottom:1px solid #ffffff10;vertical-align:top}th{color:#8b97a8;font-size:11px;text-transform:uppercase;letter-spacing:1px}
      input{background:#10151e;border:1px solid #ffffff20;border-radius:10px;padding:8px 12px;color:#f4f7fb;font-size:13px;width:280px;margin-bottom:14px}
      .tag{display:inline-block;font-size:10px;font-weight:700;padding:2px 8px;border-radius:20px;background:#1b2230;color:#8b97a8}.guest{background:#3a2a10;color:#e0a458}`;
    const page = (title, body) => `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;

    app.get('/api/admin/stats', wrap(async (req, res) => {
      const keyCheck = checkAdminKey(req, ADMIN_KEY);
      if (!keyCheck.ok) return res.status(keyCheck.status).json({ error: keyCheck.error });
      const wantsHtml = String(req.query.html || '') === '1' || (req.headers.accept || '').includes('text/html');
      const userParam = String(req.query.user || '').trim();

      // ── Vista detalle de un usuario ──
      if (userParam) {
        const act = (typeof statsRepo.userActivity === 'function') ? await statsRepo.userActivity(userParam, 200) : null;
        if (!act) { if (!wantsHtml) return res.status(404).json({ error: 'Usuario no encontrado.' }); return res.status(404).send(page('No encontrado', '<p>Usuario no encontrado.</p>')); }
        if (!wantsHtml) return res.json(act);
        const u = act.user;
        const top = act.topTracks.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.title || t.trackId)}</td><td>${esc(t.artist)}</td><td>${t.count}</td></tr>`).join('') || '<tr><td colspan="4">Sin datos.</td></tr>';
        const plays = act.plays.map((p) => `<tr><td>${esc(p.title || p.trackId)}</td><td>${esc(p.artist)}</td><td>${fmtDate(p.at)}</td></tr>`).join('') || '<tr><td colspan="3">Sin reproducciones.</td></tr>';
        const searches = act.searches.map((s) => `<tr><td>${esc(s.q)}</td><td>${fmtDate(s.at)}</td></tr>`).join('') || '<tr><td colspan="2">Sin búsquedas.</td></tr>';
        return res.setHeader('Content-Type', 'text/html; charset=utf-8').send(page(`Usuario · ${u.email}`, `
          <p class="sub"><a href="/api/admin/stats?html=1">← Volver</a></p>
          <h1>${esc(u.displayName || u.email)} ${u.isGuest ? '<span class="tag guest">invitado</span>' : ''}</h1>
          <p class="sub">${esc(u.email)} · registrado ${fmtDate(u.createdAt)}</p>
          <div class="cards">
            <div class="card"><div class="n">${u.loginCount}</div><div class="l">Inicios de sesión</div></div>
            <div class="card"><div class="n">${u.playCount}</div><div class="l">Reproducciones</div></div>
            <div class="card"><div class="n">${act.searches.length}</div><div class="l">Búsquedas (recientes)</div></div>
            <div class="card"><div class="n">${fmtDate(u.lastActive || u.lastLogin)}</div><div class="l">Última actividad</div></div>
          </div>
          <h2>Top canciones</h2>
          <table><thead><tr><th>#</th><th>Canción</th><th>Artista</th><th>Veces</th></tr></thead><tbody>${top}</tbody></table>
          <h2>Reproducciones recientes</h2>
          <table><thead><tr><th>Canción</th><th>Artista</th><th>Cuándo</th></tr></thead><tbody>${plays}</tbody></table>
          <h2>Búsquedas recientes</h2>
          <table><thead><tr><th>Búsqueda</th><th>Cuándo</th></tr></thead><tbody>${searches}</tbody></table>`));
      }

      // ── Vista general ──
      const data = await statsRepo.summary();
      if (!wantsHtml) return res.json(data);
      const rows = data.users.map((u) => {
        const ident = encodeURIComponent(u.id || u.email);
        return `<tr><td><a href="/api/admin/stats?html=1&user=${ident}">${esc(u.email)}</a> ${u.isGuest ? '<span class="tag guest">invitado</span>' : ''}</td><td>${esc(u.displayName || '')}</td><td>${u.loginCount}</td><td>${u.playCount}</td><td>${fmtDate(u.lastActive || u.lastLogin)}</td><td>${u.createdAt ? new Date(u.createdAt).toLocaleDateString('es') : '—'}</td></tr>`;
      }).join('');
      return res.setHeader('Content-Type', 'text/html; charset=utf-8').send(page('Velocity · Trazabilidad', `
        <h1>VELOCITY MUSIC · Trazabilidad</h1><p class="sub">Actualizado: ${new Date().toLocaleString('es')} · toca un correo para ver su detalle · <em>tip: usa el header <code>X-Admin-Key</code> en vez de <code>?key=</code></em></p>
        <div class="cards">
          <div class="card"><div class="n">${data.totals.registeredUsers}</div><div class="l">Usuarios</div></div>
          <div class="card"><div class="n">${data.totals.logins}</div><div class="l">Inicios de sesión</div></div>
          <div class="card"><div class="n">${data.totals.plays}</div><div class="l">Reproducciones</div></div>
          <div class="card"><div class="n">${data.totals.searches}</div><div class="l">Búsquedas</div></div>
        </div>
        <input id="f" placeholder="Filtrar por correo…" oninput="for(const r of document.querySelectorAll('tbody tr')){r.style.display=r.innerText.toLowerCase().includes(this.value.toLowerCase())?'':'none'}" />
        <table><thead><tr><th>Email</th><th>Nombre</th><th>Logins</th><th>Reprod.</th><th>Última actividad</th><th>Registrado</th></tr></thead><tbody>${rows || '<tr><td colspan="6">Sin usuarios aún.</td></tr>'}</tbody></table>`));
    }));
  }

  // ---- Now Playing: sincronizacion en tiempo real entre dispositivos ----
  if (requireAuth && nowPlayingSvc) {
    app.post('/api/now-playing', requireAuth, (req, res) => {
      const body = req.body || {};
      nowPlayingSvc.update(req.userId, {
        trackId: String(body.trackId || '').slice(0, 200),
        title: String(body.title || '').slice(0, 300),
        artist: String(body.artist || '').slice(0, 300),
        cover: (typeof body.cover === 'string' && (body.cover.startsWith('data:') || body.cover.startsWith('blob:'))) ? '' : (body.cover || ''),
        position: Number(body.position) || 0,
        duration: Number(body.duration) || 0,
        playing: !!body.playing,
        deviceName: String(body.deviceName || '').slice(0, 100),
        quality: String(body.quality || '').slice(0, 20),
      });
      res.json({ ok: true });
    });
    app.get('/api/now-playing', requireAuth, (req, res) => {
      res.json({ nowPlaying: nowPlayingSvc.get(req.userId) });
    });
    // SSE: EventSource no puede enviar Authorization header, aceptar token por query param.
    // NOTA: pasar tokens por query param los expone en access logs y Referer.
    // EventSource (nativo del navegador) no soporta headers personalizados, así
    // que esta es la única opción para SSE estándar. Alternativas futuras:
    //   - WebSocket con header Authorization
    //   - EventSource polyfill que use fetch + ReadableStream
    // Por ahora: logueamos warning la primera vez por sesión para que el
    // operador tenga visibilidad de la exposición.
    // Rate limit: 30 conexiones/min por IP — cota holgada para uso legítimo
    // (típicamente 1-2 SSE por cliente) pero mitiga connection flooding.
    let sseQueryTokenWarned = false;
    const sseLimiter = createRateLimiter({ windowMs: 60_000, max: 30, message: 'Demasiadas conexiones SSE. Espera un minuto.' });
    app.get('/api/now-playing/events', sseLimiter, async (req, res, next) => {
      // Preferir Authorization header si viene (algunos clientes custom lo envían).
      const authHeader = req.headers.authorization || '';
      if (authHeader.startsWith('Bearer ')) {
        const result = authService.verifyToken(authHeader.slice(7));
        if (result) {
          if (userRepo) {
            try {
              const user = await userRepo.findById(result.userId);
              if (!user) return res.status(401).json({ error: 'Sesión expirada.' });
            } catch { return res.status(401).json({ error: 'No se pudo verificar la sesión.' }); }
          }
          req.userId = result.userId;
          return next();
        }
      }
      // Fallback: token por query param (legacy EventSource).
      const queryToken = req.query.token;
      if (queryToken) {
        if (!sseQueryTokenWarned) {
          console.warn(
            '[security] SSE /api/now-playing/events autenticado por query param. ' +
            'El token queda expuesto en access logs y Referer. ' +
            'Considerar migrar a WebSocket o polyfill EventSource con fetch.',
          );
          sseQueryTokenWarned = true;
        }
        const result = authService.verifyToken(queryToken);
        if (result) {
          if (userRepo) {
            try {
              const user = await userRepo.findById(result.userId);
              if (!user) return res.status(401).json({ error: 'Sesión expirada.' });
            } catch { return res.status(401).json({ error: 'No se pudo verificar la sesión.' }); }
          }
          req.userId = result.userId;
          return next();
        }
      }
      return requireAuth(req, res, next);
    }, (req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      const cleanup = nowPlayingSvc.subscribe(req.userId, res);
      const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 30000);
      // Cierre proactivo antes del límite duro de Cloudflare (~100s en conexiones
      // por túnel). Sin esto, la conexión muere por 524 (timeout del edge) en vez
      // de un cierre limpio — el 524 aparece como error feo en consola aunque el
      // cliente reconecta igual. Cerrando nosotros a los 45s, el cliente recibe
      // un cierre normal de stream y reconecta via su lógica existente (onerror
      // -> reconnect en 3s), sin que Cloudflare llegue a intervenir.
      const proactiveClose = setTimeout(() => {
        clearInterval(hb);
        try { res.end(); } catch {}
      }, 45000);
      req.on('close', () => { cleanup(); clearInterval(hb); clearTimeout(proactiveClose); });
    });
  }

  // ---- Presencia en tiempo real (Admin_Key) ----
  if (ADMIN_ENABLED && sessionRepo) {
    app.get('/api/admin/presence', async (req, res) => {
      const keyCheck = checkAdminKey(req, ADMIN_KEY);
      if (!keyCheck.ok) return res.status(keyCheck.status).json({ error: keyCheck.error });
      try {
        const users = await sessionRepo.listActive(500);
        return res.json({ users });
      } catch { return res.status(502).json({ error: 'No se pudo obtener la presencia.' }); }
    });
  }

  // ---- Alertas de errores de reproducción (Admin_Key) ----
  if (ADMIN_ENABLED && errorRepo) {
    app.get('/api/admin/alerts', async (req, res) => {
      const keyCheck = checkAdminKey(req, ADMIN_KEY);
      if (!keyCheck.ok) return res.status(keyCheck.status).json({ error: keyCheck.error });
      try {
        const alerts = await errorRepo.listActiveAlerts();
        return res.json({ alerts });
      } catch { return res.status(502).json({ error: 'No se pudo obtener las alertas.' }); }
    });
    app.post('/api/admin/alerts/:alertId/resolve', async (req, res) => {
      const keyCheck = checkAdminKey(req, ADMIN_KEY);
      if (!keyCheck.ok) return res.status(keyCheck.status).json({ error: keyCheck.error });
      try {
        const ok = await errorRepo.resolveAlert(req.params.alertId);
        return ok ? res.json({ ok: true }) : res.status(404).json({ error: 'Alerta no encontrada o ya resuelta.' });
      } catch { return res.status(502).json({ error: 'No se pudo resolver la alerta.' }); }
    });
  }

  // ── Manejador de errores global (último middleware) ──
  // Cubre lo que `wrap()` no envuelve: throws sincrónicos, `next(err)` y
  // middleware. Sin esto, Express responde con su página de error por defecto
  // (que en desarrollo incluye el stack) y no queda registro propio.
  // La firma de 4 argumentos es obligatoria para que Express lo reconozca.
  app.use((err, req, res, next) => {
    // Se respeta el estado que trae el error (express.json marca 400 en un body
    // malformado): convertirlo en 500 mentiría al cliente y ocultaría que el
    // fallo es suyo. Solo se registra a partir de 500 — un 4xx es ruido de log.
    const declared = Number(err?.status ?? err?.statusCode);
    const status = Number.isInteger(declared) && declared >= 400 && declared < 600
      ? declared
      : 500;
    if (status >= 500) logServerError({ method: req.method, path: req.path, status, err });
    // Si el cuerpo ya empezó a enviarse (p. ej. fallo durante un pipe), no se
    // puede reescribir la respuesta: delegar al manejador por defecto.
    if (res.headersSent) return next(err);
    return res.status(status).json({
      error: status >= 500 ? 'Error interno.' : 'Solicitud inválida.',
    });
  });

  return app;
}

/** Indica si un valor es una configuración/registro Deezer seguro de inspeccionar. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const SAFE_DEEZER_METRICS = Object.freeze([
  'deezer_resolution_success_total',
  'deezer_resolution_duration_seconds',
  'deezer_cache_hit_ratio',
  'deezer_auth_token_expiry_seconds',
  'deezer_api_error_by_type',
]);

/**
 * Takes a local metrics snapshot only. It deliberately whitelists metric names
 * and scalar fields, so status can never serialize ARL, tokens, URLs, or error
 * objects supplied by a provider. No provider/network method is invoked here.
 */
function readDeezerStatistics(...sources) {
  for (const source of sources) {
    if (!isObject(source)) continue;
    let snapshot = source;
    try {
      if (typeof source.getAll === 'function') snapshot = source.getAll();
      else if (typeof source.getMetrics === 'function') snapshot = source.getMetrics();
    } catch {
      continue;
    }
    if (!isObject(snapshot)) continue;

    const result = {};
    for (const name of SAFE_DEEZER_METRICS) {
      if (!Object.prototype.hasOwnProperty.call(snapshot, name)) continue;
      const value = snapshot[name];
      if (name === 'deezer_resolution_duration_seconds') {
        const histogram = pickFiniteFields(value, ['count', 'sum', 'min', 'max', 'average']);
        if (isObject(value) && isObject(value.buckets)) {
          const buckets = {};
          for (const [bucket, count] of Object.entries(value.buckets)) {
            if (Number.isFinite(Number(count))) buckets[String(bucket)] = Number(count);
          }
          if (Object.keys(buckets).length > 0) histogram.buckets = buckets;
        }
        result[name] = histogram;
      } else if (name === 'deezer_api_error_by_type') {
        const errors = {};
        if (isObject(value)) {
          for (const [type, count] of Object.entries(value)) {
            if (Number.isFinite(Number(count))) errors[String(type).slice(0, 64)] = Number(count);
          }
        }
        result[name] = errors;
      } else if (Number.isFinite(Number(value))) {
        result[name] = Number(value);
      }
    }
    if (Object.keys(result).length > 0) return result;
  }
  return null;
}

function pickFiniteFields(value, fields) {
  const result = {};
  if (!isObject(value)) return result;
  for (const field of fields) {
    if (Number.isFinite(Number(value[field]))) result[field] = Number(value[field]);
    else if (value[field] === null) result[field] = null;
  }
  return result;
}

/** Envuelve un handler async mapeando errores tipados a su código HTTP. */
function wrap(handler, ErrorType) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (ErrorType && err instanceof ErrorType) {
        return res.status(err.status).json({ error: err.message });
      }
      // Error NO previsto: registrar antes de responder. La respuesta al cliente
      // no cambia (sin detalles internos), pero deja de perderse la causa.
      logServerError({ method: req.method, path: req.path, status: 500, err });
      return res.status(500).json({ error: 'Error interno.' });
    }
  };
}

/** Quita pistas duplicadas (misma canción subida varias veces) por artista+título. */
function dedupeTracks(tracks) {
  const seen = new Set();
  const out = [];
  for (const t of tracks || []) {
    const norm = `${(t.artist || '').toLowerCase().trim()}|${(t.title || '').toLowerCase().replace(/\s*[\(\[].*$/, '').trim()}`;
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(t);
  }
  return out;
}
