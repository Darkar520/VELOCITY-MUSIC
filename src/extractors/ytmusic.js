/**
 * Catálogo de YouTube Music usando ytmusic-api.
 *
 * Diferencia clave frente a yt-dlp --dump-json:
 *  - Consulta el endpoint de CANCIONES de YouTube Music (no videos genéricos).
 *  - Devuelve portadas de álbum oficial (no miniaturas de vídeo).
 *  - Respuesta en ~300 ms (llamada HTTP interna, sin proceso externo).
 *  - Resultados ordenados por relevancia musical, no por popularidad de vídeo.
 *
 * Uso personal — sin autenticación requerida (inicialización anónima).
 */

import YTMusic from 'ytmusic-api';
import { parseYtmSearch, parseSuggestions, parsePlaylistPage } from '../lib/ytmSearchParser.js';
import { filterMusicSearchResult, filterMusicSuggestions } from '../../shared/musicSearchFilter.js';
import { verifiedArtistProfile } from '../lib/artistRelations.js';
import { artistDiscographyCards, artistDiscographyEndpoints, artistTopSongsEndpoint, artistTopSongsItems, mapArtistDiscographyItems, mapArtistTopSongs } from '../lib/artistDiscography.js';
import { belongsToArtist, exactArtistMatch, rankAlbumsByTopSongs, rankArtistResults } from '../lib/catalogSearchRanking.js';

import { normalizeText } from '../lib/normalize.js';
import { artistNameMatches } from '../lib/lyricsMatch.js';
import { createLimiter } from '../lib/concurrency.js';
import {
  RADIO_CONFIG,
  assembleRadio,
  classifyCandidate,
  buildNeighborArtistSet,
  requestedRadioLength,
} from '../lib/radioCohesion.js';
import { SEARCH_FILTERS, parseSearchRows } from '../lib/searchPagination.js';

let _client = null;
// Mutex de inicialización: una sola Promise compartida entre peticiones concurrentes
// que llegan en el arranque en frío. Evita crear múltiples instancias.
let _initPromise = null;

// _readyPromise se resuelve la primera vez que el cliente queda disponible.
// server.js puede hacer await readyPromise() para no abrir el puerto hasta que
// el cliente esté listo, eliminando la ventana de vulnerabilidad de cold-start.
let _readyResolve = null;
const _readyPromise = new Promise((res) => { _readyResolve = res; });

/** Exportamos para que server.js pueda esperar al cliente antes de app.listen(). */
export function readyPromise() { return _readyPromise; }

/**
 * startInit() es el único lugar donde se crea un YTMusic().
 * Garantiza:
 *   - Un único _initPromise activo (mutex): ninguna llamada concurrente lanza
 *     dos instancias paralelas.
 *   - Si falla, limpia _initPromise ANTES de rechazar, de modo que el siguiente
 *     llamador vuelve a entrar al bloque de creación sin que quede una Promise
 *     rechazada atascada en el módulo.
 */
function startInit() {
  if (_initPromise) return _initPromise;
  _initPromise = (async () => {
    try {
      const c = new YTMusic();
      await c.initialize();
      _client = c;
      _readyResolve(c);   // desbloquea a server.js (y a cualquier await readyPromise())
      return c;
    } catch (err) {
      // Limpiar ANTES de rechazar: evita que llamadas concurrentes al catch de
      // getClientSafe vean _initPromise != null y salten el reintento.
      _initPromise = null;
      throw err;
    }
  })();
  return _initPromise;
}

async function getClient() {
  if (_client) return _client;
  return startInit();
}

/**
 * getClientSafe() — igual que getClient() pero con reintento atómico ante fallo.
 * Si getClient() rechaza, limpia el estado y llama a startInit() de nuevo.
 * Usar startInit() en el catch (en vez de new YTMusic() directamente) garantiza
 * que dos llamadas concurrentes al catch comparten una única Promise de reintento
 * (sin doble instancia).
 */
export async function getClientSafe() {
  try {
    return await getClient();
  } catch {
    // Estado limpio garantizado por startInit() (ya lo borra en su propio catch),
    // pero por seguridad explicitamos el reset aquí también.
    _client = null;
    _initPromise = null;
    return startInit();
  }
}

/**
 * withClient(op) — ejecuta una operación de consulta contra el cliente y, si
 * falla en un cliente YA INICIALIZADO, invalida el cliente, re-inicializa UNA
 * vez y reintenta.
 *
 * Causa raíz que arregla: getClientSafe() solo re-inicializa cuando falla la
 * INICIALIZACIÓN. Pero un cliente que inicializó bien puede quedar "vivo pero
 * stale": su visitor-data / sesión anónima caduca, o YouTube responde 429/5xx
 * de forma transitoria. En ese estado, client.searchSongs/getArtist/etc. lanzan
 * y NADA re-inicializa el cliente: el mismo cliente stale se reutiliza en el
 * retry del backend (2s) y en los reintentos del frontend, de modo que la
 * búsqueda "no encuentra el artista / no se puede ejecutar" hasta que la
 * condición transitoria desaparece sola. Este wrapper convierte ese fallo
 * pegajoso en una re-inicialización transparente + un reintento.
 *
 * El reintento es único (bounded): si la re-inicialización o la 2ª consulta
 * también fallan, se propaga el error (lo maneja la capa superior: retry del
 * endpoint + fallback a yt-dlp/SoundCloud).
 */
async function withClient(op) {
  const client = await getClientSafe();
  try {
    return await op(client);
  } catch (err) {
    // La consulta falló en un cliente aparentemente vivo → forzar cliente fresco.
    _client = null;
    _initPromise = null;
    let fresh;
    try {
      fresh = await getClientSafe();
    } catch {
      // No se pudo re-inicializar: propagar el error ORIGINAL de la consulta.
      throw err;
    }
    return op(fresh);
  }
}

