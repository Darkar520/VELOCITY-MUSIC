/**
 * useAudioResumeGuard — reanudación tras interrupción por vídeo y detección de
 * "zombie silencioso" (pipeline de audio muerto).
 *
 * Conserva las reglas de continuidad A7–A14 y vigila el avance real de una
 * pista visible para recuperar cortes de red sin MediaError:
 *
 *  - Foreground: reacquire suave (PIPELINE_DEAD con hidden:false) cuando el
 *    reloj se queda clavado; la máquina/runner vuelve a afirmar la
 *    reproducción — App nunca invoca audio.play() directamente.
 *  - Background: SOLO diagnóstico. Si ya se cedió el foco (yield) la
 *    recuperación es trabajo exclusivo de DOC_VISIBLE; nunca hay play() oculto
 *    (A7). Un zombie confirmado se resuelve pausando y anclando la posición
 *    (PIPELINE_DEAD con hidden:true), diciendo la verdad al OS (A14).
 *  - forceReacquire no escribe ancla de yield (A10: no clavar posición).
 */
import { useEffect, useRef } from 'react';
import { startupBudget } from '../../../shared/playbackBudget.js';
import { ownsLoadedAudioResource } from '../audio/audioResource.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import {
  isDocumentVisible,
  shouldResumeOnForeground,
  canForceReacquire,
  isAudioPipelineDead,
} from '../audioContinuity.js';

