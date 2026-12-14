// Almacenamiento offline de canciones con IndexedDB.
// Guarda el audio (blob) + metadatos dentro del propio navegador/app,
// sin diálogo de "guardar como". Persiste entre sesiones.

import '../public/offline-artwork.js';
import '../public/downloads-db.js';
import { FALLBACK_COVER } from './constants.js';
import { needsRepair, finishRepair, clearRepairs } from './downloadRepair.js';
const STORE = 'tracks';
const LYRICS_STORE = 'lyrics';
// v3: store de metadatos SEPARADO del audio. Leer metadatos ya no obliga a
// deserializar los blobs: `tracks` pesa cientos de MB, `meta` unos pocos KB.
const META_STORE = 'meta';
const urls = new Map();
const loading = new Map();
let snapshot;
let pendingCovers = false;
const { artworkUrl, coverRecord, migrate, splitArtwork } = globalThis.VelocityDownloadDB;
const openDB = () => globalThis.VelocityDownloadDB.openOffline();
const storesFor = db => [STORE, META_STORE, 'covers'].filter(name => db.objectStoreNames.contains(name));

function release(id) {
  if (urls.has(id)) URL.revokeObjectURL(urls.get(id));
  urls.delete(id);
  loading.delete(id);
}

export function invalidateMetadata(id) {
  snapshot = undefined;
  if (id) release(id);
  else for (const key of [...urls.keys(), ...loading.keys()]) release(key);
}

// A fresh page may be offline before the service worker takes control.
export async function loadArtworkUrl(src) {
  const id = decodeURIComponent(src.slice('/offline-artwork/'.length));
  if (urls.has(id)) {
    const url = urls.get(id);
    urls.delete(id);
    urls.set(id, url);
    return url;
  }
  if (!loading.has(id)) {
    const request = (async () => {
      const store = globalThis.VelocityDownloadDB.createStore();
      const blob = await store.getCover(id) || await globalThis.VelocityOfflineArtwork.legacyBlob((await store.getSavedMeta(id))?.cover);
      if (!blob || loading.get(id) !== request) return null;
      const url = URL.createObjectURL(blob);
      urls.set(id, url);
      if (urls.size > 96) release(urls.keys().next().value);
      return url;
    })().finally(() => { if (loading.get(id) === request) loading.delete(id); });
    loading.set(id, request);
  }
  return loading.get(id);
}

export const hasPendingCovers = () => pendingCovers;


/** Error de cuota agotada: el lote debe pararse, no seguir fallando pista a pista. */
export class QuotaError extends Error {
  constructor(message = 'Almacenamiento lleno') { super(message); this.name = 'QuotaError'; }
}

function isQuotaError(err) {
  const n = err && (err.name || '');
  return n === 'QuotaExceededError' || n === 'NS_ERROR_DOM_QUOTA_REACHED' || n === 'QuotaError';
}

/**
 * Marca el almacenamiento como PERSISTENTE.
 *
 * Sin esto el origen es "best-effort" y el navegador puede DESALOJAR IndexedDB
 * entera cuando hay presión de disco (Chrome) o tras unos días sin abrir la app
 * (Safari/iOS). Con cientos de MB de audio descargado eso significa que las
 * descargas "desaparecen" solas entre sesiones — el motivo real por el que una
 * biblioteca ya descargada volvía a aparecer como no descargada.
 *
 * Chrome lo concede sin prompt si hay engagement/PWA instalada; si se deniega,
 * se degrada silenciosamente (no rompe nada, solo sigue siendo desalojable).
 */
export async function ensurePersistentStorage() {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch { return false; }
}

function lyricsStatus(data) {
  if (data?.synced) return 'synced';
  if (data?.plain) return 'plain';
  return ['pending', 'failed'].includes(data?.status) ? data.status : 'pending';
}

function lyricsRecord(id, data = {}, previous = null) {
  const synced = data.synced || previous?.synced || null;
  const plain = data.plain || previous?.plain || null;
  return {
    ...(previous || {}),
    id,
    synced,
    plain,
    translation: data.translation || ((synced === previous?.synced && plain === previous?.plain) ? previous?.translation : null) || null,
    source: data.source || previous?.source || null,
    status: lyricsStatus({ ...data, synced, plain }),
    error: data.error || null,
    attempts: Number.isFinite(data.attempts) ? data.attempts : Number(previous?.attempts || 0),
    lastAttemptAt: data.lastAttemptAt || previous?.lastAttemptAt || null,
    at: Date.now(),
  };
}

