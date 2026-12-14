/**
 * useDownloads — tests de COMPORTAMIENTO de las descargas offline.
 *
 * Blinda los invariantes que ya causaron incidencias en producción:
 *  - No re-descargar lo que YA está en IndexedDB (fuente de verdad), aunque el
 *    estado de React vaya por detrás por la hidratación asíncrona.
 *  - Reconciliar la cola de pendientes con el disco.
 *  - Parar el lote cuando se agota la cuota, en vez de fallar pista a pista.
 *  - Marcar como descargada solo cuando el blob está realmente guardado.
 */
import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  signDownloadUrl: vi.fn(async () => '/api/stream-proxy?exp=1&sig=x'),
  ensureStreamUrl: vi.fn(async () => '/api/stream-proxy?exp=1&sig=x'),
  saveTracks: vi.fn(async () => {}),
  _streamSignCache: { clear: vi.fn() },
}));

const offlineMock = vi.hoisted(() => {
  class QuotaError extends Error {
    constructor(m = 'Almacenamiento lleno') { super(m); this.name = 'QuotaError'; }
  }
  return {
    saveTrack: vi.fn(async () => {}),
    listIds: vi.fn(async () => []),
    listMetas: vi.fn(async () => []),
    getBlob: vi.fn(async () => null),
    deleteTrack: vi.fn(async () => true),
    deleteAll: vi.fn(async () => true),
    downloadsInfo: vi.fn(async () => ({ count: 0, bytes: 0, items: [] })),
    ensurePersistentStorage: vi.fn(async () => true),
    backfillCovers: vi.fn(async () => []),
  scheduleCoverBackfill: vi.fn(async () => []),
  invalidateMetadata: vi.fn(),
    saveCover: vi.fn(async () => null),
    QuotaError,
  };
});

vi.mock('../../api.js', () => ({ api: apiMock }));
vi.mock('../../offline.js', () => offlineMock);
vi.mock('../../offlineLibrary.js', () => ({ scheduleLibraryOfflineSync: vi.fn() }));

import { useDownloads } from '../useDownloads.js';
import { downloadJobs } from '../../downloads.js';
import { progressLabel } from '../../downloadProgress.js';
import { requestRepair, clearRepairs, finishRepair } from '../../downloadRepair.js';
import { useConnectionStore } from '../../store/connectionStore.js';
import { usePlayerStore } from '../../store/playerStore.js';
import { cacheTrack, trackById } from '../../catalog.js';
import { makeTrack } from '../../__tests__/uiFixtures.js';

function setup() {
  const showToast = vi.fn();
  const pendingRef = { current: new Set() };
  const savePending = vi.fn();
  const hook = renderHook(() => useDownloads({ quality: 'high', showToast, pendingRef, savePending }));
  return { ...hook, showToast, pendingRef, savePending };
}