/** Elimina sufijos promocionales del título (Official Audio/Video, etc.) */
function cleanTitle(raw) {
  if (!raw) return raw;
  return raw
    // Quita bloques entre paréntesis/corchetes con palabras clave promocionales
    .replace(/\s*[\(\[]\s*(?:official\s*)?(?:music\s*)?(?:video|audio|lyric[s]?|visualizer|hd|4k|mv|clip)\s*[\)\]]/gi, '')
    .replace(/\s*[\(\[]\s*official\s*[\)\]]/gi, '')
    // Quita sufijos sueltos al final (sin paréntesis): " - Official Video", etc.
    .replace(/\s*[-–|]\s*official\s+(?:video|audio|music\s+video|lyric[s]?|visualizer|hd|4k|mv|clip)\s*$/gi, '')
    .replace(/\s*[-–|]\s*(?:official\s+)?(?:music\s+)?(?:video|audio|lyric[s]?|visualizer|hd|4k|mv)\s*$/gi, '')
    .trim();
}

/**
 * Mapea un resultado de ytmusic-api a nuestro formato TrackMetadata.
 * Prioriza portadas de álbum en alta resolución.
 */
function extractGenre(song) {
  const raw = song?.genre ?? (Array.isArray(song?.genres) ? song.genres[0] : null);
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object' && typeof raw.name === 'string' && raw.name.trim()) return raw.name.trim();
  return null;
}

function extractPopularity(song) {
  if (!song || typeof song !== 'object') return false;
  if (song.mainstream === true || song.popular === true || song.isPopular === true) return true;
  const popularity = Number(song.popularity ?? song.views);
  return Number.isFinite(popularity) && popularity >= 1_000_000;
}

function mapYTMusicSong(song) {
  const thumb = pickBestThumb(song.thumbnails) || pickBestThumb(song.album?.thumbnails) || null;
  return {
    id: song.videoId ?? null,
    title: cleanTitle(song.name ?? song.title ?? null),
    artist: extractArtist(song),
    artistId: extractArtistId(song),
    album: song.album?.name ?? null,
    albumId: song.album?.albumId ?? null,
    durationSeconds: song.duration ?? null,
    artworkUrl: thumb,
    releaseDate: song.year ? `${song.year}-01-01` : null,
    genre: extractGenre(song),
    mainstream: extractPopularity(song),
  };
}

function extractArtistId(song) {
  if (Array.isArray(song.artists) && song.artists.length) return song.artists[0].artistId ?? null;
  if (song.artist && typeof song.artist === 'object') return song.artist.artistId ?? null;
  return null;
}

/**
 * Eleva la URL de una portada a alta resolución.
 * YouTube Music sirve las portadas en Google (lh3/yt3.googleusercontent.com) con
 * un sufijo de tamaño (`=w544-h544-l90-rj` o `=s544`). Reescribimos ese sufijo a
 * un tamaño grande sin tocar los flags de recorte/formato, de modo que la CDN
 * entregue la imagen en alta resolución real.
 */
function hiRes(url, size = 1200) {
  if (!url || typeof url !== 'string') return url;
  // Google/YTM: =w544-h544-l90-rj → =w1200-h1200-l90-rj (conserva flags).
  if (/=w\d+-h\d+/.test(url)) return url.replace(/=w\d+-h\d+/, `=w${size}-h${size}`);
  // Google: =s544 → =s1200
  if (/=s\d+/.test(url)) return url.replace(/=s\d+/, `=s${size}`);
  // Miniaturas de vídeo i.ytimg: subir a la máxima resolución.
  if (/\/(default|mqdefault|hqdefault|sddefault)\.jpg/i.test(url)) {
    return url.replace(/\/(default|mqdefault|hqdefault|sddefault)\.jpg/i, '/maxresdefault.jpg');
  }
  // Estilo iTunes/legacy: 100x100bb.jpg → 1200x1200bb.jpg
  if (/\d+x\d+bb\.(jpg|png)/i.test(url)) return url.replace(/\d+x\d+bb\.(jpg|png)/i, `${size}x${size}bb.$1`);
  return url;
}

/** Elige la miniatura de mayor resolución disponible y la eleva a alta resolución. */
function pickBestThumb(thumbs) {
  if (!Array.isArray(thumbs) || !thumbs.length) return null;
  const sorted = [...thumbs].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  return hiRes(sorted[0].url ?? null);
}

/**
 * Detecta miniaturas de video de YouTube (i.ytimg.com / rutas /vi/). No son
 * artwork oficial del álbum, sino capturas del video.
 */
export function isVideoThumb(url) {
  return typeof url === 'string' && (url.includes('i.ytimg.com') || url.includes('/vi/'));
}

/**
 * Portada correcta para una pista dentro de un álbum. En un álbum la portada
 * válida es la del álbum: si la miniatura de la pista es un thumb de video (o no
 * hay), se usa la del álbum; si ésta tampoco sirve, se deja null para que actúe
 * el fallback del frontend (nunca se rellena con un thumb de video).
 */
export function resolveAlbumTrackArtwork(trackArtwork, albumCover) {
  if (trackArtwork && !isVideoThumb(trackArtwork)) return trackArtwork;
  if (albumCover && !isVideoThumb(albumCover)) return albumCover;
  return null;
}

function extractArtist(song) {
  // ytmusic-api devuelve artists como array de { artistId, name } o strings.
  if (Array.isArray(song.artists) && song.artists.length) {
    return song.artists
      .map((a) => (typeof a === 'string' ? a : a?.name ?? ''))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof song.artist === 'string') return song.artist;
  if (song.artist?.name) return song.artist.name;
  if (typeof song.artistName === 'string') return song.artistName;
  return null;
}

/**
 * Busca canciones en YouTube Music. Devuelve registros TrackMetadata con
 * portadas de álbum y metadatos limpios.
 *
 * @param {string} query
 * @param {number} [limit=20]
 * @returns {Promise<object[]>}
 */
export async function searchYTMusic(query, limit = 20, signal) {
  // Si el cliente todavía está inicializando (cold-start), esperamos a que
  // termine antes de intentar la búsqueda. Esto evita el race condition donde
  // metadataService.withTimeout cancela la espera cuando initialize() todavía
  // no ha completado, pero la Promise sigue viva y el siguiente intento obtiene
  // el mismo _initPromise-ya-completado en lugar de poder reutilizarlo.
  return withClient(async (client) => {
    // searchSongs busca solo en el catálogo de canciones (no videos).
    if (signal?.aborted) return [];
    const scoped = signal ? clientWithSignal(client, signal, 2500) : client;
    const results = await scoped.searchSongs(query).catch(error => {
      // An abandoned lookup must not reset the shared catalog client.
      if (signal?.aborted) return [];
      throw error;
    });
    return results
      .slice(0, limit)
      .map(mapYTMusicSong)
      .filter((t) => t.id && t.title);
  });
}