async function putLyricsRecord(id, data) {
  if (!id || !data) return false;
  try {
    const db = await openDB();
    if (!db.objectStoreNames.contains(LYRICS_STORE)) return false;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(LYRICS_STORE, 'readwrite');
      tx.objectStore(LYRICS_STORE).put(data);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch { return false; }
}

/** Guarda letra (LRC y/o plain) para reproducción offline. */
export async function saveLyrics(id, data) {
  if (!id || !data) return false;
  const previous = await getLyrics(id);
  return putLyricsRecord(id, lyricsRecord(id, data, previous));
}

/** Persiste el estado de resolución aunque aún no haya letra disponible. */
export async function saveLyricsStatus(id, status, details = {}) {
  if (!id || !['pending', 'synced', 'plain', 'failed'].includes(status)) return false;
  const previous = await getLyrics(id);
  const record = lyricsRecord(id, {
    ...details,
    status,
    synced: status === 'synced' ? details.synced : previous?.synced,
    plain: status === 'plain' ? details.plain : previous?.plain,
  }, previous);
  record.status = record.synced ? 'synced' : record.plain ? 'plain' : status;
  return putLyricsRecord(id, record);
}

/** Lee letra cacheada (offline), incluyendo el estado persistido. */
export async function getLyrics(id) {
  if (!id) return null;
  try {
    const db = await openDB();
    if (!db.objectStoreNames.contains(LYRICS_STORE)) return null;
    return await new Promise((resolve) => {
      const tx = db.transaction(LYRICS_STORE, 'readonly');
      const rq = tx.objectStore(LYRICS_STORE).get(id);
      rq.onsuccess = () => {
        const value = rq.result || null;
        resolve(value ? { ...value, status: lyricsStatus(value) } : null);
      };
      rq.onerror = () => resolve(null);
    });
  } catch { return null; }
}

/** Lista estados de letras para construir un reporte de cobertura real. */
export async function listLyrics() {
  try {
    const db = await openDB();
    if (!db.objectStoreNames.contains(LYRICS_STORE)) return [];
    return await new Promise((resolve) => {
      const tx = db.transaction(LYRICS_STORE, 'readonly');
      const rq = tx.objectStore(LYRICS_STORE).getAll();
      rq.onsuccess = () => resolve((rq.result || []).map((value) => ({ ...value, status: lyricsStatus(value) })));
      rq.onerror = () => resolve([]);
    });
  } catch { return []; }
}

export async function deleteLyrics(id) {
  if (!id) return false;
  try {
    const db = await openDB();
    if (!db.objectStoreNames.contains(LYRICS_STORE)) return false;
    await new Promise((resolve) => {
      const tx = db.transaction(LYRICS_STORE, 'readwrite');
      tx.objectStore(LYRICS_STORE).delete(id);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    });
    return true;
  } catch { return false; }
}

export async function saveTrack(meta, blob, { cacheCover = true } = {}) {
  const db = await openDB();
  if (!blob || !blob.size) throw new Error('blob vacío');
  const previous = await getMeta(meta?.id);
  const input = cacheCover ? await globalThis.VelocityOfflineArtwork.prepare(meta, previous) : { ...previous, ...meta };
  const {meta:m, cover} = await splitArtwork(input);
  const at = Date.now();
  // `size`/`type` quedan registrados para poder VERIFICAR la integridad después:
  // sin ellos una descarga truncada (blob a medias) es indistinguible de una
  // completa y se reproduce cortada.
  const size = blob.size;
  const type = blob.type || '';
  const stores = storesFor(db);
  try {
    await new Promise((resolve, reject) => {
      // Una sola transacción para audio + metadatos: o entran los dos, o
      // ninguno. Así `meta` nunca anuncia una descarga que no existe.
      const tx = db.transaction(stores, 'readwrite');
      if (cover) tx.objectStore('covers').put(cover);
      tx.objectStore(STORE).put({ id: m.id, meta: m, blob, at, size, type });
      if (stores.length > 1) tx.objectStore(META_STORE).put({ id: m.id, meta: m, at, size, type });
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (err) {
    if (isQuotaError(err)) throw new QuotaError();
    throw err;
  }
  invalidateMetadata(m.id);
  if (!isSavedCover(m.cover) || m.artworkRetryUrl) pendingCovers = true;
  finishRepair(m.id);
  return m;
}

const isSavedCover = cover => typeof cover === 'string' && /^(data:image\/|\/offline-artwork\/)/i.test(cover) && cover !== FALLBACK_COVER;

/** Persist a discovered image without fetching or replacing downloaded audio. */
export async function saveCover(id, cover) {
  if (!id || !cover || cover === FALLBACK_COVER) return null;
  const meta = await getMeta(id);
  if (!meta) return null;
  const repair = meta.artworkRetryUrl;
  if (isSavedCover(meta.cover) && !repair) return meta;
  if (repair && (globalThis.navigator?.onLine === false || await globalThis.velocityManualOffline?.())) return null;
  // The catalog may already contain the preview data URL. Only the original
  // resource can replace it, and another preview must never downgrade it.
  const art = await globalThis.VelocityOfflineArtwork.readCover(repair || cover, id);
  if (!art?.blob || (repair && art.artworkRetryUrl)) return null;
  const db = await openDB();
  return new Promise((resolve) => {
    let updated = null;
    const tx = db.transaction([META_STORE, 'covers'], 'readwrite');
    const records = tx.objectStore(META_STORE);
    const request = records.get(id);
    request.onsuccess = () => {
      const rec = request.result;
      if (!rec?.meta || rec.meta.artworkRetryUrl !== repair || rec.meta.cover !== meta.cover) return;
      updated = { ...rec.meta, cover:artworkUrl(id), artworkStatus:'ready' };
      if (art.artworkRetryUrl) updated.artworkRetryUrl = art.artworkRetryUrl;
      else delete updated.artworkRetryUrl;
      tx.objectStore('covers').put(coverRecord(id, art.blob, art.artworkRetryUrl));
      records.put({ ...rec, meta:updated });
    };
    tx.oncomplete = () => {
      if (updated) invalidateMetadata(id);
      resolve(updated);
    };
    tx.onerror = tx.onabort = () => resolve(null);
  });
}

// Rellena las carátulas de descargas antiguas que aún tengan URL
// remota. También recupera variantes del caché sin red. Devuelve las metas
// actualizadas para refrescar la interfaz. Dos peticiones como máximo.
let lastBackfill = -Infinity;
export async function scheduleCoverBackfill(options) {
  if (!pendingCovers || Date.now() - lastBackfill < 300000) return [];
  lastBackfill = Date.now();
  await new Promise(resolve => idle(resolve));
  return pendingCovers ? backfillCovers(options) : [];
}

let _backfill = null;
export function backfillCovers({ coverFor } = {}) {
  if (!_backfill) _backfill = fillCovers(coverFor).finally(() => { _backfill = null; });
  return _backfill;
}
async function fillCovers(coverFor) {
  // Primero recolectar SOLO metadatos (sin cargar los blobs de la biblioteca).
  // El registro completo se lee
  // individualmente y solo para los pocos que hay que reescribir.
  const pend = (await listMetas()).filter(m => m?.id && (m.artworkRetryUrl || !isSavedCover(m.cover)));
  const updated = [];
  let cursor = 0;
  async function lane() {
    while (cursor < pend.length) {
      const {id, cover} = pend[cursor++];
      const saved = await saveCover(id, coverFor?.(id, cover) || cover);
      if (saved) updated.push(saved);
    }
  }
  await Promise.all([lane(), lane()]);
  if (updated.length === pend.length && !updated.some(m => m.artworkRetryUrl)) pendingCovers = false;
  return updated;
}

export async function getRecord(id) {
  const db = await openDB();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, 'readonly');
    const rq = tx.objectStore(STORE).get(id);
    rq.onsuccess = () => resolve(rq.result || null);
    rq.onerror = () => resolve(null);
  });
}

/** Read metadata without deserializing the audio blob. */
export async function getMeta(id) {
  if (!id) return null;
  const db = await openDB();
  if (!db.objectStoreNames.contains(META_STORE)) return (await getRecord(id))?.meta || null;
  return new Promise((resolve, reject) => {
    const request = db.transaction(META_STORE, 'readonly').objectStore(META_STORE).get(id);
    request.onsuccess = () => resolve(request.result?.meta || null);
    request.onerror = () => reject(request.error);
  });
}

/**
 * Blob del audio, VERIFICADO.
 *
 * Si el tamaño real no coincide con el registrado, la descarga está truncada
 * (corte de red a media escritura): se devuelve null para que la app la trate
 * como no descargada y la vuelva a bajar, en vez de reproducir audio cortado.
 */
export async function getBlob(id) {
  const r = await getRecord(id);
  if (!r || !r.blob || !r.blob.size) return null;
  if (Number.isFinite(r.size) && r.size > 0 && r.blob.size !== r.size) return null;
  return r.blob;
}

export async function deleteTrack(id) {
  const db = await openDB();
  const stores = storesFor(db);
  return new Promise((resolve) => {
    // Borrar de los dos stores a la vez: si `meta` sobreviviera, la app creería
    // que la pista sigue descargada y no volvería a ofrecerla.
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore(STORE).delete(id);
    if (stores.length > 1) tx.objectStore(META_STORE).delete(id);
    if (stores.includes('covers')) tx.objectStore('covers').delete(id);
    tx.oncomplete = () => { invalidateMetadata(id); finishRepair(id); resolve(true); };
    tx.onerror = () => resolve(false);
  });
}

export async function listIds() {
  const db = await openDB();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, 'readonly');
    const rq = tx.objectStore(STORE).getAllKeys();
    rq.onsuccess = () => resolve((rq.result || []).filter(id => !needsRepair(id)));
    rq.onerror = () => resolve([]);
  });
}

