import { request as networkRequest, isManualOffline, isEffectivelyOffline } from '../store/connectionStore.js';
/** Browser-owned background transfers where supported; one bounded foreground
 * queue shared by songs and playlists everywhere else. */
import { useCallback, useEffect, useRef } from 'react';
import { api } from '../api.js';
import { forDownload } from '../audio/streamPurpose.js';
import * as offline from '../offline.js';
import { cacheTrack, saveMeta, trackById, bestCoverFor, hasCover } from '../catalog.js';
import { slimTrack } from '../helpers.js';
import { usePlayerStore } from '../store/playerStore.js';
import { reportTransfer, forgetTransfer } from '../downloadProgress.js';
import { needsRepair, pendingRepairs, finishRepair } from '../downloadRepair.js';
import { scheduleLibraryOfflineSync } from '../offlineLibrary.js';
import { waitForPlayback, activeDownloads, transferSlot, prepareSlot, enqueueBackground, downloadJobs, cancelBackgroundDownloads, downloadSession, recoverStalledBackground, manualOnly, downloadReason } from '../downloads.js';

const QUALITY_MAP = { high: 'high', medium: 'medium', low: 'low', HQ: 'high', Standard: 'medium', FLAC: 'low' };
const quotaError = (error) => /quota/i.test(error?.name || '');

