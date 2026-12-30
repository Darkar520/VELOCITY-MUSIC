import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { trackById, bestCoverFor, subscribeTrack } from '../catalog.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import { bumpAudioEpoch } from '../audio/runAudioEffects.js';
import { isEffectivelyOffline, isManualOffline } from '../store/connectionStore.js';
import { installedVersion } from '../androidUpdates.js';
import { androidCode } from '../../../shared/androidUpdates.js';
import { loadAndroidArtwork, nativeCoverSource } from '../androidArtwork.js';
import { sendToPlayer } from '../androidPlayback.js';
import { usesMedia3 } from '../installPlatform.js';
import { nativeMeta, nativeTrack } from '../audio/nativeTrack.js';

export function queueEntries(tracks, urls) {
  const entries = tracks.map((t,i) => ({id:t.id,url:urls[i],title:t.title,artist:t.artist}));
  // Reserve space for the command envelope. Optional art must never push a
  // valid playback plan over PlaybackService's 140000-character limit.
  let available = 139000 - JSON.stringify(entries).length;
  entries.forEach((entry, i) => {
    const artSource = nativeCoverSource(bestCoverFor(entry.id, tracks[i].cover), false, entry.id);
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
    const ordered = nativeOrder(queue,trackId,selected,repeat,false,downloaded);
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
      }, !repeat && tracks.length === queue.length && tracks[tracks.length - 1]?.id === trackId);
      // Use the same square thumbnail as the visible player. Send each in a
      // separate bounded packet, never as a single multi-megabyte message.
      for (const t of tracks.slice(0,4)) {
        const cover = bestCoverFor(t.id,t.cover);
        if (!cover) continue;
        covers.push(loadAndroidArtwork(cover,false,art => {
          if (!abort.signal.aborted && audio === audioRef.current) audio.planCover(t.id,art);
        }, t.id));
      }
    }).catch(() => { /* Keep the normal foreground transition available. */ });
    return () => {
      abort.abort();
      covers.forEach(cancel => cancel());
    };
  }, [audioRef, trackId, queue, playing, autoplay, repeat, shuffle, quality, downloaded,
    backendDown, account, selectNext, streamParamsFor, dispatchAudio, getMachine, effectCtxRef]);
  // Catalog learning a cover for the next items must re-send JPEG bytes to the
  // already-planned legacy queue, without re-signing or touching audio state.
  useEffect(() => {
    if (usesMedia3() || androidCode(installedVersion()) < androidCode('3.46.1')) return;
    const audio = audioRef.current;
    if (!audio?.planCover || !trackId || !Array.isArray(queue)) return;
    const start = Math.max(0, queue.indexOf(trackId));
    const cancels = [], unsubs = [];
    for (const id of queue.slice(start, start + 4)) {
      unsubs.push(subscribeTrack(id, () => {
        const cover = bestCoverFor(id, trackById(id)?.cover);
        if (cover && audio === audioRef.current) {
          cancels.push(loadAndroidArtwork(cover, false, art => {
            if (audio === audioRef.current) audio.planCover(id, art);
          }, id));
        }
      }));
    }
    return () => { unsubs.forEach(u => u()); cancels.forEach(c => c()); };
  }, [audioRef, trackId, queue]);
}

const WINDOW = 500;
const BEFORE = 50;
const RENEW_MS = 60 * 60 * 1000;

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

function cacheCap(cache) {
  if (cache.size > 2000) [...cache.keys()].slice(0, cache.size - 1500).forEach(k => cache.delete(k));
}

export function media3Plan({ tracks, urls, trackId, repeat, autoplay, shuffle, whole }) {
  const items = tracks.map(t => ({ id: String(t.id), url: urls.get(t.id) || null, ...nativeMeta(t) }));
  return { items, currentId: String(trackId), shuffle: !!shuffle, pauseAtEnd: !autoplay && !repeat,
    repeat: nativeRepeat({ repeat, autoplay, whole, length: items.length }) };
}