/**
 * Recorre los registros de uno en uno con un cursor.
 *
 * IMPORTANTE: no usar getAll() aquí. getAll() materializa TODOS los registros
 * —blobs de audio incluidos— en memoria a la vez: con una biblioteca de cientos
 * de canciones son cientos de MB de golpe, lo que congela el arranque y en móvil
 * puede hacer que el navegador mate la pestaña. Con cursor el pico de memoria es
 * un solo registro.
 *
 * `fn(record)` puede devolver un valor para acumular; devolver `false` corta.
 */
function eachRecord(db, fn) {
  return new Promise((resolve) => {
    let tx;
    try { tx = db.transaction(STORE, 'readonly'); } catch { resolve(); return; }
    const rq = tx.objectStore(STORE).openCursor();
    rq.onsuccess = () => {
      const cur = rq.result;
      if (!cur) { resolve(); return; }
      let cont = true;
      try { cont = fn(cur.value) !== false; } catch { /* ignore */ }
      if (cont) cur.continue(); else resolve();
    };
    rq.onerror = () => resolve();
  });
}

const idle = fn => globalThis.requestIdleCallback
  ? globalThis.requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 32);

const migrating = new Set();
let migrationRunning = false;
function scheduleMigration(db, ids) {
  for (const id of ids) migrating.add(id);
  if (migrationRunning || !ids.length) return;
  migrationRunning = true;
  async function batch() {
    const next = Array.from(migrating).slice(0, 6);
    await Promise.all(next.map(id => migrate(db, id).catch(() => {}).finally(() => migrating.delete(id))));
    if (migrating.size) idle(batch);
    else migrationRunning = false;
  }
  idle(batch);
}

