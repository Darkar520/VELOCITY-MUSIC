import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { trackById, bestCoverFor } from '../catalog.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import { bumpAudioEpoch } from '../audio/runAudioEffects.js';
import { isEffectivelyOffline, isManualOffline } from '../store/connectionStore.js';
import { installedVersion } from '../androidUpdates.js';
import { androidCode } from '../../../shared/androidUpdates.js';
import { loadAndroidArtwork, nativeCoverSource } from '../androidArtwork.js';
import { usesMedia3 } from '../installPlatform.js';
import { nativeMeta, nativeTrack } from '../audio/nativeTrack.js';

export function queueEntries(tracks, urls) {
  const entries = tracks.map((t,i) => ({id:t.id,url:urls[i],title:t.title,artist:t.artist}));
  // Reserve space for the command envelope. Optional art must never push a
  // valid playback plan over PlaybackService's 140000-character limit.
  let available = 139000 - JSON.stringify(entries).length;
  entries.forEach((entry, i) => {
    const artSource = nativeCoverSource(bestCoverFor(entry.id, tracks[i].cover));
    const size = JSON.stringify({artSource}).length;
    if (artSource && size <= available) {
      entry.artSource = artSource;
      available -= size;
    }
  });
  return entries;
}

export function nativeOrder(queue, id, selected, repeat, shuffle, downloaded, lookup = trackById) {
  const index = queue.indexOf(id);
  if (index < 0 || !selected || downloaded?.has(id)) return [];
  const ordered = repeat ? [] : [...queue.slice(index+1), ...queue.slice(0,index)];
  if (shuffle && !repeat) {
    const first = ordered.indexOf(selected);
    if (first >= 0) ordered.splice(first,1);
    for (let i=ordered.length-1; i>0; i--) {
      const j = Math.floor(Math.random()*(i+1));
      [ordered[i],ordered[j]] = [ordered[j],ordered[i]];
    }
    ordered.unshift(selected);
  }
  // Match queueStep at the end of a full lap, including single-item queues.
  ordered.push(id);
  const tracks = [];
  for (const key of ordered) {
    if (downloaded?.has(key)) break;
    const item = lookup(key);
    if (!item?.artist || !item?.title) break;
    tracks.push(item);
    if (tracks.length === 32) break;
  }
  return tracks;
}

