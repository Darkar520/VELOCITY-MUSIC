/**
 * useAudioErrorRecovery — recuperación resiliente ante errores de reproducción.
 *
 * Atiende el evento `error` del <audio> y la congelación sin MediaError.
 * Contrato que fijan los tests de appShell.test.jsx:
 *
 *  - Errores espurios se IGNORAN: al vaciar el src (cambio de pista) o cuando el
 *    elemento no tiene URL real. `_suppressAudioError` del effectCtx también corta.
 *  - Con intención de play: dos reintentos con una fuente completa.
 *    Si falla, se detiene y comunica el motivo en vez de dejar el spinner activo.
 *  - Sin intención de play (A13): PLAY_FAILED 'stale' y se resetea el contador,
 *    nunca se auto-reproduce.
 *  - Blob: renovar una URL local una vez, conservando bytes y disponibilidad.
 *    Si vuelve a fallar, detener sin saltar pistas ni invalidar descargas.
 *  - Agotado el reintento: anti-cascada. Al 3er fallo consecutivo de pistas
 *    distintas se detiene con aviso; si no, se salta a la siguiente de la cola.
 *
 * NO toca src/audio/*: sólo despacha eventos por el mismo camino que App.
 */
import { api } from '../api.js';
import { canStartPlayback } from '../audio/audioMachine.js';
import { isEffectivelyOffline, isManualOffline, useConnectionStore } from '../store/connectionStore.js';
import { isDocumentVisible } from '../audioContinuity.js';
import { isLocalSource } from '../audio/Media3Audio.js';

// A failure this close to the end is the end of the song. Reopening it seeked
// to a stale live position and replayed seconds or minutes already heard.
const END_TOLERANCE_SECONDS = 2;

const MAX_PLAY_RETRIES = 2;
const RETRY_DELAYS = [180, 450];
const QUALITY_MAP = { high: 'high', medium: 'medium', low: 'low', HQ: 'high', Standard: 'medium', FLAC: 'low' };

