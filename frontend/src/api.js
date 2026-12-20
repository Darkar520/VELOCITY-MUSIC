import { request as requestWithConnection, isManualOffline } from './store/connectionStore.js';
import { clearAndroidLogin } from './androidLogin.js';
import { usesNativeAudio } from './installPlatform.js';
import { PLAYBACK_START_MS } from '../../shared/playbackBudget.js';
// Cliente del backend de Velocity Music.
// En desarrollo, Vite hace proxy de /api -> http://localhost:3000 (ver vite.config.js).
// En producción, el backend sirve este frontend como estático, así que /api es el mismo origen.
import { compatiblePlaybackQuality } from './audio/playbackFormat.js';
import { forDownload } from './audio/streamPurpose.js';

let token = localStorage.getItem('velocity.token') || null;
let authGeneration = 0;
const requestSessions = new WeakMap();

async function networkRequest(input, options) {
  const generation = authGeneration;
  const response = await requestWithConnection(input, options);
  if (response && options?.headers?.Authorization) requestSessions.set(response, generation);
  return response;
}

export function setToken(t) {
  if (t) localStorage.setItem('velocity.token', t);
  else localStorage.removeItem('velocity.token');
  clearAndroidLogin();
  if (token !== t) authGeneration += 1;
  token = t;
}
export function getToken() {
  return token;
}
export function getAuthGeneration() {
  return authGeneration;
}
export function isAuthed() {
  return !!token;
}

function authHeaders() {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

// The backend signs at most 100 entries per request.
const QUEUE_SIGN_PAGE = 50;
const QUEUE_SIGN_PAGE_TIMEOUT_MS = 10000;

const DIRECT_SESSION_FAILURE_KEY = 'velocity.directPlaybackSessionFailures';
const DIRECT_URL_EXPIRY_MARGIN_SECONDS = 15;
const DIRECT_PROVIDER_HOSTS = {
  youtube: /(?:^|\.)googlevideo\.com$/i,
  deezer: /(?:^|\.)dzcdn\.net$/i,
};

function directProviderForUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value, location.href);
    if (url.protocol !== 'https:') return null;
    return Object.entries(DIRECT_PROVIDER_HOSTS)
      .find(([, pattern]) => pattern.test(url.hostname))?.[0] || null;
  } catch { return null; }
}

function isDirectPlaybackBlocked(provider) {
  if (!Object.prototype.hasOwnProperty.call(DIRECT_PROVIDER_HOSTS, provider)) return false;
  try {
    const saved = JSON.parse(sessionStorage.getItem(DIRECT_SESSION_FAILURE_KEY) || '{}');
    return saved[provider] === true;
  } catch { return false; }
}

function rememberDirectPlaybackFailure(provider) {
  if (!Object.prototype.hasOwnProperty.call(DIRECT_PROVIDER_HOSTS, provider)) return false;
  try {
    const saved = JSON.parse(sessionStorage.getItem(DIRECT_SESSION_FAILURE_KEY) || '{}');
    sessionStorage.setItem(DIRECT_SESSION_FAILURE_KEY, JSON.stringify({ ...saved, [provider]: true }));
    return true;
  } catch { return false; }
}

function clearDirectPlaybackFailure(provider) {
  if (!Object.prototype.hasOwnProperty.call(DIRECT_PROVIDER_HOSTS, provider)) return false;
  try {
    const saved = JSON.parse(sessionStorage.getItem(DIRECT_SESSION_FAILURE_KEY) || '{}');
    delete saved[provider];
    if (Object.keys(saved).length) sessionStorage.setItem(DIRECT_SESSION_FAILURE_KEY, JSON.stringify(saved));
    else sessionStorage.removeItem(DIRECT_SESSION_FAILURE_KEY);
  } catch { /* Storage can be disabled; direct playback remains available to try. */ }
  return true;
}

function playbackUrlForMode(entry, playbackMode, now = Date.now()) {
  const proxyUrl = entry?.proxyUrl || entry?.url || null;
  if (usesNativeAudio()) return proxyUrl;
  const directExpiresAt = Number(entry?.directExpiresAt);
  const directAvailable = entry?.directUrl
    && directProviderForUrl(entry.directUrl) === entry.directProvider
    && Number.isFinite(directExpiresAt)
    && directExpiresAt > Math.floor(now / 1000) + DIRECT_URL_EXPIRY_MARGIN_SECONDS;
  const prefersDirect = playbackMode === 'direct-experimental'
    || (playbackMode === 'auto' && directAvailable && !isDirectPlaybackBlocked(entry.directProvider));
  return prefersDirect && directAvailable ? entry.directUrl : proxyUrl;
}

