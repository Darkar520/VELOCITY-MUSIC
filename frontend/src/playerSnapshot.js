import { encodeLocal, saveLocal, stripLocalImageUrl } from './storage.js';
import { ownsLoadedAudioResource } from './audio/audioResource.js';

const KEY = 'velocity.player';
const queueKey = slot => KEY + '.queue.' + slot;
const flushEvents = new Set(['TRACK_SET','NATIVE_ADOPT','GESTURE_REQUIRED','MANUAL_OFFLINE','USER_PAUSE','USER_SEEK','EXTERNAL_PAUSE','PIPELINE_DEAD','ENDED','PLAY_FAILED']);
let serial = 0;
let dbPromise;
let restored;

function mirror() {
  if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open('velocity-player', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('resume');
    req.onerror = req.onblocked = () => reject(Error('Player database unavailable'));
    req.onsuccess = () => resolve(req.result);
  });
  return dbPromise;
}

async function backup(snapshot) {
  const db = await mirror();
  const store = db.transaction('resume', 'readwrite').objectStore('resume');
  const previous = store.get(KEY);
  previous.onsuccess = () => {
    if (!(previous.result?.ts > snapshot.ts)) store.put(snapshot, KEY);
  };
}

export function readSnapshot(storage = localStorage, other = restored) {
  let local;
  try {
    local = JSON.parse(storage.getItem(KEY));
    if (local?.queueSlot != null) {
      const saved = JSON.parse(storage.getItem(queueKey(local.queueSlot)));
      local.queue = Array.isArray(saved) ? saved : saved?.queue;
      if (saved?.station) local.station = saved.station;
      if (Array.isArray(saved?.manualQueue)) local.manualQueue = saved.manualQueue;
      if (Array.isArray(saved?.linearQueue)) local.linearQueue = saved.linearQueue;
      if (Array.isArray(saved?.shuffleHistory)) local.shuffleHistory = saved.shuffleHistory;
    }
  } catch { /* prefer a complete mirror if available */ }
  const useMirror = other?.track?.id && (!local?.track?.id || other.ts > (local.ts || 0)
    || (other.ts === local.ts && !local.queue));
  const selected = useMirror ? other : local;
  serial = Math.max(serial, Number(selected?.ts) || 0);
  return selected;
}

export async function restoreMirror() {
  try {
    const db = await mirror();
    restored = await new Promise((resolve, reject) => {
      const req = db.transaction('resume').objectStore('resume').get(KEY);
      req.onsuccess = () => resolve(req.result);
      req.onerror = reject;
    });
    return readSnapshot();
  } catch { return null; }
}

function compactTrack(t) {
  const track = { id: t.id };
  for (const key of ['title','artist','album','artistId','albumId','source','durationSeconds','cover']) {
    const v = stripLocalImageUrl(t[key]);
    if (v != null && (typeof v === 'number' || typeof v === 'string')) track[key] = v;
  }
  return track;
}