export function useAudioErrorRecovery({
  audioRef, effectCtxRef, selfPauseRef, playingRef, trackRef,
  playErrorRef, consecutiveFailsRef,
  track: renderedTrack, queue: renderedQueue, quality, getPlayerState,
  getMachine, dispatchAudio, setTrack, setLoadingAudio, setPlaying,
  showToast, next, retrySource, advanceUnavailable, allowOfflineAdvance = false, onTrackEnded,
}) {
  const handleAudioError = (failure) => {
    // Ignorar errores al vaciar src o sin URL real (cambio de pista).
    if (effectCtxRef.current?._suppressAudioError) return;
    const a = audioRef.current;
    const rawSrc = (a?.getAttribute ? a.getAttribute('src') || '' : a?.currentSrc || a?.src || '').trim();
    if (!a || !rawSrc || rawSrc === (typeof location !== 'undefined' ? location.href : '')) return;
    // Queued events from a cleared/replaced resource do not establish a
    // failure of the new song. A fresh load resets the native MediaError.
    const depleted = failure?.kind === 'offline-stall';
    if (!depleted && failure?.kind !== 'stall' && failure?.kind !== 'play-rejected' && !a.error) return;
    // A rejected play promise was already scoped to the current epoch and
    // sequence by the runner. currentSrc can still point to the old resource.
    if (failure?.kind !== 'play-rejected' && a.currentSrc && a.currentSrc !== new URL(rawSrc, location.href).href) return;
    // A broken range can deliver MediaError (already paused) before 'pause',
    // or wait indefinitely with no data. Never treat a pause alone as EOF.
    const machine = getMachine();
    // Media3 already retried once and skipped up to three failed items. Allow
    // A41 offline fallback on a lost network before reporting the final error.
    const player = getPlayerState?.();
    const track = player?.track ?? renderedTrack;
    const queue = player?.queue ?? renderedQueue;
    const lostNetwork = navigator.onLine === false || useConnectionStore.getState().netDown;
    if (a.error?.final) {
      if (lostNetwork && !isManualOffline() && allowOfflineAdvance && !selfPauseRef.current &&
          playingRef.current && canStartPlayback(machine) && machine.trackId === track?.id &&
          !isLocalSource(rawSrc) && !a.ended && [2, 4].includes(a.error?.code)) {
        if (next({ automatic: true, offlineOnly: true })) {
          playErrorRef.current = { id: null, n: 0 };
          return;
        }
      }
      playErrorRef.current = { id: null, n: 0 };
      api.reportPlaybackError({ trackId: machine.trackId || renderedTrack?.id,
        errorCode: a.error.nativeCode || `MEDIA3_${a.error.code}`, errorMessage: a.error.message }).catch(() => {});
      dispatchAudio({ type: 'USER_PAUSE' });
      setLoadingAudio(false);
      setPlaying(false);
      showToast(a.error.message);
      return;
    }
    // ended can synchronously mount the next song before the React render.
    if (lostNetwork && !isManualOffline() && allowOfflineAdvance && !selfPauseRef.current &&
        playingRef.current && canStartPlayback(machine) && machine.trackId === track?.id &&
        machine.srcStatus === 'ready' && !isLocalSource(rawSrc) && !a.ended &&
        ((depleted && !a.paused && !a.seeking && a.readyState < 3) || [2, 4].includes(a.error?.code))) {
      if (next({automatic:true, offlineOnly:true})) return;
    }
    if (depleted) return;
    // El elemento <audio> no expone el body 401/502; se vuelve a preparar una vez.
    const directSource = api.isDirectPlaybackUrl(rawSrc);

    selfPauseRef.current = false;
    const cur = track?.id;
    if (getMachine().trackId && getMachine().trackId !== cur) return;
    if (!cur) return;
    // The promise rejection and native error may describe a single failure,
    // even when the second signal arrives while the request is in flight.
    if (playErrorRef.current.id === cur && playErrorRef.current.pending === rawSrc) return;
    // A13: sin intención de play → machine limpia, no auto-play.
    if (directSource) api.recordDirectPlaybackFailure(rawSrc);
    if (getMachine().intent !== 'play') {
      dispatchAudio({ type: 'PLAY_FAILED', reason: 'stale', position:Number(a.currentTime) });
      playErrorRef.current = { id: null, n: 0 };
      return;
    }
    if (getMachine().focus === 'yielded' || getMachine().pendingGestureResume) return;
    const st = playErrorRef.current;
    const n = (st.id === cur) ? st.n : 0;
    const stalled = failure?.kind === 'stall' || (st.id === cur && st.kind === 'stall');
    const interruptedAt = Number.isFinite(failure?.position)
      ? failure.position : Number(a.currentTime);
    const duration = Number(a.duration);
    if (onTrackEnded && Number.isFinite(duration) && duration > END_TOLERANCE_SECONDS &&
        Number.isFinite(interruptedAt) && interruptedAt >= duration - END_TOLERANCE_SECONDS) {
      playErrorRef.current = { id: null, n: 0 };
      setLoadingAudio(false);
      dispatchAudio({ type: 'ENDED' });
      onTrackEnded();
      return;
    }
    const isBlob = rawSrc.startsWith('blob:');
    if (isBlob && retrySource) {
      if (st.id === cur && st.localUrl === rawSrc) return;
      const localAttempts = st.id === cur ? (st.localAttempts || 0) : 0;
      // Recover transient URL/decoder startup using the same saved bytes.
      if (localAttempts < 1) {
        playErrorRef.current = { id: cur, n: 0, localAttempts: 1, localUrl: rawSrc };
        setLoadingAudio(true);
        retrySource(cur);
        return;
      }
      dispatchAudio({ type: 'USER_PAUSE' });
      setLoadingAudio(false);
      setPlaying(false);
      showToast('No se pudo iniciar el audio local. La descarga se conserva; no se han saltado canciones.');
      api.reportPlaybackError({ trackId: cur, errorCode: 'AUDIO_LOCAL_START_FAILED',
        errorMessage: `MediaError ${a.error?.code || 0}; local URL reopened once; saved bytes retained.` }).catch(() => {});
      return;
    }
    // Reintentos solo con intención de play y con límite corto.
    const q = QUALITY_MAP[quality] || 'high';
    const sp = { artist:track.artist, title:track.title, id:cur, quality:q,
      ...(track.durationSeconds > 0 && {durationSeconds:Number(track.durationSeconds)}),
      stream:track.source === 'soundcloud' ? track.stream : undefined };
    const resumeAt = Number.isFinite(interruptedAt) && interruptedAt >= 0 &&
      (!Number.isFinite(duration) || interruptedAt < duration - 2) ? interruptedAt : undefined;
    const proxy = directSource && api.peekStreamUrl?.(sp, 5);
    if (proxy && playingRef.current) {
      setTrack(prev => prev?.id === cur ? {...prev,url:proxy} : prev);
      dispatchAudio({ type:'STREAM_READY', trackId:cur, url:proxy, resumeAt });
      api.reportPlaybackError({trackId:cur, errorCode:'DIRECT_FALLBACK_PROXY_MOUNTED',
        errorMessage:'Switched to prepared proxy.'}).catch(() => {});
      return;
    }
    if (n < MAX_PLAY_RETRIES && !isBlob) {
      const attempt = n + 1;
      const retry = { id:cur, n:attempt, pending:rawSrc, kind:stalled ? 'stall' : 'media_error' };
      playErrorRef.current = retry;
      setLoadingAudio(true);
      // A failed proxy must not repeat the same prefix-only player request.
      const delay = RETRY_DELAYS[Math.min(attempt - 1, RETRY_DELAYS.length - 1)];
      const current = () => playErrorRef.current === retry && audioRef.current === a
        && (getPlayerState ? getPlayerState().track : trackRef.current)?.id === cur
        && getMachine().trackId === cur && canStartPlayback(getMachine()) && playingRef.current
        && (a.getAttribute ? a.getAttribute('src') : a.currentSrc || a.src) === rawSrc
        && (failure?.kind !== 'stall' || Math.abs(a.currentTime - interruptedAt) < 0.1);
      const renew = async () => {
        try {
          if (!current()) return;
          const base = await api.ensureStreamUrl(sp, {
            forceRefresh:!directSource, playbackMode:'proxy', purpose:directSource ? 'playback' : 'recovery',
          });
          if (!current()) return;
          const url = base + (base.includes('?') ? '&' : '?') + '_r=' + Date.now();
          // Reanudar donde se interrumpió si el elemento conoce la duración.
          // La fuente nueva se monta primero; USER_SEEK aplica el seek al nuevo src.
          setTrack((prev) => (prev && prev.id === cur ? { ...prev, url } : prev));
          // STREAM_READY delega setSrc/load/play al pipeline unificado y
          // conserva el gate de playingRef para A13.
          dispatchAudio({ type: 'STREAM_READY', trackId: cur, url, resumeAt });
          if (directSource) {
            api.reportPlaybackError({
              trackId: cur,
              errorCode: 'DIRECT_FALLBACK_PROXY_MOUNTED',
              errorMessage: `Direct source failed (MediaError ${a.error?.code || 0}); switched once to the signed proxy.`,
            }).catch(() => {});
          }
        } catch (err) {
          if (!current()) return;
          delete retry.pending;
          if (err?.status !== 401 && attempt < MAX_PLAY_RETRIES) {
            handleAudioError({kind:failure?.kind, position:interruptedAt});
            return;
          }
          setLoadingAudio(false);
          const detail = typeof err?.message === 'string' && err.message.trim()
            ? err.message
            : 'Falló la re-resolución de la fuente de audio.';
          api.reportPlaybackError({
            trackId: cur,
            errorCode: err?.code || `http_${err?.status || 'network'}`,
            errorMessage: detail,
          }).catch(() => {});
          if (advanceUnavailable?.(cur, err)) {
            showToast('Pista no disponible · siguiente…');
            return;
          }
          dispatchAudio({ type: 'USER_PAUSE' });
          setPlaying(false);
          showToast(detail);
        } finally {
          delete retry.pending;
        }
      };
      // A full stall deadline has already elapsed, and a hidden page can defer
      // timers indefinitely. Start the first renewal in this task.
      if ((failure?.kind === 'stall' || !isDocumentVisible()) && attempt === 1) void renew();
      else setTimeout(renew, delay);
      return;
    }
    // Agotados los reintentos: detener o saltar con protección anti-cascada.
    playErrorRef.current = { id: cur, n: 0 };
    consecutiveFailsRef.current += 1;
    const message = stalled
      ? 'La reproducción sigue detenida después de renovar la fuente. El navegador no informa la causa exacta de la interrupción.'
      : 'El navegador no recibió audio del stream incluso después de una nueva resolución. Puede ser un bloqueo upstream o un fallo de red.';
    api.reportPlaybackError({
      trackId: cur,
      errorCode: stalled ? 'AUDIO_STALL_TIMEOUT' : 'AUDIO_STREAM_TRANSPORT_ERROR',
      errorMessage: message,
    }).catch(() => {});
    if (stalled) {
      dispatchAudio({ type: 'USER_PAUSE' });
      setLoadingAudio(false);
      setPlaying(false);
      showToast(message);
      return;
    }
    if (consecutiveFailsRef.current > 2) {
      consecutiveFailsRef.current = 0;
      dispatchAudio({ type: 'USER_PAUSE' });
      setLoadingAudio(false); setPlaying(false);
      showToast('Varias pistas no disponibles. Verifica tu conexión.');
      return;
    }
    setLoadingAudio(false);
    const ids = queue && queue.length ? queue : [];
    const i = ids.indexOf(cur);
    if (!canStartPlayback(getMachine()) || getMachine().trackId !== cur) return;
    if (ids.length > 1 && i !== -1 && !isEffectivelyOffline() && navigator.onLine !== false &&
        ![1,2].includes(a.error?.code) && next({automatic:true, skip:[cur]})) {
      showToast('Pista no disponible · siguiente…');
    } else {
      dispatchAudio({ type: 'USER_PAUSE' });
      setPlaying(false);
      showToast(message);
    }
  };

  return { handleAudioError, MAX_PLAY_RETRIES, RETRY_DELAYS };
}

export default useAudioErrorRecovery;