/**
 * Catálogo inyectable con la firma (query, limit) que espera metadataService.
 */
export function createYTMusicCatalog() {
  return async function catalogImpl(query, limit, signal) {
    return searchYTMusic(query, limit, signal);
  };
}

/**
 * Consulta de videos para la resolución alternativa. Reutiliza el cliente
 * anónimo ya inicializado. La librería no acepta opciones en searchVideos:
 * una vista del cliente añade signal/timeout al POST sin mutar el transporte
 * compartido ni cancelar las búsquedas de otros usuarios.
 */
function clientWithSignal(client, signal, timeoutMs) {
  const scoped = Object.create(client);
  const transport = client.client;
  if (transport) {
    scoped.client = {
      defaults: transport.defaults,
      post: (url, body, config) => transport.post(url, body, { ...config, signal, timeout: timeoutMs }),
    };
  }
  return scoped;
}

export async function searchYTMusicVideosWithClient(client, query, limit = 8, { signal, timeoutMs = 2000 } = {}) {
  if (signal?.aborted) return [];
  const scoped = clientWithSignal(client, signal, timeoutMs);
  const results = await scoped.searchVideos(query);
  if (signal?.aborted) return [];
  return results.slice(0, limit).map((video) => ({
    id: video.videoId,
    title: video.name,
    artist: typeof video.artist === 'string' ? video.artist : video.artist?.name || '',
    ...(parseDuration(video.duration)>0 && {durationSeconds:parseDuration(video.duration)}),
  })).filter((video) => video.id && video.title);
}

export function createYTMusicVideoSearch() {
  const search = (query, limit, options) => _client
    ? searchYTMusicVideosWithClient(_client, query, limit, options)
    : Promise.reject(new Error('Music catalog unavailable'));
  search.publicVideos = async (query, limit, {signal}) => {
    const { Innertube } = await import('youtubei.js');
    if (signal.aborted) return [];
    const client = await Innertube.create({
      retrieve_player:false, retrieve_innertube_config:false, generate_session_locally:true,
      fetch:(input,init)=>fetch(input,{...init,signal}),
    });
    const page = await client.search(query,{type:'video'});
    return page.results.filter(v=>v.video_id && !v.is_live).slice(0,limit).map(v=>({
      id:v.video_id, title:v.title?.toString(), artist:v.author?.name, durationSeconds:v.duration?.seconds,
    }));
  };
  return search;
}

/** Perfil de artista: nombre, portada, canciones más escuchadas y álbumes. */
export async function getArtistData(artistId) {
  return withClient((client) => getArtistDataWithClient(client, artistId));
}

async function getArtistCatalogWithClient(client, artistId, artistName) {
  if (typeof client.constructRequest !== 'function') return { albums: [], songs: [] };
  try {
    const artistPage = await client.constructRequest('browse', { browseId: artistId });
    const endpoints = artistDiscographyEndpoints(artistPage);
    const topEndpoint = artistTopSongsEndpoint(artistPage);
    const pages = await Promise.all([
      ...endpoints.map(({ endpoint }) => client.constructRequest('browse', endpoint).catch(() => null)),
      topEndpoint?.browseId
        ? client.constructRequest('browse', { browseId: topEndpoint.browseId, params: topEndpoint.params }).catch(() => null)
        : Promise.resolve(null),
    ]);
    const discographyPages = pages.slice(0, endpoints.length);
    const songsPage = pages[endpoints.length];
    return {
      albums: mapArtistDiscographyItems(discographyPages.flatMap(artistDiscographyCards), artistName),
      songs: mapArtistTopSongs(artistTopSongsItems(songsPage), artistId, artistName),
    };
  } catch {
    return { albums: [], songs: [] };
  }
}

export async function getArtistDataWithClient(client, artistId) {
    const a = await verifiedArtistProfile(client, artistId);
    const artistName = a.name ?? null;
    const key = normalizeText(artistName || '');

    // `getArtistAlbums()` de ytmusic-api 5.3.1 asigna el artistId como albumId
    // para todo el estante. Leer los browse IDs reales del estante evita abrir
    // perfiles de artista como si fueran álbumes y permite servir toda la lista.
    let albums = Array.isArray(a.topAlbums) ? a.topAlbums.slice() : [];
    const catalog = await getArtistCatalogWithClient(client, artistId, artistName);
    albums = [...albums, ...catalog.albums];
    const isAlbumId = (id) => typeof id === 'string' && /^MPREb_[\w-]+$/.test(id);
    const seenAlb = new Set();
    const mappedAlbums = albums
      .map(mapAlbumDetailed)
      .filter((al) => al.albumId && isAlbumId(al.albumId))
      // Solo álbumes cuyo artista normalizado sea exactamente el artista buscado,
      // o al menos que el nombre del artista del perfil esté contenido de forma
      // completa en el del álbum (evita "Anna Kavinsky" colar con semilla "Kavinsky").
      .filter((al) => {
        if (!key) return true;
        const alArtist = normalizeText(al.artist || '');
        // Coincidencia exacta o el artista del perfil empieza el del álbum.
        return alArtist === key || alArtist.startsWith(key + ' ') || alArtist.split(/,\s*/).some(p => p === key);
      })
      .filter((al) => { if (seenAlb.has(al.albumId)) return false; seenAlb.add(al.albumId); return true; });
    const rankedSongs = [...(a.topSongs || []), ...catalog.songs];
    const rankedAlbums = rankAlbumsByTopSongs(mappedAlbums, rankedSongs);

    // La lib getArtistSongs está rota para el browseId Top songs actual (HTTP
    // 400); conservamos topSongs y completamos con una búsqueda por nombre,
    // aceptando sólo créditos del artista exacto.
    let rawSongs = Array.isArray(a.topSongs) ? a.topSongs.slice() : [];
    const mappedCatalogSongs = catalog.songs;
    if (artistName && typeof client.searchSongs === 'function') {
      try {
        const searched = await client.searchSongs(artistName);
        const seen = new Set(rawSongs.map((song) => song.videoId || song.id).filter(Boolean));
        for (const song of searched || []) {
          const id = song.videoId || song.id;
          if (id && !seen.has(id)) { seen.add(id); rawSongs.push(song); }
        }
      } catch {}
    }
    const mappedSongs = rawSongs
      .map(mapYTMusicSong)
      .filter((s) => s.id && s.title)
      .filter((s) => !key || belongsToArtist(s, { artistId, name: artistName }));
    for (const song of mappedCatalogSongs) mappedSongs.push(song);
    // Deduplicar por título normalizado (misma canción, distintas subidas).
    const seenTitle = new Set();
    const topSongs = mappedSongs.filter((s) => {
      const k = `${normalizeText(s.title)}|${normalizeText(s.artist)}`;
      if (seenTitle.has(k)) return false;
      seenTitle.add(k);
      return true;
    });
    return {
      artistId,
      name: artistName,
      thumbnail: pickBestThumb(a.thumbnails),
      topSongs,
      albums: rankedAlbums,
      similarArtists: Array.isArray(a.similarArtists)
        ? a.similarArtists
          .map((x) => ({ id: x?.artistId ?? null, name: x?.name ?? null }))
          .filter((x) => x.id && x.name)
        : [],
    };
}

