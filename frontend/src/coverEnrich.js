import { request as networkRequest, isManualOffline } from './store/connectionStore.js';
// Resolve missing or video artwork without blocking playback. A title alone
// is not evidence that a result belongs to this artist.
/** Detecta si una URL es un thumbnail genérico de video de YouTube. */
export function isYouTubeVideoThumb(url) {
  if (!url || typeof url !== 'string') return false;
  return url.includes('i.ytimg.com') || url.includes('/vi/') || url.includes('/vi_webp/');
}

// Caché en memoria: key = "artist\0title", value = URL string | null
const _enrichCache = new Map();
// En curso (deduplica concurrencias)
const _enrichInFlight = new Map();

/**
 * Eleva el artwork de iTunes de 100px a un tamaño usable.
 * iTunes devuelve URLs del tipo: ...100x100bb.jpg
 * Sustituimos por 600x600bb.jpg (máximo que devuelven sin escalar).
 */
function upscaleItunesArtwork(url) {
  if (!url) return url;
  return url.replace(/\d+x\d+bb\.(jpg|png)/i, '600x600bb.$1');
}

/**
 * Busca en iTunes Search API la mejor carátula para artist+title.
 * Retorna la URL de artwork (600px) o null si no se encontró nada útil.
 */
async function fetchItunesCover(artist, title) {
  const q = encodeURIComponent(`${artist} ${title}`);
  const url = `https://itunes.apple.com/search?term=${q}&entity=song&limit=5&media=music`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await networkRequest(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const results = data.results || [];
    const norm = value => String(value || '').normalize('NFD').replace(/\p{M}/gu,'')
      .toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
    const hit = results.find(r=>r.artworkUrl100 && norm(r.trackName) === norm(title) &&
      (norm(r.artistName) === norm(artist) || norm(r.artistName?.split(/, | & /)[0]) === norm(artist)));
    return hit ? upscaleItunesArtwork(hit.artworkUrl100) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recupera una portada ausente o sustituye una miniatura de vídeo.
 * Non-blocking: retorna inmediatamente, actualiza el catálogo y llama a
 * `onUpdate(trackId, newCoverUrl)` cuando termine (si encuentra algo mejor).
 *
 * @param {{ id: string, artist: string, title: string, cover: string }} track
 * @param {(id: string, coverUrl: string) => void} onUpdate
 */
export function enrichCoverIfNeeded(track, onUpdate) {
  if (isManualOffline()) return;
  if (!track || !track.id || !track.artist || !track.title) return;
  if (track.cover && !isYouTubeVideoThumb(track.cover)) return;
  if (track.type && track.type !== 'song') return;
  if (track.musicVideoType && track.musicVideoType !== 'MUSIC_VIDEO_TYPE_ATV') return;
  const lead = track.artists?.[0]?.name || track.artist;

  const key = [track.albumId || track.id, lead.toLowerCase(), track.title.toLowerCase()].join('\0');

  // Ya tenemos resultado cacheado
  if (_enrichCache.has(key)) {
    const cached = _enrichCache.get(key);
    if (cached && typeof onUpdate === 'function') {
      onUpdate(track.id, cached);
    }
    return;
  }

  // Ya está en vuelo
  if (_enrichInFlight.has(key)) {
    _enrichInFlight.get(key).then((url) => {
      if (url && typeof onUpdate === 'function') onUpdate(track.id, url);
    });
    return;
  }

  // Nueva búsqueda
  const p = fetchItunesCover(lead, track.title).then((url) => {
    _enrichCache.set(key, url || null);
    _enrichInFlight.delete(key);
    if (url && typeof onUpdate === 'function') onUpdate(track.id, url);
    return url;
  }).catch(() => {
    _enrichCache.set(key, null);
    _enrichInFlight.delete(key);
    return null;
  });

  _enrichInFlight.set(key, p);

  // Limpiar caché si crece demasiado (sesiones largas)
  if (_enrichCache.size > 500) {
    const oldest = _enrichCache.keys().next().value;
    _enrichCache.delete(oldest);
  }
}

/**
 * Enriquece un array de pistas en background.
 * Útil después de normalizar resultados de búsqueda o del feed.
 * El callback se llama una vez por pista enriquecida (no en batch).
 *
 * @param {Array<{id:string, artist:string, title:string, cover:string}>} tracks
 * @param {(id: string, coverUrl: string) => void} onUpdate
 * @param {{ maxConcurrent?: number }} [opts]
 */
export function enrichTracksInBackground(tracks, onUpdate, opts = {}) {
  if (!tracks || !tracks.length) return;
  const candidates = tracks.filter((t) => t && t.id && (!t.cover || isYouTubeVideoThumb(t.cover)));
  if (!candidates.length) return;
  // Escalonar para no saturar la cuota de iTunes (~20 req/min)
  const maxConcurrent = opts.maxConcurrent || 3;
  let i = 0;
  const run = () => {
    if (i >= candidates.length) return;
    const t = candidates[i++];
    enrichCoverIfNeeded(t, onUpdate);
    // Espaciar las peticiones
    if (i < candidates.length) {
      setTimeout(run, 300);
    }
  };
  // Arrancar hasta maxConcurrent en paralelo
  for (let j = 0; j < Math.min(maxConcurrent, candidates.length); j++) {
    run();
  }
}