let previousQueue;
let previousStation;
let previousManualQueue;
let previousLinearQueue;
let previousShuffleHistory;
let slot;
export function writeSnapshot({ track, queue, t, duration, station, shuffle, repeat, manualQueue, linearQueue, shuffleHistory }, storage = localStorage) {
  const ts = serial = Math.max(Date.now(), serial + 1);
  const payload = { track: compactTrack(track), t, duration, ts, shuffle, repeat };
  if (station) payload.station = station;
  const full = { ...payload, queue };
  if (Array.isArray(manualQueue)) full.manualQueue = manualQueue;
  if (Array.isArray(linearQueue)) full.linearQueue = linearQueue;
  if (Array.isArray(shuffleHistory)) full.shuffleHistory = shuffleHistory;
  const hasExtras = Boolean(manualQueue?.length || linearQueue?.length || shuffleHistory?.length);
  const fits = obj => new TextEncoder().encode(encodeLocal(obj)).length < 2048;
  const small = { ...payload, track: { ...payload.track } };
  const separate = station && !fits({ ...small, queueSlot:1 });
  if (separate) delete small.station;
  for (const key of ['cover','album','albumId','artistId','source','artist','title']) {
    if (fits({ ...small, queueSlot: 1 })) break;
    delete small.track[key];
  }
  if (!separate && !hasExtras && queue.length < 120 && fits({ ...small, queue })) small.queue = queue;
  else {
    // Two slots keep the previous pointer valid across an interrupted write.
    if (previousQueue !== queue || previousStation !== station || previousManualQueue !== manualQueue
      || previousLinearQueue !== linearQueue || previousShuffleHistory !== shuffleHistory
      || slot == null || storage.getItem(queueKey(slot)) == null) {
      const next = readSnapshot(storage)?.queueSlot === 0 ? 1 : 0;
      const saved = {
        queue,
        ...(separate ? { station } : {}),
        ...(manualQueue?.length ? { manualQueue } : {}),
        ...(linearQueue?.length ? { linearQueue } : {}),
        ...(shuffleHistory?.length ? { shuffleHistory } : {}),
      };
      if (!saveLocal(queueKey(next), saved, storage)) return backup(full).catch(() => {});
      previousQueue = queue;
      previousStation = station;
      previousManualQueue = manualQueue;
      previousLinearQueue = linearQueue;
      previousShuffleHistory = shuffleHistory;
      slot = next;
    }
    small.queueSlot = slot;
  }
  saveLocal(KEY, small, storage);
  backup(full).catch(() => {});
}

let trailing;
let last = -Infinity;
export function flushPlayer(store, audio, event = {}) {
  clearTimeout(trailing);
  trailing = null;
  const { track, queue, station, shuffle, repeat, duration, time, getMachineState, manualQueue, linearQueue, shuffleHistory } = store.getState();
  const m = getMachineState();
  if (!track?.id || m.trackId !== track.id) return;
  const loaded = audio?.getAttribute && ownsLoadedAudioResource(audio, m);
  const clock = audio?.ended ? 0 : loaded && Number.isFinite(audio.currentTime) ? audio.currentTime : time;
  const t = ['TRACK_SET','ENDED'].includes(event.type) ? 0
    : event.type === 'USER_SEEK' ? event.position
    : m.yieldPosition ?? (loaded && !audio.paused ? clock : m.sessionPosition ?? clock);
  last = performance.now();
  writeSnapshot({ track, queue, station, shuffle, repeat, manualQueue, linearQueue, shuffleHistory, t: Math.max(0, t || 0),
    duration: (loaded && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : duration) || track.durationSeconds || 0 });
}

export function persistAudioEvent(store, audio, event) {
  if (flushEvents.has(event.type)) flushPlayer(store, audio, event);
}

export function persistClock(store, audio) {
  const delay = last + 6000 - performance.now();
  if (delay <= 0) flushPlayer(store, audio);
  else if (!trailing) trailing = setTimeout(() => flushPlayer(store, audio), delay);
}

export function watchPlayer(store, audioRef) {
  const flush = () => flushPlayer(store, audioRef.current);
  const targets = [[window, 'pagehide'], [window, 'beforeunload'], [document, 'freeze'], [document, 'visibilitychange']];
  targets.forEach(([target, name]) => target.addEventListener(name, flush));
  const unsubscribe = store.subscribe((next, prev) => {
    if (next.queue !== prev.queue || next.station !== prev.station ||
        next.repeat !== prev.repeat || next.shuffle !== prev.shuffle ||
        next.manualQueue !== prev.manualQueue || next.linearQueue !== prev.linearQueue ||
        next.shuffleHistory !== prev.shuffleHistory) queueMicrotask(flush);
  });
  return () => {
    unsubscribe();
    targets.forEach(([target, name]) => target.removeEventListener(name, flush));
    flush();
  };
}
