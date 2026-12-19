import { persistClock } from '../playerSnapshot.js';
import { usePlayerStore } from '../store/playerStore.js';
/**
 * useAudioElement — handlers del elemento <audio> físico.
 *
 * Agrupa los callbacks del <audio> físico. Conserva la posición al renovar una
 * URL firmada durante una pista; el árbol de render sigue usando el mismo audio.
 *
 * Camino de adaptación al DOM: el ÚNICO adapter sigue siendo runAudioEffects,
 * registrado por usePlaybackController vía setPolicyEffectCtx (effectCtxRef).
 * Este hook NO usa la API legacy setEffectHandler del store, sólo despacha
 * eventos a la machine igual que hacía el shell.
 *
 * Comportamientos delicados que se conservan literalmente:
 *  - onTimeUpdate: congela el reloj si la interrupción por vídeo está CONFIRMADA
 *    y re-firma la URL HMAC de forma proactiva cuando expira en < 3 min
 *    (sólo con > 30 s reproducidos y con `_resignInFlight` como cerrojo).
 *  - onPlay / onPlaying: si la intención ya no es play, se auto-pausa marcando
 *    selfPause (A13) en lugar de dejar sonar audio "fantasma".
 *  - onPause: fix de race iOS/Android de 300 ms — si el documento todavía está
 *    visible, el EXTERNAL_PAUSE se difiere para que llegue visibilitychange y
 *    se re-evalúe `hidden`; sin esto el yield no se ancla y al volver falla
 *    play() en iOS (NotAllowedError en background).
 */
import { useEffect, useRef } from 'react';
import { api } from '../api.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import { isDocumentVisible, isExternalPause } from '../audioContinuity.js';
import { flushPendingSeek } from '../audio/runAudioEffects.js';
import { ownsLoadedAudioResource } from '../audio/audioResource.js';

const QUALITY_MAP = { high: 'high', medium: 'medium', low: 'low', HQ: 'high', Standard: 'medium', FLAC: 'low' };