/** Álbum completo: metadatos + lista de pistas. */
const ALBUM_TRACK_LOOKUP_CONCURRENCY = 8;

/**
 * Algunas variantes de la respuesta de álbum conservan `videoId`, pero
 * ytmusic-api no reconoce el título/artista y entrega `name: ""`. Resolver esos
 * IDs exactos evita el antiguo fallback por texto, que podía llenar el álbum con
 * éxitos del mismo artista que no pertenecían a él.
 */
async function hydrateIncompleteAlbumSongs(client, songs) {
  const list = Array.isArray(songs) ? songs : [];
  const incomplete = list.filter((song) => {
    const id = song?.videoId ?? song?.id;
    const title = cleanTitle(song?.name ?? song?.title ?? '');
    return id && !title;
  });
  if (!incomplete.length || typeof client?.getSong !== 'function') return list;

  const limit = createLimiter(ALBUM_TRACK_LOOKUP_CONCURRENCY);
  const settled = await Promise.allSettled(incomplete.map((song) => limit(async () => {
    const id = song.videoId ?? song.id;
    const detail = await client.getSong(id);
    return detail ? { id, detail } : null;
  })));
  const byId = new Map();
  for (const result of settled) {
    if (result.status === 'fulfilled' && result.value?.detail) {
      byId.set(result.value.id, result.value.detail);
    }
  }

  return list.map((song) => {
    const id = song?.videoId ?? song?.id;
    const detail = byId.get(id);
    if (!detail) return song;
    return {
      ...song,
      ...detail,
      // El identificador de la fila del álbum es la membresía probada; un
      // detalle secundario nunca puede sustituirlo por otro video.
      videoId: id,
    };
  });
}

/** Variante inyectable para probar la recuperación de álbum sin red real. */
export async function getAlbumDataWithClient(client, albumId) {
  const al = await client.getAlbum(albumId);
  const songs = await hydrateIncompleteAlbumSongs(client, al.songs);
  // Orden: getAlbum devuelve las filas en el orden del álbum. La hidratación
  // anterior solo completa cada fila por su videoId; nunca reordena ni agrega
  // resultados de una búsqueda textual.
  const cover = pickBestThumb(al.thumbnails);
  const tracks = songs.map((s) => {
    const m = mapYTMusicSong(s);
    // En esta vista, la fuente de verdad para membresía y portada es el álbum
    // solicitado, no un detalle secundario de la canción.
    m.artworkUrl = resolveAlbumTrackArtwork(m.artworkUrl, cover);
    m.album = al.name ?? null;
    m.albumId = albumId;
    return m;
  }).filter(s => s.id && s.title);
  return {
    albumId,
    name: al.name ?? null,
    artist: al.artist?.name ?? null,
    artistId: al.artist?.artistId ?? null,
    year: al.year ?? null,
    cover,
    tracks,
  };
}

export async function getAlbumData(albumId) {
  return withClient((client) => getAlbumDataWithClient(client, albumId));
}

/** Letra nativa de YouTube Music por videoId (texto plano). */
export async function getLyricsById(videoId) {
  return withClient(async (client) => {
    const lines = await client.getLyrics(videoId);
    if (Array.isArray(lines) && lines.length) return lines.join('\n');
    if (typeof lines === 'string' && lines.trim()) return lines;
    return null;
  });
}

/** Convierte "m:ss"/"h:mm:ss" o número a segundos. */
function parseDuration(d) {
  if (typeof d === 'number') return d;
  if (typeof d === 'string' && d.includes(':')) {
    const parts = d.split(':').map(Number);
    if (parts.some(Number.isNaN)) return null;
    return parts.reduce((acc, v) => acc * 60 + v, 0);
  }
  const n = Number(d);
  return Number.isFinite(n) ? n : null;
}

