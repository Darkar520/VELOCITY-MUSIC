// ═══════════════════════════════════════════════════════════════
// Catálogo dinámico — caché en memoria + persistencia local de metadata.
// El backend solo guarda IDs; aquí conservamos los metadatos para render.
// ═══════════════════════════════════════════════════════════════
import { api } from './api.js';
import { FALLBACK_COVER } from './constants.js';

import { saveLocal } from './storage.js';
import { readSnapshot } from './playerSnapshot.js';
import { artworkHost, isVideoThumb, isGoogleArtHost } from '../../shared/artworkHost.js';

let priority = () => new Set();
// Keep read recency without reinserting or reordering the live catalog.
const recency = new Map();
let sequence = 0;
let notify;
let queued = false;
export function connectCatalog(ids, bump) {
  priority = ids;
  notify = bump;
}
const _catalog = new Map();
const _listeners = new Map();
export function subscribeTrack(id, listener) {
  if (!_listeners.has(id)) _listeners.set(id, new Set());
  const listeners = _listeners.get(id);
  listeners.add(listener);
  return () => { listeners.delete(listener); if (!listeners.size) _listeners.delete(id); };
}

export const hasCover = (c) => !!c && c !== FALLBACK_COVER;
const isDataUrl = (c) => typeof c === 'string' && (c.startsWith('data:') || c.startsWith('/offline-artwork/'));

// El CDN de artwork de Google puede devolver 400 para algunas URLs que
// ytmusic-api aún entrega. Envolver solo esas URLs con el proxy same-origin
// permite conservar la portada oficial y activar un respaldo por videoId si
// el upstream falla. Las URLs de otras fuentes quedan intactas.
function resilientArtworkUrl(url, id) {
  if (!url || typeof url !== 'string' || !id || isDataUrl(url) || url.startsWith('blob:')) return url;
  // Solo migrar URLs con el formato de artwork de YTM. Esto deja intactas
  // URLs genéricas de Google usadas por integraciones o fixtures antiguos.
  if (!/=w\d+-h\d+|=s\d+/.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !isGoogleArtHost(parsed.hostname)) return url;
    const query = new URLSearchParams({ u: url, id: String(id) });
    return `/img?${query.toString()}`;
  } catch {
    return url;
  }
}

// Miniaturas de video de YouTube (i.ytimg.com) son captures del video,
// NO artwork oficial del album. Preferimos siempre la portada canonica
// (lh3/yt3.googleusercontent) sobre estos thumbs.
const official = t => t?.musicVideoType === 'MUSIC_VIDEO_TYPE_ATV' || /^MPREb_/.test(t?.albumId) ||
  /^UC[\w-]+$/.test(t?.artistId) || (t?.album && t.album !== 'Sencillo');
function albumArt(url) {
  if (isVideoThumb(url)) return '';
  if (typeof url === 'string' && url.startsWith('/img?') && isGoogleArtHost(artworkHost(url))) {
    const params = new URLSearchParams(url.slice(5));
    if (params.has('id') && params.get('official') !== '1') {
      params.set('official','1');
      return '/img?' + params;
    }
  }
  return url;
}
export function cacheTrack(t) {
  if (t && t.id) {
    const resilientCover = resilientArtworkUrl(t.cover, t.id);
    if (resilientCover !== t.cover) t = { ...t, cover: resilientCover };
    const prev = _catalog.get(t.id);
    if (prev) {
      const incoming = t;
      t = { ...prev, ...t };
      for (const key of ['title', 'artist', 'album', 'artistId', 'albumId', 'genre', 'durationSeconds']) {
        if (!incoming[key] && prev[key]) t[key] = prev[key];
      }
      // Prioridad de carátula (mayor → menor):
      //   data: URL (offline IDB) > HTTPS album cover > HTTPS video thumb > vacío.
      // 1. Entrante data: siempre gana a HTTPS/vacío (offline IDB).
      if (isDataUrl(t.cover)) {
        // keep t.cover
      } else if (isDataUrl(prev.cover) && !isDataUrl(t.cover)) {
        // 2. No degradar portada offline a HTTPS remota.
        t = { ...t, cover: prev.cover };
      } else if (hasCover(prev.cover) && !hasCover(t.cover)) {
        // 3. Nunca degradar una carátula real ya conocida a vacío.
        t = { ...t, cover: prev.cover };
      } else if (hasCover(prev.cover) && !isVideoThumb(prev.cover) && isVideoThumb(t.cover)) {
        // 4. Bug 1: no degradar portada de album (lh3/yt3.googleusercontent)
        //    a thumbnail de video (i.ytimg.com). El feed/radio a veces cachea
        //    tracks con video thumbs y pisaban la portada del album.
        t = { ...t, cover: prev.cover };
      }
    }
    if (official(t)) {
      const cover = albumArt(t.cover);
      if (cover !== t.cover || isVideoThumb(t.artworkUrl)) t = {...t,cover,artworkUrl:albumArt(t.artworkUrl)};
    }
    recency.set(t.id,{order:++sequence});
    _catalog.set(t.id, t);
    if (notify && !queued && (!prev || Object.keys(t).some(k => t[k] !== prev[k]))) {
      queued = true;
      setTimeout(() => { queued = false; notify?.(); }, 250);
    }
    _listeners.get(t.id)?.forEach(listener => listener(t));
  }
  return t;
}

