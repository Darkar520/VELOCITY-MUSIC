import { afterEach, expect, it, vi } from 'vitest';
import { cleanStorage, capStats, saveLocal } from '../storage.js';
import { cacheTrack, saveMeta, trackById } from '../catalog.js';
import { writeSnapshot, readSnapshot, persistClock, persistAudioEvent } from '../playerSnapshot.js';
import { hydratePlayerStoreOnce } from '../hooks/usePlayerStoreBindings.js';
import { usePlayerStore } from '../store/playerStore.js';
import { enqueueEdit, flushEdits, mergeEdits, mergeHistory, pendingEdits } from '../libraryOutbox.js';
import { saveFeedCache } from '../feed/feedCache.js';
import { rememberSearchSeed } from '../feed/seededMix.js';
import { api } from '../api.js';
import { cacheIdentity } from '../favoriteOutbox.js';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); localStorage.clear(); });

it('restores a long radio exclusion list and playback modes with a compact paused snapshot',()=>{
  const station={version:1,account:'profile',station:'example',revision:500,seeds:['seed'],
    skipped:['previous'],removed:Array.from({length:500},(_,i)=>'removed-'+i)};
  const queue=['seed','current','manual'];
  writeSnapshot({track:{id:'current',title:'Current'},queue,t:87.25,duration:230,
    station,shuffle:true,repeat:false});
  expect(new TextEncoder().encode(localStorage.getItem('velocity.player')).length).toBeLessThan(2048);
  window.__velocityPlayerHydrated=false;
  hydratePlayerStoreOnce();
  expect(usePlayerStore.getState()).toMatchObject({station,queue,time:87.25,playing:false,shuffle:true,repeat:false});
  usePlayerStore.setState({station:null,shuffle:false});
});

it('15 large offline covers leave room for the newest track, exact time and a long queue', () => {
  const quota = vi.fn();
  window.addEventListener('velocity:storage-error', quota);
  const queue = Array.from({length:1200}, (_,i) => 'track-' + i);
  const cover = 'data:image/jpeg;base64,' + 'A'.repeat(1400000);
  const tracks = queue.slice(0,15).map(id => cacheTrack({id, title:id, artist:'Art', cover, url:'/stream?exp=1'}));
  for (const track of tracks) {
    writeSnapshot({track, queue, t:91.625, duration:203});
    rememberSearchSeed(track.title, track, 'me');
  }
  saveFeedCache([{section:'Local', mixes:[{label:'Songs',tracks}]}]);
  saveLocal('velocity.lib.me', { savedAlbums:tracks, savedPlaylists:tracks });
  saveLocal('velocity.playStats', Object.fromEntries(tracks.map(t=>[t.id,t])));
  saveMeta();
  expect(quota).not.toHaveBeenCalled();
  window.removeEventListener('velocity:storage-error', quota);
  expect(JSON.stringify(localStorage)).not.toMatch(/data:image|blob:/);
  const raw = localStorage.getItem('velocity.player');
  expect(new TextEncoder().encode(raw).length).toBeLessThan(2048);
  expect(raw).not.toContain('url');
  window.__velocityPlayerHydrated = false;
  hydratePlayerStoreOnce();
  expect(usePlayerStore.getState()).toMatchObject({ track:{id:'track-14'}, queue, time:91.625, duration:203 });
  const newer = { track:{id:'newer'}, ts:readSnapshot().ts+1, t:2 };
  expect(readSnapshot(localStorage, newer)).toBe(newer);
  expect(readSnapshot(localStorage, {...newer,ts:1}).track.id).toBe('track-14');
});

it('migration preserves ids and stats are bounded by recency', () => {
  const key = 'velocity.lib.user';
  localStorage.setItem(key, JSON.stringify({recent:['x'],savedAlbums:[{albumId:'a',cover:'blob:x'}]}));
  localStorage.removeItem('velocity.storageCleanedV1');
  cleanStorage(localStorage);
  expect(JSON.parse(localStorage.getItem(key))).toEqual({recent:['x'],savedAlbums:[{albumId:'a',cover:''}]});
  expect(localStorage.getItem('velocity.storageCleanedV1')).toBe('1');
  const stats = capStats(Object.fromEntries(Array.from({length:510},(_,last)=>[last,{last}])));
  expect(Object.keys(stats)).toHaveLength(500);
  expect(stats[0]).toBeUndefined();
  expect(stats[509]).toBeDefined();
});

