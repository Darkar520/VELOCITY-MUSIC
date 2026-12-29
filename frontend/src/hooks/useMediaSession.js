import { request as networkRequest, useConnectionStore } from '../store/connectionStore.js';
/** OS controls and artwork have their own lifecycle, independent of audio URLs. */
import { useEffect, useRef, useState } from 'react';
import { bestCoverFor, subscribeTrack } from '../catalog.js';
import { hiResCover } from '../helpers.js';
import { mediaSessionPlaybackState } from '../audioContinuity.js';
import { usePlayerStore } from '../store/playerStore.js';
import { bindAndroidArtwork, bindAndroidControls, observeAndroidPlayback } from '../androidPlayback.js';
import { usesMedia3 } from '../installPlatform.js';

export function useMediaSession({
  track, playing, dur, vol, mediaInterrupted, interruptPositionRef,
  audioRef, ctlRef, nextTrackActionRef, prevTrackActionRef,
}) {
  const manual = useConnectionStore(s => s.manualOffline);
  const latest = useRef(null);
  latest.current = { track, vol, audioRef, ctlRef, nextTrackActionRef, prevTrackActionRef };
  const [coverTick, setCoverTick] = useState(0);
  // Catalog may learn/correct a cover after playback started, without changing
  // track.cover (e.g. a derived hqdefault). Recompute and re-emit instead of
  // keeping the first attempt. Audio state is untouched.
  useEffect(() => {
    if (!track?.id) return;
    return subscribeTrack(track.id, () => setCoverTick(t => t + 1));
  }, [track?.id]);
  const cover = bestCoverFor(track?.id, track?.cover);

  const setMediaSessionState = (state, positionHint) => {
    if (usesMedia3()) return;
    const session = navigator.mediaSession;
    if (!session) return;
    const player = usePlayerStore.getState();
    if (state === 'playing' && isFrozen(player, audioRef.current, player.loadingAudio)) state = 'paused';
    try { session.playbackState = state; } catch {}
    const duration = audioRef.current?.duration;
    if (Number.isFinite(duration) && duration > 0 && Number.isFinite(positionHint)) {
      try { session.setPositionState?.({ duration, position: Math.min(Math.max(0, positionHint), duration), playbackRate: 1 }); } catch {}
    }
  };

  useEffect(() => {
    const unbind = bindAndroidArtwork(track?.id, cover, manual);
    if (unbind) return unbind;
    const session = navigator.mediaSession;
    if (!session) return;
    if (!track) { try { session.metadata = null; } catch {} return; }
    let cancelled = false, objectUrl = null, image = null, timer = null;
    const controller = new AbortController();
    const appArt = [
      { src: new URL('/icon-512.png', location.href).href, sizes: '512x512', type: 'image/png' },
      { src: new URL('/icon-192.png', location.href).href, sizes: '192x192', type: 'image/png' },
    ];
    const apply = artwork => {
      if (cancelled) return;
      try { session.metadata = new MediaMetadata({ title: track.title || '', artist: track.artist || '', album: track.album || '', artwork }); } catch {}
    };
    if (cover?.startsWith('/offline-artwork/')) {
      if (navigator.serviceWorker?.controller) apply([{src:new URL(cover, location.href).href}]);
      else {
        apply([]);
        import('../offline.js').then(db => db.loadArtworkUrl(cover)).then(src => {
          if (src) apply([{src}]);
        }).catch(() => {});
      }
      return () => { cancelled = true; };
    }
    if (manual) {
      apply(/^(data:|blob:)/i.test(cover) ? [{src:cover}] : []);
      return;
    }
    if (cover && /^(data:|blob:)/i.test(cover)) {
      apply(appArt);
      timer = setTimeout(() => controller.abort(), 8000);
      (async () => {
        try {
          // Prefer an IDB-backed URL that the OS can request independently of
          // this document. Validate the route: old/uncontrolled workers fall
          // back to the local blob, with no dependency on the network.
          const localArt = new URL('/offline-artwork/' + encodeURIComponent(track.id), location.href).href;
          if (navigator.serviceWorker?.controller && track.id) {
            try {
              const local = await networkRequest(localArt, { signal: controller.signal, cache: 'no-store' });
              if (local.ok && /^image\//i.test(local.headers?.get('content-type') || '')) {
                apply([{ src: localArt, type: local.headers.get('content-type') }]);
                return;
              }
            } catch { /* data/blob cover remains available */ }
          }
          if (cancelled) return;
          const response = await networkRequest(cover, { signal: controller.signal.aborted ? undefined : controller.signal });
          if (!response.ok) return;
          const blob = await response.blob();
          if (cancelled || !blob.size || !blob.type.startsWith('image/')) return;
          objectUrl = URL.createObjectURL(blob);
          apply([{ src: objectUrl, type: blob.type }]);
        } catch { /* fallback remains visible */ }
        finally { clearTimeout(timer); }
      })();
    } else if (cover) {
      try {
        // Covers normalized by catalog are commonly /img?u=...&id=... .
        // Use the same resilient proxy as the app and an absolute URL for OS.
        const src = new URL(hiResCover(cover, 512), location.href);
        if (!['http:', 'https:'].includes(src.protocol)) throw new Error('invalid artwork');
        apply([{ src: src.href }]); // no invented JPEG MIME or dimensions
        image = new Image();
        image.onload = () => { clearTimeout(timer); };
        // Primary failed: try the proxy hqdefault for a real 11-char YouTube
        // id (not SoundCloud) before falling back to the app icon.
        const fallback = track?.id && /^[A-Za-z0-9_-]{11}$/.test(String(track.id)) && track.source !== 'soundcloud'
          ? new URL('/img?' + new URLSearchParams({ u: `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`, id: String(track.id) }), location.href).href
          : null;
        image.onerror = () => {
          if (fallback && fallback !== src.href) {
            image.onload = () => { clearTimeout(timer); apply([{ src: fallback }]); };
            image.onerror = () => { clearTimeout(timer); apply(appArt); };
            image.src = fallback;
          } else { clearTimeout(timer); apply(appArt); }
        };
        timer = setTimeout(() => { image.onload = null; image.onerror = null; }, 8000);
        image.src = src.href;
      } catch { apply(appArt); }
    } else apply(appArt);
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
      if (image) { image.onload = null; image.onerror = null; }
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  // coverTick only forces a re-render so `cover` is recomputed; it must not
  // re-run this effect (that would abort the in-flight image load). The
  // effect re-runs only when cover itself actually changes.
  }, [track?.id, track?.title, track?.artist, track?.album, cover, manual]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const session = navigator.mediaSession;
    const actions = {
      play: () => {
        const p = latest.current;
        const el = p.audioRef.current;
        const ctl = p.ctlRef.current;
        if (!el || !ctl?.getMachine || !ctl.dispatchAudio) return;
        if (el.volume < p.vol * 0.5) el.volume = p.vol;
        if (ctl.getMachine().trackId) ctl.dispatchAudio({ type: 'USER_PLAY' });
        else if (p.track?.id) ctl.dispatchAudio({ type: 'TRACK_SET', trackId: p.track.id, intent: 'play' });
      },
      pause: () => latest.current.ctlRef.current?.dispatchAudio?.({ type: 'USER_PAUSE' }),
      stop: () => latest.current.ctlRef.current?.dispatchAudio?.({ type: 'USER_PAUSE' }),
      previoustrack: () => latest.current.prevTrackActionRef.current?.(),
      nexttrack: () => latest.current.nextTrackActionRef.current?.(),
      seekto: event => { if (Number.isFinite(event.seekTime)) latest.current.ctlRef.current?.seek?.(event.seekTime); },
      seekforward: event => relativeSeek(1, event),
      seekbackward: event => relativeSeek(-1, event),
    };
    const relativeSeek = (direction, event) => {
      const p = latest.current, el = p.audioRef.current;
      if (!el) return;
      const offset = Number.isFinite(event?.seekOffset) && event.seekOffset > 0 ? event.seekOffset : 10;
      const duration = Number.isFinite(el.duration) ? el.duration : Infinity;
      p.ctlRef.current?.seek?.(Math.max(0, Math.min(duration, (el.currentTime || 0) + direction * offset)));
    };
    const unbind = bindAndroidControls(actions);
    if (usesMedia3() || !session?.setActionHandler) return unbind;
    for (const [action, handler] of Object.entries(actions)) {
      try { session.setActionHandler(action, handler); } catch { /* unsupported action must not crash the player */ }
    }
    return () => {
      unbind?.();
      for (const action of Object.keys(actions)) { try { session.setActionHandler(action, null); } catch {} }
    };
  }, []);

  useEffect(() => observeAndroidPlayback(usePlayerStore, audioRef.current),
    [audioRef, track?.id, playing, mediaInterrupted, dur]);

  useEffect(() => {
    if (usesMedia3()) return;
    try { if (navigator.mediaSession) navigator.mediaSession.playbackState = mediaSessionPlaybackState({ userWantsPlay: playing, yieldedFocus: mediaInterrupted }); } catch {}
  }, [playing, mediaInterrupted]);

  useEffect(() => {
    if (usesMedia3()) return;
    const session = navigator.mediaSession;
    if (!session?.setPositionState) return;
    let last = { at: -Infinity, position: 0, frozen: null };
    const apply = () => {
      const state = usePlayerStore.getState();
      const duration = state.duration;
      if (!(duration > 0 && Number.isFinite(duration))) return;
      const position = Math.min(Math.max(0, mediaInterrupted && interruptPositionRef.current != null ? interruptPositionRef.current : state.time), duration);
      const frozen = isFrozen(state, audioRef.current, state.loadingAudio);
      const now = Date.now();
      if (frozen === last.frozen && now - last.at < 1000 && Math.abs(position - last.position) < 1.5) return;
      try {
        // setPositionState rejects playbackRate 0. The specified way to stop
        // the OS clock is the paused state, whose actual playback rate is 0.
        if (frozen) session.playbackState = 'paused';
        else if (session.playbackState === 'paused' && state.playing) session.playbackState = 'playing';
        session.setPositionState({ duration, position, playbackRate: 1 });
        last = { at: now, position, frozen };
      } catch {}
    };
    apply();
    return usePlayerStore.subscribe((state, previous) => {
      if (state.time !== previous.time || state.loadingAudio !== previous.loadingAudio ||
          state.playing !== previous.playing || state.mediaInterrupted !== previous.mediaInterrupted) apply();
    });
  }, [dur, playing, mediaInterrupted, track?.id, interruptPositionRef, audioRef]);

  return { setMediaSessionState };
}

// Paused, interrupted (yielded focus) or buffering audio is not advancing.
function isFrozen(state, audio, buffering) {
  return !state.playing || state.mediaInterrupted || buffering === true || !audio || audio.paused !== false ||
    state.getMachineState().focus === 'yielded';
}

export default useMediaSession;
