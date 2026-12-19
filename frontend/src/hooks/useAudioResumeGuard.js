/**
 * useAudioResumeGuard — reanudación tras interrupción por vídeo y detección de
 * "zombie silencioso" (pipeline de audio muerto).
 *
 * Conserva las reglas de continuidad A7–A14 y vigila el avance real de una
 * pista para recuperar cortes de red sin MediaError:
 *
 *  - Foreground: reacquire suave (PIPELINE_DEAD con hidden:false) cuando el
 *    reloj se queda clavado; la máquina/runner vuelve a afirmar la
 *    reproducción — App nunca invoca audio.play() directamente.
 *  - Background: sin datos y con foco propio se permite renovar la fuente.
 *    Tras ceder el foco no se recupera hasta DOC_VISIBLE (A7). Con datos y
 *    reloj detenido se conserva PIPELINE_DEAD (A14).
 *  - forceReacquire no escribe ancla de yield (A10: no clavar posición).
 */
import { useEffect, useRef } from 'react';
import { startupBudget } from '../../../shared/playbackBudget.js';
import { ownsLoadedAudioResource } from '../audio/audioResource.js';
import { usesMedia3, usesNativeAudio } from '../installPlatform.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import {
  isDocumentVisible,
  shouldResumeOnForeground,
  canForceReacquire,
  isAudioPipelineDead,
} from '../audioContinuity.js';

