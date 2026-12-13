import { isManualOffline, useConnectionStore } from './store/connectionStore.js';
import '../public/downloads-db.js';
import { usePlayerStore } from './store/playerStore.js';
import { api } from './api.js';

export const downloadJobs = globalThis.VelocityDownloadDB.createStore();
export const manualOnly = job => job?.retryable === false || ['blocked', 'paused'].includes(job?.status);
const failureReasons = {
  YT_PREMIUM_REQUIRED: 'Requiere YouTube Music Premium',
  YT_AUTH_REQUIRED: 'YouTube requiere iniciar sesión para esta fuente',
  YT_VIDEO_UNAVAILABLE: 'El vídeo ya no está disponible',
  YT_GEO_RESTRICTED: 'Esta fuente no está disponible en tu región',
  YT_FORMAT_UNAVAILABLE: 'No hay un formato de audio compatible',
  storage_full: 'Libera espacio antes de reintentar',
  cancelled: 'Descarga pausada',
  http_401: 'Vuelve a iniciar sesión antes de reintentar',
};
export const downloadReason = code => Object.hasOwn(failureReasons, code)
  ? failureReasons[code] : 'No se pudo descargar esta fuente. Reintenta manualmente.';

export function limitConcurrency(limit, select = () => 0) {
  let active = 0;
  const waiting = [];
  const drain = () => {
    while (waiting.length && active < (typeof limit === 'function' ? limit() : limit)) {
      const [{ task, resolve, reject }] = waiting.splice(select(waiting), 1);
      active++;
      Promise.resolve().then(task).then(resolve, reject).finally(() => { active--; drain(); });
    }
  };
  return (task, batch) => new Promise((resolve, reject) => { waiting.push({ task, batch, resolve, reject }); drain(); });
}

// A single song gets the next free slot. Alternate with lists under sustained
// demand, rotating between lists without changing their internal order.
let turn = 0, lastSingle = false;
function transferLimit() {
  const {playing, loadingAudio} = usePlayerStore.getState();
  const network = navigator.connection;
  return playing || loadingAudio || network?.saveData || /2g|3g/.test(network?.effectiveType) ? 2 : 3;
}
export const transferSlot = limitConcurrency(transferLimit, waiting => {
  const single = waiting.findIndex(item => !item.batch);
  let list = -1;
  if (lastSingle || single < 0) {
    for (let i = 0; i < waiting.length; i++) {
      const batch = waiting[i].batch;
      if (batch && (list < 0 || batch.turn < waiting[list].batch.turn)) list = i;
    }
  }
  lastSingle = list < 0;
  if (lastSingle) return single;
  waiting[list].batch.turn = ++turn;
  return list;
});

export async function waitForPlayback(timeoutMs = 8000) {
  if (!usePlayerStore.getState().loadingAudio || isManualOffline()) return;
  await new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      offPlayer();
      offConnection();
      resolve();
    };
    const check = () => {
      if (!usePlayerStore.getState().loadingAudio || isManualOffline()) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    const offPlayer = usePlayerStore.subscribe(check);
    const offConnection = useConnectionStore.subscribe(check);
    check();
  });
}
export const prepareSlot = limitConcurrency(4);
export const activeDownloads = new Map();
export const downloadSession = { generation: 0, preparing: new Set() };
const UNSUPPORTED_UNTIL = 'velocity.backgroundUnavailableUntil';
function deferBackground() { try { localStorage.setItem(UNSUPPORTED_UNTIL, String(Date.now() + 3600000)); } catch {} }

export function waitForBackgroundStart(registration, timeoutMs = 11000) {
  if (!registration?.addEventListener) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const finish = (value) => { clearTimeout(timer); registration.removeEventListener('progress', check); resolve(value); };
    const check = () => { if (registration.downloaded > 0 || registration.result) finish(true); };
    timer = setTimeout(() => finish(false), timeoutMs);
    registration.addEventListener('progress', check);
    check();
  });
}

function message(worker, data, timeout = 2500) {
  return new Promise((resolve) => {
    if (!worker || typeof MessageChannel === 'undefined') return resolve(null);
    const channel = new MessageChannel();
    const timer = setTimeout(() => { channel.port1.close(); resolve(null); }, timeout);
    channel.port1.onmessage = (event) => { clearTimeout(timer); channel.port1.close(); resolve(event.data); };
    worker.postMessage(data, [channel.port2]);
  });
}

export async function backgroundRegistration({ ignoreDefer = false } = {}) {
  try {
    if (!ignoreDefer && Number(localStorage.getItem(UNSUPPORTED_UNTIL)) > Date.now()) return null;
    const registration = await navigator.serviceWorker?.getRegistration?.();
    if (!registration?.backgroundFetch || !registration.active) return null;
    const capabilities = await message(registration.active, { type: 'vm-download-capabilities' });
    return capabilities?.version === 2 && capabilities.background ? registration : null;
  } catch { return null; }
}