let _onUnauthorized = null;
export function setOnUnauthorized(fn) { _onUnauthorized = fn; }

async function jsonOrThrow(res, signal) {
  // Leer como texto y parsear manualmente: un 200 cuyo cuerpo NO es JSON
  // (p. ej. HTML de error del CDN/Worker cuando el túnel al backend está
  // caído) antes se convertía silenciosamente en {} y, de ahí, en colecciones
  // vacías ("d.favorites || []") que el sync trataba como verdad del servidor.
  // Eso sobrescribía la biblioteca local con un estado degradado. Ahora se
  // propaga como error y los llamadores conservan lo que ya tenían.
  const text = await res.text().catch(() => '');
  if (signal?.aborted) throw playbackPrepareAbortError();
  const trimmed = text.trim();
  let data = {};
  if (trimmed) {
    try {
      data = JSON.parse(trimmed);
    } catch {
      throw Object.assign(new Error(res.statusText || 'respuesta no-JSON'), { status: res.status, data: {}, nonJson: true });
    }
  }
  if (!res.ok) {
    if (res.status === 401 && getToken() && requestSessions.get(res) === authGeneration && /^application\/json\b/i.test(res.headers?.get?.('content-type') || '')
      && data?.code === 'SESSION_INVALID') {
      setToken(null);
      _onUnauthorized?.();
    }
    throw Object.assign(new Error((data && data.error) || res.statusText), {
      status: res.status,
      data,
      code: typeof data?.code === 'string' ? data.code : null,
      retryable: typeof data?.retryable === 'boolean' ? data.retryable : null,
      requestId: typeof data?.requestId === 'string' ? data.requestId : null,
    });
  }
  return data;
}

// Bound both the request and the body read. A late reply must never install a
// session after timeout or replace an account that has since signed in.
async function authenticate(path, payload, issue = true) {
  const controller = new AbortController();
  const generation = authGeneration;
  let timer;
  try {
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('El servidor tardó demasiado. Revisa tu conexión y vuelve a intentarlo.'));
        controller.abort();
      }, 20000);
    });
    const response = networkRequest('/api/auth/' + path, {
      method:'POST', signal:controller.signal, cache:'no-store',
      ...(payload && {headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload)}),
    }).then(res => jsonOrThrow(res, controller.signal));
    const data = await Promise.race([response, deadline]);
    if (generation !== authGeneration) throw new Error('La sesión cambió. Intenta de nuevo.');
    if (issue) {
      if (typeof data?.token !== 'string' || !data.token) throw new Error('No se recibió una sesión válida.');
      setToken(data.token);
    }
    return data;
  } finally { clearTimeout(timer); }
}

// A slow background transfer must never set the deadline of a user tap.
const PLAYBACK_PREPARE_TIMEOUT_MS = PLAYBACK_START_MS;
const BACKGROUND_PREPARE_TIMEOUT_MS = 45000;

function playbackPrepareTimeoutError(timeoutMs) {
  return Object.assign(
    new Error(`La preparación de esta pista superó los ${timeoutMs / 1000} segundos. Revisa la conexión e inténtalo de nuevo.`),
    { code: 'PLAYBACK_PREPARE_NETWORK_TIMEOUT', retryable: true },
  );
}

function playbackPrepareAbortError() {
  return Object.assign(new Error('Se canceló la preparación de la pista.'), { name: 'AbortError' });
}