// Bounded batches also cap IPC memory on the first visit after upgrading v3.
async function metadataSnapshot() {
  const db = await openDB();
  const records = [];
  const legacy = [];
  const paged = typeof IDBKeyRange !== 'undefined' && db.objectStoreNames.contains('covers');
  if (db.objectStoreNames.contains(META_STORE)) {
    let range;
    do {
      const page = await new Promise((resolve, reject) => {
        const store = db.transaction(META_STORE, 'readonly').objectStore(META_STORE);
        if (!store.getAll) { resolve([]); return; }
        const req = paged ? store.getAll(range, 64) : store.getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      for (const row of page) {
        const {id, at, size, meta} = row;
        if (meta?.cover?.startsWith('data:image/') && meta.cover !== FALLBACK_COVER) {
          legacy.push(id);
          records.push({id, at, size, meta:{...meta, cover:artworkUrl(id)}});
        } else records.push({id, at, size, meta});
      }
      if (!paged || page.length < 64) break;
      range = IDBKeyRange.lowerBound(page.at(-1).id, true);
    } while (range);
  }
  if (!records.length) {
    // Pre-v3 libraries and records with missing sizes only. Never bulk-read audio.
    const missing = [];
    await eachRecord(db, r => {
      if (!r?.id) return;
      const rec = {id:r.id, meta:r.meta || {id:r.id}, at:r.at || 0, size:r.size ?? r.blob?.size ?? 0, type:r.type || r.blob?.type || ''};
      missing.push(rec);
      records.push(rec);
    });
    if (missing.length && db.objectStoreNames.contains(META_STORE)) {
      const tx = db.transaction([STORE, META_STORE], 'readwrite');
      const os = tx.objectStore(META_STORE);
      for (const rec of missing) {
        const check = tx.objectStore(STORE).getKey?.(rec.id);
        if (check) check.onsuccess = () => { if (check.result && os.add) os.add(rec); };
        else os.put(rec);
        if (rec.meta.cover?.startsWith('data:image/')) legacy.push(rec.id);
      }
    }
  }
  if (db.objectStoreNames.contains('covers')) scheduleMigration(db, legacy);
  const metas = records.map(r => r.meta).filter(Boolean);
  return {records, metas};
}

function readSnapshot() {
  if (!snapshot) {
    const pending = metadataSnapshot().then(value => {
      if (snapshot === pending) pendingCovers = value.metas.some(m => m.artworkRetryUrl || !isSavedCover(m.cover));
      return value;
    }, error => {
      if (snapshot === pending) snapshot = undefined;
      throw error;
    });
    snapshot = pending;
  }
  return snapshot;
}

export async function listMetas() {
  try { return (await readSnapshot()).metas; } catch { return []; }
}

export async function downloadsInfo() {
  const {records} = await readSnapshot();
  const missing = new Map(records.filter(r => !Number.isFinite(r.size)).map(r => [r.id, r]));
  if (missing.size) await eachRecord(await openDB(), row => {
    if (missing.has(row.id)) missing.get(row.id).size = row.blob?.size || 0;
  });
  const items = records.map(({id, meta, size, at}) => ({id, meta:meta || {id}, size:size || 0, at:at || 0}));
  items.sort((a,b) => b.at - a.at);
  return { count:items.length, bytes:items.reduce((total, r) => total + r.size, 0), items };
}

// Borra TODAS las descargas de una vez.
export async function deleteAll() {
  const db = await openDB();
  const stores = storesFor(db);
  return new Promise((resolve) => {
    const tx = db.transaction(stores, 'readwrite');
    tx.objectStore(STORE).clear();
    if (stores.length > 1) tx.objectStore(META_STORE).clear();
    if (stores.includes('covers')) tx.objectStore('covers').clear();
    tx.oncomplete = () => { invalidateMetadata(); pendingCovers = false; clearRepairs(); resolve(true); };
    tx.onerror = () => resolve(false);
  });
}

// Elimina registros corruptos (sin blob o de tamaño 0) para que no queden
// descargas "rotas" ni ocupando espacio. Devuelve los ids eliminados.
export async function pruneInvalid() {
  const db = await openDB();
  const bad = [];
  await eachRecord(db, (r) => {
    if (!r || !r.id) return;
    // Sin blob / vacío → corrupto. Tamaño distinto al registrado → truncado.
    const empty = !r.blob || !r.blob.size;
    const truncated = Number.isFinite(r.size) && r.size > 0 && r.blob && r.blob.size !== r.size;
    if (empty || truncated) bad.push(r.id);
  });
  for (const id of bad) await deleteTrack(id);
  return bad;
}

export function schedulePrune(onDone) {
  const key = 'velocity.lastPrune';
  try {
    if (Date.now() - Number(localStorage.getItem(key)) < 86400000) return;
    localStorage.setItem(key, String(Date.now()));
  } catch { return; }
  const run = () => pruneInvalid().then(onDone).catch(() => {});
  if (globalThis.requestIdleCallback) requestIdleCallback(run, { timeout: 15000 });
  else setTimeout(run, 5000);
}
