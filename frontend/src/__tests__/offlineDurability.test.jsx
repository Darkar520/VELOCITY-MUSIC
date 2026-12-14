/**
 * offlineDurability.test.jsx — invariante del usuario: "una vez descargada, una
 * canción NO se pierde nunca".
 *
 * Cubre las dos causas reales por las que una biblioteca ya descargada volvía a
 * aparecer como no descargada:
 *   1. El almacenamiento no era persistente → el navegador podía desalojar
 *      IndexedDB entera (presión de disco en Chrome, inactividad en iOS).
 *   2. Las lecturas de mantenimiento usaban getAll(), materializando todos los
 *      blobs a la vez; el arranque tardaba tanto que `downloaded` seguía vacío y
 *      el auto-reanudado re-descargaba lo que ya estaba en disco.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Blob as NativeBlob } from 'node:buffer';
import { FALLBACK_COVER } from '../constants.js';

// ── Stub mínimo de IndexedDB con soporte de cursor ────────────────────────────
function makeIDBStub(records) {
  const store = new Map(records.map((r) => [r.id, r]));
  const req = (resultFn) => {
    const r = { onsuccess: null, onerror: null, result: undefined };
    setTimeout(() => { r.result = resultFn(); r.onsuccess?.(); }, 0);
    return r;
  };
  const objectStore = {
    getAllKeys: () => req(() => [...store.keys()]),
    get: (id) => req(() => store.get(id)),
    put: (rec) => { store.set(rec.id, rec); return req(() => true); },
    delete: (id) => { store.delete(id); return req(() => true); },
    openCursor: () => {
      const entries = [...store.values()];
      let i = 0;
      const r = { onsuccess: null, onerror: null, result: null };
      const step = () => {
        if (i >= entries.length) { r.result = null; r.onsuccess?.(); return; }
        const value = entries[i++];
        r.result = { value, continue: () => setTimeout(step, 0) };
        r.onsuccess?.();
      };
      setTimeout(step, 0);
      return r;
    },
  };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => {
      const tx = { objectStore: () => objectStore, oncomplete: null, onerror: null };
      setTimeout(() => tx.oncomplete?.(), 0);
      return tx;
    },
  };
  return {
    open: () => {
      const r = { onsuccess: null, onerror: null, onupgradeneeded: null, result: db };
      setTimeout(() => r.onsuccess?.(), 0);
      return r;
    },
    __store: store,
  };
}

const BIG = 3 * 1024 * 1024; // 3 MB por pista, como en producción

describe('almacenamiento persistente (anti-desalojo)', () => {
  beforeEach(() => { vi.resetModules(); });

  it('solicita persistencia cuando aún no la tiene', async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal('navigator', { storage: { persisted: async () => false, persist } });
    const offline = await import('../offline.js');
    await expect(offline.ensurePersistentStorage()).resolves.toBe(true);
    expect(persist).toHaveBeenCalled();
  });

  it('no vuelve a pedirla si ya es persistente', async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal('navigator', { storage: { persisted: async () => true, persist } });
    const offline = await import('../offline.js');
    await expect(offline.ensurePersistentStorage()).resolves.toBe(true);
    expect(persist).not.toHaveBeenCalled();
  });

  it('degrada sin lanzar si el navegador no soporta la API', async () => {
    vi.stubGlobal('navigator', {});
    const offline = await import('../offline.js');
    await expect(offline.ensurePersistentStorage()).resolves.toBe(false);
  });
});

describe('lecturas de mantenimiento sin cargar todos los blobs', () => {
  beforeEach(() => { vi.resetModules(); });

  it('listMetas devuelve la metadata de todas las pistas (fallback sobre tracks)', async () => {
    // Sin store `meta` (biblioteca previa a v3): recorre `tracks` con cursor.
    const recs = Array.from({ length: 5 }, (_, i) => ({
      id: 't' + i, meta: { id: 't' + i, title: 'T' + i, artist: 'A' }, blob: { size: BIG }, at: i,
    }));
    vi.stubGlobal('indexedDB', makeIDBStub(recs));
    const offline = await import('../offline.js');
    const metas = await offline.listMetas();
    expect(metas).toHaveLength(5);
    expect(metas.map((m) => m.id)).toContain('t3');
  });

  it('el recorrido de tracks usa cursor, nunca getAll (no materializa los blobs)', async () => {
    // Invariante que importa: getAll sobre `tracks` cargaría TODOS los blobs.
    // Sobre el store ligero `meta` sí es correcto usarlo (son unos KB).
    const recs = [{ id: 'a', meta: { id: 'a' }, blob: { size: BIG }, at: 0 }];
    const stub = makeIDBStub(recs);
    let tracksGetAll = 0;
    vi.stubGlobal('indexedDB', {
      ...stub,
      open: () => {
        const r = stub.open();
        const orig = r.result;
        r.result = {
          ...orig,
          objectStoreNames: { contains: (n) => n === 'tracks' || n === 'lyrics' }, // sin `meta`
          transaction: (...a) => {
            const tx = orig.transaction(...a);
            const os = tx.objectStore();
            return { ...tx, objectStore: () => ({ ...os, getAll: () => { tracksGetAll++; return os.openCursor(); } }) };
          },
        };
        return r;
      },
    });
    const offline = await import('../offline.js');
    await offline.listMetas();
    expect(tracksGetAll).toBe(0);
  });

  it('pruneInvalid solo borra registros sin blob y conserva los válidos', async () => {
    const recs = [
      { id: 'ok1', meta: { id: 'ok1' }, blob: { size: BIG }, at: 1 },
      { id: 'roto', meta: { id: 'roto' }, blob: { size: 0 }, at: 2 },
      { id: 'ok2', meta: { id: 'ok2' }, blob: { size: BIG }, at: 3 },
    ];
    const stub = makeIDBStub(recs);
    vi.stubGlobal('indexedDB', stub);
    const offline = await import('../offline.js');
    const bad = await offline.pruneInvalid();
    expect(bad).toEqual(['roto']);
    // Invariante: una descarga válida NUNCA se borra en el mantenimiento.
    expect(stub.__store.has('ok1')).toBe(true);
    expect(stub.__store.has('ok2')).toBe(true);
  });

  it('downloadsInfo suma bytes y ordena por recencia', async () => {
    const recs = [
      { id: 'a', meta: { id: 'a' }, blob: { size: 1000 }, at: 10 },
      { id: 'b', meta: { id: 'b' }, blob: { size: 2000 }, at: 30 },
      { id: 'c', meta: { id: 'c' }, blob: { size: 3000 }, at: 20 },
    ];
    vi.stubGlobal('indexedDB', makeIDBStub(recs));
    const offline = await import('../offline.js');
    const info = await offline.downloadsInfo();
    expect(info.count).toBe(3);
    expect(info.bytes).toBe(6000);
    expect(info.items.map((i) => i.id)).toEqual(['b', 'c', 'a']);
  });

  it('listIds sigue leyendo solo claves (camino barato del arranque)', async () => {
    const recs = Array.from({ length: 120 }, (_, i) => ({
      id: 'd' + i, meta: { id: 'd' + i }, blob: { size: BIG }, at: i,
    }));
    vi.stubGlobal('indexedDB', makeIDBStub(recs));
    const offline = await import('../offline.js');
    const ids = await offline.listIds();
    expect(ids).toHaveLength(120);
  });
});

// ── v3: integridad, cuota y store de metadatos separado ─────────────────────
function makeIDBStubV3(records, metaRecords = [], opts = {}) {
  const tracks = new Map(records.map((r) => [r.id, r]));
  const meta = new Map(metaRecords.map((r) => [r.id, r]));
  const maps = { tracks, meta, covers:new Map() };
  const req = (resultFn, tx) => {
    if (tx) tx.pending++;
    const r = { onsuccess: null, onerror: null, result: undefined };
    setTimeout(() => {
      r.result = resultFn(); r.onsuccess?.();
      if (tx) { tx.pending--; tx.finish(); }
    }, 0);
    return r;
  };
  const mkStore = (name, tx) => ({
    getAll: () => req(() => [...maps[name].values()], tx),
    getAllKeys: () => req(() => [...maps[name].keys()], tx),
    get: (id) => req(() => maps[name].get(id), tx),
    put: (rec) => { if (!opts.quota) maps[name].set(rec.id, rec); return req(() => true, tx); },
    delete: (id) => { maps[name].delete(id); return req(() => true, tx); },
    clear: () => { maps[name].clear(); return req(() => true, tx); },
    openCursor: () => {
      const entries = [...maps[name].values()];
      let i = 0;
      const r = { onsuccess: null, onerror: null, result: null };
      const step = () => {
        if (i >= entries.length) { r.result = null; r.onsuccess?.(); return; }
        const value = entries[i++];
        r.result = { value, continue: () => setTimeout(step, 0) };
        r.onsuccess?.();
      };
      setTimeout(step, 0);
      return r;
    },
  });
  const db = {
    objectStoreNames: { contains: (n) => n === 'tracks' || n === 'meta' || n === 'lyrics' || n === 'covers' },
    transaction: () => {
      let timer;
      const tx = { pending: 0, objectStore: (n) => mkStore(n, tx), oncomplete: null, onerror: null, onabort: null, error: opts.quota ? { name: 'QuotaExceededError' } : null,
        finish() {
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (tx.pending) return;
            if (opts.quota) tx.onerror?.(); else tx.oncomplete?.();
          }, 0);
        },
      };
      tx.finish();
      return tx;
    },
  };
  return {
    open: () => {
      const r = { onsuccess: null, onerror: null, onupgradeneeded: null, result: db };
      setTimeout(() => r.onsuccess?.(), 0);
      return r;
    },
    __tracks: tracks,
    __meta: meta, __covers: maps.covers,
  };
}

describe('integridad del audio guardado', () => {
  beforeEach(() => { vi.resetModules(); });

  it('excluye una clave ilegible sin borrar el registro hasta el reemplazo completo', async () => {
    const old = { id:'broken', blob:{size:900}, size:901, meta:{id:'broken'} };
    const fake = makeIDBStubV3([old]);
    vi.stubGlobal('indexedDB', fake);
    const {requestRepair} = await import('../downloadRepair.js');
    requestRepair(old.id);
    vi.resetModules();
    const offline = await import('../offline.js');
    expect(await offline.listIds()).toEqual([]);
    expect(fake.__tracks.get(old.id)).toBe(old);
    await offline.saveTrack(old.meta,{size:901,type:'audio/webm'},{cacheCover:false});
    expect(await offline.listIds()).toEqual([old.id]);
    expect((await offline.getBlob(old.id)).size).toEqual(901);
  });

  it('getBlob devuelve null si el blob está truncado (tamaño != registrado)', async () => {
    const recs = [{ id: 'trunc', meta: { id: 'trunc' }, blob: { size: 1000 }, size: 5000, at: 1 }];
    vi.stubGlobal('indexedDB', makeIDBStubV3(recs));
    const offline = await import('../offline.js');
    // Truncada → se trata como NO descargada y se vuelve a bajar, en vez de
    // reproducir audio cortado.
    await expect(offline.getBlob('trunc')).resolves.toBeNull();
  });

  it('getBlob devuelve el blob cuando el tamaño coincide', async () => {
    const recs = [{ id: 'ok', meta: { id: 'ok' }, blob: { size: 5000 }, size: 5000, at: 1 }];
    vi.stubGlobal('indexedDB', makeIDBStubV3(recs));
    const offline = await import('../offline.js');
    await expect(offline.getBlob('ok')).resolves.toEqual({ size: 5000 });
  });

  it('getBlob tolera registros antiguos sin campo size', async () => {
    const recs = [{ id: 'legacy', meta: { id: 'legacy' }, blob: { size: 4242 }, at: 1 }];
    vi.stubGlobal('indexedDB', makeIDBStubV3(recs));
    const offline = await import('../offline.js');
    await expect(offline.getBlob('legacy')).resolves.toEqual({ size: 4242 });
  });

  it('pruneInvalid borra los truncados y conserva los íntegros', async () => {
    const recs = [
      { id: 'bien', meta: { id: 'bien' }, blob: { size: 900 }, size: 900, at: 1 },
      { id: 'trunc', meta: { id: 'trunc' }, blob: { size: 100 }, size: 900, at: 2 },
    ];
    const stub = makeIDBStubV3(recs);
    vi.stubGlobal('indexedDB', stub);
    const offline = await import('../offline.js');
    await expect(offline.pruneInvalid()).resolves.toEqual(['trunc']);
    expect(stub.__tracks.has('bien')).toBe(true);
  });
});

describe('cuota agotada', () => {
  beforeEach(() => { vi.resetModules(); });

  it('saveTrack lanza QuotaError para que el lote pare', async () => {
    vi.stubGlobal('indexedDB', makeIDBStubV3([], [], { quota: true }));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })));
    const offline = await import('../offline.js');
    await expect(offline.saveTrack({ id: 'x', cover: '' }, { size: 10, type: 'audio/webm' }))
      .rejects.toBeInstanceOf(offline.QuotaError);
  });

  it('saveTrack rechaza un blob vacío (no registra descargas fantasma)', async () => {
    vi.stubGlobal('indexedDB', makeIDBStubV3([]));
    const offline = await import('../offline.js');
    await expect(offline.saveTrack({ id: 'y', cover: '' }, { size: 0 })).rejects.toThrow();
  });
});

describe('store de metadatos separado (v3)', () => {
  beforeEach(() => { vi.resetModules(); });

  it('moves legacy artwork to binary v4 storage without replacing audio and shares metadata reads', async () => {
    const meta = {id:'old', cover:'data:image/png;base64,aGVsbG8=', artworkUrl:'data:image/png;base64,aGVsbG8='};
    const song = {id:meta.id, meta, blob:new Blob(['unchanged']), size:9, at:1};
    const db = makeIDBStubV3([song], [{id:meta.id, meta, size:9, at:1}]);
    vi.stubGlobal('indexedDB', db);
    const offline = await import('../offline.js');
    const [a,b] = await Promise.all([offline.listMetas(), offline.listMetas()]);
    expect(a).toBe(b);
    expect(a[0].cover).toBe('/offline-artwork/old');
    await vi.waitFor(() => expect(db.__covers.get('old')?.blob.size).toBe(5));
    expect(db.__covers.get('old').type).toBe('image/png');
    expect(JSON.stringify([...db.__meta.values()])).not.toContain('data:image/');
    expect(db.__tracks.get('old')).toBe(song);
    expect(await offline.getBlob('old')).toBe(song.blob);
    expect(await offline.listMetas()).toBe(a);
    await offline.saveTrack({id:'new',cover:meta.cover}, new Blob(['new']));
    expect(db.__covers.get('new').blob).toBeInstanceOf(Blob);
    expect(JSON.stringify([...db.__meta.values()])).not.toContain('data:image/');
    expect((await offline.downloadsInfo()).bytes).toBe(12);
    await offline.deleteTrack('old');
    expect(db.__covers.has('old')).toBe(false);
    expect(await offline.listMetas()).toHaveLength(1);
    await offline.deleteAll();
    expect(db.__covers.size).toBe(0);
    expect(await offline.listMetas()).toHaveLength(0);
  });

  it('repairs a legacy download from its list-size HTTP cache while offline in a 354-song library', async () => {
    const original = '/img?u=' + encodeURIComponent('https://lh3.googleusercontent.com/album=w1200-h1200-l90-rj') + '&id=legacy';
    const cachedUrl = new URL('/img?u=' + encodeURIComponent('https://lh3.googleusercontent.com/album=w512-h512-l90-rj') + '&id=legacy', location.origin).href;
    const records = Array.from({ length: 354 }, (_, i) => {
      const id = i === 0 ? 'legacy' : 'saved-' + i;
      const meta = { id, title: id, cover: i === 0 ? original : 'data:image/png;base64,aGVsbG8=' };
      return { id, meta, blob: new Blob(['audio-' + i]), at: i };
    });
    const stub = makeIDBStubV3(records, records);
    vi.stubGlobal('indexedDB', stub);
    const fetcher = vi.fn(() => { throw new Error('offline'); });
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('caches', { keys: async () => ['velocity-artwork-v1'], open: async () => ({ keys: async () => [{ url: cachedUrl }], match: async request => (request.url || request) === cachedUrl ? new Response(new NativeBlob(['artwork'], { type: 'image/png' })) : undefined }) });
    vi.stubGlobal('navigator', { onLine: false });
    try {
      const offline = await import('../offline.js');
      const repaired = await offline.backfillCovers();
      expect(repaired).toHaveLength(1);
      expect(repaired[0].id).toBe('legacy');
      expect(repaired[0].cover).toBe('/offline-artwork/legacy');
      expect(stub.__covers.get('legacy').blob.type).toBe('image/png');
      expect(stub.__meta.get('legacy').meta.cover).toBe(repaired[0].cover);
      expect(fetcher).not.toHaveBeenCalled();
      for (const record of records) expect(stub.__tracks.get(record.id).blob).toBe(record.blob);
    } finally { vi.unstubAllGlobals(); }
  });

  it('keeps a preview usable offline and replaces it on reconnect without fetching the song again', async () => {
    const meta = {id:'reconnect', title:'Keep this title', cover:'/img?u=' +
      encodeURIComponent('https://lh3.googleusercontent.com/album=w1200-h1200-l90-rj') + '&id=reconnect'};
    const blob = new Blob(['original audio']);
    const record = {id:meta.id, meta, blob, size:blob.size, at:11};
    const stub = makeIDBStubV3([record], [record]);
    vi.stubGlobal('indexedDB',stub);
    const preview = async () => new Response(new NativeBlob(['preview'], {type:'image/jpeg'}),
      {headers:{'content-type':'image/jpeg','X-Velocity-Artwork-Preview':'1'}});
    const full = async () => new Response(new NativeBlob(['full'], {type:'image/jpeg'}));
    const fetcher = vi.fn().mockImplementationOnce(preview).mockImplementationOnce(preview).mockImplementation(full);
    vi.stubGlobal('fetch',fetcher);
    vi.stubGlobal('navigator',{onLine:true});
    try {
      const offline = await import('../offline.js');
      const small = await offline.saveCover(meta.id,meta.cover);
      expect(small.artworkRetryUrl).toContain('w1200-h1200');
      expect(small.cover).toBe('/offline-artwork/reconnect');
      expect(await stub.__covers.get(meta.id).blob.text()).toBe('preview');
      const options = {coverFor: () => small.cover};
      vi.stubGlobal('navigator',{onLine:false});
      expect(await offline.backfillCovers(options)).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(1);
      vi.stubGlobal('navigator',{onLine:true});
      expect(await offline.backfillCovers(options)).toEqual([]);
      expect((await offline.getMeta(meta.id)).cover).toBe(small.cover);
      const repaired = await offline.backfillCovers(options);
      expect(repaired).toHaveLength(1);
      expect(repaired[0].cover).toBe(small.cover);
      expect(await stub.__covers.get(meta.id).blob.text()).toBe('full');
      expect(repaired[0].title).toBe(meta.title);
      expect(repaired[0].artworkRetryUrl).toBeUndefined();
      expect(stub.__tracks.get(meta.id).blob).toBe(blob);
      expect(stub.__meta.get(meta.id).meta).toEqual(repaired[0]);
      expect(await offline.backfillCovers(options)).toEqual([]);
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(fetcher.mock.calls.every(([url]) => url === small.artworkRetryUrl)).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it('repairs an empty legacy cover when the catalog knows the image', async () => {
    const blob = new Blob(['original-audio']);
    const meta = { id: 'empty-legacy-cover', title: 'Title', artist: 'Artist', cover: '' };
    const record = { id: meta.id, meta, blob, size: blob.size, at: 1 };
    const stub = makeIDBStubV3([record], [record]);
    vi.stubGlobal('indexedDB', stub);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new NativeBlob(['image'], { type: 'image/png' }))));
    const offline = await import('../offline.js');
    const repaired = await offline.backfillCovers({ coverFor: id => id === meta.id ? '/known-image.png' : '' });
    expect(repaired).toHaveLength(1);
    expect(stub.__meta.get(meta.id).meta.cover).toBe('/offline-artwork/'+meta.id);
    expect(stub.__covers.get(meta.id).blob.type).toBe('image/png');
    expect(stub.__tracks.get(meta.id).blob).toBe(blob);
  });

  it('replaces the built-in placeholder when real artwork becomes known', async () => {
    const meta = { id: 'placeholder-cover', title: 'Title', cover: FALLBACK_COVER };
    const rec = { id: meta.id, meta, blob: new Blob(['audio']), at: 1 };
    const stub = makeIDBStubV3([rec], [rec]);
    vi.stubGlobal('indexedDB', stub);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new NativeBlob(['image'], { type: 'image/png' }))));
    const offline = await import('../offline.js');
    const saved = await offline.saveCover(meta.id, '/actual-image.png');
    expect(saved.cover).toBe('/offline-artwork/'+meta.id);
    expect(stub.__covers.get(meta.id).blob.type).toBe('image/png');
    expect(stub.__meta.get(meta.id).meta.cover).toBe(saved.cover);
  });

  it('never recreates audio deleted while its cover request is in flight', async () => {
    const meta = { id: 'deleted-during-cover', title: 'Title', cover: '' };
    const rec = { id: meta.id, meta, blob: new Blob(['audio']), at: 1 };
    const stub = makeIDBStubV3([rec], [rec]);
    vi.stubGlobal('indexedDB', stub);
    let release, started;
    const fetching = new Promise(resolve => { started = resolve; });
    vi.stubGlobal('fetch', vi.fn(() => { started(); return new Promise(resolve => { release = resolve; }); }));
    const offline = await import('../offline.js');
    const saving = offline.saveCover(meta.id, '/actual-image.png');
    await fetching;
    await offline.deleteTrack(meta.id);
    release(new Response(new NativeBlob(['image'], { type: 'image/png' })));
    await expect(saving).resolves.toBeNull();
    expect(stub.__tracks.has(meta.id)).toBe(false);
    expect(stub.__meta.has(meta.id)).toBe(false);
  });

  it('a failed cover commit reports no repair and preserves existing metadata', async () => {
    const meta = { id: 'cover-quota', title: 'Title', cover: '' };
    const rec = { id: meta.id, meta, blob: new Blob(['audio']), at: 1 };
    const options = { quota: false };
    const stub = makeIDBStubV3([rec], [rec], options);
    vi.stubGlobal('indexedDB', stub);
    vi.stubGlobal('fetch', vi.fn(async () => { options.quota = true; return new Response(new NativeBlob(['image'], { type: 'image/png' })); }));
    const offline = await import('../offline.js');
    await expect(offline.saveCover(meta.id, '/actual-image.png')).resolves.toBeNull();
    expect(stub.__meta.get(meta.id).meta).toEqual(meta);
    expect(stub.__tracks.get(meta.id).blob).toBe(rec.blob);
  });

  it('saves a proxied cover locally before acknowledging a new download', async () => {
    const stub = makeIDBStubV3([]);
    vi.stubGlobal('indexedDB', stub);
    const fetchCover = vi.fn(async () => new Response(new NativeBlob(['image'], { type: 'image/png' })));
    vi.stubGlobal('fetch', fetchCover);
    const offline = await import('../offline.js');
    const meta = { id: 'local-art', title: 'Title', artist: 'Artist', album: 'Album', durationSeconds: 123, cover: '/img?u=https%3A%2F%2Fcdn.test%2Fart.png&id=local-art' };
    const saved = await offline.saveTrack(meta, new Blob(['audio'], { type: 'audio/mp4' }));
    expect(fetchCover.mock.calls[0][0]).toContain('/img?u=https%3A%2F%2Fcdn.test%2Fart.png&id=local-art');
    expect(fetchCover.mock.calls[0][0]).not.toContain('%2Fimg%3F');
    expect(saved.cover).toBe('/offline-artwork/'+meta.id);
    expect(stub.__covers.get(meta.id).blob.type).toBe('image/png');
    expect(stub.__meta.get(meta.id).meta).toEqual(saved);
    expect(stub.__tracks.get(meta.id).meta).toEqual(saved);
    expect(saved).toMatchObject({ title: 'Title', artist: 'Artist', album: 'Album', durationSeconds: 123 });
  });

  it('backfills legacy proxied artwork without nesting the proxy or touching audio bytes', async () => {
    const blob = new Blob(['original-audio']);
    const meta = { id: 'legacy-art', title: 'Old', cover: '/img?u=https%3A%2F%2Fcdn.test%2Fart.png&id=legacy-art' };
    const record = { id: meta.id, meta, blob, size: blob.size, at: 1 };
    const stub = makeIDBStubV3([record], [record]);
    vi.stubGlobal('indexedDB', stub);
    const fetchCover = vi.fn(async () => new Response(new NativeBlob(['image'], { type: 'image/png' })));
    vi.stubGlobal('fetch', fetchCover);
    const offline = await import('../offline.js');
    const fixed = await offline.backfillCovers();
    expect(fetchCover.mock.calls[0][0]).not.toContain('%2Fimg%3F');
    expect(fixed[0].cover).toBe('/offline-artwork/'+meta.id);
    expect(stub.__covers.get(meta.id).blob.type).toBe('image/png');
    expect(stub.__tracks.get(meta.id).blob).toBe(blob);
    expect(stub.__meta.get(meta.id).meta.cover).toBe(fixed[0].cover);
  });

  it('listMetas usa el store ligero cuando ya está poblado', async () => {
    const metaRecs = [{ id: 'm1', meta: { id: 'm1', title: 'Rápido' }, at: 1, size: 10, type: '' }];
    // `tracks` tiene otra cosa: si leyera de ahí, el título no coincidiría.
    const trackRecs = [{ id: 'zz', meta: { id: 'zz', title: 'Lento' }, blob: { size: 999 }, at: 1 }];
    vi.stubGlobal('indexedDB', makeIDBStubV3(trackRecs, metaRecs));
    const offline = await import('../offline.js');
    const metas = await offline.listMetas();
    expect(metas).toHaveLength(1);
    expect(metas[0].title).toBe('Rápido');
  });

  it('migra desde tracks cuando el store de metadatos está vacío, sin perder nada', async () => {
    const trackRecs = [
      { id: 'a', meta: { id: 'a', title: 'A' }, blob: { size: 111 }, at: 1 },
      { id: 'b', meta: { id: 'b', title: 'B' }, blob: { size: 222 }, at: 2 },
    ];
    const stub = makeIDBStubV3(trackRecs, []);
    vi.stubGlobal('indexedDB', stub);
    const offline = await import('../offline.js');
    const metas = await offline.listMetas();
    expect(metas.map((m) => m.id).sort()).toEqual(['a', 'b']);
    // El audio original sigue intacto: la migración es aditiva.
    expect(stub.__tracks.size).toBe(2);
  });

  it('deleteTrack limpia los dos stores (nada de descargas fantasma)', async () => {
    const stub = makeIDBStubV3(
      [{ id: 'g', meta: { id: 'g' }, blob: { size: 5 }, size: 5, at: 1 }],
      [{ id: 'g', meta: { id: 'g' }, at: 1, size: 5, type: '' }],
    );
    vi.stubGlobal('indexedDB', stub);
    const offline = await import('../offline.js');
    await offline.deleteTrack('g');
    expect(stub.__tracks.has('g')).toBe(false);
    expect(stub.__meta.has('g')).toBe(false);
  });

  it('deleteAll vacía audio y metadatos', async () => {
    const stub = makeIDBStubV3(
      [{ id: 'h', meta: { id: 'h' }, blob: { size: 5 }, size: 5, at: 1 }],
      [{ id: 'h', meta: { id: 'h' }, at: 1, size: 5, type: '' }],
    );
    vi.stubGlobal('indexedDB', stub);
    const offline = await import('../offline.js');
    await offline.deleteAll();
    expect(stub.__tracks.size).toBe(0);
    expect(stub.__meta.size).toBe(0);
  });
});