async function withPlaybackPrepareDeadline(work, externalSignal, timeoutMs) {
  if (externalSignal?.aborted) throw playbackPrepareAbortError();
  const controller = new AbortController();
  let rejectDeadline;
  const deadline = new Promise((_, reject) => { rejectDeadline = reject; });
  const onExternalAbort = () => {
    rejectDeadline(playbackPrepareAbortError());
    controller.abort();
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  if (externalSignal?.aborted) onExternalAbort();
  const timer = setTimeout(() => {
    rejectDeadline(playbackPrepareTimeoutError(timeoutMs));
    controller.abort();
  }, timeoutMs);
  try {
    return await Promise.race([work(controller.signal), deadline]);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export const api = {
  async tvLogin(action,body={},signal) {
    const ctrl=new AbortController();
    const stop=()=>ctrl.abort();
    if(signal?.aborted) stop();
    signal?.addEventListener('abort',stop,{once:true});
    const timer=setTimeout(stop,12000);
    try {
      const res=await networkRequest('/api/tv-login/'+action,{
        method:'POST',cache:'no-store',signal:ctrl.signal,keepalive:action==='cancel',
        headers:{'Content-Type':'application/json',...(action==='approve'?authHeaders():{})},
        body:JSON.stringify(body),
      });
      return await jsonOrThrow(res,ctrl.signal);
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',stop);}
  },
  async connect(body, signal) {
    const response=await networkRequest('/api/connect',{method:'POST',signal,
      headers:{...authHeaders(),'Content-Type':'application/json'},body:JSON.stringify(body),
      keepalive:body.action==='leave'});
    return jsonOrThrow(response,signal);
  },
  async stationRequest(body, signal, grant) {
    const res = await networkRequest('/api/radio/' + (grant ? 'continue' : 'session'), {
      method:'POST', signal, body:JSON.stringify(body),
      headers:{...(grant ? {Authorization:'Bearer '+grant} : authHeaders()),'Content-Type':'application/json'},
    });
    // A station ticket can expire while the account session remains valid.
    if (grant) requestSessions.delete(res);
    return jsonOrThrow(res,signal);
  },
  // ── Estado / catálogo ──
  async status() {
    return jsonOrThrow(await networkRequest('/api/status'));
  },
  // Ping ligero para detectar si el backend está caído.
  // Un ÚNICO intento con timeout de 5 s daba falsos negativos en redes
  // móviles y a través del túnel: la app quedaba en "Sin conexión a internet"
  // teniendo internet. El coste de ese falso negativo no era solo cosmético:
  // bloqueaba la sincronización de biblioteca (ver useLibrarySync), así que en
  // un navegador donde el ping fallaba la biblioteca nunca llegaba a cachearse.
  // Ahora se reintenta antes de declarar el backend caído. 2×7 s < 15 s, el
  // intervalo de sondeo de App.jsx, para no solapar comprobaciones. Sin
  // conexión real el fetch rechaza al instante, así que el reintento no
  // añade espera perceptible.
  async pingBackend({ attempts = 2, timeoutMs = 7000 } = {}) {
    for (let i = 0; i < attempts; i += 1) {
      if (isManualOffline()) return false;
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), timeoutMs);
        const res = await networkRequest('/api/status', { signal: ctrl.signal });
        clearTimeout(t);
        if (res.ok) return true;
      } catch { /* reintentar: timeout corto o fallo transitorio del túnel */ }
    }
    return false;
  },
  // Reintenta ante estados transitorios: 502/503 (catálogo lento/cold-start) y
  // 429 (rate limit). Respeta Retry-After si el servidor lo envía (acotado a 3s
  // para no congelar la UI). Devuelve la respuesta final (ok o no).
  async _fetchWithRetry(url, { signal, retries = 2 } = {}) {
    const transient = new Set([429, 502, 503]);
    let res = await networkRequest(url, { signal, headers: authHeaders() });
    for (let i = 0; i < retries && transient.has(res.status); i++) {
      if (signal && signal.aborted) break;
      const ra = Number(res.headers.get('retry-after'));
      const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 3000) : (700 + i * 800);
      await new Promise((r) => setTimeout(r, wait));
      if (signal && signal.aborted) break;
      res = await networkRequest(url, { signal, headers: authHeaders() });
    }
    return res;
  },
  async search(q, signal) {
    const res = await this._fetchWithRetry(`/api/search?q=${encodeURIComponent(q)}`, { signal });
    const data = await jsonOrThrow(res);
    return data.results || [];
  },
  async searchSuggestions(q,signal) {
    const response = await networkRequest('/api/search/suggestions?' + new URLSearchParams({q}), {signal});
    return (await jsonOrThrow(response)).items;
  },
  async searchYtm(q,params,signal) {
    return jsonOrThrow(await networkRequest('/api/search/ytm?' + new URLSearchParams({q,params}), {signal}));
  },
  async moreYtm(continuation,signal) {
    return jsonOrThrow(await networkRequest('/api/search/ytm/more?' + new URLSearchParams({continuation}), {signal}));
  },
  async ytmPlaylist(id,signal) {
    return jsonOrThrow(await networkRequest('/api/playlist?' + new URLSearchParams({id}), {signal}));
  },
  async upNext(id, signal, mode) {
    const data = await jsonOrThrow(await networkRequest('/api/search/up-next?' + new URLSearchParams({id,...(mode && {mode})}), {signal}));
    return data.tracks || [];
  },
  // Búsqueda combinada: { songs, albums, artists }
  async searchAll(q, signal) {
    const res = await this._fetchWithRetry(`/api/search/all?q=${encodeURIComponent(q)}`, { signal });
    return jsonOrThrow(res);
  },
  async searchMore(q, type, continuation, signal) {
    const params = new URLSearchParams({ q, type, continuation });
    const res = await this._fetchWithRetry(`/api/search/more?${params}`, { signal });
    return jsonOrThrow(res);
  },
  // URL base del proxy (sin firma). Preferir ensureStreamUrl para <audio>/descargas.
  // quality: 'high' | 'medium' | 'low' (mapeado desde la preferencia del usuario)
  // stream: URL directa (opcional, para SoundCloud/fuentes sin resolución).
  // Returns one absolute URL or null per track, in order. Queues are signed
  // in pages; a page that still fails after one retry leaves its tracks null
  // so the rest of the queue keeps playing. Auth and request errors throw.
  async signQueue(tracks, signal, options = {}) {
    const params = tracks.map(t => ({
      ...t,
      id: t?.id != null ? String(t.id).trim() : t?.id,
      artist: String(t?.artist ?? '').trim(),
      title: String(t?.title ?? '').trim(),
      ...(t?.stream != null && { stream: String(t.stream).trim() }),
      quality: compatiblePlaybackQuality(t?.quality),
    }));
    const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : QUEUE_SIGN_PAGE_TIMEOUT_MS;
    const urls = new Array(params.length).fill(null);
    for (let start = 0; start < params.length; start += QUEUE_SIGN_PAGE) {
      const page = params.slice(start, start + QUEUE_SIGN_PAGE);
      let signatures = null;
      for (let attempt = 0; attempt < 2 && !signatures; attempt += 1) {
        if (signal?.aborted) throw playbackPrepareAbortError();
        const attemptController = new AbortController();
        let timedOut = false;
        const onCallerAbort = () => attemptController.abort();
        signal?.addEventListener?.('abort', onCallerAbort, { once: true });
        const timer = setTimeout(() => { timedOut = true; attemptController.abort(); }, timeoutMs);
        try {
          const response = await networkRequest('/api/stream-sign/queue', {
            method:'POST', signal:attemptController.signal, headers:{...authHeaders(), 'Content-Type':'application/json'},
            body:JSON.stringify({tracks:page}),
          });
          const data = await jsonOrThrow(response, attemptController.signal);
          if (!Array.isArray(data?.signatures) || data.signatures.length !== page.length) throw Error('Firma de cola incompleta');
          signatures = data.signatures;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!timedOut && error?.name === 'AbortError') throw error;
          if (error?.status >= 400 && error.status < 500) throw error;
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener?.('abort', onCallerAbort);
        }
      }
      const pageUrls = page.map((item, i) => {
        const signature = signatures?.[i];
        if (signature?.exp && signature?.sig) {
          const url = new URL(this.buildSignedStreamUrl({...item, ...signature}), location.href).href;
          urls[start + i] = url;
          return url;
        }
        return null;
      });
      options?.onPage?.(pageUrls, start);
    }
    return urls;
  },
  streamUrl({ artist, title, id, quality, stream, durationSeconds }) {
    quality = compatiblePlaybackQuality(quality);
    const params = new URLSearchParams();
    params.set('transport', '2'); // Evita reutilizar audio truncado de cachés previas.
    if (artist) params.set('artist', artist);
    if (title) params.set('title', title);
    if (id) params.set('id', id);
    if (quality) params.set('quality', quality);
    if (durationSeconds > 0) params.set('durationSeconds', Number(durationSeconds));
    if (stream) params.set('stream', stream);  // URL directa: no requiere yt-dlp
    return `/api/stream-proxy?${params.toString()}`;
  },
  // Ensambla URL firmada a partir de exp/sig del backend (puro, sin red).
  buildSignedStreamUrl({ artist, title, id, quality, stream, durationSeconds, exp, sig }) {
    const params = new URLSearchParams();
    params.set('transport', '2');
    if (artist) params.set('artist', artist);
    if (title) params.set('title', title);
    if (id) params.set('id', id);
    if (quality) params.set('quality', quality);
    if (durationSeconds > 0) params.set('durationSeconds', Number(durationSeconds));
    if (stream) params.set('stream', stream);
    params.set('exp', String(exp));
    params.set('sig', String(sig));
    return `/api/stream-proxy?${params.toString()}`;
  },
  // Caché de firmas (clave por pista/calidad). Margen 60s al reutilizar con ensure.
  _streamSignCache: new Map(),
  _streamSignInflight: new Map(),
  _streamSignKey({ artist, title, id, quality, stream, durationSeconds }) {
    quality = compatiblePlaybackQuality(quality);
    return [artist || '', title || '', id || '', quality || '', stream || '', durationSeconds || ''].join('\0');
  },
  /**
   * Lectura síncrona de la caché de firmas (sin red).
   * @param {object} params artist/title/id/quality/stream
   * @param {number} [minRemainingSec=90] segundos mínimos de vida restante
   * @returns {string|null} URL firmada o null
   */
  peekStreamUrl(params, minRemainingSec = 90) {
    const key = this._streamSignKey(params || {});
    const hit = this._streamSignCache.get(key);
    if (!hit) return null;
    const now = Math.floor(Date.now() / 1000);
    const proxyExpiry = Number(hit.proxyExpiresAt ?? hit.exp);
    if (proxyExpiry - now < (minRemainingSec || 0)) return null;
    return hit.proxyUrl || hit.url || null;
  },
  peekPlaybackUrl(params, minRemainingSec = 90, playbackMode = 'auto') {
    const key = this._streamSignKey(params || {});
    const hit = this._streamSignCache.get(key);
    if (!hit) return null;
    const now = Date.now();
    if (Number(hit.proxyExpiresAt ?? hit.exp) - Math.floor(now / 1000) < (minRemainingSec || 0)) return null;
    if (!hit.directCheckedAt && playbackMode !== 'proxy') return null;
    return playbackUrlForMode(hit, playbackMode, now);
  },
  isDirectPlaybackUrl(url) {
    return Boolean(directProviderForUrl(url));
  },
  hasDirectPlaybackFailure(provider) {
    return isDirectPlaybackBlocked(provider);
  },
  recordDirectPlaybackSuccess(url) {
    const provider = directProviderForUrl(url);
    return provider ? clearDirectPlaybackFailure(provider) : false;
  },
  recordDirectPlaybackFailure(url) {
    const provider = directProviderForUrl(url);
    return provider ? rememberDirectPlaybackFailure(provider) : false;
  },
  // Prepara la ruta para <audio>. El modo proxy conserva compatibilidad por
  // defecto; el llamador de playback puede solicitar directo o auto con fallback.
  // Requiere JWT (Bearer) y cachea por separado la expiración de ambas rutas.
  async ensureStreamUrl({ artist, title, id, quality, stream, durationSeconds }, {
    forceRefresh = false,
    purpose = 'playback',
    signal,
    playbackMode = 'proxy',
  } = {}) {
    if (!['proxy', 'direct-experimental', 'auto'].includes(playbackMode)) playbackMode = 'proxy';
    quality = compatiblePlaybackQuality(quality);
    if (signal?.aborted) throw playbackPrepareAbortError();
    const params = { artist, title, id, quality, stream, durationSeconds };
    const key = this._streamSignKey(params);
    const now = Date.now();
    const nowSeconds = Math.floor(now / 1000);
    const hit = this._streamSignCache.get(key);
    const proxyValid = hit && Number(hit.proxyExpiresAt ?? hit.exp) - nowSeconds > 60;
    const directWanted = playbackMode === 'direct-experimental'
      || (playbackMode === 'auto' && !isDirectPlaybackBlocked(hit?.directProvider));
    const directValid = hit?.directUrl
      && Number(hit.directExpiresAt) > nowSeconds + DIRECT_URL_EXPIRY_MARGIN_SECONDS;
    const directCheckFresh = hit?.directCheckedAt
      && nowSeconds - Number(hit.directCheckedAt) < DIRECT_URL_EXPIRY_MARGIN_SECONDS * 4;
    if (!forceRefresh && proxyValid && (!directWanted || directValid || directCheckFresh)) {
      return playbackUrlForMode(hit, playbackMode, now);
    }

    const background = ['download','prefetch','url-only'].includes(purpose);
    const inflightKey = `${key}\0${playbackMode}\0${purpose}${forceRefresh ? '\0refresh' : ''}`;
    // Llamadas con AbortSignal no comparten una promesa local que pertenezca a
    // otro dueño. El backend deduplica con conteo de suscriptores y cancela el
    // proceso solo cuando todas las solicitudes hayan abandonado.
    const inflight = signal ? null : this._streamSignInflight.get(inflightKey);
    if (inflight) return inflight;

    const startedAt = performance.now();
    const signOnce = () => withPlaybackPrepareDeadline(async (prepareSignal) => {
      const q = new URLSearchParams();
      if (artist) q.set('artist', artist);
      if (title) q.set('title', title);
      if (id) q.set('id', id);
      if (quality) q.set('quality', quality);
      if (durationSeconds > 0) q.set('durationSeconds', Number(durationSeconds));
      if (stream) q.set('stream', stream);
      if (playbackMode !== 'proxy') q.set('playbackMode', playbackMode);
      if (purpose !== 'playback') q.set('purpose', purpose);
      if (forceRefresh) q.set('refresh', '1');
      let data;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let response;
        try {
          response = await networkRequest(`/api/playback/prepare?${q.toString()}`, {
            headers: { ...authHeaders(), Accept: 'application/json' },
            cache: 'no-store',
            signal: prepareSignal,
          });
        } catch (err) {
          if (prepareSignal.aborted) throw playbackPrepareAbortError();
          throw Object.assign(
            new Error('No se pudo contactar con el servidor para preparar esta pista. Revisa la conexión e inténtalo de nuevo.'),
            { code: 'PLAYBACK_NETWORK_ERROR', retryable: true },
          );
        }
        try {
          data = await jsonOrThrow(response, prepareSignal);
          break;
        } catch (err) {
          if (!err.nonJson) throw err;
          // Retry only malformed gateway responses, within the SAME
          // deadline. Typed resolver/auth failures retain their original cause.
          const transient = response.status === 200 || response.status >= 500;
          if (attempt === 0 && transient) continue;
          throw Object.assign(new Error(`El servidor devolvió una respuesta inválida al preparar el audio (HTTP ${response.status}). Inténtalo de nuevo.`), {
            code: 'PLAYBACK_INVALID_RESPONSE', status: response.status,
            nonJson: true, retryable: transient,
          });
        }
      }
      // Una respuesta tardía tras cancelación no debe poblar la caché de firmas.
      if (prepareSignal.aborted) throw playbackPrepareAbortError();
      const fallbackProxyUrl = this.buildSignedStreamUrl({
        artist, title, id, quality, stream, durationSeconds,
        exp: data.exp,
        sig: data.sig,
      });
      const proxyUrl = typeof data.proxyUrl === 'string' && data.proxyUrl.startsWith('/api/stream-proxy?')
        ? data.proxyUrl
        : fallbackProxyUrl;
      const directProvider = directProviderForUrl(data.directUrl);
      const directUrl = directProvider && directProvider === data.provider
        && Number(data.directExpiresAt) > nowSeconds + DIRECT_URL_EXPIRY_MARGIN_SECONDS
        ? data.directUrl
        : null;
      const entry = {
        exp: Number(data.exp),
        proxyExpiresAt: Number(data.exp),
        url: proxyUrl,
        proxyUrl,
        directUrl,
        directProvider: directUrl ? directProvider : null,
        directExpiresAt: directUrl ? Number(data.directExpiresAt) : 0,
        directCheckedAt: playbackMode === 'proxy' ? 0 : nowSeconds,
      };
      const elapsed = Math.floor(performance.now() - startedAt);
      if (!background && elapsed >= PLAYBACK_START_MS) throw playbackPrepareTimeoutError(PLAYBACK_START_MS);
      this._streamSignCache.set(key, entry);
      if (this._streamSignCache.size > 200) {
        const oldest = this._streamSignCache.keys().next().value;
        this._streamSignCache.delete(oldest);
      }
      return playbackUrlForMode(entry, playbackMode, Date.now());
    }, signal, background ? BACKGROUND_PREPARE_TIMEOUT_MS : PLAYBACK_PREPARE_TIMEOUT_MS);

    // Una sola operación con plazo total; no repetir errores del resolver.
    const p = signOnce();

    if (!signal) this._streamSignInflight.set(inflightKey, p);
    try {
      return await p;
    } finally {
      if (!signal) this._streamSignInflight.delete(inflightKey);
    }
  },
  // Prefirma en background (errores silenciados). Usar en foreground al armar cola.
  warmStreamUrl(params, options) {
    return this.ensureStreamUrl(params, options).catch(() => null);
  },
  // Background Fetch must receive the entire queue while the page is alive.
  // Sign only: source resolution happens lazily in the proxy, without storing
  // a Bearer token in the worker or extracting 350 URLs before handoff.
  async signDownloadUrl(params) {
    params = { ...params, quality: compatiblePlaybackQuality(params.quality) };
    const query = new URLSearchParams();
    for (const key of ['artist', 'title', 'id', 'quality', 'stream','durationSeconds']) {
      if (params[key]) query.set(key, params[key]);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const data = await jsonOrThrow(await networkRequest(`/api/stream-sign?${query}`, { headers: authHeaders(), signal: controller.signal }));
      return forDownload(this.buildSignedStreamUrl({ ...params, exp: data.exp, sig: data.sig }));
    } finally { clearTimeout(timeout); }
  },
  // Precarga (warm-up) de la resolución de una pista en la caché del backend.
  // No descarga audio: solo fuerza a que yt-dlp resuelva la URL y quede cacheada,
  // para que al reproducir esa pista el arranque sea instantáneo.
  prefetchStream({ artist, title, id, quality, durationSeconds }) {
    quality = compatiblePlaybackQuality(quality);
    const params = new URLSearchParams();
    if (artist) params.set('artist', artist);
    if (title) params.set('title', title);
    if (id) params.set('id', id);
    if (quality) params.set('quality', quality);
    if (durationSeconds > 0) params.set('durationSeconds', Number(durationSeconds));
    // redirect:'manual' → no seguimos el 302 (no descargamos el audio),
    // solo disparamos la resolución que llena el StreamCache del backend.
    // Requiere JWT (resolve está protegido).
    return networkRequest(`/api/resolve?${params.toString()}`, {
      redirect: 'manual',
      headers: authHeaders(),
    }).catch(() => {});
  },
  async translateLyrics(lines, signal) {
    const res = await networkRequest('/api/lyrics/translate', { method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ lines }), signal });
    return jsonOrThrow(res);
  },
  async lyrics({ artist, title, album, duration, id, sync }, signal) {
    const params = new URLSearchParams({ artist, title });
    if (album) params.set('album', album);
    if (duration) params.set('duration', String(duration));
    if (id) params.set('id', id);
    if (sync) params.set('sync', '1');
    const res = await networkRequest(`/api/lyrics?${params.toString()}`, { signal });
    if (res.status === 404) return null;
    return jsonOrThrow(res);
  },
  // Perfil de artista (top canciones + álbumes reales).
  async artist(id, signal) {
    return jsonOrThrow(await networkRequest(`/api/artist?id=${encodeURIComponent(id)}`, { signal }));
  },
  // Álbum completo (metadatos + pistas).
  async album(id, signal) {
    return jsonOrThrow(await networkRequest(`/api/album?id=${encodeURIComponent(id)}`, { signal }));
  },
  // Radio / relacionadas a una canción (reproducción tipo Spotify).
  async radio(id, limit, signal, mode) {
    const params = new URLSearchParams({ id: String(id) });
    if (mode) params.set('mode', mode);
    if (limit && typeof limit === 'number') params.set('limit', String(Math.min(100, limit)));
    const d = await jsonOrThrow(await networkRequest(`/api/radio?${params.toString()}`, { signal }));
    return d.tracks || [];
  },

  // ── Autenticación ──
  async register(email, password, displayName) {
    return authenticate('register', {email, password, displayName}, false);
  },
  async login(email, password) {
    return authenticate('login', {email, password});
  },
  async guestLogin() {
    return authenticate('guest');
  },
  async androidLogin(grant) {
    return authenticate('android/exchange', grant);
  },
  async me() {
    return jsonOrThrow(await networkRequest('/api/me', { headers: authHeaders() }));
  },
  async updateProfile(patch) {
    const body = typeof patch === 'string' ? { displayName: patch } : (patch || {});
    return jsonOrThrow(await networkRequest('/api/me', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body),
    }));
  },
  async deleteAccount() {
    const data = await jsonOrThrow(await networkRequest('/api/me', { method: 'DELETE', headers: authHeaders() }));
    setToken(null);
    return data;
  },
  logout() { setToken(null); },

  // ── Inicio de sesión con Google ──
  async authConfig() {
    try { return await jsonOrThrow(await networkRequest('/api/auth/config')); } catch { return {}; }
  },
  async googleLogin(credential) {
    return authenticate('google', {credential});
  },

  // ── Favoritos ──
  async favorites() {
    const d = await jsonOrThrow(await networkRequest('/api/favorites', { headers: authHeaders() }));
    return d.favorites || [];
  },
  async addFavorite(trackId) {
    return jsonOrThrow(await networkRequest('/api/favorites', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ trackId }),
    }));
  },
  async removeFavorite(trackId) {
    return jsonOrThrow(await networkRequest(`/api/favorites/${encodeURIComponent(trackId)}`, {
      method: 'DELETE', headers: authHeaders(),
    }));
  },

  // ── Playlists ──
  async playlists() {
    const d = await jsonOrThrow(await networkRequest('/api/playlists', { headers: authHeaders() }));
    return d.playlists || [];
  },
  async createPlaylist(name) {
    const d = await jsonOrThrow(await networkRequest('/api/playlists', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ name }),
    }));
    return d.id;
  },
  async importPlaylist(url) {
    return jsonOrThrow(await networkRequest('/api/playlists/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ url }),
    }));
  },
  async playlistTracks(id) {
    const d = await jsonOrThrow(await networkRequest(`/api/playlists/${encodeURIComponent(id)}`, { headers: authHeaders() }));
    return d.tracks || [];
  },
  async addToPlaylist(id, trackId) {
    return jsonOrThrow(await networkRequest(`/api/playlists/${encodeURIComponent(id)}/tracks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ trackId }),
    }));
  },
  async removeFromPlaylist(id, trackId) {
    return jsonOrThrow(await networkRequest(`/api/playlists/${encodeURIComponent(id)}/tracks/${encodeURIComponent(trackId)}`, {
      method: 'DELETE', headers: authHeaders(),
    }));
  },
  async deletePlaylist(id) {
    return jsonOrThrow(await networkRequest(`/api/playlists/${encodeURIComponent(id)}`, {
      method: 'DELETE', headers: authHeaders(),
    }));
  },

  // ── Historial ──
  async history() {
    const d = await jsonOrThrow(await networkRequest('/api/history', { headers: authHeaders() }));
    return d.history || [];
  },
  async recordHistory(trackId, playedAt) {
    return jsonOrThrow(await networkRequest('/api/history', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ trackId, playedAt }),
    }));
  },

  // ── Álbumes guardados ──
  async savedAlbums() {
    const d = await jsonOrThrow(await networkRequest('/api/albums/saved', { headers: authHeaders() }));
    return d.albums || [];
  },
  async saveAlbum(album) {
    return jsonOrThrow(await networkRequest('/api/albums/saved', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ album }),
    }));
  },
  async unsaveAlbum(albumId) {
    return jsonOrThrow(await networkRequest(`/api/albums/saved/${encodeURIComponent(albumId)}`, {
      method: 'DELETE', headers: authHeaders(),
    }));
  },

  // ── Playlists/Mixes guardados en biblioteca ──
  async savedPlaylists() {
    const d = await jsonOrThrow(await networkRequest('/api/playlists/saved', { headers: authHeaders() }));
    return d.playlists || [];
  },
  async savePlaylist(playlist) {
    return jsonOrThrow(await networkRequest('/api/playlists/saved', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ playlist }),
    }));
  },
  async unsavePlaylist(playlistId) {
    return jsonOrThrow(await networkRequest(`/api/playlists/saved/${encodeURIComponent(playlistId)}`, {
      method: 'DELETE', headers: authHeaders(),
    }));
  },

  // ── Trazabilidad — eventos de sesión y errores de reproducción ──
  async sessionStart() {
    try { await networkRequest('/api/events/session-start', { method: 'POST', headers: authHeaders() }); } catch {}
  },
  async sessionEnd() {
    try { await networkRequest('/api/events/session-end', { method: 'POST', headers: authHeaders() }); } catch {}
  },
  async reportPlaybackError({ trackId, errorCode, errorMessage }) {
    try {
      await networkRequest('/api/events/playback-error', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ trackId, errorCode, errorMessage: errorMessage || '' }),
      });
    } catch {}
  },

  // ── Sincronización completa de biblioteca entre dispositivos ──
  async getLibrary() {
    try {
      return await jsonOrThrow(await networkRequest('/api/sync/library', { headers: authHeaders() }));
    } catch { return null; }
  },
  async pushLibrary(state) {
    if (!state) return;
    try {
      await networkRequest('/api/sync/library', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(state),
      });
    } catch {}
  },

  // ── Metadatos de pistas (sincronización entre dispositivos) ──
  // Sube los metadatos de un lote de pistas para que otros dispositivos puedan
  // renderizar la biblioteca del usuario. Silencioso ante errores.
  async saveTracks(tracks, { throwOnError = false } = {}) {
    if (!tracks || !tracks.length) return;
    try {
      const res = await networkRequest('/api/tracks', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ tracks }),
      });
      if (throwOnError) return jsonOrThrow(res);
    } catch (error) {
      if (throwOnError) throw error;
    }
  },
  // Recupera (hidrata) metadatos de pistas por sus IDs.
  async getTracks(ids) {
    if (!ids || !ids.length) return [];
    try {
      const d = await jsonOrThrow(await networkRequest(`/api/tracks?ids=${encodeURIComponent(ids.join(','))}`, { headers: authHeaders() }));
      return d.tracks || [];
    } catch { return []; }
  },

  // ── Now Playing: telemetría compatible con otros dispositivos ──
  async updateNowPlaying(state, { throwOnError = false } = {}) {
    try {
      const response = await networkRequest('/api/now-playing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(state),
      });
      if (throwOnError && !response.ok) return jsonOrThrow(response);
    } catch (error) { if (throwOnError) throw error; }
  },
};