// Media3 queue: the full window with progressive signatures. Downloaded items
// play from Android's offline copy first; a signed URL remains the fallback.
export function useMedia3Queue({audioRef, trackId, queue, playing, autoplay, repeat, shuffle, nativeRadio,
  quality, downloaded, backendDown, account, streamParamsFor}) {
  const signedRef = useRef(new Map());
  const sentRef = useRef('');
  const latest = useRef(null);
  latest.current = { quality, streamParamsFor, backendDown, downloaded };
  const lastPlan = useRef(null);
  const [readyCount, setReadyCount] = useState(0);
  const [coverTick, setCoverTick] = useState(0);
  const coverValuesRef = useRef(new Map());
  // A cover learned after the plan was published must republish only if the
  // plan text actually changes (sentRef dedup); audio state is untouched.
  // Bump coverTick only when the native cover value actually changes, so
  // metadata-only catalog updates never abort an in-flight api.signQueue.
  useEffect(() => {
    if (!trackId || !Array.isArray(queue)) return;
    const start = Math.max(0, queue.indexOf(trackId));
    const ids = queue.slice(start, start + 4);
    const unsubs = ids.map(id => subscribeTrack(id, () => {
      const value = nativeCoverSource(bestCoverFor(id, trackById(id)?.cover), false, id);
      if (coverValuesRef.current.get(id) !== value) {
        coverValuesRef.current.set(id, value);
        setCoverTick(t => t + 1);
      }
    }));
    ids.forEach(id => coverValuesRef.current.set(id, nativeCoverSource(bestCoverFor(id, trackById(id)?.cover), false, id)));
    return () => unsubs.forEach(u => u());
  }, [trackId, queue]);

  const preSentRef = useRef(new Map());
  // Pre-send JPEG art for the next 4 items so PlaybackService's LRU cache
  // already holds them when the WebView is suspended and the lock screen /
  // notification advances. Dedup by id+cover: an unchanged cover is never
  // re-encoded or re-sent.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio?.native || !trackId || !account || !Array.isArray(queue)) return;
    const start = Math.max(0, queue.indexOf(trackId));
    const cancels = [];
    for (const id of queue.slice(start + 1, start + 5)) {
      const cover = bestCoverFor(id, trackById(id)?.cover);
      if (!cover && !nativeCoverSource('', false, id)) continue;
      if (preSentRef.current.get(id) === cover) continue;
      cancels.push(loadAndroidArtwork(cover, isManualOffline(), art => {
        if (audio === audioRef.current) {
          if (typeof audio.sendArtwork === 'function') audio.sendArtwork(id, art);
          else sendToPlayer({ op: 'art', id: String(id), ...art });
          preSentRef.current.set(id, cover);
        }
      }, id));
    }
    return () => cancels.forEach(c => c());
  }, [audioRef, trackId, queue, account, coverTick]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio?.native || !account) return;
    // Retry initial queue + offline mirror as soon as the port connects/reconnects.
    const onReady = () => {
      sentRef.current = '';
      lastPlan.current = null;
      preSentRef.current.clear();
      setReadyCount(n => n + 1);
    };
    // One repair per published plan. Never resend a large timeline on each tick.
    const repair = () => {
      const plan = lastPlan.current;
      if (plan?.currentId === audio.nativeId && plan?.items.length > 1 && audio.sendQueue(plan)) {
        lastPlan.current = null;
      }
    };
    // Android asks only for items whose signature or offline copy is missing.
    const onNeed = async event => {
      const ids = (event.detail || []).slice(0, 100).map(String);
      if (!ids.length) return;
      const { quality: q, streamParamsFor: params, backendDown: down, downloaded: dl } = latest.current;
      // Offline items can always be mirrored from IndexedDB even without network.
      const localIds = [];
      const remoteIds = [];
      for (const id of ids) {
        if (audio.offlineIds?.has(id)) continue;
        if (dl?.has(id)) localIds.push(id);
        remoteIds.push(id);
      }
      if (localIds.length && audio.storeOffline) {
        for (const id of localIds) {
          audio.storeOffline(id, () => import('../offline.js').then(db => db.getBlob(id)), true).catch(() => {});
        }
      }
      if (!remoteIds.length || down || isEffectivelyOffline() || navigator.onLine === false) return;
      const tracks = remoteIds.map(nativeTrack).filter(t => t?.artist && t?.title);
      if (!tracks.length) return;
      const urls = await api.signQueue(tracks.map(t => params(t, q))).catch(() => []);
      const fresh = {};
      tracks.forEach((t, i) => {
        if (!urls[i]) return;
        fresh[t.id] = urls[i];
        signedRef.current.set(`${t.id}:${q}`, { url: urls[i], exp: expiry(urls[i]) });
      });
      cacheCap(signedRef.current);
      if (audio === audioRef.current && Object.keys(fresh).length) {
        audio.sendUrls(fresh);
      }
    };
    audio.addEventListener('ready', onReady);
    audio.addEventListener('shortqueue', repair);
    audio.addEventListener('needurls', onNeed);
    return () => {
      audio.removeEventListener('ready', onReady);
      audio.removeEventListener('shortqueue', repair);
      audio.cancelMirrorUploads?.();
      lastPlan.current = null;
      sentRef.current = '';
      signedRef.current.clear();
      audio.removeEventListener('needurls', onNeed);
    };
  }, [audioRef, account]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio?.native || !trackId || !account || (!playing && !audio.opened)) return;
    const abort = new AbortController();
    const online = !backendDown && !isEffectivelyOffline() && navigator.onLine !== false;
    const eligible = online || nativeRadio ? queue : (queue || []).filter(id => downloaded?.has(id));
    const { ids, whole } = queueWindow(!online && !eligible.includes(trackId) ? [trackId,...eligible] : eligible, trackId);
    const tracks = ids.map(id => nativeTrack(id) || (downloaded?.has(id) || id === trackId ? { id } : null))
      .filter(t => t && (t.id === trackId || (t.artist && t.title) || downloaded?.has(t.id)));
    const cache = signedRef.current;
    const key = id => `${id}:${quality}`;
    const urls = new Map();
    for (const t of tracks) {
      const hit = cache.get(key(t.id));
      if (online && hit && hit.exp - Date.now() > RENEW_MS) urls.set(t.id, hit.url);
    }
    // Downloaded tracks play locally and never block queue signing/publication.
    const uncached = online
      ? tracks.filter(t => t.artist && t.title && !urls.has(t.id) && !audio.offlineIds?.has(t.id))
      : [];
    const cursorPos = Math.max(0, uncached.findIndex(t => t.id === trackId));
    const ordered = [...uncached.slice(cursorPos), ...uncached.slice(0, cursorPos)];
    const missing = [...ordered.filter(t => !downloaded?.has(t.id)), ...ordered.filter(t => downloaded?.has(t.id))];

    let published = false;
    const publish = () => {
      if (abort.signal.aborted || audio !== audioRef.current) return;
      published = true;
      const plan = media3Plan({ tracks, urls, trackId, repeat, autoplay, shuffle: false, whole });
      if (nativeRadio) {
        // The bridge carries metadata only for entries outside Media3's signed window.
        // Sign those on demand in the service, without waiting for the WebView.
        if (!whole) {
          const byId=new Map(plan.items.map(item=>[item.id,item]));
          const logical=queue.map(id=>{
            const t=nativeTrack(id);
            return byId.get(id) || (t && {id,...nativeMeta(t),artistId:t.artistId});
          });
          if (logical.every(Boolean) && JSON.stringify(logical).length+JSON.stringify(plan).length<1500000) {
            plan.logical=logical;
          }
        }
      }
      if (nativeRadio && (whole || plan.logical)) {
        plan.repeat='off';
        plan.radio=nativeRadio;
        plan.items.forEach((item,i)=>{ item.artistId=tracks[i].artistId; });
        const artists=new Set(nativeRadio.station.seeds.map(id=>nativeTrack(id)?.artistId).filter(Boolean));
        plan.local=[...(downloaded || [])].map(nativeTrack).filter(t=>t && artists.has(t.artistId) &&
          !queue.includes(t.id) && !nativeRadio.station.removed.includes(t.id)).slice(0,40)
          .map(t=>({id:t.id,artistId:t.artistId,...nativeMeta(t)}));
      }
      const text = JSON.stringify(plan);
      if (text !== sentRef.current && audio.sendQueue(plan)) {
        sentRef.current = text;
        lastPlan.current = plan;
      }
    };

    const cursorReady = !online || downloaded?.has(trackId) || audio.offlineIds?.has(trackId) || urls.has(trackId);
    if (cursorReady || !missing.length) publish();
    if (!missing.length) return () => abort.abort();

    let receivedPage = false;
    const onPage = (pageUrls, start) => {
      if (abort.signal.aborted || audio !== audioRef.current) return;
      receivedPage = true;
      const fresh = {};
      (pageUrls || []).forEach((url, i) => {
        const t = missing[start + i];
        if (!t || !url) return;
        urls.set(t.id, url);
        cache.set(key(t.id), { url, exp: expiry(url) });
        fresh[t.id] = url;
      });
      cacheCap(cache);
      if (abort.signal.aborted) return;
      if (!published) publish();
      else if (Object.keys(fresh).length) audio.sendUrls(fresh);
    };

    api.signQueue(missing.map(t => streamParamsFor(t, quality)), abort.signal, { onPage })
      .then(signed => {
        if (!receivedPage && Array.isArray(signed)) {
          // Compatibility for mocks/callers that resolve without invoking onPage.
          onPage(signed, 0);
        }
      })
      .catch(() => { /* Unsigned items ask for URLs when Media3 reaches them. */ })
      .finally(() => { if (!published) publish(); });
    return () => abort.abort();
  }, [audioRef, trackId, queue, playing, autoplay, repeat, shuffle, quality, downloaded,
    backendDown, account, streamParamsFor, readyCount, coverTick, nativeRadio?.station, nativeRadio?.grant, nativeRadio?.manualOffline]);

  // At startup migrate the library even with no selected recording. Changing
  // the cursor reorders future jobs without cancelling an in-flight copy.
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio?.native || !account) return;
    let stopped = false;
    const ids = trackId && queue?.includes(trackId) ? queue : trackId ? [trackId] : [];
    const start = Math.max(0, ids.indexOf(trackId));
    const active = [...ids.slice(start), ...ids.slice(0, start)].filter(id => downloaded?.has(id));
    const near = new Set(active.slice(0,4));
    const ordered = [...new Set([...active, ...(downloaded || [])])];
    const orderedSet = new Set(active);
    let evictedQueueItem = false;
    const onEvicted = event => {
      if ((event.detail || []).some(id => orderedSet.has(String(id)))) evictedQueueItem = true;
    };
    audio.addEventListener('offlineevicted', onEvicted);
    (async () => {
      const index = await audio.offlineIndex();
      if (stopped || !index || audio !== audioRef.current) return;
      const db = await import('../offline.js');
      const local = new Set((await db.listIds()).map(String));
      if (stopped || audio !== audioRef.current) return;
      const orphans = [...index].filter(id => !local.has(id));
      if (orphans.length) audio.deleteOffline(orphans);
      for (const id of ordered) {
        if (stopped || audio !== audioRef.current || (evictedQueueItem && !near.has(id))) break;
        if (index.has(id) || !local.has(id)) continue;
        if (!near.has(id) && audio.offlineFree === 0) break;
        try {
          await audio.storeOffline(id, () => db.getBlob(id), false, { mirror: true, near: near.has(id) });
        } catch (error) {
          if (error.message === 'offline-capacity' || error.message === 'offline-port') break;
        }
      }
    })().catch(() => {});
    return () => {
      stopped = true;
      audio.removeEventListener('offlineevicted', onEvicted);
    };
  }, [audioRef, account, trackId, queue, downloaded, readyCount]);
}