/** Mapea una entrada de "Up Nexts" (radio de YouTube Music) a TrackMetadata. */
function mapUpNext(s) {
  let artist = null, artistId = null;
  if (typeof s.artists === 'string') {
    artist = s.artists;
  } else if (Array.isArray(s.artists) && s.artists.length) {
    artist = s.artists.map((a) => (typeof a === 'string' ? a : a?.name ?? '')).filter(Boolean).join(', ');
    artistId = s.artists[0]?.artistId ?? null;
  } else if (s.artists && typeof s.artists === 'object') {
    artist = s.artists.name ?? null;
    artistId = s.artists.artistId ?? null;
  } else if (typeof s.artist === 'string') {
    artist = s.artist;
  }
  // Preferir portada de álbum (si existe) sobre miniatura de video de YouTube.
  // Las miniaturas de i.ytimg.com son capturas del video, no artwork oficial.
  const albumThumb = pickBestThumb(s.album?.thumbnails);
  const rawThumb = s.thumbnail ? hiRes(s.thumbnail) : pickBestThumb(s.thumbnails);
  // El guard anti-video NO debe reintroducir el thumb de video: si no hay portada
  // de álbum y la única miniatura es de video, se deja null para que actúe el
  // fallback (antes un `|| rawThumb` final anulaba el guard).
  const artworkUrl = albumThumb || (isVideoThumb(rawThumb) ? null : rawThumb);
  return {
    id: s.videoId ?? null,
    title: cleanTitle(s.title ?? s.name ?? null),
    artist,
    artistId,
    album: s.album?.name ?? null,
    albumId: s.album?.albumId ?? null,
    durationSeconds: parseDuration(s.duration),
    artworkUrl,
    releaseDate: null,
    genre: extractGenre(s),
    mainstream: extractPopularity(s),
  };
}

/**
 * Radio / "reproducir a continuación": dado un videoId, devuelve canciones
 * relacionadas (misma línea/estilo) tal como las agrupa YouTube Music.
 * Es la base de la reproducción tipo Spotify (seguir la canción elegida).
 *
 * Mejoras v2:
 *  - Soporta hasta 100 canciones (antes 25).
 *  - Expansión de grafo con hasta 10 semillas secundarias.
 *  - Diversidad de artistas: máximo 3 canciones consecutivas del mismo artista
 *    y máximo 5 canciones en total por artista (antes sin límite).
 *  - Deduplicación estricta por videoId.
 */
/** Timeout por llamada de red que resuelve a `fallback` si expira. (Req 9.4) */
function withTimeoutPerCall(promise, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(fallback); } }, ms);
    Promise.resolve(promise)
      .then((v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } })
      .catch(() => { if (!done) { done = true; clearTimeout(timer); resolve(fallback); } });
  });
}

/**
 * Construye el Seed_Profile de la radio: artista + género + Neighbor_Artist_Set
 * (artistas relacionados) + mainstreamIds (topSongs del artista semilla).
 * Tolerante a fallos: si no hay relacionados, el vecindario es solo la semilla.
 * (Req 1.3, 2.1, 2.5, 4.1, 7.1, 9.2, 9.4)
 */
async function getRadioArtistProfile(client, artistId) {
  if (!artistId) return null;
  const artist = await verifiedArtistProfile(client, artistId);
  if (!artist) return null;
  return {
    name: artist.name ?? null,
    topSongs: Array.isArray(artist.topSongs)
      ? artist.topSongs.map(mapYTMusicSong).filter((s) => s.id && s.title)
      : [],
    similarArtists: Array.isArray(artist.similarArtists)
      ? artist.similarArtists
        .map((a) => ({ id: a?.artistId ?? null, name: a?.name ?? null }))
        .filter((a) => a.id && a.name)
      : [],
  };
}

/**
 * Construye el Seed_Profile usando la respuesta real de getArtist().similarArtists.
 * No usa searchArtists como sustituto de relaciones: esa búsqueda devuelve
 * resultados nominales, no necesariamente artistas del mismo vecindario.
 */
async function buildSeedProfile(client, videoId, config) {
  const seed = await getSongByIdWithClient(client, videoId);
  if (!seed) throw new Error(`No se encontró la semilla ${videoId}`);

  const seedArtist = seed.artist || '';
  const seedArtistId = seed.artistId || null;
  const genre = seed.genre || null;
  const artistData = seedArtistId
    ? await withTimeoutPerCall(getRadioArtistProfile(client, seedArtistId), 5000, null)
    : null;
  const relatedArtists = (Array.isArray(artistData?.similarArtists) ? artistData.similarArtists : [])
    // VLRDCLAK... son playlists/estaciones de YT Music, no artistas reales.
    .filter((a) => a?.id && a?.name && !String(a.id).startsWith('VLR'));

  // Las señales mainstream de artistas relacionados se obtienen en paralelo y
  // con un tope pequeño: enriquecen la radio sin convertir cada solicitud en un
  // fan-out de 25 llamadas. Si fallan, la radio conserva las pistas del perfil.
  const relatedProfiles = await Promise.allSettled(
    relatedArtists.slice(0, 8).map((a) =>
      withTimeoutPerCall(getRadioArtistProfile(client, a.id), 4000, null)),
  );

  const mainstreamIds = new Set();
  const relatedNames = relatedArtists.map((a, i) => ({
    id: a.id,
    name: a.name,
    relevance: Math.max(0.1, 0.95 - i * (0.75 / Math.max(1, relatedArtists.length))),
  }));
  const addArtistSignals = (profile) => {
    if (!profile) return;
    for (const song of profile.topSongs || []) {
      if (song?.id) mainstreamIds.add(String(song.id));
      const parts = String(song?.artist || '')
        .split(/\s*(?:,|&|\/|feat\.?|ft\.?)\s*/i)
        .map((x) => x.trim())
        .filter(Boolean);
      for (const name of parts) relatedNames.push({ name });
    }
  };
  addArtistSignals(artistData);
  for (const result of relatedProfiles) {
    if (result.status === 'fulfilled') addArtistSignals(result.value);
  }

  const neighbors = buildNeighborArtistSet(
    { id: seedArtistId, name: seedArtist },
    relatedNames,
    config,
  );

  return {
    seedVideoId: String(videoId),
    artist: seedArtist,
    artistNorm: normalizeText(seedArtist),
    artistId: seedArtistId,
    genre,
    hasGenre: Boolean(genre && String(genre).trim()),
    neighbors,
    mainstreamIds,
    neighborsFromCatalog: relatedArtists.length > 0,
  };
}


/**
 * Expansión de grafo por rondas (graphDistance 0/1/2). Las semillas intermedias
 * se eligen SOLO entre In_Profile de la ronda previa (corta la deriva). Cada
 * llamada de expansión es tolerante a fallos y con timeout. (Req 3.1, 3.2, 8.1,
 * 9.2, 9.3, 9.4, 9.5)
 * @returns {object[]} RawCandidates con graphDistance anotada
 */