export function useAudioResumeGuard({
  audioRef,
  playingRef, selfPauseRef, systemPausedRef,
  reacquireInFlight, lastTimeRef, stuckCheckRef,
  bgLastCtRef, bgLastProgressRef,
  vol, getMachine, dispatchAudio, onStallTimeout,
}) {
  const stallCallbackRef = useRef(onStallTimeout);
  stallCallbackRef.current = onStallTimeout;
  const foregroundStallRef = useRef({ trackId: null, src: '', position: 0, since: 0, fired: false, reacquired: false });
  const backgroundSourceRef = useRef({ trackId: null, src: '' });
  const offlineStallRef = useRef(null);
  const forceReacquire = () => {
    if (!canForceReacquire(isDocumentVisible())) return;
    if (reacquireInFlight.current) return;
    const a = audioRef.current;
    if (!a || !playingRef.current || a.ended) return;
    reacquireInFlight.current = true;
    if (a.volume < vol * 0.5) a.volume = vol;
    // La máquina/runner vuelve a afirmar la reproducción en foreground;
    // App no invoca directamente el elemento multimedia.
    dispatchAudio({ type: 'PIPELINE_DEAD', hidden: false, position: a.currentTime || 0 });
    reacquireInFlight.current = false;
  };

  useEffect(() => {
    const timers = new Set();
    const scheduleResume = (delay) => {
      const timer = setTimeout(() => { timers.delete(timer); tryResume(); }, delay);
      timers.add(timer);
    };
    const tryResume = () => {
      if (!isDocumentVisible() || getMachine().pendingGestureResume) return;
      const a = audioRef.current;
      if (!a) return;
      // One nearly identical sample on focus is not evidence of a stopped
      // clock. Only use the watchdog's sustained observation of THIS source.
      const stall = foregroundStallRef.current;
      const timeStuck = stall.trackId === getMachine().trackId
        && stall.src === (a.getAttribute('src') || a.currentSrc || '')
        && Date.now() - stall.since >= 4500
        && Math.abs((a.currentTime || 0) - stall.position) < 0.05 && !a.paused;
      if (!shouldResumeOnForeground({
        userWantsPlay: getMachine().intent === 'play',
        audioEnded: a.ended,
        audioPaused: a.paused,
        volume: a.volume,
        targetVolume: vol,
        systemPaused: getMachine().focus === 'yielded',
        timeStuck,
      })) return;

      dispatchAudio({
        type: 'DOC_VISIBLE',
        currentTime: ownsLoadedAudioResource(a, getMachine()) ? a.currentTime || 0 : undefined,
      });
    };

    const onVis = () => {
      if (document.visibilityState === 'visible') {
        scheduleResume(40);
        scheduleResume(350);
        scheduleResume(1000);
      } else {
        const a = audioRef.current;
        dispatchAudio({
          type: 'DOC_HIDDEN',
          position: ownsLoadedAudioResource(a, getMachine()) && Number.isFinite(a.currentTime) ? a.currentTime : undefined,
        });
      }
    };
    const onFocus = () => {
      if (isDocumentVisible()) scheduleResume(60);
    };
    const onPageShow = (e) => {
      if (e.persisted || isDocumentVisible()) scheduleResume(60);
    };

    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pageshow', onPageShow);

    // Foreground: zombie / pause residual (reacquire suave).
    // Background: SOLO detección de pipeline muerto (A14) — nunca play()
    // oculto tras yield (A7). La reanudación real ocurre vía DOC_VISIBLE.
    stuckCheckRef.current = setInterval(() => {
      const a = audioRef.current;
      if (!a || !playingRef.current || a.ended) {
        offlineStallRef.current = null;
        lastTimeRef.current = 0;
        bgLastCtRef.current = 0;
        foregroundStallRef.current = { trackId: null, src: '', position: 0, since: 0, fired: false, reacquired: false };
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

      if (!isDocumentVisible()) {
        foregroundStallRef.current = { trackId: null, src: '', position: 0, since: 0, fired: false, reacquired: false };
        // Si ya cedimos (yield), la recuperación es trabajo de DOC_VISIBLE.
        if (systemPausedRef.current) { bgLastCtRef.current = ct; return; }
        const machine = getMachine();
        const src = a.getAttribute('src') || a.currentSrc || '';
        // TRACK_SET intentionally leaves a paused, empty element while the next
        // source resolves. That is not an external pause or a dead pipeline.
        if (!ownsLoadedAudioResource(a, machine)) {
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

      // El navegador puede quedarse en waiting/stalled sin emitir MediaError.
      // Medimos avance real del reloj para dar margen a un corte breve de red,
      // pero no dejar el spinner indefinidamente si el stream se congela.
      const machine = getMachine();
      const src = a.getAttribute('src') || a.currentSrc || '';
      const trackId = machine.trackId;
      const stall = foregroundStallRef.current;
      const now = Date.now();
      if (!src || src.startsWith('blob:') || machine.intent !== 'play' || machine.focus === 'yielded' || selfPauseRef.current || systemPausedRef.current) {
        foregroundStallRef.current = { trackId: null, src: '', position: 0, since: 0, fired: false, reacquired: false };
      } else if (stall.trackId !== trackId || stall.src !== src || Math.abs(ct - stall.position) > 0.1) {
        foregroundStallRef.current = { trackId, src, position: ct, since: now, fired: false, reacquired: false };
      } else if (!stall.fired && now - stall.since >= stallLimit(src,ct,a.readyState)) {
        stall.fired = true;
        stallCallbackRef.current?.({ kind: 'stall', position: ct });
      }

      if (a.paused || systemPausedRef.current) {
        tryResume();
      } else if (lastTimeRef.current > 0 && Math.abs(ct - lastTimeRef.current) < 0.05 && ct > 0.5) {
        if (a.volume < vol * 0.5) a.volume = vol;
        if (!foregroundStallRef.current.reacquired) {
          foregroundStallRef.current.reacquired = true;
          forceReacquire();
        }
      }
      lastTimeRef.current = ct;
    }, 1500);

    return () => {
      timers.forEach(clearTimeout);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pageshow', onPageShow);
      if (stuckCheckRef.current) { clearInterval(stuckCheckRef.current); stuckCheckRef.current = null; }
    };
  }, [vol]); // eslint-disable-line react-hooks/exhaustive-deps

  return { forceReacquire };
}

export default useAudioResumeGuard;

function stallLimit(src,position,readyState) {
  // HAVE_CURRENT_DATA means that startup finished even if the media clock
  // still reads zero, for example while restoring a position after recovery.
  if (position > 0 || readyState >= 2) return 10000;
  return startupBudget(new URLSearchParams(src.split('?')[1]).get('startupMs'));
}