/** Mejor carátula conocida para un id (prioriza data: de IDB/catálogo). */
export function bestCoverFor(id, fallback) {
  const c = trackById(id);
  if (official(c) || c?.musicVideoType) {
    return [c.cover,fallback].filter(hasCover).map(albumArt).find(Boolean) || '';
  }
  if (c && hasCover(c.cover)) return c.cover;
  if (fallback && hasCover(fallback)) return fallback;
  // Display-only fallback for an exact YouTube recording, never a title search.
  // Keep metadata.cover empty so an official album image can still replace it.
  if (c?.source !== 'soundcloud' && /^[A-Za-z0-9_-]{11}$/.test(String(id || ''))) {
    return '/img?' + new URLSearchParams({u: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, id: String(id)});
  }
  return (c && c.cover) || fallback || '';
}
export function cacheTracks(arr) { (arr || []).forEach(cacheTrack); return arr || []; }
export function trackById(id) {
  const entry = recency.get(id);
  if (entry) entry.order = ++sequence;
  return _catalog.get(id) || null;
}
export const allCached = () => [..._catalog.values()];

export function loadMeta() {
  try { const s = localStorage.getItem('velocity.meta'); if (s) JSON.parse(s).forEach(cacheTrack); } catch {}
}

// Estado del reproductor persistido (última pista + cola + posición), como Spotify.
export function loadPlayerState() {
  try {
    const s = readSnapshot();
    // Reading position/queue must not re-publish an old metadata snapshot.
    // The store explicitly caches the initial track once, before IDB hydration.
    if (s && s.track && s.track.id) return s;
    if (s && s.trackId) { const t = trackById(s.trackId); if (t) return { ...s, track: t }; }
  } catch {}
  return null;
}

export function saveMeta(protectedIds = priority()) {
  if (!(protectedIds instanceof Set)) protectedIds = priority();
  const pinned = [], discovery = [];
  for (const [id, track] of _catalog) {
    const { url, streamUrl, ...meta } = track;
    (protectedIds.has(id) ? pinned : discovery).push(meta);
  }
  if (discovery.length + pinned.length > 500) discovery.sort((a,b)=>recency.get(a.id).order - recency.get(b.id).order);
  return saveLocal('velocity.meta', [...discovery.slice(Math.max(0, discovery.length + pinned.length - 500)), ...pinned]);
}

// Invalidación de caché: si subimos la versión, descartamos metadata/feed viejos
// (p.ej. pistas de radio cacheadas sin carátula por un bug previo) una sola vez.
// v12: playlists expandidas a 50 canciones via radio multi-semilla.
const CACHE_VERSION = '14';
try {
  if (localStorage.getItem('velocity.cacheVer') !== CACHE_VERSION) {
    // Keep the only offline metadata copy across schema upgrades.
    localStorage.removeItem('velocity.home');
    localStorage.removeItem('velocity.feedCache');
    localStorage.setItem('velocity.cacheVer', CACHE_VERSION);
  }
} catch {}
loadMeta();

// Normaliza un TrackMetadata del backend a la forma del frontend (con url de streaming).
export function normalizeTrack(t) {
  const rawCover = t.artworkUrl || t.cover || '';
  const known = trackById(t.id);
  const n = {
    id: t.id,
    title: t.title || known?.title || 'Sin título',
    artist: t.artist || known?.artist || 'Desconocido',
    artistId: t.artistId || known?.artistId || null,
    album: t.album || known?.album || 'Sencillo',
    albumId: t.albumId || known?.albumId || null,
    ...(t.artists && {artists:t.artists}),
    ...(t.musicVideoType && {musicVideoType:t.musicVideoType}),
    ...(t.type && {type:t.type}),
    // A score belongs to the current request, never to another station.
    radioScore:Number.isFinite(t.radioScore) ? t.radioScore : undefined,
    genre: t.genre || '',
    // Sin artwork → cadena vacía (CoverImg muestra el fallback al renderizar).
    // No usar FALLBACK_COVER aquí: es un data: URL que saveMeta borra a '',
    // dejando pistas sin carátula tras persistir.
    cover: resilientArtworkUrl(rawCover, t.id),
    durationSeconds: t.durationSeconds || (t.durationMs > 0 ? t.durationMs / 1000 : t.duration || 0),
  };
  n.url = api.streamUrl({
    artist: n.artist, title: n.title, id: n.id,
    durationSeconds: n.durationSeconds,
    // SoundCloud: pasar la URL directa para evitar la resolución con yt-dlp.
    stream: (t.source === 'soundcloud' && t.streamUrl) ? t.streamUrl : undefined,
  });
  if (t.source) n.source = t.source;
  return cacheTrack(n);
}