async function expandRounds(client, seedProfile, videoId, config) {
  const out = [];
  const seen = new Set();
  const ingest = (ups, dist) => {
    for (const u of (Array.isArray(ups) ? ups : [])) {
      if (!u || !u.videoId) continue;
      if (u.type && u.type !== 'SONG') continue;
      if (seen.has(u.videoId)) continue;
      const t = mapUpNext(u);
      if (!t.id || !t.title) continue;
      seen.add(u.videoId);
      out.push({ ...t, graphDistance: dist, seedArtistNorm: seedProfile.artistNorm });
    }
  };

  // La respuesta directa es la señal más fiable de vecindario disponible en
  // ytmusic-api: suele contener bandas reales, mientras similarArtists puede
  // contener estaciones/playlists con IDs VLRDCLAK... . Se incorporan sus
  // artistas al perfil antes de elegir semillas para la expansión.
  const directUpNexts = await client.getUpNexts(videoId);
  const directArtists = (Array.isArray(directUpNexts) ? directUpNexts : [])
    .map((u) => {
      const name = typeof u?.artists === 'string'
        ? u.artists
        : Array.isArray(u?.artists)
          ? u.artists.map((a) => typeof a === 'string' ? a : a?.name || '').filter(Boolean).join(', ')
          : u?.artists?.name || u?.artist || '';
      return { name };
    })
    .filter((a) => a.name);
  if (directArtists.length) {
    const existingNeighbors = (seedProfile.neighbors || [])
      .filter((n) => !n.isSeed)
      .map((n) => ({ id: n.id, name: n.name, relevance: n.relevance }));
    seedProfile.neighbors = buildNeighborArtistSet(
      { id: seedProfile.artistId, name: seedProfile.artist },
      [...existingNeighbors, ...directArtists],
      config,
    );
    seedProfile.neighborsFromCatalog = true;
  }
  ingest(directUpNexts, 0);

  const inProfileSeedsAt = (dist) => out
    .filter((c) => c.graphDistance === dist && classifyCandidate(seedProfile, c).inProfile)
    .slice(0, config.EXPANSION_SEEDS_PER_ROUND)
    .map((c) => c.id)
    .filter((id) => id && id !== videoId);

  for (let dist = 1; dist <= config.MAX_GRAPH_DISTANCE; dist++) {
    const seeds = inProfileSeedsAt(dist - 1);
    if (!seeds.length) break;
    const batches = await Promise.allSettled(
      seeds.map((id) => withTimeoutPerCall(Promise.resolve(client.getUpNexts(id)).catch(() => []), 5000, [])),
    );
    for (const b of batches) {
      ingest(b.status === 'fulfilled' ? b.value : [], dist);
    }
  }
  return out;
}

/**
 * Radio / "reproducir a continuación" con cohesión de género/artista sostenida.
 * Orquesta: perfil de semilla → expansión por rondas (solo In_Profile) →
 * ensamblado puro con cuotas (radioCohesion.assembleRadio). Conserva la firma y
 * el retorno (array de TrackMetadata). (Req 1.3, 6.1, 8.1, 8.4)
 */
export async function getRadio(videoId, limit = RADIO_CONFIG.TARGET_QUEUE_LENGTH) {
  const requestedLimit = requestedRadioLength(limit);
  return withClient(async (client) => {
    const config = RADIO_CONFIG;
    const seedProfile = await buildSeedProfile(client, videoId, config);
    const raw = await expandRounds(client, seedProfile, videoId, config);
    const { tracks } = assembleRadio(seedProfile, raw, requestedLimit, config);
    // Devolver TrackMetadata sin los campos internos de clasificación.
    return tracks.map(({ inProfile, mainstream, score, graphDistance, seedArtistNorm, ...meta }) => meta);
  });
}

export function createYTMusicRadio() { return (videoId, limit) => getRadio(videoId, limit); }

async function getSongByIdWithClient(client, videoId) {
  if (!videoId) return null;
  const s = await client.getSong(videoId);
  if (!s) return null;
  return {
    id: s.videoId ?? videoId,
    title: cleanTitle(s.name ?? null),
    artist: s.artist?.name ?? null,
    artistId: s.artist?.artistId ?? null,
    album: s.album?.name ?? null,
    albumId: s.album?.albumId ?? null,
    cover: pickBestThumb(s.thumbnails) || null,
    durationSeconds: s.duration ?? null,
    genre: extractGenre(s),
    mainstream: extractPopularity(s),
  };
}

export async function getSongById(videoId) {
  if (!videoId) return null;
  return withClient((client) => getSongByIdWithClient(client, videoId));
}

export function createYTMusicSong() { return (videoId) => getSongById(videoId); }

function mapAlbumDetailed(al) {
  return {
    albumId: al.albumId ?? null,
    name: al.name ?? null,
    artist: al.artist?.name ?? null,
    year: al.year ?? null,
    cover: pickBestThumb(al.thumbnails),
  };
}

/** Implementaciones inyectables para las rutas de artista/álbum/letras. */
export function createYTMusicArtist() { return (artistId) => getArtistData(artistId); }
export function createYTMusicAlbum() { return (albumId) => getAlbumData(albumId); }
export function createYTMusicLyrics() { return (videoId) => getLyricsById(videoId); }

function mapArtistDetailed(a) {
  return { artistId: a.artistId ?? null, name: a.name ?? null, thumbnail: pickBestThumb(a.thumbnails) };
}

/** Puntúa una pista frente a la query (título exacto, artista, solape). */
function scoreSearchSong(queryNorm, song, primaryArtistNorm) {
  const title = normalizeText(song.title || '');
  const artist = normalizeText(song.artist || '');
  let sc = 0;
  if (title === queryNorm) sc += 100;
  else if (title.startsWith(queryNorm) || queryNorm.startsWith(title)) sc += 70;
  else if (title.includes(queryNorm) || queryNorm.includes(title)) sc += 45;
  else {
    const qt = new Set(queryNorm.split(' ').filter((w) => w.length > 1));
    const tt = title.split(' ').filter((w) => w.length > 1);
    const hit = tt.filter((w) => qt.has(w)).length;
    sc += hit * 12;
  }
  if (artist === queryNorm) sc += 90;
  else if (artistNameMatches(song.artist, queryNorm)) sc += 70;
  else if (artist.includes(queryNorm) || queryNorm.includes(artist)) sc += 35;

  if (primaryArtistNorm) {
    if (artist === primaryArtistNorm || artistNameMatches(song.artist, primaryArtistNorm)) sc += 55;
    else sc -= 25; // en búsqueda de artista, castigar covers/ajenos
  }
  // Covers / tributos / karaoke suelen contaminar resultados de artista
  if (/\b(cover|tribute|karaoke|instrumental|nightcore|8-bit|string quartet|lullaby|baby shark)\b/i.test(`${song.title} ${song.artist}`)) {
    sc -= 40;
  }
  if (song.source === 'soundcloud') sc -= 15;
  return sc;
}