// Legacy MediaPlayer releases (3.46.1 - 3.47.x). The plan is replaced by the
// next run; an effect cleanup never discards the queue Android is playing.
export function useAndroidQueue({audioRef, trackId, queue, playing, autoplay, repeat, shuffle,
  quality, downloaded, backendDown, account, selectNext, streamParamsFor, dispatchAudio, getMachine, effectCtxRef}) {
  useEffect(() => {
    if (usesMedia3() || androidCode(installedVersion()) < androidCode('3.46.1')) return;
    const audio = audioRef.current;
    if (!audio?.planQueue || !trackId) return;
    const stop = () => { if (audio.plan) audio.planQueue(null); };
    // Android must not advance on its own when the app would stop at the end.
    if (!account || backendDown || isManualOffline() || (!autoplay && !repeat)) { stop(); return; }
    if (!playing || !canStartPlayback(getMachine())) return;
    const selected = repeat ? trackId : selectNext(queue,trackId,null).id;
    const ordered = nativeOrder(queue,trackId,selected,repeat,shuffle,downloaded);
    if (!ordered.length) { stop(); return; }
    const abort = new AbortController();
    const covers = [];
    // A single signature request. Audio is requested only as the service
    // reaches each entry. Keep credentials and local blobs inside WebView.
    api.signQueue(ordered.map(t => streamParamsFor(t,quality)),abort.signal).then(signed => {
      if (abort.signal.aborted || audio !== audioRef.current || getMachine().trackId !== trackId) return;
      const missing = signed.findIndex(url => !url);
      const tracks = missing < 0 ? ordered : ordered.slice(0, missing);
      if (!tracks.length) { stop(); return; }
      const urls = signed.slice(0, tracks.length);
      const entries = queueEntries(tracks,urls);
      audio.planQueue(entries,repeat, (event, apply) => {
        // A delayed render can leave this plan in place across several native
        // transitions. Accept any item of the chain Android is playing.
        const from = getMachine().trackId;
        if (audio !== audioRef.current || isManualOffline() ||
            (from !== trackId && !entries.some(t => t.id === from))) return;
        const index = entries.findIndex(t => t.id === event.id && t.url === event.url);
        if (index < 0) return;
        bumpAudioEpoch(effectCtxRef.current);
        effectCtxRef.current._pendingSeek = null;
        apply();
        dispatchAudio({type:'NATIVE_ADOPT',from,track:{...tracks[index],url:event.url},
          paused:audio.paused,buffering:audio.readyState < 3,position:audio.currentTime,duration:audio.duration});
      }, !repeat && tracks.length === queue.length && tracks.at(-1)?.id === trackId);
      // Use the same square thumbnail as the visible player. Send each in a
      // separate bounded packet, never as a single multi-megabyte message.
      for (const t of tracks.slice(0,4)) {
        const cover = bestCoverFor(t.id,t.cover);
        if (!cover) continue;
        covers.push(loadAndroidArtwork(cover,false,art => {
          if (!abort.signal.aborted && audio === audioRef.current) audio.planCover(t.id,art);
        }));
      }
    }).catch(() => { /* Keep the normal foreground transition available. */ });
    return () => {
      abort.abort();
      covers.forEach(cancel => cancel());
    };
  }, [audioRef, trackId, queue, playing, autoplay, repeat, shuffle, quality, downloaded,
    backendDown, account, selectNext, streamParamsFor, dispatchAudio, getMachine, effectCtxRef]);
}

const WINDOW = 500;
const BEFORE = 50;
const RENEW_MS = 60 * 60 * 1000;
const MIRROR_AHEAD = 8;

// Items around the cursor, bounded for the message size. Both directions keep
// native previous/next available without the WebView.
export function queueWindow(queue, trackId) {
  const ids = Array.isArray(queue) && queue.includes(trackId) ? queue : [trackId];
  const index = ids.indexOf(trackId);
  const start = Math.max(0, Math.min(index - BEFORE, ids.length - WINDOW));
  return { ids: ids.slice(start, start + WINDOW), whole: ids.length <= WINDOW };
}

// repeat=true is repeat-one. At the end of the queue the app wraps to the
// first track only with autoplay; Media3 does the same when it holds all items.
export function nativeRepeat({ repeat, autoplay, whole, length }) {
  if (repeat) return 'one';
  return autoplay && whole && length > 1 ? 'all' : 'off';
}

const expiry = url => {
  try { return Number(new URL(url, location.href).searchParams.get('exp')) * 1000 || 0; }
  catch { return 0; }
};

export function media3Plan({ tracks, urls, trackId, repeat, autoplay, shuffle, whole }) {
  const items = tracks.map(t => ({ id: String(t.id), url: urls.get(t.id) || null, ...nativeMeta(t) }));
  return { items, currentId: String(trackId), shuffle: !!shuffle, pauseAtEnd: !autoplay && !repeat,
    repeat: nativeRepeat({ repeat, autoplay, whole, length: items.length }) };
}

