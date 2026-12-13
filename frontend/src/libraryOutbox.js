import { isManualOffline } from './store/connectionStore.js';
import { api, getToken, getAuthGeneration } from './api.js';
import { cacheIdentity } from './favoriteOutbox.js';
import { useLibraryStore } from './store/libraryStore.js';
import { saveLocal } from './storage.js';

const key = scope => 'velocity.libraryEdits.' + scope;
const workers = new Map();
const revisions = new Map();
const retries = new Map();
export const revision = scope => revisions.get(scope) || 0;

export function pendingEdits(scope) {
  try {
    const edits = JSON.parse(localStorage.getItem(key(scope)) || '[]');
    return Array.isArray(edits) ? edits : [];
  } catch { return []; }
}

export function mergeHistory(remote, local, edits) {
  const times = new Map();
  for (const event of [...remote, ...edits.filter(e => e.method === 'recordHistory')]) {
    const id = event.trackId || event.args?.[0];
    if (!id) continue;
    const at = Number(event.playedAt || event.ts) || Date.parse(event.playedAt) || 0;
    times.set(id, Math.max(times.get(id) || 0, at));
  }
  for (const id of local) if (!times.has(id)) times.set(id, 0);
  return [...times.keys()].sort((a,b) => times.get(b) - times.get(a)).slice(0, 100);
}

// Replay intentions over a server read, including tombstones and newly created lists.
export function mergeEdits(field, remote, edits) {
  const idKey = { playlists:'id', savedAlbums:'albumId', savedPlaylists:'playlistId' }[field];
  const items = new Map(remote.map(item => [item[idKey], item]));
  for (const {method, args:[first, second]} of edits) {
    if (field === 'playlists') {
      if (method === 'createPlaylist') items.set(second, { id:second, name:first, trackIds:[] });
      if (method === 'deletePlaylist') items.delete(first);
      const list = items.get(first);
      if (list && ['addToPlaylist','removeFromPlaylist'].includes(method)) {
        const ids = new Set(list.trackIds || []);
        if (method === 'addToPlaylist') ids.add(second);
        else ids.delete(second);
        items.set(first, { ...list, trackIds:[...ids] });
      }
    } else {
      const noun = field === 'savedAlbums' ? 'Album' : 'Playlist';
      if (method === 'save' + noun) items.set(first[idKey], first);
      if (method === 'unsave' + noun) items.delete(first);
    }
  }
  return [...items.values()];
}

export function enqueueEdit(scope, method, args, tracks = []) {
  if (!scope) return api[method](...args);
  const ts = Date.now();
  const edits = pendingEdits(scope).filter(e => method !== 'updateNowPlaying' || e.method !== method);
  const entry = { id:crypto.randomUUID(), method, args, ts, tracks };
  if (method === 'recordHistory') entry.args = [args[0], ts];
  edits.push(entry);
  revisions.set(scope, revision(scope) + 1);
  if (!saveLocal(key(scope), edits)) return Promise.reject(Error('storage'));
  return flushEdits(scope).then(() => {
    if (pendingEdits(scope).some(e => e.id === entry.id)) throw Error('pending');
  });
}

const allowed = new Set(['createPlaylist','addToPlaylist','removeFromPlaylist','deletePlaylist',
  'saveAlbum','unsaveAlbum','savePlaylist','unsavePlaylist','recordHistory','updateNowPlaying']);

export function flushEdits(scope) {
  if (workers.has(scope)) return workers.get(scope);
  if (isManualOffline() || !pendingEdits(scope).length ||
      globalThis.navigator?.onLine === false) return Promise.resolve();
  const generation = getAuthGeneration();
  const current = () => generation === getAuthGeneration() &&
    scope === cacheIdentity(localStorage.getItem('velocity.email') || scope, getToken());
  const run = Promise.resolve().then(async () => {
    const blocked = new Set();
    const attempted = new Set();
    while (current() && !isManualOffline()) {
      const entry = pendingEdits(scope).find(e => !attempted.has(e.id) && !blocked.has(e.args[0]));
      if (!entry) break;
      const { method, args, tracks } = entry;
      attempted.add(entry.id);
      if (!allowed.has(method)) continue;
      try {
        if (tracks?.length) await api.saveTracks(tracks, { throwOnError:true });
        if (!current()) break;
        let remoteId;
        if (method === 'createPlaylist') remoteId = await api.createPlaylist(args[0]);
        else if (method === 'updateNowPlaying') await api.updateNowPlaying(args[0], { throwOnError:true });
        else await api[method](...args);
        if (!current()) break;
        const remaining = pendingEdits(scope).filter(e => e.id !== entry.id);
        if (remoteId) {
          const localId = args[1];
          for (const next of remaining) if (next.args[0] === localId) next.args[0] = remoteId;
          const store = useLibraryStore.getState();
          store.setPlaylists(store.playlists.map(p => p.id === localId ? { ...p, id:remoteId } : p));
          window.dispatchEvent(new CustomEvent('velocity:playlist-id', {detail:{localId,remoteId}}));
        }
        if (!saveLocal(key(scope), remaining)) break;
      } catch (error) {
        if (method === 'createPlaylist') blocked.add(args[1]);
        blocked.add(args[0]);
        if (!error.status || error.status === 401) break;
      }
    }
    if (current() && pendingEdits(scope).length && !retries.has(scope)) {
      retries.set(scope, setTimeout(() => {
        retries.delete(scope);
        if (current()) flushEdits(scope);
      }, 30000));
    }
  }).finally(() => workers.delete(scope));
  workers.set(scope, run);
  return run;
}

export function queueListening(scope, track, meta, playing) {
  // The two operations must be durable before yielding the main thread.
  if (playing.playing) enqueueEdit(scope, 'recordHistory', [track.id], [meta]).catch(() => {});
  Promise.resolve(enqueueEdit(scope, 'updateNowPlaying', [playing])).catch(() => {});
}