/**
 * Ordena (y opcionalmente filtra) canciones de búsqueda.
 * - Query ≈ nombre de artista → prioriza/filtra canciones de ese artista.
 * - Query ≈ título → la canción exacta primero, luego relacionadas.
 */
export function rankSearchSongs(query, songs, artists = []) {
  const nq = normalizeText(query || '');
  if (!nq || !Array.isArray(songs) || !songs.length) return songs || [];

  // Artista principal: match exacto o muy cercano con la query.
  let primary = null;
  for (const a of artists) {
    const na = normalizeText(a?.name || '');
    if (!na) continue;
    if (na === nq || nq === na || artistNameMatches(a.name, query) || artistNameMatches(query, a.name) || (na.split(' ').length >= 2 && (` ${nq} `).includes(` ${na} `))) {
      primary = a;
      break;
    }
  }
  // También si el top song ya es del artista buscado y la query es su nombre.
  const primaryNorm = primary ? normalizeText(primary.name) : null;
  const isArtistQuery = Boolean(primaryNorm);

  let list = songs.slice();
  if (isArtistQuery) {
    const own = list.filter((s) => artistNameMatches(s.artist, primary.name));
    const rest = list.filter((s) => !artistNameMatches(s.artist, primary.name));
    // Primero solo del artista; el resto (género/relacionados) al final.
    list = [...own, ...rest];
  }

  return list
    .map((s, i) => ({ s, i, sc: scoreSearchSong(nq, s, primaryNorm) }))
    .sort((a, b) => b.sc - a.sc || a.i - b.i)
    .map((x) => x.s);
}

/** Búsqueda combinada: canciones + álbumes + artistas (en paralelo). */
export async function searchAllYTMusic(query, limit = 20) {
  return withClient((client) => searchAllWithClient(client, query, limit));
}

// Exportada para test: recibe el `client` como parámetro (inyectable) y
// contiene la lógica pura de combinar songs/álbumes/artistas + el invariante
// "si las 3 sub-consultas fallan → lanzar".
export async function searchAllWithClient(client, query, limit = 20) {
  const pageCalls = typeof client.constructRequest === 'function'
    ? Object.entries(SEARCH_FILTERS).map(async ([type, params]) => parseSearchRows(await client.constructRequest('search', { query, params }), type))
    : [client.searchSongs(query), client.searchAlbums(query), client.searchArtists(query)].map((promise, index) => Promise.resolve(promise).then((results) => ({ results, continuation: null, type: ['songs', 'albums', 'artists'][index] })));
  const [songsR, albumsR, artistsR] = await Promise.allSettled(pageCalls);
  // Si las TRES sub-consultas fallan, el cliente/red está caído: lanzar para
  // que withClient() re-inicialice y reintente, y si aun así falla, que el
  // endpoint active su retry/fallback. Antes se devolvía {songs:[],albums:[],
  // artists:[]} como éxito → la UI mostraba "Sin resultados" (engañoso).
  if (songsR.status === 'rejected' && albumsR.status === 'rejected' && artistsR.status === 'rejected') {
    throw songsR.reason || albumsR.reason || artistsR.reason || new Error('searchAll: todas las sub-consultas fallaron');
  }
  const continuations = {
    songs: songsR.status === 'fulfilled' ? songsR.value.continuation : null,
    albums: albumsR.status === 'fulfilled' ? albumsR.value.continuation : null,
    artists: artistsR.status === 'fulfilled' ? artistsR.value.continuation : null,
  };
  let songs = songsR.status === 'fulfilled' ? songsR.value.results.slice(0, Math.max(limit, 30)).map(mapYTMusicSong).filter(t => t.id && t.title) : [];
  let albums = albumsR.status === 'fulfilled' ? albumsR.value.results.map(mapAlbumDetailed).filter(a => a.albumId) : [];
  const artists = rankArtistResults(
    query,
    artistsR.status === 'fulfilled' ? artistsR.value.results.map(mapArtistDetailed).filter(a => a.artistId) : [],
  );

  // An exact artist search is entity navigation, not a fuzzy song/album query.
  // Resolve its real profile first, then suppress text homonyms and tribute
  // channels from all three result groups.
  const primaryArtist = exactArtistMatch(query, artists);
  if (primaryArtist) {
    let profile = null;
    try { profile = await getArtistDataWithClient(client, primaryArtist.artistId); } catch {}
    const ownSongs = profile?.topSongs || [];
    const directSongs = songs.filter((song) => belongsToArtist(song, primaryArtist));
    const songById = new Map();
    for (const song of [...ownSongs, ...directSongs]) if (song?.id && !songById.has(song.id)) songById.set(song.id, song);
    const ownAlbums = profile?.albums || albums.filter((album) => belongsToArtist(album, primaryArtist));
    const albumById = new Map();
    for (const album of [...ownAlbums, ...albums]) {
      if (album?.albumId && belongsToArtist(album, primaryArtist) && !albumById.has(album.albumId)) albumById.set(album.albumId, album);
    }
    return {
      songs: [...songById.values()].slice(0, Math.max(limit, 30)),
      albums: [...albumById.values()],
      artists: [primaryArtist],
      continuations: { songs: null, albums: null, artists: null },
      context: { kind: 'artist', artistId: primaryArtist.artistId, name: primaryArtist.name },
    };
  }
  albums = albums.slice(0, 20);
  const visibleArtists = artists.slice(0, 20);

  // Mejora para búsquedas de género/estilo: cuando los resultados de canciones
  // no son representativos (artistas poco conocidos dominan el top), enriquecer
  // con canciones de los artistas más representativos de los álbumes encontrados.
  // Solo si la query NO parece un artista concreto (evita contaminar "System of a Down").
  const nq = normalizeText(query);
  const looksLikeArtist = visibleArtists.some((a) => {
    const na = normalizeText(a.name || '');
    return na === nq || artistNameMatches(a.name, query);
  });

  if (!looksLikeArtist && songs.length > 0 && albums.length > 0) {
    const songArtistKeys = new Set(songs.map(s => (s.artist || '').toLowerCase().replace(/\s+/g, '')));
    const albumArtists = albums
      .map(a => a.artist).filter(Boolean)
      .filter(a => !songArtistKeys.has(a.toLowerCase().replace(/\s+/g, '')));
    const missingArtists = [...new Set(albumArtists)].slice(0, 4);
    if (missingArtists.length) {
      const extra = await Promise.all(missingArtists.map(async (artist) => {
        try {
          const r = await client.searchSongs(`${artist} ${query}`);
          return r.slice(0, 2).map(mapYTMusicSong).filter(t => t.id && t.title);
        } catch { return []; }
      }));
      const extraFlat = extra.flat();
      if (extraFlat.length) {
        const merged = [];
        let ei = 0;
        for (let i = 0; i < songs.length; i++) {
          merged.push(songs[i]);
          if ((i + 1) % 3 === 0 && ei < extraFlat.length) merged.push(extraFlat[ei++]);
        }
        while (ei < extraFlat.length) merged.push(extraFlat[ei++]);
        songs = merged;
      }
    }
  }

  songs = rankSearchSongs(query, songs, artists).slice(0, limit);
  const direct = { songs, albums, artists: visibleArtists, continuations };
  let timer;
  try {
    const { enrichSearchContext } = await import('../lib/searchContext.js');
    return await Promise.race([
      enrichSearchContext(client, query, direct, { normalize: normalizeText, mapSong: mapYTMusicSong, mapAlbum: mapAlbumDetailed, mapArtist: mapArtistDetailed, loadAlbum: getAlbumDataWithClient }).then(result => ({ ...result, songs: result.songs.slice(0, limit), albums: result.albums.slice(0, 20), artists: result.artists.slice(0, 20), continuations: result.continuations || direct.continuations })),
      new Promise(resolve => { timer = setTimeout(() => resolve(direct), 5000); }),
    ]);
  } finally { clearTimeout(timer); }
}