async function fetchAudio(url, job, onHeaders, onBytes) {
  const controller = new AbortController();
  job.controller = controller;
  let timeout;
  const arm = ms => {
    clearTimeout(timeout);
    timeout = setTimeout(() => controller.abort(), ms);
  };
  arm(30000);
  try {
    const response = await networkRequest(forDownload(url), { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) {
      const data = await response.json?.().catch(() => null);
      throw Object.assign(new Error(`http_${response.status}`), {
        code:data?.code, retryable:typeof data?.retryable === 'boolean'
          ? data.retryable : ![400,401,403,404].includes(response.status),
      });
    }
    if (response.status === 206) throw new Error('incomplete_audio');
    onHeaders();
    let blob;
    const reader = response.body?.getReader?.();
    if (reader) {
      // Reset the deadline on bytes, not elapsed time for the whole song.
      const parts = [];
      let received = 0;
      try {
        arm(15000);
        while (true) {
          const {value, done} = await reader.read();
          if (done) break;
          if (value?.byteLength) {
            parts.push(value);
            received += value.byteLength;
            onBytes(received);
            arm(15000);
          }
        }
        blob = new Blob(parts, {type:response.headers.get('content-type') || ''});
      } finally { reader.releaseLock(); }
    } else blob = await response.blob();
    const expected = Number(response.headers?.get('content-length'));
    if (!blob?.size || (expected > 0 && blob.size !== expected)) throw new Error('incomplete_audio');
    if (blob.type && !/^(audio\/|video\/webm)/i.test(blob.type)) throw Object.assign(new Error('invalid_audio'), { retryable: false });
    return blob;
  } finally { clearTimeout(timeout); controller.abort(); job.controller = null; }
}

function backfillExtras(ids) {
  if (!ids.length) return;
  scheduleLibraryOfflineSync(ids);
  // Optional extras never delay committing a complete audio file.
  offline.scheduleCoverBackfill?.({ coverFor: bestCoverFor }).then((metas) => { metas.forEach(promoteCover); saveMeta(); }).catch(() => {});
}

function promoteCover(meta) {
  // A repair changes artwork only; retain newer text already in the catalog.
  cacheTrack({ ...(trackById(meta.id) || meta), cover: meta.cover });
}

export function useDownloads({ quality, showToast, pendingRef, savePending, authed = false, downloadsHydratedRef, audioRef } = {}) {
  const selected = usePlayerStore(s => s.track);
  const selectedDownloaded = usePlayerStore(s => !!s.track?.id && s.downloaded.has(s.track.id));
  useEffect(() => {
    if (!selectedDownloaded || !selected?.id) return;
    const cover = bestCoverFor(selected.id, selected.cover);
    if (!hasCover(cover)) return;
    // One metadata lookup, no library scan or audio resolution. Also persist
    // images discovered after the original download or while the song plays.
    offline.saveCover(selected.id, cover).then(meta => { if (meta) promoteCover(meta); }).catch(() => {});
  }, [selectedDownloaded, selected?.id, selected?.cover]);
  const options = useRef({ showToast, pendingRef, savePending });
  options.current = { showToast, pendingRef, savePending };
  const runLatest = useRef(null);

  useEffect(() => {
    let stopped = false;
    let refreshing = false;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const [ids, jobs] = await Promise.all([offline.listIds(), downloadJobs.list().catch(() => [])]);
        if (stopped) return;
        const state = usePlayerStore.getState();
        const newlySaved = ids.filter((id) => !state.downloaded.has(id));
        if (newlySaved.length) {
          if (downloadsHydratedRef?.current) offline.invalidateMetadata();
          const metas = await offline.listMetas();
          if (stopped) return;
          metas.forEach(cacheTrack);
        }
        const running = jobs.filter(job => job.status === 'background');
        const saved = newlySaved.length || ids.length !== state.downloaded.size ? new Set(ids) : state.downloaded;
        if (saved !== state.downloaded) state.setDownloaded(saved);
        const inflight = [...downloadSession.preparing, ...activeDownloads.keys(), ...running.map(job => job.id)];
        if (inflight.length !== state.downloading.size || inflight.some(id => !state.downloading.has(id))) {
          const next = new Set(inflight);
          if (next.size !== state.downloading.size || inflight.some(id => !state.downloading.has(id))) state.setDownloading(next);
        }
        jobs.forEach((job) => { if (job.meta) cacheTrack(job.meta); });
        const current = options.current;
        for (const id of current.pendingRef?.current || []) {
          if (saved.has(id) || jobs.some(job => job.id === id && manualOnly(job))) current.pendingRef.current.delete(id);
        }
        current.savePending?.();
        if (!running.length) backfillExtras(newlySaved);
        if (!running.length && !newlySaved.length) {
          offline.scheduleCoverBackfill?.({ coverFor: bestCoverFor }).then(metas => metas.forEach(promoteCover)).catch(() => {});
        }
      } catch { /* preserve last-known state on storage failure */ }
      finally { refreshing = false; }
    };
    const onMessage = (event) => {
      if (event.data?.type !== 'vm-downloads-changed') return;
      offline.invalidateMetadata();
      const { artwork, failed, quotaHit } = event.data.summary || {};
      if (artwork?.length) {
        Promise.all(artwork.map(id => offline.getMeta(id))).then(metas => {
          if (stopped) return;
          metas.filter(Boolean).forEach(promoteCover);
        }).catch(() => {});
        return;
      }
      refresh().then(() => {
        if (stopped || !failed || quotaHit || isManualOffline() || navigator.onLine === false) return;
        const pending = [...(options.current.pendingRef?.current || [])];
        if (pending.length) runLatest.current(pending, { resume:true, foreground:true });
      });
    };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    navigator.serviceWorker?.addEventListener?.('message', onMessage);
    window.addEventListener('online', refresh);
    window.addEventListener('velocity:reconnect', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      navigator.serviceWorker?.removeEventListener?.('message', onMessage);
      window.removeEventListener('online', refresh);
      window.removeEventListener('velocity:reconnect', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const downloadMany = useCallback(async (input, { resume = false, foreground = false } = {}) => {
    const generation = downloadSession.generation;
    if (resume) {
      // Also gate worker messages, orphan recovery and stale pending indexes.
      const jobs = await downloadJobs.list().catch(() => []);
      if (generation !== downloadSession.generation) return;
      const blocked = new Set(jobs.filter(manualOnly).map(job => job.id));
      blocked.forEach(id => pendingRef?.current?.delete(id));
      if (blocked.size) savePending?.();
      input = input.filter(id => !blocked.has(id));
    }
    const state = usePlayerStore.getState();
    const ids = [...new Set(input)].filter((id) => trackById(id) && !state.downloaded.has(id) && !state.downloading.has(id));
    if (!ids.length) { if (!resume) showToast?.('Ya está todo descargado o en la cola'); return; }
    // Claim before the first await, including two clicks in one React render.
    state.setDownloading((current) => new Set([...current, ...ids]));
    ids.forEach((id) => downloadSession.preparing.add(id));
    const release = () => ids.forEach((id) => downloadSession.preparing.delete(id));
    ids.forEach((id) => pendingRef?.current?.add(id));
    savePending?.(); saveMeta();
    if (isManualOffline() || navigator.onLine === false) {
      ids.forEach(id => state.removeDownloading(id));
      release();
      showToast?.('Descarga pendiente para el modo online');
      return;
    }
    offline.ensurePersistentStorage();
    let onDisk;
    try { onDisk = new Set(await offline.listIds()); }
    catch {
      ids.forEach((id) => state.removeDownloading(id));
      release();
      showToast?.('No se pudo abrir el almacenamiento. La cola sigue pendiente.');
      return;
    }
    if (generation !== downloadSession.generation) { release(); return; }
    const already = ids.filter((id) => onDisk.has(id));
    already.forEach((id) => { state.addDownloaded(id); state.removeDownloading(id); pendingRef?.current?.delete(id); });
    savePending?.();
    const todo = ids.filter((id) => !onDisk.has(id));
    if (!todo.length) { release(); showToast?.('Ya está todo descargado'); return; }
    const tracks = todo.map(trackById);
    api.saveTracks(tracks.map(slimTrack)).catch(() => {});
    showToast?.(`Preparando ${todo.length} descarga${todo.length === 1 ? '' : 's'}…`);
    try {
      // Background Fetch commits only at the end of a whole batch. While
      // visible, persist the list and make each track available immediately.
      // A browser-owned batch deduplicates by raw keys, including unreadable
      // records. A repair must replace that key in the foreground transaction.
      const native = !foreground && document.visibilityState === 'hidden' && !todo.some(needsRepair);
      if (native && await enqueueBackground(tracks, QUALITY_MAP[quality] || 'high', { resume })) {
        release();
        if (generation !== downloadSession.generation) return;
        const jobs = await downloadJobs.list();
        const waiting = new Set(jobs.filter((job) => ['queued', 'background'].includes(job.status)).map((job) => job.id));
        todo.filter((id) => !waiting.has(id)).forEach((id) => state.removeDownloading(id));
        const saved = new Set(await offline.listIds());
        todo.filter((id) => saved.has(id)).forEach((id) => { state.addDownloaded(id); pendingRef?.current?.delete(id); });
        savePending?.();
        showToast?.(waiting.size ? 'Cola entregada al gestor de descargas del navegador.' : todo.every((id) => saved.has(id)) ? 'Descargas completas · disponibles sin conexión' : 'No se pudieron iniciar todas las descargas. Las pendientes se conservan.');
        return;
      }
    } catch { /* denied/unavailable background fetch uses the foreground queue */ }
    if (generation !== downloadSession.generation) { release(); return; }
    const previous = new Map((await downloadJobs.list().catch(() => [])).map(job => [job.id, job]));
    if (generation !== downloadSession.generation) { release(); return; }
    const browserOwned = new Set([...previous.values()].filter(job => job.status === 'background').map(job => job.id));
    const qualityFor = id => (resume && previous.get(id)?.quality) || QUALITY_MAP[quality] || 'high';
    await downloadJobs.putMany(tracks.filter((track) => !browserOwned.has(track.id)).map((meta) => ({
      id: meta.id, meta, quality: qualityFor(meta.id), status: 'foreground', attempts: 0,
    }))).catch(() => {});
    if (generation !== downloadSession.generation) { release(); return; }
    showToast?.('Descargando. Si el dispositivo suspende la app, continuaremos al volver.');
    let quotaHit = false;
    const succeeded = [];
    let finished = 0;
    let lastToast = 0;
    const batch = todo.length > 1 ? {turn:0} : null;
    const queued = todo.filter(id => !browserOwned.has(id));
    let cursor = 0;
    // Only after a file has started flowing, resolve one following track
    // while its bytes arrive. Never pre-sign the entire list or prefetch audio.
    const prepareNext = () => {
      if (quotaHit || isManualOffline() || navigator.onLine === false || generation !== downloadSession.generation) return;
      while (cursor < queued.length) {
        const next = activeDownloads.get(queued[cursor++]);
        if (!next || next.started || next.cancelled || next.prepared || next.batch !== batch) continue;
        next.prepare();
        break;
      }
    };
    const work = queued.map((id) => {
      const track = trackById(id);
      const params = {artist:track.artist, title:track.title, id, quality:qualityFor(id)};
      if (track.durationSeconds > 0) params.durationSeconds = Number(track.durationSeconds);
      if (track.source === 'soundcloud' && track.stream) params.stream = track.stream;
      const job = { batch, cancelled: false, controller: null, started:false };
      job.prepare = () => {
        const controller = new AbortController();
        job.controller = controller;
        job.prepared = prepareSlot(async () => {
          await waitForPlayback();
          if (controller.signal.aborted || quotaHit || isManualOffline() || navigator.onLine === false) return null;
          return api.ensureStreamUrl(params, {purpose:'download', signal:controller.signal});
        }).catch(error => {
          if (error?.retryable === false) job.terminal = error;
          return null;
        }).finally(() => { job.controller = null; });
      };
      const promise = transferSlot(async () => {
        job.started = true;
        if (isManualOffline() || quotaHit || job.cancelled) return;
        let attempts = 0, advanced = false;
        try {
          let blob;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (job.cancelled) return;
            try {
              attempts++;
              await waitForPlayback();
              if (job.cancelled || isManualOffline() || navigator.onLine === false) return;
              const prepared = attempt === 0 && await job.prepared;
              if (job.terminal) throw job.terminal;
              if (job.cancelled || quotaHit || isManualOffline() || navigator.onLine === false) return;
              const url = prepared || await prepareSlot(() => attempt === 0
                ? api.signDownloadUrl(params)
                : api.ensureStreamUrl(params, {purpose:'download', forceRefresh:true}));
              if (job.cancelled || isManualOffline() || navigator.onLine === false) return;
              blob = await fetchAudio(url, job, () => {
                if (!advanced) { advanced = true; prepareNext(); }
              }, bytes => reportTransfer(id, bytes, attempt));
              break;
            } catch (error) {
              if (job.cancelled) return;
              if (attempt === 2 || error.retryable === false) throw error;
              reportTransfer(id, 0, attempt + 1);
              await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
            }
          }
          if (job.cancelled) return;
          const savedMeta = await offline.saveTrack(track, blob, { cacheCover: false });
          if (savedMeta) cacheTrack(savedMeta);
          if (job.cancelled) { await offline.deleteTrack(id); return; }
          state.addDownloaded(id);
          if (audioRef?.current?.native) {
            audioRef.current.storeOffline?.(id, () => offline.getBlob(id)).catch(() => {});
          }
          const cover = bestCoverFor(id, track.cover);
          if (hasCover(cover)) {
            offline.saveCover(id, cover).then(meta => {
              if (meta && !job.cancelled && generation === downloadSession.generation) promoteCover(meta);
            }).catch(() => {});
          }
          pendingRef?.current?.delete(id); savePending?.();
          await downloadJobs.remove(id).catch(() => {});
          succeeded.push(id);
        } catch (error) {
          if (quotaError(error)) quotaHit = true;
          else if (!job.cancelled && generation === downloadSession.generation) {
            const blocked = error.retryable === false;
            const reason = /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code) ? error.code :
              /^http_\d+$|^incomplete_audio$|^invalid_audio$/.test(error.message) ? error.message : 'transfer_failed';
            await downloadJobs.put({id, meta:track, quality:qualityFor(id), attempts, status:blocked?'blocked':'failed',
              retryable:!blocked, error:reason, ...(blocked && {message:downloadReason(reason)})}).catch(() => {});
            if (blocked) {
              pendingRef?.current?.delete(id);
              savePending?.();
            }
          }
        }
      }, batch).finally(() => {
        forgetTransfer(id);
        activeDownloads.delete(id);
        state.removeDownloading(id);
        finished++;
        if (Date.now() - lastToast > 1500) {
          lastToast = Date.now();
          showToast?.(`Descargando · ${succeeded.length}/${todo.length} guardadas · ${finished} procesadas`);
        }
      });
      job.promise = promise;
      activeDownloads.set(id, job);
      return promise;
    });
    release();
    await Promise.all(work);
    backfillExtras(succeeded);
    if (quotaHit) {
      const jobs = await downloadJobs.list().catch(() => []);
      await downloadJobs.putMany(jobs.filter(job => todo.includes(job.id) && !manualOnly(job)).map(job => ({ ...job, status:'paused', error:'storage_full' }))).catch(() => {});
      showToast?.('Almacenamiento lleno. Libera espacio para seguir descargando.');
    }
    else if (succeeded.length === todo.length) showToast?.(`${succeeded.length}/${todo.length} descargadas · disponibles sin conexión`);
    else showToast?.(`${succeeded.length}/${todo.length} descargadas. Las pendientes se conservan para reintentar.`);
  }, [quality, showToast, pendingRef, savePending]);
  runLatest.current = downloadMany;

  useEffect(() => {
    if (!authed) return;
    let stopped = false, resuming = false, requested = false;
    const resume = async () => {
      if (isManualOffline() || stopped || navigator.onLine === false) return;
      if (resuming) { requested = true; return; }
      resuming = true;
      try {
        for (let i = 0; i < 150 && downloadsHydratedRef && !downloadsHydratedRef.current && !stopped; i++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (stopped) return;
        const recovered = await recoverStalledBackground().catch(() => []);
        recovered.forEach((id) => usePlayerStore.getState().removeDownloading(id));
        const jobs = await downloadJobs.list().catch(() => []);
        const current = options.current;
        // Android may suspend the PWA between committing audio and deleting
        // its queue entry. Only retire a dormant job after reading the blob.
        const player = usePlayerStore.getState();
        const idle = id => !needsRepair(id) && !activeDownloads.has(id) && !downloadSession.preparing.has(id);
        const completed = new Set();
        for (const job of jobs) {
          if (stopped) return;
          const { id, status } = job;
          if (!['foreground', 'failed', 'queued'].includes(status) || !player.downloaded.has(id) || !idle(id)) continue;
          const audio = await offline.getBlob(id).catch(() => null);
          if (!audio?.size || stopped || !idle(id) || !usePlayerStore.getState().downloaded.has(id)) continue;
          await downloadJobs.remove(id).catch(() => {});
          current.pendingRef?.current?.delete(id);
          completed.add(id);
        }
        if (stopped) return;
        for (const id of pendingRepairs()) current.pendingRef?.current?.add(id);
        jobs.forEach((job) => {
          if (completed.has(job.id)) return;
          if (job.meta) cacheTrack(job.meta);
          if (manualOnly(job)) current.pendingRef?.current?.delete(job.id);
          else {
            current.pendingRef?.current?.add(job.id);
            if (job.status !== 'background' && !activeDownloads.has(job.id) && !downloadSession.preparing.has(job.id)) {
              usePlayerStore.getState().removeDownloading(job.id);
            }
          }
        });
        current.savePending?.();
        const pending = [...(current.pendingRef?.current || [])]
          .filter(id => !needsRepair(id) || !isEffectivelyOffline());
        if (pending.length && !stopped) await runLatest.current(pending, { resume: true });
      } finally {
        resuming = false;
        if (requested && !stopped) { requested = false; queueMicrotask(resume); }
      }
    };
    const onVisible = () => { if (document.visibilityState === 'visible') resume(); };
    let checking = false;
    const monitor = setInterval(async () => {
      if (checking || resuming || !usePlayerStore.getState().downloading.size) return;
      checking = true;
      try {
        const ids = await recoverStalledBackground();
        if (stopped || !ids.length) return;
        ids.forEach(id => usePlayerStore.getState().removeDownloading(id));
        await runLatest.current(ids, {resume:true, foreground:true});
      } catch { /* retry on the next check */ }
      finally { checking = false; }
    }, 20000);
    resume();
    const repair = ({ detail: id }) => {
      if (!needsRepair(id)) return;
      options.current.pendingRef?.current?.add(id);
      options.current.savePending?.();
      if (navigator.onLine !== false && !isEffectivelyOffline()) resume();
    };
    window.addEventListener('velocity:repair-download', repair);
    window.addEventListener('online', resume);
    window.addEventListener('velocity:reconnect', resume);
    document.addEventListener('visibilitychange', onVisible);
    return () => { stopped = true; clearInterval(monitor); window.removeEventListener('velocity:repair-download', repair); window.removeEventListener('velocity:reconnect', resume); window.removeEventListener('online', resume); document.removeEventListener('visibilitychange', onVisible); };
  }, [authed, downloadsHydratedRef]);

  const download = useCallback((track) => {
    if (!track?.id) return;
    cacheTrack(track);
    return downloadMany([track.id]);
  }, [downloadMany]);

  const clearDownloads = useCallback(async () => {
    downloadSession.generation++;
    downloadSession.preparing.clear();
    const running = [...activeDownloads.values()];
    running.forEach((job) => { job.cancelled = true; job.controller?.abort(); });
    await cancelBackgroundDownloads();
    await Promise.allSettled(running.map((job) => job.promise));
    const nativeAudio = audioRef?.current?.native ? audioRef.current : null;
    if (nativeAudio) {
      nativeAudio.cancelOffline?.();
      const stored = await offline.listIds().catch(() => []);
      const ids = new Set([
        ...stored.map(String),
        ...(nativeAudio.offlineIds ? [...nativeAudio.offlineIds].map(String) : []),
        ...[...usePlayerStore.getState().downloaded].map(String),
      ]);
      if (ids.size) nativeAudio.deleteOffline?.([...ids]);
    }
    await offline.deleteAll();
    usePlayerStore.getState().setDownloaded(new Set());
    usePlayerStore.getState().setDownloading(new Set());
    pendingRef?.current?.clear(); savePending?.();
    showToast?.('Todas las descargas eliminadas');
  }, [audioRef, pendingRef, savePending, showToast]);

  const removeDownload = useCallback(async (id) => {
    const running = activeDownloads.get(id);
    if (running) { running.cancelled = true; running.controller?.abort(); await running.promise; }
    if (audioRef?.current?.native) {
      audioRef.current.deleteOffline?.([String(id)]);
    }
    await downloadJobs.remove(id).catch(() => {});
    await offline.deleteTrack(id);
    usePlayerStore.getState().setDownloaded((current) => { const next = new Set(current); next.delete(id); return next; });
    pendingRef?.current?.delete(id); savePending?.();
    showToast?.('Descarga eliminada');
  }, [audioRef, pendingRef, savePending, showToast]);

  const dismissDownload = useCallback(async id => {
    if (activeDownloads.has(id) || downloadSession.preparing.has(id)) return;
    try {
      const job = await downloadJobs.get(id);
      if (!manualOnly(job)) return;
      await downloadJobs.remove(id);
      finishRepair(id);
      pendingRef?.current?.delete(id);
      savePending?.();
    } catch { showToast?.('No se pudo quitar la entrada.'); }
  }, [pendingRef, savePending, showToast]);

  const getDownloads = useCallback(async () => {
    const [info,jobs] = await Promise.all([offline.downloadsInfo(), downloadJobs.list().catch(() => [])]);
    const saved = new Set(info.items.map(it => it.id));
    const blocked = jobs.filter(job => manualOnly(job) && job.meta && !saved.has(job.id))
      .map(job => ({meta:job.meta, reason:downloadReason(job.error)}));
    return {...info, blocked};
  }, []);
  return { download, downloadMany, removeDownload, clearDownloads, getDownloads, dismissDownload };
}

export default useDownloads;