describe('useDownloads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    offlineMock.listIds.mockResolvedValue([]);
    offlineMock.saveTrack.mockResolvedValue(undefined);
    apiMock.ensureStreamUrl.mockResolvedValue('/api/stream-proxy?exp=1&sig=x');
    usePlayerStore.setState({ downloaded: new Set(), downloading: new Set() });
    // fetch devuelve un blob con tamaño válido
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => ({ size: 4096, type: 'audio/webm' }) })));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('persists a cover discovered later for the current downloaded song without downloading audio', async () => {
    usePlayerStore.setState({ track: { id: 'late-art', title: 'Title', cover: '' }, downloaded: new Set(['late-art']) });
    const { unmount } = setup();
    await act(async () => {
      usePlayerStore.setState({ track: { id: 'late-art', title: 'Title', cover: '/late-image.png' } });
    });
    expect(offlineMock.saveCover).toHaveBeenCalledWith('late-art', '/late-image.png');
    expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
    expect(offlineMock.saveTrack).not.toHaveBeenCalled();
    await act(async () => { for (let time = 1; time <= 20; time++) usePlayerStore.setState({ time }); });
    expect(offlineMock.saveCover).toHaveBeenCalledTimes(1);
    expect(offlineMock.backfillCovers).not.toHaveBeenCalled();
    unmount();
  });

  it('a cover repair retains newer catalog text while promoting the saved image', async () => {
    const track = { id: 'cover-with-newer-text', title: 'Current title', artist: 'Current artist', cover: '/actual-image.png' };
    cacheTrack(track);
    usePlayerStore.setState({ track, downloaded: new Set([track.id]) });
    offlineMock.saveCover.mockResolvedValueOnce({ id: track.id, title: 'Older title', artist: 'Older artist', cover: 'data:image/png;base64,aGVsbG8=' });
    await act(async () => { setup(); });
    expect(trackById(track.id)).toMatchObject({ title: 'Current title', artist: 'Current artist', cover: 'data:image/png;base64,aGVsbG8=' });
  });

  it('descarga una pista y la marca como descargada', async () => {
    const t = makeTrack({ id: 'x1', title: 'Toxicity', artist: 'SOAD' });
    cacheTrack(t);
    const { result } = setup();
    await act(async () => { await result.current.download(t); });
    expect(offlineMock.saveTrack).toHaveBeenCalled();
    expect(offlineMock.saveTrack.mock.calls[0][2]).toEqual({ cacheCover: false });
    expect(usePlayerStore.getState().downloaded.has('x1')).toBe(true);
  });

  it('reconcilia tareas residuales solo con audio legible y respeta tareas pausadas', async () => {
    const ids = ['legible', 'corrupta', 'pausada'];
    usePlayerStore.setState({ downloaded:new Set(ids) });
    const jobs = ids.map((id,i) => ({ id, meta:makeTrack({id}), status:['foreground','failed','paused'][i] }));
    vi.spyOn(downloadJobs,'list').mockResolvedValue(jobs);
    const remove = vi.spyOn(downloadJobs,'remove').mockResolvedValue();
    offlineMock.getBlob.mockResolvedValueOnce({size:8000}).mockRejectedValueOnce(new Error('read failed'));
    const pendingRef = {current:new Set(ids)};
    const {unmount} = renderHook(()=>useDownloads({quality:'high',pendingRef,authed:true}));
    try {
      await act(async()=>{ await vi.waitFor(()=>expect(remove).toHaveBeenCalledWith('legible')); });
      expect(remove).toHaveBeenCalledTimes(1);
      expect([...pendingRef.current]).toEqual(['corrupta']);
      expect(fetch).not.toHaveBeenCalled();
    } finally { unmount(); }
  });

  it('repara solo la pista ilegible cuando vuelve la conexión', async () => {
    const t = makeTrack({id:'broken-offline'});
    cacheTrack(t);
    useConnectionStore.getState().setNetworkDown(true);
    const pendingRef = {current:new Set()};
    offlineMock.saveTrack.mockImplementationOnce(async track => { finishRepair(track.id); });
    const {unmount} = renderHook(()=>useDownloads({quality:'high',pendingRef,authed:true}));
    try {
      await act(async()=>{ await new Promise(resolve=>setTimeout(resolve, 0)); });
      await act(async()=>requestRepair(t.id));
      expect(fetch).not.toHaveBeenCalled();
      expect(pendingRef.current.has(t.id)).toBe(true);
      await act(async()=>{
        useConnectionStore.getState().setNetworkDown(false);
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(()=>expect(offlineMock.saveTrack).toHaveBeenCalledOnce());
      });
      expect(pendingRef.current.size).toBe(0);
      expect(usePlayerStore.getState().downloaded.has(t.id)).toBe(true);
      expect(apiMock.signDownloadUrl).toHaveBeenCalledOnce();
    } finally {
      unmount();
      clearRepairs();
      useConnectionStore.getState().setNetworkDown(false);
    }
  });

  it('espera al reproductor antes de preparar transferencias nuevas', async () => {
    const t = makeTrack({id:'priority'});
    cacheTrack(t);
    const { result } = setup();
    let pending;
    await act(async () => {
      usePlayerStore.setState({ loadingAudio:true });
      pending = result.current.download(t);
      await new Promise(done => setTimeout(done, 20));
    });
    expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
    expect(apiMock.signDownloadUrl).not.toHaveBeenCalled();
    await act(async () => {
      usePlayerStore.setState({ loadingAudio:false });
      await pending;
    });
    expect(offlineMock.saveTrack).toHaveBeenCalledOnce();
  });

  it('guarda dos pistas visibles con sus portadas sin esperar al gestor del navegador', async () => {
    const getRegistration = vi.fn();
    const manager = Object.getOwnPropertyDescriptor(navigator,'serviceWorker');
    Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{getRegistration}});
    try {
      const {result} = setup();
      const pair = ['immediate1','immediate2'].map(id => makeTrack({id,cover:'/img?u='+id}));
      await act(async () => { await Promise.all(pair.map(t=>result.current.download(t))); });
      expect(getRegistration).not.toHaveBeenCalled();
      expect(apiMock.signDownloadUrl).toHaveBeenCalledTimes(2);
      expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
      expect(offlineMock.saveTrack).toHaveBeenCalledTimes(2);
      for (const song of pair) expect(offlineMock.saveCover).toHaveBeenCalledWith(song.id,song.cover);
    } finally {
      if (manager) Object.defineProperty(navigator,'serviceWorker',manager);
      else delete navigator.serviceWorker;
    }
  });

  it('muestra los bytes en curso sin declarar disponible una pista incompleta', async () => {
    const id = 'in-flight';
    const {result} = setup();
    let stream;
    const body = new ReadableStream({ start(controller) { stream = controller; } });
    fetch.mockResolvedValueOnce(new Response(body, { headers:{'content-type':'audio/mp4','content-length':'4000'} }));
    const work = result.current.download(makeTrack({id}));
    stream.enqueue(new Uint8Array(2000));
    try {
      await vi.waitFor(() => expect(progressLabel([id], new Set())).toBe('2 kB en curso'));
      expect(progressLabel(['other'], new Set())).toBe('');
      expect(progressLabel([id], new Set([id]))).toBe('');
      expect(offlineMock.saveTrack).not.toHaveBeenCalled();
    } finally {
      stream.enqueue(new Uint8Array(2000));
      stream.close();
      await act(async () => { await work; });
    }
    expect(progressLabel([id], new Set())).toBe('');
    expect(offlineMock.saveTrack).toHaveBeenCalledOnce();
  });

  it('reintenta un cuerpo truncado y guarda únicamente el archivo completo', async () => {
    vi.useFakeTimers();
    try {
      const {result} = setup();
      const response = str => new Response(str,{headers:{'content-type':'audio/mp4','content-length':'5'}});
      fetch.mockResolvedValueOnce(response('ab')).mockResolvedValueOnce(response('abcde'));
      await act(async () => {
        const pending = result.current.download(makeTrack({id:'retry-incomplete'}));
        await vi.advanceTimersByTimeAsync(200);
        expect(progressLabel(['retry-incomplete'], new Set())).toBe('Reintentando');
        await vi.advanceTimersByTimeAsync(500);
        await pending;
      });
      expect(offlineMock.saveTrack).toHaveBeenCalledOnce();
      expect(offlineMock.saveTrack.mock.calls[0][1].size).toBe(5);
      expect(progressLabel(['retry-incomplete'], new Set())).toBe('');
      expect(apiMock.ensureStreamUrl.mock.calls.at(-1)[1].forceRefresh).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('deduplica IDs repetidos dentro de una lista', async () => {
    const t = makeTrack({ id: 'duplicate-list' });
    cacheTrack(t);
    const { result } = setup();
    await act(async () => { await result.current.downloadMany([t.id, t.id, t.id]); });
    expect(offlineMock.saveTrack).toHaveBeenCalledTimes(1);
  });

  it('deduplica dos clics de descarga antes de que React vuelva a renderizar', async () => {
    const t = makeTrack({ id: 'duplicate-click' });
    cacheTrack(t);
    const { result } = setup();
    await act(async () => { await Promise.all([result.current.download(t), result.current.download(t)]); });
    expect(offlineMock.saveTrack).toHaveBeenCalledTimes(1);
  });

  it('conserva la descarga individual fallida en pendientes para reanudarla', async () => {
    offlineMock.saveTrack.mockRejectedValue(new Error('temporary storage error'));
    const t = makeTrack({ id: 'retry-single' });
    cacheTrack(t);
    const { result, pendingRef } = setup();
    await act(async () => { await result.current.download(t); });
    expect(pendingRef.current.has(t.id)).toBe(true);
    expect(usePlayerStore.getState().downloading.has(t.id)).toBe(false);
  });

  it('no marca como descargada si guardar falla', async () => {
    offlineMock.saveTrack.mockRejectedValue(new Error('io'));
    const t = makeTrack({ id: 'x2' });
    cacheTrack(t);
    const { result, showToast } = setup();
    await act(async () => { await result.current.download(t); });
    expect(usePlayerStore.getState().downloaded.has('x2')).toBe(false);
    expect(showToast).toHaveBeenCalled();
  });

  it('avisa de cuota agotada con un mensaje claro', async () => {
    offlineMock.saveTrack.mockRejectedValue(new offlineMock.QuotaError());
    const t = makeTrack({ id: 'x3' });
    cacheTrack(t);
    const { result, showToast } = setup();
    await act(async () => { await result.current.download(t); });
    expect(showToast.mock.calls.flat().join(' ')).toMatch(/lleno/i);
  });

  it('pide almacenamiento persistente al descargar (anti-desalojo)', async () => {
    const t = makeTrack({ id: 'x4' });
    cacheTrack(t);
    const { result } = setup();
    await act(async () => { await result.current.download(t); });
    expect(offlineMock.ensurePersistentStorage).toHaveBeenCalled();
  });

  it('downloadMany NO re-descarga lo que ya está en IndexedDB', async () => {
    const a = makeTrack({ id: 'm1' }); const b = makeTrack({ id: 'm2' });
    cacheTrack(a); cacheTrack(b);
    // El disco ya tiene m1: React aún no lo refleja (hidratación asíncrona).
    offlineMock.listIds.mockResolvedValue(['m1']);
    const { result } = setup();
    await act(async () => { await result.current.downloadMany(['m1', 'm2']); });
    const guardadas = offlineMock.saveTrack.mock.calls.map((c) => c[0].id);
    expect(guardadas).not.toContain('m1');
    expect(guardadas).toContain('m2');
    // Y m1 queda reconciliada como descargada, no re-bajada.
    expect(usePlayerStore.getState().downloaded.has('m1')).toBe(true);
  });

  it('downloadMany purga de la cola pendiente lo que ya está en disco', async () => {
    const a = makeTrack({ id: 'p1' }); const b = makeTrack({ id: 'p2' });
    cacheTrack(a); cacheTrack(b);
    offlineMock.listIds.mockResolvedValue(['p1']);
    const { result, pendingRef, savePending } = setup();
    pendingRef.current = new Set(['p1', 'p2']);
    await act(async () => { await result.current.downloadMany(['p1', 'p2']); });
    expect(pendingRef.current.has('p1')).toBe(false);
    expect(savePending).toHaveBeenCalled();
  });

  it('downloadMany para el lote cuando se agota la cuota', async () => {
    const ids = Array.from({ length: 40 }, (_, index) => `quota-${index}`);
    ids.forEach((id) => cacheTrack(makeTrack({ id })));
    offlineMock.saveTrack.mockRejectedValue(new offlineMock.QuotaError());
    const { result, showToast } = setup();
    await act(async () => { await result.current.downloadMany(ids); });
    expect(showToast.mock.calls.flat().join(' ')).toMatch(/lleno/i);
    expect(offlineMock.saveTrack.mock.calls.length).toBeLessThanOrEqual(3);
    expect(usePlayerStore.getState().downloading.size).toBe(0);
  });

  it('empieza una lista visible sin el gestor nativo y da el siguiente turno a una canción suelta', async () => {
    const getRegistration = vi.fn();
    const previous = Object.getOwnPropertyDescriptor(navigator,'serviceWorker');
    Object.defineProperty(navigator,'serviceWorker',{configurable:true,value:{getRegistration}});
    const ids = Array.from({length:10}, (_,i) => 'batch-'+i);
    ids.forEach(id => cacheTrack(makeTrack({id})));
    const order = [], release = [];
    apiMock.signDownloadUrl.mockImplementation(async p => '/audio/'+p.id);
    apiMock.ensureStreamUrl.mockImplementation(async p => '/audio/'+p.id);
    vi.stubGlobal('fetch', vi.fn(async url => {
      order.push(url);
      if (order.length <= 3) await new Promise(resolve => release.push(resolve));
      return {ok:true, blob:async () => ({size:4096, type:'audio/webm'})};
    }));
    const {result} = setup();
    try {
      const list = result.current.downloadMany(ids);
      await vi.waitFor(() => expect(order).toHaveLength(3));
      expect(getRegistration).not.toHaveBeenCalled();
      expect(apiMock.signDownloadUrl).toHaveBeenCalledTimes(3);
      const single = result.current.download(makeTrack({id:'urgent'}));
      await vi.waitFor(() => expect(usePlayerStore.getState().downloading.has('urgent')).toBe(true));
      const {activeDownloads} = await import('../../downloads.js');
      await vi.waitFor(() => expect(activeDownloads.has('urgent')).toBe(true));
      release[0]();
      await vi.waitFor(() => expect(order[3]).toBe('/audio/urgent'));
      expect(usePlayerStore.getState().downloaded.has(ids[0])).toBe(true);
      expect(usePlayerStore.getState().downloaded.has(ids[1])).toBe(false);
      release.forEach(done => done());
      await Promise.all([single,list]);
      expect(offlineMock.saveTrack).toHaveBeenCalledTimes(ids.length+1);
      expect(apiMock.ensureStreamUrl).toHaveBeenCalledWith(expect.objectContaining({id:ids[3]}), expect.objectContaining({purpose:'download'}));
    } finally {
      release.forEach(done => done());
      if (previous) Object.defineProperty(navigator,'serviceWorker',previous);
      else delete navigator.serviceWorker;
      apiMock.ensureStreamUrl.mockResolvedValue('/api/stream-proxy?sig=x');
      apiMock.signDownloadUrl.mockResolvedValue('/api/stream-proxy?sig=x');
    }
  });

  it('dos listas comparten un máximo de 2 transferencias y 4 firmas durante la reproducción', async () => {
    usePlayerStore.setState({playing:true});
    const ids = Array.from({ length: 36 }, (_, index) => `limit-${index}`);
    ids.forEach((id) => cacheTrack(makeTrack({ id })));
    let transfers = 0, maxTransfers = 0, preparing = 0, maxPreparing = 0;
    apiMock.signDownloadUrl.mockImplementation(async () => {
      maxPreparing = Math.max(maxPreparing, ++preparing);
      await new Promise((resolve) => setTimeout(resolve, 2));
      preparing--;
      return '/api/stream-proxy?sig=x';
    });
    vi.stubGlobal('fetch', vi.fn(async () => {
      maxTransfers = Math.max(maxTransfers, ++transfers);
      await new Promise((resolve) => setTimeout(resolve, 4));
      transfers--;
      return { ok: true, blob: async () => ({ size: 4096, type: 'audio/webm' }) };
    }));
    const a = setup(), b = setup();
    await act(async () => { await Promise.all([a.result.current.downloadMany(ids.slice(0, 24)), b.result.current.downloadMany(ids.slice(12))]); });
    usePlayerStore.setState({playing:false});
    expect(offlineMock.saveTrack).toHaveBeenCalledTimes(36);
    expect(maxTransfers).toBeLessThanOrEqual(2);
    expect(maxPreparing).toBeLessThanOrEqual(4);
    expect(maxTransfers).toBeGreaterThan(1);
    expect(usePlayerStore.getState().downloading.size).toBe(0);
  });

  it('no reintenta denegaciones permanentes ni borra la caché de otras pistas', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 403 })));
    const t = makeTrack({ id: 'denied' });
    const { result, pendingRef } = setup();
    await act(async () => { await result.current.download(t); });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(apiMock._streamSignCache.clear).not.toHaveBeenCalled();
    expect(pendingRef.current.has(t.id)).toBe(false);
  });

  it.each(['prepare','proxy','temporal'])('mantiene el motivo y solo reanuda lo elegible (%s)', async path => {
    const track = makeTrack({id:'blockedDownload'});
    const pendingRef = {current:new Set([track.id])};
    const rows = new Map([[track.id,{id:track.id,meta:track,status:'failed',error:'transfer_failed'}]]);
    for (const job of [{status:'paused'},{status:'blocked'},{status:'failed',retryable:false}]) {
      const meta = makeTrack({id:'old-'+rows.size});
      rows.set(meta.id,{id:meta.id,meta,...job});
      pendingRef.current.add(meta.id);
    }
    vi.spyOn(downloadJobs,'list').mockImplementation(async()=>[...rows.values()]);
    vi.spyOn(downloadJobs,'put').mockImplementation(async j=>{rows.set(j.id,j);});
    vi.spyOn(downloadJobs,'putMany').mockImplementation(async jobs=>jobs.forEach(j=>rows.set(j.id,j)));
    vi.spyOn(downloadJobs,'remove').mockImplementation(async id=>{rows.delete(id);});
    const permanent = path !== 'temporal';
    const detail = {status:503,code:permanent?'YT_PREMIUM_REQUIRED':'YT_EXTRACTOR_TIMEOUT',retryable:!permanent};
    fetch.mockResolvedValueOnce(Response.json(path==='proxy'?detail:{},{status:503}));
    apiMock.ensureStreamUrl.mockRejectedValue(Object.assign(new Error('no audio'),detail));
    const mount = () => renderHook(()=>useDownloads({quality:'high',authed:true,pendingRef}));
    const drain = async () => act(async()=>{await new Promise(r=>setTimeout(r,20));});
    const first = mount();
    await waitFor(()=>expect(rows.get(track.id)).toMatchObject({
      status:permanent?'blocked':'failed',error:detail.code,retryable:!permanent,
    }),{timeout:3500});
    expect([...pendingRef.current]).toEqual(permanent?[]:[track.id]);
    expect(apiMock.ensureStreamUrl).toHaveBeenCalledTimes(path==='proxy'?0:permanent?1:2);
    if (permanent) expect((await first.result.current.getDownloads()).blocked[0].reason).toMatch(/Premium/);
    first.unmount();
    pendingRef.current.add(track.id);
    apiMock.ensureStreamUrl.mockResolvedValue('/api/stream-proxy');
    vi.clearAllMocks();
    const second = mount();
    await drain();
    if (!permanent) await waitFor(()=>expect(rows.has(track.id)).toBe(false));
    for (const name of ['visibilitychange','online','velocity:reconnect']) {
      (name==='visibilitychange'?document:window).dispatchEvent(new Event(name));
      await drain();
    }
    expect(apiMock.signDownloadUrl).toHaveBeenCalledTimes(permanent?0:1);
    expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(permanent?0:1);
    if (permanent) await act(async()=>{await second.result.current.download(track);});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(offlineMock.saveTrack).toHaveBeenCalledTimes(1);
    expect(offlineMock.deleteTrack).not.toHaveBeenCalled();
    expect(rows.has(track.id)).toBe(false);
    second.unmount();
  });

  it('rechaza cuerpos truncados aunque el servidor responda 200', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, headers: { get: () => '9999' }, blob: async () => ({ size: 4096, type: 'audio/webm' }) })));
    const { result } = setup();
    await act(async () => { await result.current.download(makeTrack({ id: 'short-body' })); });
    expect(offlineMock.saveTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().downloaded.has('short-body')).toBe(false);
  });

  it('no pierde una reconexión recibida mientras el intento anterior sigue en curso', async () => {
    const t = makeTrack({ id: 'reconnect-during-resume' });
    cacheTrack(t);
    const pendingRef = { current: new Set([t.id]) };
    let rejectLast;
    let requests = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      requests++;
      if (requests < 3) throw new TypeError('offline');
      if (requests === 3) return new Promise((_resolve, reject) => { rejectLast = reject; });
      return { ok: true, blob: async () => ({ size: 4096, type: 'audio/webm' }) };
    }));
    renderHook(() => useDownloads({ quality: 'high', pendingRef, authed: true, downloadsHydratedRef: { current: true } }));
    await vi.waitFor(() => expect(rejectLast).toBeTypeOf('function'), { timeout: 4000 });
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      rejectLast(new TypeError('connection lost'));
    });
    await vi.waitFor(() => expect(usePlayerStore.getState().downloaded.has(t.id)).toBe(true));
    expect(offlineMock.saveTrack).toHaveBeenCalledTimes(1);
    expect(pendingRef.current.has(t.id)).toBe(false);
  });

  it('si todo está descargado avisa y no descarga nada', async () => {
    const a = makeTrack({ id: 'z1' });
    cacheTrack(a);
    offlineMock.listIds.mockResolvedValue(['z1']);
    const { result, showToast } = setup();
    await act(async () => { await result.current.downloadMany(['z1']); });
    expect(offlineMock.saveTrack).not.toHaveBeenCalled();
    expect(showToast.mock.calls.flat().join(' ')).toMatch(/todo/i);
  });

  it('quitar un bloqueo únicamente elimina el trabajo y mantiene intactos los archivos',async()=>{
    vi.spyOn(downloadJobs,'get').mockResolvedValueOnce({status:'blocked'}).mockResolvedValueOnce({status:'foreground'});
    const remove=vi.spyOn(downloadJobs,'remove').mockResolvedValue();
    const {result}=setup();
    await result.current.dismissDownload('blocked');
    await result.current.dismissDownload('running');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith('blocked');
    expect(offlineMock.deleteTrack).not.toHaveBeenCalled();
  });

  it('removeDownload borra del disco y del estado', async () => {
    usePlayerStore.setState({ downloaded: new Set(['r1']) });
    const { result } = setup();
    await act(async () => { await result.current.removeDownload('r1'); });
    expect(offlineMock.deleteTrack).toHaveBeenCalledWith('r1');
    expect(usePlayerStore.getState().downloaded.has('r1')).toBe(false);
  });

  it('clearDownloads vacía disco y estado', async () => {
    usePlayerStore.setState({ downloaded: new Set(['c1', 'c2']) });
    const { result } = setup();
    await act(async () => { await result.current.clearDownloads(); });
    expect(offlineMock.deleteAll).toHaveBeenCalled();
    expect(usePlayerStore.getState().downloaded.size).toBe(0);
  });

  it('un blob vacío no se guarda como descarga válida', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, blob: async () => ({ size: 0, type: '' }) })));
    const t = makeTrack({ id: 'e1' });
    cacheTrack(t);
    const { result } = setup();
    await act(async () => { await result.current.download(t); });
    expect(usePlayerStore.getState().downloaded.has('e1')).toBe(false);
  });
});
