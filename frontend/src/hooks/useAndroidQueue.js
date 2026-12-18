import { useEffect } from 'react';
import { api } from '../api.js';
import { trackById, bestCoverFor } from '../catalog.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import { bumpAudioEpoch } from '../audio/runAudioEffects.js';
import { isManualOffline } from '../store/connectionStore.js';
import { installedVersion } from '../androidUpdates.js';
import { androidCode } from '../../../shared/androidUpdates.js';
import { loadAndroidArtwork, nativeCoverSource } from '../androidArtwork.js';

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

export function useAndroidQueue({audioRef, trackId, queue, playing, autoplay, repeat, shuffle,
  quality, downloaded, backendDown, account, selectNext, streamParamsFor, dispatchAudio, getMachine, effectCtxRef}) {
  useEffect(() => {
    if (androidCode(installedVersion()) < androidCode('3.46.1')) return;
    const audio = audioRef.current;
    if (!audio?.planQueue || !trackId || !playing || !account || backendDown || isManualOffline() ||
        (!autoplay && !repeat) || !canStartPlayback(getMachine())) return;
    const selected = repeat ? trackId : selectNext(queue,trackId,null).id;
    const tracks = nativeOrder(queue,trackId,selected,repeat,shuffle,downloaded);
    if (!tracks.length) return;
    const abort = new AbortController();
    const valid = () => !abort.signal.aborted && audio === audioRef.current &&
      getMachine().trackId === trackId && canStartPlayback(getMachine()) && !isManualOffline();
    const covers = [];
    // A single signature request. Audio is requested only as the service
    // reaches each entry. Keep credentials and local blobs inside WebView.
    api.signQueue(tracks.map(t => streamParamsFor(t,quality)),abort.signal).then(urls => {
      if (!valid()) return;
      const entries = queueEntries(tracks,urls);
      audio.planQueue(entries,repeat, (event, apply) => {
        if (!valid()) return;
        const index = entries.findIndex(t => t.id === event.id && t.url === event.url);
        if (index < 0) return;
        bumpAudioEpoch(effectCtxRef.current);
        effectCtxRef.current._pendingSeek = null;
        apply();
        dispatchAudio({type:'NATIVE_ADOPT',from:trackId,track:{...tracks[index],url:event.url},
          paused:audio.paused,buffering:audio.readyState < 3,position:audio.currentTime,duration:audio.duration});
      }, !repeat && tracks.length === queue.length && tracks.at(-1)?.id === trackId);
      // Use the same square thumbnail as the visible player. Send each in a
      // separate bounded packet, never as a single multi-megabyte message.
      for (const t of tracks.slice(0,4)) {
        const cover = bestCoverFor(t.id,t.cover);
        if (!cover) continue;
        covers.push(loadAndroidArtwork(cover,false,art => {
          if (valid()) audio.planCover(t.id,art);
        }));
      }
    }).catch(() => { /* Keep the normal foreground transition available. */ });
    return () => {
      abort.abort();
      covers.forEach(cancel => cancel());
      audio.planQueue(null);
    };
  }, [audioRef, trackId, queue, playing, autoplay, repeat, shuffle, quality, downloaded,
    backendDown, account, selectNext, streamParamsFor, dispatchAudio, getMachine, effectCtxRef]);
}
