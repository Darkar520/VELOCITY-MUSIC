import { forPlayback } from '../../../shared/playbackBudget.js';
import { isManualOffline, isEffectivelyOffline, useConnectionStore } from '../store/connectionStore.js';
import { planContinuation, queueStep } from '../audio/queueStep.js';
import { buildSmartShuffleOrder, buildNextShuffleCycle, orderSmartShuffleTail } from '../audio/smartShuffle.js';
import { persistAudioEvent } from '../playerSnapshot.js';
import { queueListening } from '../libraryOutbox.js';
/**
 * usePlaybackController — orquestación de play / toggle / next / prev / seek.
 *
 * Política de audio: playerStore.dispatchPolicy (única machine en runtime).
 * App solo provee refs DOM, quality, toasts y callbacks de UI (playingFrom).
 */
import { useCallback, useEffect, useRef } from 'react';
import { api } from '../api.js';
import * as offline from '../offline.js';
import { requestRepair, needsRepair } from '../downloadRepair.js';
import { slimTrack } from '../helpers.js';
import { mergeRadioTail, withinStation } from '../radioNext.js';
import { cacheTrack, trackById, saveMeta, bestCoverFor, normalizeTrack } from '../catalog.js';
import { isDocumentVisible, shouldFadeIn, isStreamUrlFresh } from '../audioContinuity.js';
import { bumpAudioEpoch } from '../audio/runAudioEffects.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import { useAndroidQueue, useMedia3Queue } from './useAndroidQueue.js';
import { useStation, newStation, editStation, localStep } from './useStation.js';
import { isLocalSource } from '../audio/Media3Audio.js';

import { canUseOfflineAudio } from '../audio/playbackFormat.js';
import { usePlayerStore } from '../store/playerStore.js';
import { useLibraryStore } from '../store/libraryStore.js';
import { enrichCoverIfNeeded } from '../coverEnrich.js';
import { beginPlaybackStartMeasurement, cancelPlaybackStartMeasurement, finishPlaybackStartMeasurement } from '../audio/playbackStartMetrics.js';

const QUALITY_MAP = { high: 'high', medium: 'medium', low: 'low', HQ: 'high', Standard: 'medium', FLAC: 'low' };
const LOCAL_ADVANCE_GRACE_MS = 2000;

// Only a failure of the selected source can advance an automatic queue.
// A user action, lost audio focus, cancellation or an expired login must win.
const skippableSourceErrors = new Set([
  'YT_PREMIUM_REQUIRED', 'YT_VIDEO_UNAVAILABLE', 'YT_GEO_RESTRICTED',
  'YT_EXTRACTOR_TIMEOUT', 'NO_PLAYABLE_SOURCE', 'YT_NO_PLAYABLE_SOURCE',
  'YT_AUTH_REQUIRED', 'YT_FORMAT_UNAVAILABLE', 'YT_UPSTREAM_FORBIDDEN', 'YT_EXTRACTOR_UNKNOWN',
]);

// getAllKeys is fast but cannot prove the audio itself is readable. Check
// only the selected/next record, retrying a missing value in a fresh transaction.
function readPlaybackBlob(id) {
  const expected = usePlayerStore.getState().downloaded.has(id);
  const request = offline.getBlob(id).catch(() => null);
  // Preserve the existing microtask order against remote preparation when
  // IndexedDB has a fresh download that React hasn't observed yet.
  return expected ? request.then(first => confirmPlaybackBlob(id, first)) : request;
}