export async function searchMoreYTMusic(query, type, continuation) {
  if (!SEARCH_FILTERS[type] || typeof continuation !== 'string' || !continuation || continuation.length > 8192) {
    throw new Error('Parámetros de continuación inválidos.');
  }
  return withClient(async (client) => {
    if (typeof client.constructRequest !== 'function') throw new Error('El proveedor no admite paginación.');
    const page = parseSearchRows(await client.constructRequest('search', {}, { continuation }), type);
    const mapped = type === 'songs'
      ? page.results.map(mapYTMusicSong).filter((item) => item.id && item.title)
      : type === 'albums'
        ? page.results.map(mapAlbumDetailed).filter((item) => item.albumId)
        : page.results.map(mapArtistDetailed).filter((item) => item.artistId);
    return { results: mapped, continuation: page.continuation };
  });
}

export function createYTMusicSearchAll() { return (query, limit) => searchAllYTMusic(query, limit); }
export function createYTMusicSearchMore() { return (query, type, continuation) => searchMoreYTMusic(query, type, continuation); }

// The shared client owns initialization. Locale is request-local, even when
// two searches in different languages use the same connection pool.
export async function musicSearch(kind, {q,params,continuation,hl,gl,id}, signal) {
  const client = await getClientSafe();
  signal.throwIfAborted();
  if (kind === 'next') {
    const rows = await client.getUpNexts(id);
    return {tracks:rows.map(mapUpNext).filter(t => t.id && t.title && t.id !== id)};
  }
  const clientVersion = client.config.INNERTUBE_CLIENT_VERSION;
  async function request(endpoint, body, token) {
    const query = new URLSearchParams({prettyPrint:'false'});
    if (token) {
      query.set('continuation',token);
      query.set('ctoken',token);
    }
    const response = await fetch('https://music.youtube.com/youtubei/v1/' + endpoint + '?' + query, {
      method:'POST', signal, redirect:'error',
      headers:{'content-type':'application/json','x-youtube-client-name':'67','x-youtube-client-version':clientVersion},
      body:JSON.stringify({context:{client:{clientName:'WEB_REMIX',clientVersion,hl,gl}},...body}),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('No se pudo consultar YouTube Music.');
    }
    return response.json();
  }
  if (kind === 'suggestions') {
    return {items:filterMusicSuggestions(parseSuggestions(await request('music/get_search_suggestions', {input:q})))};
  }
  if (kind === 'playlist') {
    const playlistId = id.replace(/^VL/, '');
    const browseId = playlistId.startsWith('MPSP') ? playlistId : 'VL' + playlistId;
    const first = parsePlaylistPage(await request('browse',{browseId}));
    const seen = new Set();
    let token = first.continuation;
    while (token) {
      if (seen.has(token) || seen.size >= 100) throw new Error('Paginación de lista inválida.');
      seen.add(token);
      const page = parsePlaylistPage(await request('browse',{},token));
      first.tracks.push(...page.tracks);
      token = page.continuation;
    }
    if (!first.tracks.length && !first.name) throw new Error('Lista no disponible.');
    return {playlistId,name:first.name,cover:first.cover,tracks:first.tracks};
  }
  const body = kind === 'more' ? {} : {query:q, ...(params ? {params} : {})};
  return filterMusicSearchResult(parseYtmSearch(await request('search',body,continuation)));
}

// Eager initialization on module load.
// startInit() arranca la inicialización inmediatamente al importar el módulo,
// de modo que cuando llegue la primera búsqueda el cliente ya puede estar listo.
// Errores silenciados: el reintento ocurre en la próxima llamada a getClientSafe().
startInit().catch(() => {});