export function useAudioResumeGuard({
  audioRef, authed = true,
  playingRef, selfPauseRef, systemPausedRef,
  reacquireInFlight, lastTimeRef, stuckCheckRef,
  bgLastCtRef, bgLastProgressRef,
  vol, getMachine, dispatchAudio, onStallTimeout, playErrorRef,
}) {
  const stallCallbackRef = useRef(onStallTimeout);
  stallCallbackRef.current = onStallTimeout;
  // Changing volume must not discard a pending first-byte deadline.
  const volumeRef = useRef(vol);
  volumeRef.current = vol;
  const networkStallRef = useRef(null);
  const backgroundSourceRef = useRef({ trackId: null, src: '' });
  const offlineStallRef = useRef(null);
  const forceReacquire = () => {
    if (!canForceReacquire(isDocumentVisible())) return;
    if (reacquireInFlight.current) return;
    const a = audioRef.current;
    if (!a || !playingRef.current || a.ended) return;
    reacquireInFlight.current = true;
    if (a.volume < volumeRef.current * 0.5) a.volume = volumeRef.current;
    // La máquina/runner vuelve a afirmar la reproducción en foreground;
    // App no invoca directamente el elemento multimedia.
    dispatchAudio({ type: 'PIPELINE_DEAD', hidden: false, position: a.currentTime || 0 });
    reacquireInFlight.current = false;
  };

  useEffect(() => {
    if (!authed) return;
    const timers = new Set();
    const scheduleResume = (delay) => {
      const timer = setTimeout(() => { timers.delete(timer); tryResume(); }, delay);
      timers.add(timer);
    };
    const tryResume = () => {
      if (!isDocumentVisible() || getMachine().pendingGestureResume) return;
      const a = audioRef.current;
      if (!a) return;
      // The ended event of a finished track can be lost while hidden. Deliver
      // it instead of resuming: play() on an ended source restarts at 0:00.
      if (a.ended && getMachine().intent === 'play' && ownsLoadedAudioResource(a, getMachine())) {
        a.dispatchEvent(new Event('ended'));
        return;
      }
      // One nearly identical sample on focus is not evidence of a stopped
      // clock. Only use the watchdog's sustained observation of THIS source.
      const pending = playErrorRef?.current?.pending;
      if (pending && pending === a.getAttribute('src')) return;
      const stall = networkStallRef.current;
      const timeStuck = stall && stall.trackId === getMachine().trackId
        && stall.src === (a.getAttribute('src') || a.currentSrc || '')
        && Date.now() - stall.since >= 4500
        && Math.abs((a.currentTime || 0) - stall.position) < 0.05 && !a.paused;
      if (!shouldResumeOnForeground({
        userWantsPlay: getMachine().intent === 'play',
        audioEnded: a.ended,
        audioPaused: a.paused,
        volume: a.volume,
        targetVolume: volumeRef.current,
        systemPaused: getMachine().focus === 'yielded',
        timeStuck,
      })) return;

      dispatchAudio({
        type: 'DOC_VISIBLE',
        currentTime: ownsLoadedAudioResource(a, getMachine()) ? a.currentTime || 0 : undefined,
      });
    };

    let awaiting = null;
    const synced = ({ detail: packet, target }) => {
      if (target !== awaiting) return;
      awaiting = null;
      target.removeEventListener('synced', synced);
      const machine = getMachine();
      if (target === audioRef.current && isDocumentVisible() && packet.trackId === machine.trackId &&
          !packet.playWhenReady && packet.pauseReason === 'focus-loss' &&
          machine.intent === 'play' && machine.focus === 'yielded') {
        dispatchAudio({ type: 'DOC_VISIBLE', currentTime: target.currentTime });
      }
    };
    const stopSync = () => {
      awaiting?.removeEventListener('synced', synced);
      awaiting = null;
    };
    const syncForeground = () => {
      stopSync();
      const device = audioRef.current;
      if (device?.native && device.addEventListener && device.removeEventListener) {
        awaiting = device;
        device.addEventListener('synced', synced);
      }
      if (!device?.sync?.()) stopSync();
    };
    const onVis = () => {
      if (document.visibilityState === 'visible') {
        syncForeground();
        if (!audioRef.current?.native) {
          scheduleResume(40);
          scheduleResume(350);
          scheduleResume(1000);
        }
      } else {
        stopSync();
        const a = audioRef.current;
        dispatchAudio({
          type: 'DOC_HIDDEN',
          position: ownsLoadedAudioResource(a, getMachine()) && Number.isFinite(a.currentTime) ? a.currentTime : undefined,
        });
      }
    };
    const onFocus = () => {
      if (!isDocumentVisible()) return;
      syncForeground();
      if (!audioRef.current?.native) scheduleResume(60);
    };
    const onPageShow = (e) => {
      if (!e.persisted && !isDocumentVisible()) return;
      syncForeground();
      if (!audioRef.current?.native) scheduleResume(60);
    };

    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onPageShow);
    const removeListeners = () => {
      stopSync();
      timers.forEach(clearTimeout);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pageshow', onPageShow);
    };
    // Media3 owns focus, buffering, stall recovery and end of track. Legacy
    // AndroidAudio (3.47.1) still needs the waiting stall deadline, without
    // PIPELINE_DEAD which would misread a suspended WebView as a dead player.
    if (usesMedia3()) return removeListeners;
    const legacyNative = usesNativeAudio();

    // Android can suspend repeating timers before the 45 s startup budget
    // expires. Arm a single independent deadline from the native waiting
    // event. Polling and this deadline share the same observation and gate.
    const element = audioRef.current;
    let deadline;
    const clearObservation = () => {
      clearTimeout(deadline);
      networkStallRef.current = null;
    };
    const observeNetwork = (a, visible) => {
      const machine = getMachine();
      const src = a.getAttribute('src') || '';
      const trackId = machine.trackId;
      const ct = a.currentTime || 0;
      const stall = networkStallRef.current;
      const now = Date.now();
      // First-byte stalls have no metadata yet. Check the selected URL even
      // at HAVE_NOTHING, before ownsLoadedAudioResource can accept its clock.
      if (!playingRef.current || a.ended || !src || /^(blob:|data:)/.test(src) || machine.srcStatus !== 'ready' ||
          !canStartPlayback(machine) || selfPauseRef.current || systemPausedRef.current ||
          a.error || a.seeking || a.paused || navigator.onLine === false ||
          (a.currentSrc && a.currentSrc !== new URL(src, location.href).href) ||
          (!visible && a.readyState >= 3)) {
        clearObservation();
        return false;
      } else if (!stall || stall.trackId !== trackId || stall.src !== src || Math.abs(ct - stall.position) > 0.1) {
        clearObservation();
        networkStallRef.current = { trackId, src, position: ct, since: now, fired: false, reacquired: false };
      } else if (!stall.fired && now - stall.since >= stallLimit(src,ct,a.readyState)) {
        clearTimeout(deadline);
        stall.fired = true;
        stallCallbackRef.current?.({ kind: 'stall', position: ct });
        return true;
      }
      return false;
    };
    const onWaiting = () => {
      if (!element || element !== audioRef.current || element.readyState >= 3) return;
      observeNetwork(element, isDocumentVisible());
      const sample = networkStallRef.current;
      if (!sample || sample.fired) return;
      const remaining = stallLimit(sample.src, sample.position, element.readyState) - (Date.now() - sample.since);
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        if (networkStallRef.current === sample && element === audioRef.current && element.readyState < 3) {
          observeNetwork(element, isDocumentVisible());
        }
      }, Math.max(0, remaining));
    };
    const resetEvents = ['playing', 'pause', 'emptied', 'ended', 'error'];
    element?.addEventListener?.('waiting', onWaiting);
    for (const event of resetEvents) element?.addEventListener?.(event, clearObservation);

    stuckCheckRef.current = setInterval(() => {
      const a = audioRef.current;
      if (!a || !playingRef.current || a.ended) {
        offlineStallRef.current = null;
        lastTimeRef.current = 0;
        bgLastCtRef.current = 0;
        clearObservation();
        return;
      }
      const ct = a.currentTime || 0;

      // Keep playing buffered audio. A network outage alone is not a reason
      // to change songs. Require a stationary clock and exhausted native data.
      if (navigator.onLine === false && !a.paused && !a.seeking && !a.error && ct > 0 &&
          a.readyState < 3 && !systemPausedRef.current && !selfPauseRef.current &&
          canStartPlayback(getMachine()) && ownsLoadedAudioResource(a, getMachine()) &&
          !a.getAttribute('src').startsWith('blob:')) {
        const sample = offlineStallRef.current;
        const src = a.getAttribute('src');
        const trackId = getMachine().trackId;
        if (!sample || sample.src !== src || sample.trackId !== trackId || Math.abs(ct - sample.ct) > 0.05) {
          offlineStallRef.current = {src,trackId,ct,since:Date.now(),fired:false};
        } else if (!sample.fired && Date.now() - sample.since >= 4500) {
          sample.fired = true;
          stallCallbackRef.current?.({kind:'offline-stall',position:ct});
        }
        return;
      }
      offlineStallRef.current = null;

      const visible = isDocumentVisible();
      const machine = getMachine();
      const src = a.getAttribute('src') || '';
      if (observeNetwork(a, visible)) return;

      if (!visible) {
        if (legacyNative) return;
        // Si ya cedimos (yield), la recuperación es trabajo de DOC_VISIBLE.
        if (systemPausedRef.current) { bgLastCtRef.current = ct; return; }
        // TRACK_SET intentionally leaves a paused, empty element while the next
        // source resolves. That is not an external pause or a dead pipeline.
        if (a.error || playErrorRef?.current?.pending === src ||
            !canStartPlayback(machine) || !ownsLoadedAudioResource(a, machine)) {
          backgroundSourceRef.current = { trackId: null, src: '' };
          bgLastCtRef.current = ct;
          bgLastProgressRef.current = Date.now();
          return;
        }
        const previous = backgroundSourceRef.current;
        if (previous.trackId !== machine.trackId || previous.src !== src || ct < bgLastCtRef.current - 0.1) {
          backgroundSourceRef.current = { trackId: machine.trackId, src };
          bgLastCtRef.current = ct;
          bgLastProgressRef.current = Date.now();
          if (!a.paused) return;
        }
        if (ct > (bgLastCtRef.current || 0) + 0.05) {
          // Reloj avanzando: pipeline sano (Media Session sigue honesta).
          bgLastProgressRef.current = Date.now();
        } else if (isAudioPipelineDead({
          userWantsPlay: true,
          yieldedFocus: false,
          selfPause: selfPauseRef.current,
          ended: a.ended,
          paused: a.paused,
          currentTime: ct,
          readyState: a.readyState || 0,
          stallMs: Date.now() - bgLastProgressRef.current,
        })) {
          // Zombie confirmado: pausar, anclar y decir la verdad al OS.
          dispatchAudio({ type: 'PIPELINE_DEAD', hidden: true, position: ct });
        }
        bgLastCtRef.current = ct;
        lastTimeRef.current = ct;
        return;
      }

      if (a.paused || systemPausedRef.current) {
        tryResume();
      } else if (!legacyNative && lastTimeRef.current > 0 && Math.abs(ct - lastTimeRef.current) < 0.05 && ct > 0.5) {
        if (a.volume < volumeRef.current * 0.5) a.volume = volumeRef.current;
        if (networkStallRef.current && !networkStallRef.current.reacquired) {
          networkStallRef.current.reacquired = true;
          forceReacquire();
        }
      }
      lastTimeRef.current = ct;
    }, 1500);

    return () => {
      clearObservation();
      element?.removeEventListener?.('waiting', onWaiting);
      for (const event of resetEvents) element?.removeEventListener?.(event, clearObservation);
      removeListeners();
      if (stuckCheckRef.current) { clearInterval(stuckCheckRef.current); stuckCheckRef.current = null; }
    };
  }, [authed]); // eslint-disable-line react-hooks/exhaustive-deps

  return { forceReacquire };
}

export default useAudioResumeGuard;

function stallLimit(src,position,readyState) {
  // HAVE_CURRENT_DATA means that startup finished even if the media clock
  // still reads zero, for example while restoring a position after recovery.
  if (position > 0 || readyState >= 2) return 10000;
  return startupBudget(new URLSearchParams(src.split('?')[1]).get('startupMs'));
}