it('read recency and protected IDs survive discovery churn', () => {
  for (let i=0;i<800;i++) cacheTrack({id:'lru'+i});
  trackById('lru1');
  saveMeta(new Set(['lru0']));
  const ids = JSON.parse(localStorage.getItem('velocity.meta')).map(t=>t.id);
  expect(ids).toHaveLength(500);
  expect(ids).toContain('lru0');
  expect(ids).toContain('lru1');
  expect(ids).not.toContain('lru2');
});

it('clock has leading and trailing edges while seek flushes synchronously', () => {
  vi.useFakeTimers();
  let time = 1;
  const store = {getState:()=>({track:{id:'a'},time,queue:['a'],getMachineState:()=>({trackId:'a'})})};
  persistClock(store);
  expect(readSnapshot().t).toBe(1);
  time = 1.75;
  persistClock(store);
  expect(readSnapshot().t).toBe(1);
  vi.advanceTimersByTime(5999);
  expect(readSnapshot().t).toBe(1);
  vi.advanceTimersByTime(1);
  expect(readSnapshot().t).toBe(1.75);
  persistAudioEvent(store,null,{type:'USER_SEEK',position:74.125});
  expect(readSnapshot().t).toBe(74.125);
});

it('snapshot con extras grandes queda <2048B en la clave principal y restaura íntegramente', () => {
  const manualQueue = Array.from({ length: 20 }, (_, i) => 'manual-' + i);
  const shuffleHistory = Array.from({ length: 150 }, (_, i) => 'hist-' + i);
  const linearQueue = Array.from({ length: 500 }, (_, i) => 'linear-' + i);
  const queue = ['cur', ...manualQueue, 'up1'];
  cacheTrack({ id: 'cur', title: 'Current', artist: 'X' });
  writeSnapshot({
    track: { id: 'cur', title: 'Current' }, queue, t: 12, duration: 200,
    shuffle: true, repeat: false, manualQueue, linearQueue, shuffleHistory,
  });
  const raw = localStorage.getItem('velocity.player');
  expect(new TextEncoder().encode(raw).length).toBeLessThan(2048);
  const small = JSON.parse(raw);
  expect(small).not.toHaveProperty('manualQueue');
  expect(small).not.toHaveProperty('linearQueue');
  expect(small).not.toHaveProperty('shuffleHistory');
  const saved = JSON.parse(localStorage.getItem('velocity.player.queue.' + small.queueSlot));
  expect(saved.manualQueue).toEqual(manualQueue);
  expect(saved.linearQueue).toEqual(linearQueue);
  expect(saved.shuffleHistory).toEqual(shuffleHistory);
  window.__velocityPlayerHydrated = false;
  hydratePlayerStoreOnce();
  expect(usePlayerStore.getState()).toMatchObject({
    manualQueue, linearQueue, shuffleHistory, queue, shuffle: true, time: 12,
  });
  usePlayerStore.setState({ manualQueue: [], linearQueue: null, shuffleHistory: [], station: null });
});

it('replays offline actions only for the right account and merges remote history by timestamp', async () => {
  const scope = cacheIdentity('user@test.invalid','');
  localStorage.setItem('velocity.email', 'user@test.invalid');
  const send = vi.spyOn(api, 'recordHistory').mockResolvedValue({});
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  await expect(enqueueEdit(scope,'recordHistory',['local'])).rejects.toThrow('pending');
  const edits = pendingEdits(scope);
  expect(send).not.toHaveBeenCalled();
  expect(pendingEdits('someone-else')).toEqual([]);
  expect(mergeHistory([{trackId:'remote',playedAt:1}],['old'],edits)).toEqual(['local','remote','old']);
  expect(mergeEdits('savedAlbums',[{albumId:'x'}],[{method:'unsaveAlbum',args:['x']}])).toEqual([]);
  expect(mergeEdits('savedPlaylists',[],[{method:'savePlaylist',args:[{playlistId:'p'}]}])).toEqual([{playlistId:'p'}]);
  expect(mergeEdits('playlists',[],[{method:'createPlaylist',args:['List','p']},{method:'addToPlaylist',args:['p','x']}])[0].trackIds).toEqual(['x']);
  online.mockReturnValue(true);
  await flushEdits(scope);
  expect(send).toHaveBeenCalledWith('local', edits[0].ts);
  expect(pendingEdits(scope)).toEqual([]);
});