export function useAudioElement({
  audioRef, effectCtxRef,
  systemPausedRef, selfPauseRef, playingRef, pendingFadeRef, trackRef,
  playErrorRef, consecutiveFailsRef, sustainedPlayRef, bgLastProgressRef,
  mediaInterrupted, loadingAudio, playing, vol, quality,
  setTime, setDur, setTrack, setLoadingAudio, setPlaying,
  getMachine, dispatchAudio, applySessionResume, restoreInterruptPosition,
  fadeInAudio, setMediaSessionState,
  onTrackEnded,
}) {
  const pauseTimerRef = useRef(null);
  const sustainedTimerRef = useRef(null);
  const sustainedStart = useRef(null);
  useEffect(() => () => {
    clearTimeout(pauseTimerRef.current);
    clearTimeout(sustainedTimerRef.current);
  }, []);
  // The element is reused across tracks. Its currentSrc/currentTime can still
  // describe the previous resource after TRACK_SET removed the src attribute.
  // Only the selected, loaded resource may publish native events to policy/UI.
  const ownsResource = a => ownsLoadedAudioResource(a, getMachine());
  const onTimeUpdate = () => {
    const a = audioRef.current; if (!a) return;
    if (!ownsResource(a)) return;
    // Solo congelar reloj si la interrupción por vídeo está CONFIRMADA y sigue pausado.
    if ((systemPausedRef.current || mediaInterrupted) && a.paused) return;
    const ct = a.currentTime || 0; setTime(ct);
    persistClock(usePlayerStore, a);
    const start = sustainedStart.current;
    if (start && !a.paused && start.id === getMachine().trackId && Date.now() - start.at > 10000 && ct - start.time > 9) {
      if (playErrorRef) playErrorRef.current = { id:start.id, n:0 };
      sustainedStart.current = null;
    }
    if (ct > 0 && loadingAudio) setLoadingAudio(false);

    // ── RE-FIRMA PROACTIVA: si la URL firmada expira en < 3 min, obtener
    // una URL fresca y asignarla sin interrumpir la reproducción. ──
    // Solo actuar si la pista está sonando y hay más de 30s reproducidos
    // (evitar race con el arranque inicial).
    // Media3 renews its own signatures through need-urls without a source swap.
    const currentSrc = a.native ? '' : a.currentSrc || a.getAttribute('src') || '';
    if (currentSrc && /[?&](exp|expire)=/.test(currentSrc) && a.currentTime > 30 && playingRef.current) {
      try {
        const urlObj = new URL(currentSrc, location.href);
        const expSec = Number(urlObj.searchParams.get('exp') ?? urlObj.searchParams.get('expire'));
        const nowSec = Math.floor(Date.now() / 1000);
        // Si quedan menos de 3 minutos (180s), re-firmar en background.
        if (Number.isFinite(expSec) && expSec - nowSec < 180 && expSec > nowSec) {
          if (!a._resignInFlight) {
            a._resignInFlight = true;
            const tk = trackRef.current;
            const q = QUALITY_MAP[quality] || 'high';
            api.ensureStreamUrl({
              artist: tk?.artist, title: tk?.title, id: tk?.id, quality: q,
              stream: (tk?.source === 'soundcloud' && tk?.stream) ? tk.stream : undefined,
            }).then(freshUrl => {
              // Solo actualizar si la pista no cambió durante la re-firma.
              if (!canStartPlayback(getMachine()) || a.paused || (a.currentSrc || a.getAttribute('src')) !== currentSrc) return;
              if (!a || trackRef.current?.id !== tk?.id || !playingRef.current) return;
              if (freshUrl && freshUrl !== currentSrc) {
                const resumeAt = Number(a.currentTime);
                const duration = Number(a.duration);
                const canResume = Number.isFinite(resumeAt) && resumeAt >= 1.5
                  && Number.isFinite(duration) && resumeAt < duration - 2;
                setTrack((prev) => (prev && prev.id === tk?.id ? { ...prev, url: freshUrl } : prev));
                dispatchAudio({ type: 'STREAM_READY', trackId: tk?.id, url: freshUrl });
                if (canResume) dispatchAudio({ type: 'USER_SEEK', position: resumeAt });
              }
            }).catch(() => {}).finally(() => { if (a) a._resignInFlight = false; });
          }
        }
      } catch { /* ignorar — no interrumpir reproducción por error de parsing */ }
    }
  };

  const onLoadedMetadata = () => {
    if (!ownsResource(audioRef.current)) return;
    setDur(audioRef.current?.duration || 0);
    flushPendingSeek(effectCtxRef.current);
    applySessionResume(audioRef.current);
  };

  const onDurationChange = () => {
    if (!ownsResource(audioRef.current)) return;
    const duration = audioRef.current?.duration;
    if (Number.isFinite(duration) && duration > 0) setDur(duration);
  };

  const onCanPlay = () => {
    if (!ownsResource(audioRef.current)) return;
    // canplay solo indica que hay datos suficientes; play() todavía puede
    // estar pendiente o ser rechazado. El spinner se apaga en onPlay/
    // onPlaying o cuando el reloj empieza a avanzar.
    flushPendingSeek(effectCtxRef.current);
    applySessionResume(audioRef.current);
  };

  const onPlay = () => {
    if (!ownsResource(audioRef.current)) return;
    clearTimeout(pauseTimerRef.current);
    selfPauseRef.current = false;
    const el = audioRef.current;
    if (getMachine().focus === 'yielded' && getMachine().intent === 'play') return;
    if (!canStartPlayback(getMachine())) {
      selfPauseRef.current = true;
      try { el?.pause(); } catch {}
      selfPauseRef.current = false;
      setLoadingAudio(false);
      return;
    }
    flushPendingSeek(effectCtxRef.current);
    applySessionResume(el);
    restoreInterruptPosition(el);
    if (el && el.volume < vol * 0.5) el.volume = vol;
    setMediaSessionState('playing', el?.currentTime);
    setLoadingAudio(false);
    if (!playing) setPlaying(true);
  };

  const onPlaying = () => {
    if (!ownsResource(audioRef.current)) return;
    clearTimeout(pauseTimerRef.current);
    selfPauseRef.current = false;
    bgLastProgressRef.current = Date.now();
    const el = audioRef.current;
    if (el.paused) return;
    const m = getMachine();
    if (!canStartPlayback(m) && !(m.focus === 'yielded' && m.intent === 'play' && m.srcStatus === 'ready')) {
      selfPauseRef.current = true;
      try { el?.pause(); } catch {}
      selfPauseRef.current = false;
      setLoadingAudio(false);
      return;
    }
    flushPendingSeek(effectCtxRef.current);
    applySessionResume(el);
    if (el && el.volume < vol * 0.5) el.volume = vol;
    dispatchAudio({
      type: 'PLAYING', source: 'native',
      position: el?.currentTime || 0,
      trackId: getMachine().trackId || trackRef.current?.id || undefined,
    });
    // onPlaying puede volver a dispararse tras una fuente fresca que falla unos
    // segundos después. Conservar el presupuesto de un reintento por pista.
    sustainedStart.current = { id:getMachine().trackId, time:el.currentTime, at:Date.now() };
    sustainedPlayRef.current = false;
    const trackId = getMachine().trackId;
    clearTimeout(sustainedTimerRef.current);
    sustainedTimerRef.current = setTimeout(() => {
      if (getMachine().trackId === trackId && audioRef.current && !audioRef.current.paused && audioRef.current.currentTime > 3) {
        consecutiveFailsRef.current = 0;
        sustainedPlayRef.current = true;
      }
    }, 5000);
    if (pendingFadeRef.current) {
      pendingFadeRef.current = false;
      if (isDocumentVisible()) fadeInAudio();
      else if (audioRef.current) audioRef.current.volume = vol;
    }
  };

  const onStalled = () => { sustainedStart.current = null; if (playingRef.current) setLoadingAudio(true); };
  const onWaiting = () => { sustainedStart.current = null; if (playingRef.current) setLoadingAudio(true); };

  const onPause = () => { sustainedStart.current = null;
    clearTimeout(pauseTimerRef.current);
    const a = audioRef.current;
    if (!a) return;
    // pause() queues its event; selfPauseRef is already false by delivery.
    // A transition pause cannot interrupt the next source or save its old clock.
    if (!ownsResource(a) || !a.paused) return;
    if (getMachine().intent !== 'play') {
      setLoadingAudio(false);
      return;
    }
    // A broken HTTP range can emit error → pause with metadata still
    // available. That pause belongs to source recovery, not audio focus.
    if ([2,3,4].includes(a.error?.code)) return;
    if (!isExternalPause({
      selfPause: selfPauseRef.current,
      pendingFade: pendingFadeRef.current,
      userWantsPlay: getMachine().intent === 'play',
      audioEnded: a.ended,
    })) return;

    // Pause externo: la machine decide (yield honesto en background,
    // soft-kick en foreground). Nada de re-play oculto aquí (A7/A14).
    //
    // Race condition iOS/Android: en algunos dispositivos el evento 'pause'
    // del <audio> llega ANTES de que visibilitychange ponga hidden=true
    // (ventana de hasta ~300ms). Si despachamos EXTERNAL_PAUSE con hidden=false,
    // shouldYieldOnExternalPause devuelve false y no se ancla → al volver
    // visible tryResume dispara DOC_VISIBLE sin yield → play() falla en iOS
    // (NotAllowedError background). Fix: si el doc aún es visible, diferir
    // 300ms para que visibilitychange llegue y re-evaluar hidden.
    const trackId = getMachine().trackId;
    const source = a.getAttribute('src');
    const dispatchExternalPause = (hidden) => {
      // Re-verificar que el pause sigue siendo externo y el intent sigue activo.
      if (getMachine().intent !== 'play' || getMachine().trackId !== trackId
        || audioRef.current !== a || !a.paused || a.getAttribute('src') !== source
        || [2,3,4].includes(a.error?.code)) return;
      if (!isExternalPause({
        selfPause: selfPauseRef.current,
        pendingFade: pendingFadeRef.current,
        userWantsPlay: true,
        audioEnded: audioRef.current?.ended ?? false,
      })) return;
      dispatchAudio({
        type: 'EXTERNAL_PAUSE',
        hidden,
        selfPause: selfPauseRef.current,
        position: audioRef.current?.currentTime || 0,
      });
    };

    if (!isDocumentVisible()) {
      // Doc ya oculto: path normal, yield inmediato.
      dispatchExternalPause(true);
    } else {
      // Doc aún visible: posible race condition iOS. Diferir 300ms y
      // re-evaluar hidden. Si para entonces el audio reanudó (ej. ducking
      // resuelto), el chequeo isExternalPause lo descarta automáticamente.
      pauseTimerRef.current = setTimeout(() => {
        dispatchExternalPause(!isDocumentVisible());
      }, 300);
    }
  };

  const onEnded = () => {
    const m = getMachine();
    if (m.intent !== 'play' || m.pendingGestureResume || !ownsResource(audioRef.current) || !audioRef.current.ended) return;
    // A track that really reached its end finished playing even if a late
    // focus signal marked it yielded: leaving it armed made the next
    // foreground resume restart the finished track from 0:00. A paused
    // element, however, never ends on its own: its ended event is stale
    // from before an external pause, and advancing would play over the app
    // that owns audio focus (A7).
    // In background, a paused element's ended event is stale from before an
    // external pause, and advancing would play over the app holding focus (A7).
    // In foreground, a track that really ended (ended === true && paused === true)
    // must advance/finish instead of deadlocking tryResume <-> onEnded.
    if (m.focus === 'yielded' && audioRef.current.paused && !isDocumentVisible()) return;
    dispatchAudio({ type: 'ENDED' });
    onTrackEnded();
  };

  return {
    onTimeUpdate, onLoadedMetadata, onDurationChange, onCanPlay, onPlay, onPlaying,
    onStalled, onWaiting, onPause, onEnded,
  };
}

export default useAudioElement;