// Media3 queue: the full window with progressive signatures. Downloaded items
// play from Android's offline copy first; a signed URL remains the fallback.
export function useMedia3Queue({audioRef, trackId, queue, playing, autoplay, repeat, shuffle,
  quality, downloaded, backendDown, account, streamParamsFor}) {
  const signedRef = useRef(new Map());
  const sentRef = useRef('');
  const latest = useRef(null);
  latest.current = { quality, streamParamsFor, backendDown };
  const [renewal, setRenewal] = useState(0);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio?.native || !account) return;
    // Android asks only for items whose signature is missing or expired.
    const onNeed = async event => {
      const { quality: q, streamParamsFor: params, backendDown: down } = latest.current;
      if (down || isEffectivelyOffline() || navigator.onLine === false) return;
      const tracks = event.detail.slice(0, 100).map(nativeTrack).filter(t => t?.artist && t?.title);
      if (!tracks.length) return;
      const urls = await api.signQueue(tracks.map(t => params(t, q))).catch(() => []);
      const fresh = {};
      tracks.forEach((t, i) => {
        if (!urls[i]) return;
        fresh[t.id] = urls[i];
        signedRef.current.set(`${t.id}:${q}`, { url: urls[i], exp: expiry(urls[i]) });
      });
      if (audio === audioRef.current && Object.keys(fresh).length) {
        audio.sendUrls(fresh);
        sentRef.current = '';
        setRenewal(n => n + 1);
      }
    };
    audio.addEventListener('needurls', onNeed);
    return () => audio.removeEventListener('needurls', onNeed);
  }, [audioRef, account]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio?.native || !trackId || !account || (!playing && !audio.opened)) return;
    const abort = new AbortController();
    const { ids, whole } = queueWindow(queue, trackId);
    const tracks = ids.map(nativeTrack)
      .filter(t => t && (t.id === trackId || (t.artist && t.title) || downloaded?.has(t.id)));
    const cache = signedRef.current;
    const key = id => `${id}:${quality}`;
    const urls = new Map();
    for (const t of tracks) {
      const hit = cache.get(key(t.id));
      if (hit && hit.exp - Date.now() > RENEW_MS) urls.set(t.id, hit.url);
    }
    const online = !backendDown && !isEffectivelyOffline() && navigator.onLine !== false;
    const missing = online ? tracks.filter(t => t.artist && t.title && !urls.has(t.id)) : [];
    const publish = () => {
      if (abort.signal.aborted || audio !== audioRef.current) return;
      const plan = media3Plan({ tracks, urls, trackId, repeat, autoplay, shuffle, whole });
      const text = JSON.stringify(plan);
      if (text !== sentRef.current && audio.sendQueue(plan)) sentRef.current = text;
    };
    if (!missing.length) {
      publish();
      return () => abort.abort();
    }
    api.signQueue(missing.map(t => streamParamsFor(t, quality)), abort.signal).then(signed => {
      missing.forEach((t, i) => {
        const url = signed?.[i];
        if (!url) return;
        urls.set(t.id, url);
        cache.set(key(t.id), { url, exp: expiry(url) });
      });
      if (cache.size > 2000) [...cache.keys()].slice(0, cache.size - 1500).forEach(k => cache.delete(k));
    }).catch(() => { /* Unsigned items ask for URLs when Media3 reaches them. */ }).finally(publish);
    return () => abort.abort();
  }, [audioRef, trackId, queue, playing, autoplay, repeat, shuffle, quality, downloaded,
    backendDown, account, streamParamsFor, renewal]);

  // Mirror the next downloaded items into Android's offline store and remove
  // copies whose IndexedDB download no longer exists.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio?.native || !account || !trackId) return;
    let stopped = false;
    const { ids } = queueWindow(queue, trackId);
    const start = Math.max(0, ids.indexOf(trackId));
    const ahead = [...ids.slice(start), ...ids.slice(0, start)].filter(id => downloaded?.has(id)).slice(0, MIRROR_AHEAD);
    (async () => {
      const index = await audio.offlineIndex();
      if (stopped || !index || audio !== audioRef.current) return;
      const db = await import('../offline.js');
      const local = new Set((await db.listIds().catch(() => [])).map(String));
      if (stopped) return;
      audio.deleteOffline([...index].filter(id => !local.has(id)));
      for (const id of ahead) {
        if (!index.has(id) && local.has(id)) audio.storeOffline(id, () => db.getBlob(id)).catch(() => {});
      }
    })().catch(() => {});
    return () => { stopped = true; };
  }, [audioRef, account, trackId, queue, downloaded]);
}