export async function enqueueBackground(tracks, quality, { resume = false } = {}) {
  const registration = await backgroundRegistration();
  if (!registration) return false;
  const enqueue = async () => {
    if (isManualOffline()) return false;
    const previous = new Map((await downloadJobs.list()).map((job) => [job.id, job]));
    const activeBatches = new Set(await registration.backgroundFetch.getIds());
    const completed = new Set(await downloadJobs.savedIds());
    const sign = limitConcurrency(4);
    // Persist every track's metadata before any network work. A page closed
    // during signing can restore the whole playlist, even before catalog sync.
    const pending = tracks.filter(track => !completed.has(track.id) && !(resume && manualOnly(previous.get(track.id))));
    await downloadJobs.putMany(pending.filter((track) => !previous.has(track.id)).map((meta) => ({ id: meta.id, meta, quality, status: 'queued', attempts: 0 })));
    await Promise.all(pending.map((meta) => sign(async () => {
      const old = previous.get(meta.id);
      if (old?.status === 'background' && activeBatches.has(old.batchId)) return;
      const jobQuality = resume && old?.quality ? old.quality : quality;
      try {
        await waitForPlayback();
        if (isManualOffline()) return;
        const url = await api.signDownloadUrl({ artist: meta.artist, title: meta.title, id: meta.id, quality: jobQuality,
          ...(meta.durationSeconds>0 && {durationSeconds:Number(meta.durationSeconds)}) });
        await downloadJobs.put({ id: meta.id, meta, quality: jobQuality, url, status: 'queued', attempts: 0 });
      } catch {
        await downloadJobs.put({ id: meta.id, meta, quality, status: 'failed', error: 'sign_failed', attempts: 0 });
      }
    })));
    const jobs = (await downloadJobs.list()).filter((job) => pending.some((track) => track.id === job.id)
      && job.status === 'queued' && job.url);
    if (!jobs.length) return pending.some((track) => previous.get(track.id)?.status === 'background');
    const batchId = 'velocity-download-' + (crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await downloadJobs.putMany(jobs.map((job) => ({ ...job, status: 'background', batchId, startedAt: Date.now(), attempts: (job.attempts || 0) + 1 })));
    try {
      // Chrome 149+ blocks new fetch registrations from a service worker.
      // Hand off EVERY request from the page; the browser bounds concurrency
      // and continues the whole playlist without requiring a live JS queue.
      await waitForPlayback();
      if (isManualOffline()) throw Error('Modo offline');
      const transfer = await registration.backgroundFetch.fetch(batchId, jobs.map((job) => job.url), {
        title: `Velocity · ${jobs.length} canciones`,
        icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }],
      });
      if (!await waitForBackgroundStart(transfer) && navigator.onLine !== false && document.visibilityState === 'visible') {
        const result = await message(registration.active, { type: 'vm-download-abandon', batchId }, 10000);
        if (result?.ok) { deferBackground(); return false; }
      }
    } catch {
      await downloadJobs.putMany(jobs.map((job) => ({ ...job, status: 'failed', error: 'background_unavailable' })));
      return false;
    }
    return true;
  };
  return navigator.locks?.request ? navigator.locks.request('velocity-download-enqueue', enqueue) : enqueue();
}

const progress = new Map();
export async function recoverStalledBackground() {
  if (isManualOffline() || navigator.onLine === false || document.visibilityState !== 'visible') return [];
  const jobs = await downloadJobs.list();
  const batches = new Set(jobs.filter(job => job.status === 'background').map(job => job.batchId));
  for (const id of progress.keys()) if (!batches.has(id)) progress.delete(id);
  if (!batches.size) return [];
  const registration = await navigator.serviceWorker?.getRegistration?.();
  const now = Date.now();
  const recovered = [];
  for (const batchId of batches) {
    const members = jobs.filter(job => job.batchId === batchId && job.status === 'background');
    const transfer = await registration?.backgroundFetch?.get(batchId);
    const last = progress.get(batchId);
    const bytes = transfer?.downloaded || 0;
    // Give an active transfer or a freshly completed SW commit its own grace period.
    if (transfer && (bytes || transfer.result) && (last?.bytes !== bytes || last?.result !== transfer.result || last?.count !== members.length)) {
      progress.set(batchId, { bytes, result:transfer.result, at:now, count:members.length });
      continue;
    }
    if (now - (last?.at || Number(members[0].startedAt) || 0) < 60000) continue;
    if (!registration?.active) {
      if (transfer) continue;
      await downloadJobs.putMany(members.map(job => ({...job, batchId:null, status:'failed', error:'missing_transfer'})));
      recovered.push(...members.map(job => job.id));
      continue;
    }
    const result = await message(registration.active, { type: 'vm-download-abandon', batchId }, 10000);
    if (result?.ok) { recovered.push(...members.map(job => job.id)); progress.delete(batchId); deferBackground(); }
  }
  return recovered;
}

// Detach native jobs before aborting so the worker retains a resumable queue.
useConnectionStore.subscribe(async (s, previous) => {
  if (!s.manualOffline || previous.manualOffline) return;
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    for (const id of (await reg?.backgroundFetch?.getIds()) || []) {
      if (id.startsWith('velocity-download-')) await message(reg.active, {type:'vm-download-abandon', batchId:id});
    }
  } catch { /* browser may not support Background Fetch */ }
});

export async function cancelBackgroundDownloads() {
  const cancel = async () => {
    // Cancellation must work even while background downloading is deferred.
    const registration = await navigator.serviceWorker?.getRegistration?.();
    if (registration?.active) await message(registration.active, { type: 'vm-download-cancel-all' }, 10000);
    else await downloadJobs.clear().catch(() => {});
  };
  return navigator.locks?.request ? navigator.locks.request('velocity-download-enqueue', cancel) : cancel();
}