async function confirmPlaybackBlob(id, first) {
  if (first || !usePlayerStore.getState().downloaded.has(id)) return first;
  const retry = await offline.getBlob(id).catch(() => null);
  const current = usePlayerStore.getState();
  if (!retry && current.downloaded.has(id) && !current.downloading.has(id)) {
    current.setDownloaded(previous => {
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
    requestRepair(id);
  }
  return retry;
}

/**
 * Ejecuta trabajo NO crítico (persistencia en localStorage, telemetría) fuera
 * del camino crítico de arranque de audio. Sin esto, serializar el catálogo y
 * el estado del player de forma síncrona al pulsar play bloquea el hilo
 * principal justo cuando aparece el spinner y retrasa el play() real.
 */
function runWhenIdle(fn) {
  try {
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(() => { try { fn(); } catch { /* ignore */ } }, { timeout: 800 });
    } else {
      setTimeout(() => { try { fn(); } catch { /* ignore */ } }, 0);
    }
  } catch {
    try { fn(); } catch { /* ignore */ }
  }
}

/**
 * @param {object} deps
 */
export function usePlaybackController(deps) {
  const {
    account, audioRef,
    selfPauseRef,
    playingRef,
    fadeRafRef,
    fadeSafetyRef,
    pendingFadeRef,
    objUrlRef,
    queueRef,
    trackRef,
    radioRef,
    radioSeedRef,
    mixSessionRef,
    nextTrackActionRef,
    prevTrackActionRef,
    sessionResumeRef,
    systemPausedRef,
    interruptPositionRef,
    interruptTrackIdRef,
    quality,
    backendDown,
    downloaded,
    track,
    playing,
    vol,
    queue,
    shuffle,
    setTrack,
    setPlaying,
    setTime,
    setPlaySrc,
    setLoadingAudio,
    setMediaInterrupted,
    setQueue,
    setRecent,
    setPlayingFrom,
    showToast,
    recordPlayStat,
    setMediaSessionState,
    // Refs de error que deben resetearse en cada play() explícito:
    // sin esto, fallos consecutivos de pistas distintas de la misma lista
    // llegan al límite anti-cascada y detienen la reproducción (bug stuck-0:00).
    playErrorRef: playErrorRefDep,
    consecutiveFailsRef: consecutiveFailsRefDep,
    playbackMode = 'auto', prebufferMode = 'current', autoplay = true, repeat = false,
  } = deps;

  const effectCtxRef = useRef({});
  const mountedRef = useRef(true);
  const ensureStreamFnRef = useRef(async () => {});
  const automaticTrackRef = useRef(null);
  const automaticTrailRef = useRef([]);
  const resetAutomatic = useCallback(() => {
    automaticTrackRef.current = null;
    automaticTrailRef.current = [];
  }, []);
  const resolveAbortRef = useRef(null);
  const playGenRef = useRef(0);
  const prefetchedRef = useRef(new Set());
  const prefetchRequestRef = useRef(null);
  const prefetchedOfflineRef = useRef(new Map());
  const shuffledNextRef = useRef(null);
  const temporaryDownloadRef = useRef(null);
  /** Fallos de firma por trackId — evita bucle PLAY_FAILED↔ensureStream y toasts falsos. */
  const signFailRef = useRef({ id: null, n: 0 });
  /** Snapshot de la pista pedida en play() (por si trackById aún no la tiene). */
  const playSnapRef = useRef(null);
  /** Evita fan-out duplicado al iniciar/reponer una misma radio. */
  const radioRequestRef = useRef(null);
  const radioModeRef = useRef('all');
  const radioOpeningsRef = useRef(new Map());
  useEffect(() => {
    const openings = radioOpeningsRef.current;
    return () => {
      radioRequestRef.current?.controller.abort();
      radioRequestRef.current = null;
      openings.clear();
      radioModeRef.current = 'all';
    };
  }, [account]);

  const getMachine = useCallback(() => usePlayerStore.getState().getMachineState(), []);
  const patchMachine = useCallback((p) => usePlayerStore.getState().patchMachine(p), []);

  const syncMirrorsFromMachine = useCallback((s) => {
    playingRef.current = s.intent === 'play';
    systemPausedRef.current = s.focus === 'yielded';
    interruptPositionRef.current = s.yieldPosition;
    interruptTrackIdRef.current = s.yieldTrackId;
    sessionResumeRef.current =
      s.sessionPosition != null && s.trackId
        ? { trackId: s.trackId, position: s.sessionPosition }
        : null;
  }, [playingRef, systemPausedRef, interruptPositionRef, interruptTrackIdRef, sessionResumeRef]);

  // A cached URL can fail at the element instead of during preparation.
  // Both entry points must share the same automatic trail and stop conditions.
  const advanceUnavailable = useCallback((trackId, err) => {
    const trail = automaticTrailRef.current;
    const machine = getMachine();
    return automaticTrackRef.current === trackId && machine.trackId === trackId &&
      err?.status !== 0 && err?.status !== 401 && err?.name !== 'AbortError' && skippableSourceErrors.has(err?.code) &&
      canStartPlayback(machine) && !isEffectivelyOffline() && navigator.onLine !== false &&
      trail.length < 4 && !trail.includes(trackId) &&
      nextTrackActionRef?.current?.({automatic:true, skip:[...trail, trackId]});
  }, [getMachine, nextTrackActionRef]);

  const gestureRef = useRef(null);
  const dispatchAudio = useCallback((event) => {
    const store = usePlayerStore.getState();
    const machine = getMachine();
    if (event.type === 'DOC_VISIBLE' && (!isDocumentVisible() || machine.pendingGestureResume)) return machine;
    if (['TRACK_SET','USER_PAUSE','USER_PLAY','ENDED'].includes(event.type)) gestureRef.current?.abort();
    // Media3 renews signatures itself; an open native item never goes stale.
    const nativeOpen = audioRef.current?.native && audioRef.current.opened;
    if ((event.type === 'DOC_VISIBLE' || event.type === 'USER_PLAY') && machine.srcStatus === 'ready' && !nativeOpen) {
      const src = audioRef.current?.getAttribute?.('src');
      if (src && /[?&](?:expire|exp)=/.test(src) && !isStreamUrlFresh(src)) {
        store.dispatchPolicy({type:'STREAM_STALE', position:event.currentTime ?? store.time});
      }
    }
    if (isManualOffline() && event.type === 'STREAM_READY' && !isLocalSource(event.url)) return getMachine();
    const { state } = usePlayerStore.getState().dispatchPolicy(event);
    syncMirrorsFromMachine(state);
    persistAudioEvent(usePlayerStore, audioRef.current, event);
    return state;
  }, [syncMirrorsFromMachine]);

  // Registrar effect ctx en el store cada render (refs mutables).
  // Keep epoch, pending seek and play cancellation on ONE context across renders.
  Object.assign(effectCtxRef.current, {
    resetAutomatic,
    audioRef,
    selfPauseRef,
    playingRef,
    setPlaySrc,
    setPlaying,
    setTime,
    setLoadingAudio,
    setMediaInterrupted,
    setMediaSessionState,
    vol,
    showToast,
    getIntent: () => getMachine().intent,
    canPlay: () => mountedRef.current && canStartPlayback(getMachine()),
    ensureStream: (trackId) => { ensureStreamFnRef.current(trackId); },
    recoverSource: (trackId) => {
      if (mountedRef.current && getMachine().trackId === trackId && canStartPlayback(getMachine())) {
        deps.audioRecoveryRef?.current?.({kind:'play-rejected'});
      }
    },
    onPlayOk: (a) => {
      resetAutomatic();
      const machine = getMachine();
      const tid = machine.trackId;
      if (machine.intent === 'play' && machine.focus !== 'yielded') {
        finishPlaybackStartMeasurement();
        const activeUrl = a?.currentSrc || a?.src;
        if (api.isDirectPlaybackUrl(activeUrl)) api.recordDirectPlaybackSuccess(activeUrl);
      }
      else cancelPlaybackStartMeasurement();
      dispatchAudio({
        type: 'PLAYING',
        position: a?.currentTime || 0,
        trackId: tid || undefined,
      });
    },
    onPlayFail: (err) => {
      if (err?.name === 'NotAllowedError') {
        const m = getMachine();
        dispatchAudio({ type:'GESTURE_REQUIRED', position:audioRef.current?.currentTime || m.livePosition });
        gestureRef.current?.abort();
        const gesture = new AbortController();
        gestureRef.current = gesture;
        window.addEventListener('keydown', e=>{
          if (e.key!=='Enter' || e.repeat || !isDocumentVisible() ||
              getMachine().trackId!==m.trackId || !getMachine().pendingGestureResume) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          dispatchAudio({type:'USER_PLAY'});
        }, {capture:true, signal:gesture.signal});
        document.addEventListener('pointerdown', () => {
          if (isDocumentVisible() && getMachine().trackId === m.trackId && getMachine().pendingGestureResume) {
            dispatchAudio({type:'USER_PLAY'});
          }
        }, {once:true, capture:true, signal:gesture.signal});
        showToast?.('Toca para continuar');
        return;
      }
      dispatchAudio({ type: 'PLAY_FAILED', reason: err?.name || 'play' });
    },
  });
  usePlayerStore.getState().setPolicyEffectCtx(effectCtxRef.current);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      gestureRef.current?.abort();
      bumpAudioEpoch(effectCtxRef.current);
      resolveAbortRef.current?.abort();
      const prefetchRequest = prefetchRequestRef.current;
      if (prefetchRequest) {
        prefetchRequest.controller.abort();
        prefetchedRef.current.delete(prefetchRequest.key);
        prefetchRequestRef.current = null;
      }
      usePlayerStore.getState().setPolicyEffectCtx(null);
    };
  }, []);

  useEffect(() => useConnectionStore.subscribe((s, prev) => {
    if (s.effectiveOffline && !prev.effectiveOffline) radioRequestRef.current?.controller.abort();
    if (!s.manualOffline || prev.manualOffline) return;
    prefetchRequestRef.current?.controller.abort();
    resolveAbortRef.current?.abort();
    const a = audioRef.current;
    if (!isLocalSource(a?.getAttribute?.('src') || '')) {
      dispatchAudio({type:'MANUAL_OFFLINE', position:a?.currentTime || usePlayerStore.getState().time});
    }
  }), [audioRef, dispatchAudio]);

  const clearYieldedFocus = useCallback(() => {
    const m = getMachine();
    if (m.focus === 'yielded') {
      const next = patchMachine({
        focus: 'own',
        yieldPosition: null,
        yieldTrackId: null,
      });
      syncMirrorsFromMachine(next);
    }
    systemPausedRef.current = false;
    setMediaInterrupted(false);
  }, [getMachine, patchMachine, syncMirrorsFromMachine, systemPausedRef, setMediaInterrupted]);

  const restoreInterruptPosition = useCallback((a) => {
    if (!a || getMachine().focus !== 'yielded') return;
    const saved = getMachine().yieldPosition;
    if (saved == null) return;
    if ((a.currentTime || 0) >= saved - 1.25) return;
    try { a.currentTime = saved; setTime(saved); } catch { /* ignore */ }
  }, [getMachine, setTime]);

  const applySessionResume = useCallback((a) => {
    if (!a || a.readyState < 1) return false;
    const s = getMachine();
    // Tras TRACK_SET no hay src: no aplicar sesión (evita clavar min X de la pista vieja).
    if (s.srcStatus === 'none' || s.sessionPosition == null || !s.trackId) return false;
    if ((a.currentTime || 0) >= 1.5 && Math.abs((a.currentTime || 0) - s.sessionPosition) < 1.25) return false;
    if ((a.currentTime || 0) > s.sessionPosition + 1.25) return false;
    try {
      a.currentTime = s.sessionPosition;
      setTime(s.sessionPosition);
      return true;
    } catch { return false; }
  }, [getMachine, setTime]);

  const streamParamsFor = useCallback((nt, qParam) => ({
    artist: nt.artist,
    title: nt.title,
    id: nt.id,
    quality: qParam,
    ...(nt.durationSeconds > 0 && {durationSeconds:Number(nt.durationSeconds)}),
    stream: (nt.source === 'soundcloud' && nt.stream) ? nt.stream : undefined,
  }), []);

  const fadeInAudio = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    cancelAnimationFrame(fadeRafRef.current);
    clearTimeout(fadeSafetyRef.current);
    const target = vol;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      a.volume = target;
      return;
    }
    a.volume = 0;
    const start = performance.now();
    const durMs = 130;
    const step = (now) => {
      const p = Math.max(0, Math.min(1, (now - start) / durMs));
      a.volume = target * (p * (2 - p));
      if (p < 1) fadeRafRef.current = requestAnimationFrame(step);
      else a.volume = target;
    };
    fadeRafRef.current = requestAnimationFrame(step);
    fadeSafetyRef.current = setTimeout(() => {
      cancelAnimationFrame(fadeRafRef.current);
      if (audioRef.current) audioRef.current.volume = target;
    }, durMs + 350);
  }, [audioRef, fadeRafRef, fadeSafetyRef, vol]);

  ensureStreamFnRef.current = async (trackId) => {
    if (getMachine().trackId !== trackId || getMachine().intent !== 'play') return;
    const t = trackById(trackId)
      || (trackRef.current?.id === trackId ? trackRef.current : null)
      || (playSnapRef.current?.id === trackId ? playSnapRef.current : null);
    resolveAbortRef.current?.abort();
    const startedAt = performance.now();
    const resolveController = new AbortController();
    resolveAbortRef.current = resolveController;
    try {
      const online = !isEffectivelyOffline() && !backendDown && navigator.onLine !== false;
      const qParam = QUALITY_MAP[quality] || 'high';
      const sp = t?.title && t?.artist ? streamParamsFor(t, qParam) : null;
      const prefetchedBlob = prefetchedOfflineRef.current.get(trackId);
      prefetchedOfflineRef.current.delete(trackId);
      const readyLocalBlob = prefetchedBlob?.ready
        && prefetchedBlob.blob
        && canUseOfflineAudio(prefetchedBlob.blob)
        ? prefetchedBlob.blob
        : null;
      // Keep prepared remote playback inside the ended/Media Session task:
      // IndexedDB callbacks can be deferred while a mobile PWA is hidden.
      // Known downloads and disconnected playback still use local bytes first.
      if (!downloaded.has(trackId) && online && sp && !readyLocalBlob) {
        const preparedUrl = api.peekPlaybackUrl(sp, 30, playbackMode);
        if (preparedUrl) {
          signFailRef.current = { id: null, n: 0 };
          dispatchAudio({ type: 'STREAM_READY', trackId, url: preparedUrl });
          return;
        }
      }
      // IndexedDB owns availability; the React badge can lag a worker write.
      const blobPromise = prefetchedBlob?.promise || readPlaybackBlob(trackId);
      // For an online, non-downloaded next track, do not serialize remote
      // preparation behind IndexedDB: mobile browsers can suspend that read
      // after the page is hidden. Queue prefetch gives local bytes a head
      // start; if it is still pending at transition, let remote preparation
      // race it so storage cannot block the queue.
      const localResultPromise = prefetchedBlob?.ready
        ? null
        : blobPromise.then((blob) => ({ blob }));
      let localReady = false;
      blobPromise.then(blob => { localReady = !!blob && canUseOfflineAudio(blob); });
      const startRemote = () => localReady ? null
        : api.ensureStreamUrl(sp, { signal: resolveController.signal, playbackMode });
      // A badge does not guarantee that a suspended IDB transaction will
      // finish. Keep the local read alive and allow the remote source to
      // compete only on an online transition after the local grace period.
      let raceRemote = !downloaded.has(trackId);
      if (!raceRemote && online && sp && localResultPromise &&
          (automaticTrackRef.current === trackId || !isDocumentVisible())) {
        let timer;
        try {
          const slow = await Promise.race([localResultPromise.then(()=>false),
            new Promise(done=>{ timer=setTimeout(()=>done(true),LOCAL_ADVANCE_GRACE_MS); })]);
          if (resolveController.signal.aborted || !mountedRef.current || getMachine().trackId !== trackId ||
              !canStartPlayback(getMachine())) return;
          raceRemote = slow && !isEffectivelyOffline() && navigator.onLine !== false;
        } finally { clearTimeout(timer); }
      }
      // A queue transition must start inside the native ended task (A36).
      // On a new choice allow an already resolved local hit to skip signing,
      // without waiting for a storage event or an event-loop turn.
      const remotePromise = raceRemote && online && sp && !readyLocalBlob && !localReady
        ? (prefetchedBlob ? startRemote() : Promise.resolve().then(() => {}).then(startRemote))
          .then((url) => ({ url }), (error) => ({ error }))
        : null;
      let b;
      if (prefetchedBlob?.ready) {
        // A completed foreground read is synchronous at the end boundary;
        // do not add another microtask before mounting its object URL.
        b = prefetchedBlob.blob;
      } else if (remotePromise) {
        const first = await Promise.race([localResultPromise, remotePromise]);
        if (first.url) {
          if (resolveController.signal.aborted || !mountedRef.current) return;
          if (getMachine().trackId !== trackId || getMachine().intent !== 'play') return;
          signFailRef.current = { id: null, n: 0 };
          dispatchAudio({ type: 'STREAM_READY', trackId, url: first.url });
          return;
        }
        if (first.error) {
          let timer;
          try {
            b = await Promise.race([blobPromise, new Promise(done => {
              timer = setTimeout(() => done(null), 300);
            })]);
          } finally { clearTimeout(timer); }
          if (!b) throw first.error;
        } else b = first.blob;
      } else {
        b = await blobPromise;
      }
      if (resolveController.signal.aborted || !mountedRef.current) return;
      if (b && canUseOfflineAudio(b) && getMachine().trackId === trackId && getMachine().intent === 'play') {
        if (remotePromise) resolveController.abort();
        const previousUrl = objUrlRef.current;
        const u = URL.createObjectURL(b);
        objUrlRef.current = u;
        signFailRef.current = { id: null, n: 0 };
        dispatchAudio({ type: 'STREAM_READY', trackId, url: u });
        if (previousUrl && previousUrl !== u) { try { URL.revokeObjectURL(previousUrl); } catch {} }
        return;
      }
      if (getMachine().trackId !== trackId || getMachine().intent !== 'play') return;
      if (isEffectivelyOffline() || backendDown || navigator.onLine === false) {
        // A failed prefetch can race ended. Let TRACK_SET finish before
        // dispatching another transition or pausing the empty queue.
        await Promise.resolve();
        const m = getMachine();
        if (resolveController.signal.aborted || !mountedRef.current ||
            m.trackId !== trackId || !canStartPlayback(m)) return;
        if (automaticTrackRef.current === trackId && needsRepair(trackId) &&
            nextTrackActionRef?.current?.({ automatic:true, offlineOnly:true })) return;
        dispatchAudio({ type: 'USER_PAUSE' });
        showToast?.('Sin conexión: no hay una copia local reproducible. La descarga pendiente se conserva para repararla al volver.');
        return;
      }
      if (!t || !t.title) {
        // Reintento corto: a veces el catálogo aún no tiene la meta.
        const n = signFailRef.current.id === trackId ? signFailRef.current.n + 1 : 1;
        signFailRef.current = { id: trackId, n };
        if (n <= 2) {
          await new Promise((r) => setTimeout(r, 120));
          if (getMachine().trackId === trackId) return ensureStreamFnRef.current(trackId);
        }
        dispatchAudio({ type: 'USER_PAUSE' });
        showToast?.('Faltan los datos de esta pista y no se encontró una copia local reproducible.');
        return;
      }
      if (!t.artist) {
        dispatchAudio({ type: 'USER_PAUSE' });
        showToast?.('Falta el artista de esta pista. Prueba buscarla de nuevo.');
        return;
      }
      // Usar solo la firma de la pista actual. Si una precarga anterior ya dejó
      // la firma en caché, peek evita otra petición; si no, ensureStreamUrl es
      // la única resolución del camino crítico.
      let url = api.peekPlaybackUrl(sp, 30, playbackMode);
      if (!url) {
        if (remotePromise) {
          const result = await remotePromise;
          if (result.error) throw result.error;
          url = result.url;
        } else {
          url = await api.ensureStreamUrl(sp, { signal: resolveController.signal, playbackMode });
        }
      }
      if (resolveController.signal.aborted) return;
      if (getMachine().trackId !== trackId || getMachine().intent !== 'play') return;
      url = forPlayback(url, performance.now() - startedAt);
      setTrack((prev) => (prev && prev.id === trackId ? { ...prev, url } : { ...t, url }));
      signFailRef.current = { id: null, n: 0 };
      dispatchAudio({ type: 'STREAM_READY', trackId, url });
    } catch (err) {
      if (err?.name === 'AbortError' || resolveController.signal.aborted || !mountedRef.current) return;
      if (getMachine().trackId !== trackId || !canStartPlayback(getMachine())) return;
      signFailRef.current = { id: null, n: 0 };
      setLoadingAudio?.(false);
      if (err?.status === 401) {
        showToast?.('Sesión caducada. Vuelve a iniciar sesión.');
        dispatchAudio({ type: 'USER_PAUSE' });
      } else {
        const detail = typeof err?.message === 'string' && err.message.trim()
          ? err.message
          : 'El servidor no pudo preparar esta pista.';
        api.reportPlaybackError({
          trackId,
          errorCode: err?.code || `http_${err?.status || 'network'}`,
          errorMessage: detail,
        }).catch(() => {});
        if (advanceUnavailable(trackId, err)) {
          showToast?.(`Se omitió ${t?.title || 'una pista'}. ${detail}`);
          return;
        }
        showToast?.(err?.retryable === false
          ? detail
          : `${detail} Puedes volver a intentarlo.`);
        dispatchAudio({ type: 'USER_PAUSE' });
      }
    } finally {
      if (resolveAbortRef.current === resolveController) resolveAbortRef.current = null;
    }
  };

  const shuffleCtxFor = (state) => ({
    lookup: trackById,
    shuffleHistory: state.shuffleHistory,
    recentIds: useLibraryStore.getState().recent || [],
    stationSeeds: state.station?.seeds || [],
  });

  // Use one shuffle draw for both prefetch and playback. Revalidate after
  // edits to the queue, removing a download or losing the connection.
  const selectNext = useCallback((ids, currentId, downloads, automatic = true) => {
    const state = usePlayerStore.getState();
    const isShuffle = Boolean(state.shuffle);
    const curIdx = ids.indexOf(currentId);
    const ahead = ids.slice(curIdx + 1);
    const hasAhead = ahead.some((id) => (!downloads || downloads.has(id)) && trackById(id));
    if (hasAhead || !isShuffle) {
      const id = queueStep(ids, currentId, { downloads, shuffle: false, known: trackById });
      shuffledNextRef.current = null;
      return planContinuation(ids, currentId, id, {
        downloads, automatic, temporary: temporaryDownloadRef.current, known: trackById,
      });
    }
    if (isShuffle && ids.length > 1) {
      const planned = shuffledNextRef.current;
      if (planned?.from === currentId && Array.isArray(planned?.baseIds) && planned.baseIds.length === ids.length &&
        planned.baseIds.every((x, i) => x === ids[i]) && planned.id !== currentId &&
        (!downloads || downloads.has(planned.id)) && trackById(planned.id)) {
        return planContinuation(planned.queue || ids, currentId, planned.id, {
          downloads, automatic, temporary: temporaryDownloadRef.current, known: trackById,
        });
      }
      const nextCycle = buildNextShuffleCycle(ids, currentId, shuffleCtxFor(state));
      const id = nextCycle.find((candidate) => candidate !== currentId &&
        (!downloads || downloads.has(candidate)) && trackById(candidate));
      if (id) {
        shuffledNextRef.current = { from: currentId, baseIds: ids, id, queue: nextCycle };
        return planContinuation(nextCycle, currentId, id, {
          downloads, automatic, temporary: temporaryDownloadRef.current, known: trackById,
        });
      }
    }
    const id = queueStep(ids, currentId, { downloads, shuffle: false, known: trackById });
    shuffledNextRef.current = null;
    return planContinuation(ids, currentId, id, {
      downloads, automatic, temporary: temporaryDownloadRef.current, known: trackById,
    });
  }, [shuffle]);

  useAndroidQueue({audioRef, trackId:track?.id, queue, playing, autoplay, repeat, shuffle,
    quality:QUALITY_MAP[quality] || 'high', downloaded, backendDown, account, selectNext,
    streamParamsFor, dispatchAudio, getMachine, effectCtxRef});
  const nativeRadio = useStation({account,audioRef,trackId:track?.id,queue,playing,autoplay,repeat,
    backendDown,quality:QUALITY_MAP[quality] || 'high',radioRef,radioSeedRef});
  useMedia3Queue({audioRef, trackId:track?.id, queue, playing, autoplay, repeat, shuffle, nativeRadio,
    quality:QUALITY_MAP[quality] || 'high', downloaded, backendDown, account, streamParamsFor});

  const prefetchNext = useCallback((currentId, ids, qParam) => {
    const queueIds = Array.isArray(ids) ? ids : [];
    const local = isEffectivelyOffline() || backendDown || navigator.onLine === false;
    const { id: candidateId } = selectNext(queueIds, currentId, local ? downloaded : null);
    const nextId = candidateId && candidateId !== currentId ? candidateId : null;
    const key = nextId ? `${nextId}:${qParam}:${playbackMode}` : null;
    const pending = prefetchRequestRef.current;
    if (pending && pending.key !== key) {
      pending.controller.abort();
      prefetchedRef.current.delete(pending.key);
      prefetchRequestRef.current = null;
    }
    for (const id of prefetchedOfflineRef.current.keys()) {
      if (id !== nextId) prefetchedOfflineRef.current.delete(id);
    }
    if (!nextId) return Promise.resolve(null);
    const existing = prefetchedOfflineRef.current.get(nextId);
    if (!existing || existing.downloaded !== downloaded.has(nextId)) {
      const entry = { ready: false, blob: null, promise: null, downloaded:downloaded.has(nextId) };
      entry.promise = readPlaybackBlob(nextId).then((blob) => {
        entry.blob = blob;
        entry.ready = true;
        return blob;
      }, () => {
        entry.ready = true;
        return null;
      });
      prefetchedOfflineRef.current.set(nextId, entry);
    }
    if (local || downloaded.has(nextId)) {
      prefetchRequestRef.current?.controller.abort();
      prefetchRequestRef.current = null;
      return Promise.resolve(null);
    }
    const nt = trackById(nextId);
    if (!nt) return Promise.resolve(null);
    if (prefetchRequestRef.current?.key === key) return prefetchRequestRef.current.promise;
    if (prefetchedRef.current.has(key)) {
      const cachedUrl = api.peekPlaybackUrl(streamParamsFor(nt, qParam), 300, playbackMode);
      if (cachedUrl) return Promise.resolve(cachedUrl);
      prefetchedRef.current.delete(key);
    }
    prefetchedRef.current.add(key);
    const sp = streamParamsFor(nt, qParam);
    const request = { key, controller: new AbortController() };
    prefetchRequestRef.current = request;
    request.promise = Promise.resolve(api.warmStreamUrl(sp, {
      signal: request.controller.signal,
      purpose: prebufferMode === 'url-only' ? 'url-only' : 'prefetch',
      playbackMode,
    }))
      .then((url) => {
        if (prefetchRequestRef.current === request) prefetchRequestRef.current = null;
        if (url === null) prefetchedRef.current.delete(key);
        return url;
      })
      .catch(() => {
        if (prefetchRequestRef.current === request) prefetchRequestRef.current = null;
        prefetchedRef.current.delete(key);
        return null;
      });
    if (prefetchedRef.current.size > 40) {
      prefetchedRef.current = new Set([...prefetchedRef.current].slice(-20));
    }
    return request.promise;
  }, [downloaded, playbackMode, prebufferMode, backendDown, streamParamsFor, selectNext]);

  const ensureRadioFull = useCallback(async (seed, existingIds = [], {
    quick = false, start = false, explicit = false, replaceQueue = null, radioMode,
  } = {}) => {
    if (isEffectivelyOffline() || backendDown || navigator.onLine === false || !seed?.id) return;
    const pending = radioRequestRef.current;
    const mode = start ? radioMode || 'all' : radioModeRef.current;
    const tuner = mode === 'all' ? [] : [mode];
    if (pending?.id === seed.id && pending.mode === mode && !pending.controller.signal.aborted &&
        (!start || (replaceQueue && pending.replaceQueue === replaceQueue))) return;
    pending?.controller.abort();
    const controller = new AbortController();
    const request = { id: seed.id, controller, replaceQueue, mode };
    radioRequestRef.current = request;
    // Al pedir otra radio de la pista activa, conservar la sesión anterior
    // hasta obtener una cola válida. Cualquier edición manual tiene prioridad.
    if (!replaceQueue) radioSeedRef.current = seed.id;
    const active = () => {
      if ((!replaceQueue && audioRef.current?.stationActive) || radioRequestRef.current !== request || controller.signal.aborted ||
          !mountedRef.current || isEffectivelyOffline() || navigator.onLine === false) return false;
      const player = usePlayerStore.getState();
      return replaceQueue ? player.track?.id === seed.id && player.queue === replaceQueue
        : radioSeedRef.current === seed.id;
    };
    const existing = new Set(existingIds);
    const recentIds = start ? radioOpeningsRef.current.get(seed.id) || [] : [];
    const merge = raw => {
      const rawTracks = raw.filter(t => t?.id && !existing.has(t.id) && t.id !== seed.id).map(normalizeTrack);
      const existingTracks = [...existing].map(id => id === seed.id ? seed : trackById(id)).filter(Boolean);
      const favorites = new Set(useLibraryStore.getState().favs.map(id=>trackById(id)?.artistId).filter(Boolean));
      return mergeRadioTail(existingTracks, rawTracks, { maxPerArtist: 5, recentIds, favorites });
    };
    try {
      let more = [];
      if (quick) {
        const raw = await api.upNext(seed.id, controller.signal,...tuner).catch(() => []);
        if (!active()) return;
        more = merge(raw);
      }
      if (!more.length) {
        const raw = await api.radio(seed.id, start ? 40 : 100, controller.signal,...tuner);
        if (!active()) return;
        more = merge(raw);
        if (!start && !more.length) {
          const currentId = usePlayerStore.getState().track?.id;
          if (currentId && currentId !== seed.id) {
            const neighbors = await api.upNext(currentId, controller.signal,...tuner);
            if (!active()) return;
            more = merge(withinStation(neighbors,[seed,...raw.slice(0,40)]));
          }
        }
      }
      if (!more.length) {
        if (explicit) showToast?.('No se encontraron canciones para esta radio.');
        return;
      }
      // Cachear las pistas para que trackById las resuelva al reproducirlas.
      more.forEach(cacheTrack);
      // Objetivo de cola coherente (TARGET_QUEUE_LENGTH). Req 6.1, 6.5.
      const addIds = more.slice(0, 40).map((t) => t.id);
      if (start) {
        radioModeRef.current = mode;
        // Recordar solo los tres primeros puestos de las dos últimas aperturas,
        // por semilla y cuenta, sin persistir historial ni modificar la API.
        const openings = radioOpeningsRef.current;
        openings.delete(seed.id);
        openings.set(seed.id, [...new Set([...addIds.slice(0, 3), ...recentIds])].slice(0, 6));
        if (openings.size > 32) openings.delete(openings.keys().next().value);
      }
      if (replaceQueue) {
        const state = usePlayerStore.getState();
        const orderedAddIds = state.shuffle === true
          ? orderSmartShuffleTail([seed.id], addIds, shuffleCtxFor(state))
          : addIds;
        usePlayerStore.setState({station:newStation(account,seed.id,[seed.id],{radio:true,radioMode:mode}), manualQueue: [], linearQueue: null});
        radioRef.current = true;
        radioSeedRef.current = seed.id;
        temporaryDownloadRef.current = null;
        mixSessionRef.current = { label: null, used: new Set() };
        setPlayingFrom?.(null);
        setQueue([seed.id, ...orderedAddIds]);
        return;
      }
      setQueue((q) => {
        const base = q && q.length ? q : [seed.id];
        const state = usePlayerStore.getState();
        const removed = state.station?.removed || [];
        const seen = new Set(base);
        const candidates = [];
        for (const id of addIds) {
          if (!seen.has(id) && !removed.includes(id)) { seen.add(id); candidates.push(id); }
        }
        const ordered = state.shuffle === true
          ? orderSmartShuffleTail(base, candidates, shuffleCtxFor(state))
          : candidates;
        return [...base, ...ordered];
      });
    } catch {
      if (explicit && active()) showToast?.('No se pudo iniciar la radio. Inténtalo de nuevo.');
    }
    finally {
      if (radioRequestRef.current === request) radioRequestRef.current = null;
    }
  }, [account, audioRef, backendDown, radioSeedRef, radioRef, mixSessionRef, setPlayingFrom, setQueue, showToast]);

  const afterPlaySideEffects = useCallback((t, initialQueue, qParam, opts) => {
    setRecent((r) => [t.id, ...r.filter((x) => x !== t.id)].slice(0, 30));
    recordPlayStat?.(t);
    queueListening(account, t, slimTrack(t), {
      trackId: t.id, title: t.title, artist: t.artist, cover: t.cover, position: 0,
      duration: t.durationSeconds || 0, playing: true,
      deviceName: navigator.userAgent.includes('Mobile') ? 'Móvil' : 'Web', quality: qParam,
    });
    prefetchNext(t.id, initialQueue, qParam);
    // A temporary track is never the seed for extending the user's radio.
    if (opts.temporaryDownload) return;
    if (opts.radioSeed && initialQueue.length>1) {
      // A transfer already carries its queue. Extending it here can reorder the next song.
      radioRequestRef.current?.controller.abort();
      radioRef.current=!!opts.radio;
      radioSeedRef.current=opts.radio?opts.radioSeed:null;
    } else if (opts.radio && (opts.newRadio || (autoplay && !repeat))) {
      radioRef.current = true;
      ensureRadioFull(t, initialQueue, { quick: opts.lightRadio, start: true, explicit: opts.newRadio, radioMode:opts.radioMode });
    } else if (!opts.keepMix) {
      radioRequestRef.current?.controller.abort();
      radioRef.current = false;
      radioSeedRef.current = null;
    } else if (autoplay && !repeat && radioRef.current && radioSeedRef.current && !audioRef.current?.stationActive) {
      // Sesión de radio en curso (avance por next/keepMix): reponer la cola
      // coherente cuando quedan < 5 pistas pendientes. Req 6.4, 6.5.
      const q = (queueRef.current && queueRef.current.length) ? queueRef.current : initialQueue;
      const idx = Array.isArray(q) ? q.indexOf(t.id) : -1;
      const pending = idx >= 0 ? q.length - idx - 1 : 0;
      if (pending < 5) {
        const seedTrack = trackById(radioSeedRef.current) || t;
        ensureRadioFull(seedTrack, q);
      }
    }
    if (opts.mixLabel) mixSessionRef.current = { label: opts.mixLabel, seedId: initialQueue[0] };
    else if (!opts.keepMix) mixSessionRef.current = { label: null, used: new Set() };
  }, [account, setRecent, recordPlayStat, prefetchNext, radioRef, radioSeedRef, mixSessionRef, ensureRadioFull, autoplay, repeat, audioRef]);

  const play = useCallback((t, list, opts = {}) => {
    if (!t) return;
    if (opts.newRadio && (backendDown || isEffectivelyOffline() || navigator.onLine === false)) return;
    const current = usePlayerStore.getState();
    const machine = getMachine();
    const audio = audioRef.current;
    const hasCurrentPlayback = machine.intent === 'play'
      || (audio?.readyState > 0 && !audio.error);
    // Seleccionar la pista activa abre el player; no es un replay. Conservar
    // también la resolución en curso, la cola y la posición de una pausa.
    // Los avances automáticos y los replays explícitos sí cambian la fuente.
    if (
      t.id && current.track?.id === t.id && machine.trackId === t.id
      && !opts.keepMix && !opts.restart && !audio?.ended && hasCurrentPlayback
    ) {
      current.setExpanded(true);
      if (opts.newRadio) {
        ensureRadioFull(t, [t.id], { quick: opts.lightRadio, start: true, explicit: true, replaceQueue: current.queue, radioMode:opts.radioMode });
      }
      if (machine.intent !== 'play') {
        beginPlaybackStartMeasurement();
        dispatchAudio({ type: 'USER_PLAY' });
      }
      return;
    }
    resolveAbortRef.current?.abort();
    resolveAbortRef.current = null;
    if (opts.newRadio) setPlayingFrom?.(null);
    else if (opts.from !== undefined) setPlayingFrom?.(opts.from);
    // Resolve against the incoming credits before considering any fallback.
    t = cacheTrack(t.cover || !t.artworkUrl ? t : {...t,cover:t.artworkUrl});
    const best = bestCoverFor(t.id, t.cover || '');
    if (best && best !== t.cover) t = { ...t, cover: best };
    runWhenIdle(saveMeta);
    playSnapRef.current = t;

    // Buscar también si falta la imagen, sin interrumpir el audio.
    enrichCoverIfNeeded(t, (id, coverUrl) => {
      // Actualizar catálogo preservando todos los campos existentes de la pista.
      const existing = trackById(id);
      if (existing) {
        cacheTrack({ ...existing, cover: coverUrl });
        saveMeta();
      }
      setTrack((prev) => {
        if (!prev || prev.id !== id) return prev;
        if (prev.cover === coverUrl) return prev;
        return { ...prev, cover: coverUrl };
      });
    });

    // 1) Invalidar plays/seeks de la pista anterior (timeouts schedulePlay).
    if(opts.paused)cancelPlaybackStartMeasurement();
    else beginPlaybackStartMeasurement();
    ++playGenRef.current;
    signFailRef.current = { id: null, n: 0 };
    // Resetear contadores de error: una acción explícita del usuario (nuevo track)
    // debe empezar limpia. Sin esto, fallos de pistas anteriores acumulan en
    // consecutiveFailsRef y disparan el corte anti-cascada antes de tiempo.
    if (playErrorRefDep) playErrorRefDep.current = { id: null, n: 0 };
    if (consecutiveFailsRefDep && !opts.keepMix) consecutiveFailsRefDep.current = 0;
    try {
      cancelAnimationFrame(fadeRafRef.current);
      clearTimeout(fadeSafetyRef.current);
    } catch { /* ignore */ }

    // 2) Pause suave + epoch. El clearSrc real lo hace TRACK_SET una sola vez
    //    (doble hardStop + bump extra mataba el schedulePlay de STREAM_READY).
    const a = audioRef.current;
    if (a) {
      try {
        if (selfPauseRef) selfPauseRef.current = true;
        a.pause();
        if (selfPauseRef) selfPauseRef.current = false;
      } catch { /* ignore */ }
    }
    bumpAudioEpoch(effectCtxRef.current);

    const visible = isDocumentVisible();
    if (a && !opts.paused && shouldFadeIn(visible)) { a.volume = 0; pendingFadeRef.current = true; }
    else { if (a) a.volume = vol; pendingFadeRef.current = false; }
    shuffledNextRef.current = null;
    const initialQueue = list && list.length ? list : [t.id];
    let effectiveQueue = initialQueue;
    if (!opts.keepMix && !opts.temporaryDownload) {
      if (usePlayerStore.getState().shuffle && !opts.preserveOrder && initialQueue.length > 2) {
        effectiveQueue = [t.id, ...buildSmartShuffleOrder(initialQueue, t.id, shuffleCtxFor(usePlayerStore.getState()))];
        usePlayerStore.setState({ station: newStation(account, opts.radioSeed || t.id, initialQueue, opts), manualQueue: [], linearQueue: initialQueue.slice() });
      } else {
        usePlayerStore.setState({ station: newStation(account, opts.radioSeed || t.id, initialQueue, opts), manualQueue: [], linearQueue: null });
      }
    }
    temporaryDownloadRef.current = opts.temporaryDownload ? { id: t.id, queue: initialQueue } : null;
    setQueue(effectiveQueue);
    const qParam = QUALITY_MAP[quality] || 'high';
    const sp = streamParamsFor(t, qParam);

    const previousUrl = objUrlRef.current;
    objUrlRef.current = null;

    // TRACK_SET: live/session=0, clearSrc (hardStop), ensureStream. Seek 0.
    // No volver a bumpAudioEpoch aquí: STREAM_READY del peek/sign debe
    // schedulePlay con el epoch del clearSrc.
    const metadataDuration = trackById(t.id)?.durationSeconds;
    usePlayerStore.getState().setDuration(Number.isFinite(metadataDuration) && metadataDuration > 0 ? metadataDuration : 0);
    setTrack({ ...t, url: api.streamUrl(sp) });
    automaticTrackRef.current = opts.automatic ? t.id : null;
    automaticTrailRef.current = opts.automatic ? opts.trail || [] : [];
    const resumeAt=Number.isFinite(opts.resumeAt) && opts.resumeAt>0 ? opts.resumeAt : 0;
    // Taking a paused session must not start a stream or register a play.
    if(opts.paused){
      radioRequestRef.current?.controller.abort();
      radioRef.current=!!opts.radio;
      radioSeedRef.current=opts.radio?opts.radioSeed||t.id:null;
      dispatchAudio({type:'HYDRATE',trackId:t.id,position:resumeAt,urlFresh:false});
    }
    else dispatchAudio({ type: 'TRACK_SET', trackId: t.id, intent: 'play', ...(resumeAt ? {resumeAt} : {}) });
    if (previousUrl) { try { URL.revokeObjectURL(previousUrl); } catch {} }
    setTime(resumeAt);

    if(!opts.paused){
      usePlayerStore.getState().consumeManualTrack(t.id);
      afterPlaySideEffects(t, effectiveQueue, qParam, opts);
    }

    // A single path owns peek/sign/blob and STREAM_READY: TRACK_SET -> ensureStream.
  }, [
    setPlayingFrom, audioRef, fadeRafRef, fadeSafetyRef, selfPauseRef, pendingFadeRef,
    vol, setQueue, quality, streamParamsFor, objUrlRef, dispatchAudio, setTime,
    setTrack, getMachine, afterPlaySideEffects, ensureRadioFull, backendDown, account,
    playErrorRefDep, consecutiveFailsRefDep,
  ]);

  // Media3 changes item or play state while this document is hidden, frozen
  // or busy. Mirror it idempotently; never reopen, pause or re-sign its audio.
  const reconcileNative = useCallback(({ change, packet, device }) => {
    if (!mountedRef.current || !device || device !== audioRef.current) return;
    const machine = getMachine();
    const id = String(packet.trackId);
    if (change === 'track') {
      // A new user selection is resolving or about to open: it wins.
      // A paused hydration (intent === 'pause') must never block adopting live native playback.
      if (machine.intent === 'play' && device.source && !device.opened) return;
      if (!device.source && machine.intent === 'play' && machine.srcStatus !== 'ready') return;
      device.adopt(packet);
    } else if (machine.trackId !== device.id) return;
    const store = usePlayerStore.getState();
    let t = trackById(id) || (store.track?.id === id ? store.track : null);
    if (!t && (packet.title || packet.artist)) {
      t = cacheTrack({
        id,
        title: packet.title || '',
        artist: packet.artist || '',
        album: packet.album || '',
        cover: packet.artwork || '',
        durationSeconds: packet.durationMs > 0 ? packet.durationMs / 1000 : 0,
      });
    }
    t = t || { id, title: '', artist: '' };
    const changed = machine.trackId !== id;
    if (changed) {
      bumpAudioEpoch(effectCtxRef.current);
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
      resetAutomatic();
      playSnapRef.current = t;
      const previousUrl = objUrlRef.current;
      objUrlRef.current = null;
      if (previousUrl) { try { URL.revokeObjectURL(previousUrl); } catch { /* ignore */ } }
    }
    dispatchAudio({
      type: 'NATIVE_ADOPT', track: { ...t, url: device.source },
      position: device.currentTime, duration: packet.durationMs > 0 ? packet.durationMs / 1000 : undefined,
      paused: !packet.playWhenReady, pauseReason: packet.pauseReason,
      buffering: !!packet.buffering, interrupted: !!packet.suppressed && !!packet.playWhenReady,
    });
    if (!changed) return;
    usePlayerStore.getState().consumeManualTrack(id);
    const queueIds = store.queue.length ? store.queue : [t.id];
    afterPlaySideEffects(t, queueIds, QUALITY_MAP[quality] || 'high', { keepMix: true });
  }, [audioRef, getMachine, dispatchAudio, resetAutomatic, objUrlRef, afterPlaySideEffects, quality]);
  const togglePlay = useCallback(() => {
    resetAutomatic();
    if (!track) return;
    if (getMachine().intent === 'play' || playingRef.current || playing) {
      cancelPlaybackStartMeasurement();
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
      dispatchAudio({ type: 'USER_PAUSE' });
      queueListening(account, track, null, {
        trackId: track.id, title: track.title, artist: track.artist, cover: track.cover,
        // Posición leída del store en el momento (no por prop reactiva: el
        // reloj a 4 Hz re-renderizaba App y re-creaba este callback 4 veces/seg).
        position: audioRef.current?.currentTime || usePlayerStore.getState().time || 0, duration: track.durationSeconds || 0,
        playing: false, deviceName: navigator.userAgent.includes('Mobile') ? 'Móvil' : 'Web', quality: '',
      });
      return;
    }
    beginPlaybackStartMeasurement();
    if (getMachine().trackId !== track.id) {
      dispatchAudio({ type: 'TRACK_SET', trackId: track.id, intent: 'play' });
    } else {
      dispatchAudio({ type: 'USER_PLAY' });
    }
    const pos = getMachine().sessionPosition ?? getMachine().livePosition ?? usePlayerStore.getState().time ?? 0;
    api.updateNowPlaying({
      trackId: track.id, title: track.title, artist: track.artist, cover: track.cover,
      position: pos, duration: track.durationSeconds || 0,
      playing: true, deviceName: navigator.userAgent.includes('Mobile') ? 'Móvil' : 'Web', quality: '',
    });
  }, [account, track, getMachine, playingRef, playing, dispatchAudio, audioRef, resetAutomatic]);

  const orderIds = queue.length ? queue : (track ? [track.id] : []);

  const next = useCallback((options) => {
    // Media Session actions can precede React's passive ref mirrors in background.
    const current = usePlayerStore.getState();
    const cur = current.track || trackRef.current || track;
    if (cur && !options?.automatic && !options?.skip && !options?.offlineOnly) editStation(cur.id,'skip');
    const ids = current.queue.length ? current.queue : (queueRef.current && queueRef.current.length)
      ? queueRef.current
      : (orderIds.length ? orderIds : (cur ? [cur.id] : []));
    const local = isEffectivelyOffline() || backendDown || navigator.onLine === false;
    const hasOnlineItems = local && ids.some(id => !current.downloaded?.has(id));
    // A user skip moves Media3's own timeline; automatic and filtered
    // selections keep the app's queue policy.
    if (!options?.automatic && !options?.skip && !options?.offlineOnly && !hasOnlineItems && audioRef.current?.skip?.(1)) {
      resetAutomatic();
      return true;
    }
    if (!cur || !ids.length) return;
    if (options?.offlineOnly && !local) return false;
    // Filter only the selection. Never delete a failed song from the queue,
    // loop back to the song that just ended, or retry a whole unavailable list.
    const skip = options?.skip;
    if (skip && local) return false;
    const candidates = skip ? ids.filter(id => id === cur.id || !skip.includes(id)) : ids;
    const step = local && current.station && options?.automatic && !skip
      ? localStep(current.station,candidates,cur.id,current.downloaded)
      : selectNext(candidates, cur.id, local ? current.downloaded : null, options?.automatic === true);
    if (!step) return false;
    const { id } = step;
    if (skip && (!id || skip.includes(id))) return false;
    if (!id) return;
    if (id === cur.id && audioRef.current?.ended && !audioRef.current.error) {
      dispatchAudio({type:'USER_SEEK',position:0});
      dispatchAudio({type:'USER_PLAY'});
      return;
    }
    const t = trackById(id) || (id === cur.id && cur);
    if (!t) return false;
    play(t, skip ? ids : step.queue, { keepMix: true, temporaryDownload: step.temporary,
      automatic: options?.automatic === true, trail:skip || [cur.id] });
    return true;
  }, [track, orderIds, selectNext, trackRef, queueRef, play, backendDown, audioRef, dispatchAudio, resetAutomatic]);

  const prev = useCallback(() => {
    const current = usePlayerStore.getState();
    const cur = current.track || trackRef.current || track;
    const ids = current.queue.length ? current.queue : (queueRef.current && queueRef.current.length)
      ? queueRef.current
      : (orderIds.length ? orderIds : (cur ? [cur.id] : []));
    if (!cur || !ids.length) return;
    const local = isEffectivelyOffline() || backendDown || navigator.onLine === false;
    const hasOnlineItems = local && ids.some(id => !current.downloaded?.has(id));
    const a = audioRef.current;
    if (!hasOnlineItems && a?.skip?.(-1)) return;
    if (a && (a.currentTime || 0) > 3) {
      dispatchAudio({ type: 'USER_SEEK', position: 0 });
      // A user restart reclaims focus through the machine; a bare play effect
      // was rejected while yielded and left the track stopped at 0:00.
      if (getMachine().intent === 'play') dispatchAudio({ type: 'USER_PLAY' });
      return;
    }
    const id = queueStep(ids, cur.id, {downloads:local ? current.downloaded : null, direction:-1, known:trackById});
    if (!id) return;
    const t = trackById(id);
    if (t) play(t, ids, { keepMix: true });
  }, [track, orderIds, trackRef, queueRef, audioRef, dispatchAudio, getMachine, play, backendDown]);

  const seek = useCallback((v) => {
    const pos = Math.max(0, Number(v) || 0);
    dispatchAudio({ type: 'USER_SEEK', position: pos });
    if (audioRef.current && audioRef.current.volume < vol && !pendingFadeRef.current) {
      audioRef.current.volume = vol;
    }
  }, [dispatchAudio, audioRef, vol, pendingFadeRef]);

  if (nextTrackActionRef) nextTrackActionRef.current = next;
  if (prevTrackActionRef) prevTrackActionRef.current = prev;

  const _curIdx = orderIds.indexOf(track?.id);
  const nextCover = orderIds.length > 1 ? (trackById(orderIds[(_curIdx + 1) % orderIds.length]) || {}).cover : null;
  const prevCover = orderIds.length > 1 ? (trackById(orderIds[(_curIdx - 1 + orderIds.length) % orderIds.length]) || {}).cover : null;

  const addToQueue = useCallback((id) => {
    const curTrack = usePlayerStore.getState().track;
    const t = trackById(id); if (!t) return;
    if (!curTrack) {
      play(t);
      showToast?.('Se reproducirá a continuación');
      return;
    }
    const res = usePlayerStore.getState().enqueueManualNext(id);
    shuffledNextRef.current = null;
    if (res.status === 'playing') showToast?.('Ya se está reproduciendo');
    else if (res.status === 'exists') showToast?.('Ya está a continuación');
    else showToast?.('Se reproducirá a continuación');
  }, [play, showToast]);

  const reorderQueue = useCallback((from, to) => {
    editStation(null, 'move');
    usePlayerStore.getState().reorderQueue(from, to);
    shuffledNextRef.current = null;
  }, []);

  const removeFromQueue = useCallback((id) => {
    const curId = usePlayerStore.getState().track?.id;
    if (curId !== id) {
      editStation(id, 'remove');
      const idx = usePlayerStore.getState().queue.indexOf(id);
      if (idx >= 0) {
        usePlayerStore.getState().removeFromQueue(idx);
        shuffledNextRef.current = null;
      }
    }
  }, []);

  const removeFromQueueToast = useCallback((id) => {
    const inQueue = queue.includes(id) && id !== track?.id;
    removeFromQueue(id);
    showToast?.(inQueue ? 'Eliminada de la cola' : 'No estaba en la cola');
  }, [queue, track?.id, removeFromQueue, showToast]);

  return {
    play,
    togglePlay,
    next,
    prev,
    seek,
    dispatchAudio,
    getMachine,
    patchMachine,
    syncMirrorsFromMachine,
    clearYieldedFocus,
    restoreInterruptPosition,
    applySessionResume,
    fadeInAudio,
    effectCtxRef,
    ensureStreamFnRef,
    retrySource: (trackId) => ensureStreamFnRef.current(trackId),
    advanceUnavailable,
    playGenRef,
    orderIds,
    nextCover,
    prevCover,
    addToQueue,
    reorderQueue,
    removeFromQueue,
    removeFromQueueToast,
    prefetchNext,
    temporaryDownloadRef,
    reconcileNative,
  };
}

export default usePlaybackController;
