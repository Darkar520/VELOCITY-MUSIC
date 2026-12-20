/**
 * Máquina de estados de audio — reduce puro (sin DOM / React / fetch).
 * App ejecuta effects; la política vive aquí + audioContinuity.js.
 */
import {
  playSyncStrategy,
  shouldYieldOnExternalPause,
  canRestoreInterruptPosition,
  shouldApplySessionResume,
} from '../audioContinuity.js';

export function initialState() {
  return {
    intent: 'pause',
    pendingGestureResume: false,
    focus: 'own',
    trackId: null,
    livePosition: 0,
    sessionPosition: null,
    yieldPosition: null,
    yieldTrackId: null,
    srcStatus: 'none', // 'none' | 'ready' | 'stale'
  };
}

/**
 * ¿El efecto de sync debe play/pause/noop?
 * visible: boolean del document.
 */
export function selectPlaySync(state, { visible, audioPaused } = {}) {
  return playSyncStrategy({
    playing: state.intent === 'play' && !state.pendingGestureResume,
    hasSrc: state.srcStatus === 'ready',
    yieldedFocus: state.focus === 'yielded',
    visible: visible === true,
    audioPaused,
  });
}

// Re-evaluated at effect execution and completion, including delayed promises.
// Only USER_PLAY / DOC_VISIBLE may reclaim focus after an interruption.
export function canStartPlayback(state) {
  return state.intent === 'play' && state.focus !== 'yielded' && !state.pendingGestureResume;
}

function push(effects, effect) {
  effects.push(effect);
}

/**
 * @param {ReturnType<typeof initialState>} state
 * @param {{ type: string, [k: string]: unknown }} event
 * @returns {{ state: ReturnType<typeof initialState>, effects: object[] }}
 */
export function reduce(state, event) {
  if (state.pendingGestureResume && ['TRACK_SET','USER_PAUSE','USER_PLAY','HYDRATE','ENDED'].includes(event.type)) {
    state = { ...state, pendingGestureResume:false };
  }
  const effects = [];
  let next = state;

  switch (event.type) {
    case 'NATIVE_ADOPT': {
      // The Android player is authoritative for its own item and play state,
      // even while this document was paused, yielded or suspended. Mirroring
      // it must never issue play, pause, clearSrc or a network request.
      // `from` only scopes a legacy MediaPlayer handoff to its source item.
      if (!event.track?.id || (event.from != null && state.trackId !== event.from)) break;
      const trackId = String(event.track.id);
      const position = Math.max(0, Number(event.position) || 0);
      const paused = event.paused === true;
      // Permanent audio focus loss is an external pause (A7), never USER_PAUSE.
      const yielded = paused && event.pauseReason === 'focus-loss';
      const intent = paused && !yielded ? 'pause' : 'play';
      next = { ...state, trackId, intent, focus:yielded ? 'yielded' : 'own', pendingGestureResume:false,
        livePosition:position, sessionPosition:null, yieldTrackId:yielded ? trackId : null,
        yieldPosition:yielded ? position : null, srcStatus:'ready' };
      const patch = {track:event.track, time:position, playing:intent === 'play',
        mediaInterrupted:yielded || event.interrupted === true, loadingAudio:!paused && !!event.buffering};
      if (Number.isFinite(event.duration) && event.duration > 0) patch.duration = event.duration;
      if (event.track.url) patch.playSrc = event.track.url;
      push(effects, {type:'syncReact', patch});
      break;
    }
    case 'HYDRATE': {
      const position = Number(event.position) || 0;
      const trackId = event.trackId ? String(event.trackId) : null;
      const urlFresh = event.urlFresh === true;
      next = {
        ...state,
        intent: 'pause',
        focus: 'own',
        trackId,
        livePosition: position > 0 ? position : 0,
        sessionPosition: position >= 1.5 ? position : null,
        yieldPosition: null,
        yieldTrackId: null,
        srcStatus: urlFresh ? 'ready' : (trackId ? 'stale' : 'none'),
      };
      if (!urlFresh) {
        push(effects, { type: 'clearSrc' });
      }
      push(effects, {
        type: 'syncReact',
        patch: {
          playing: false,
          loadingAudio: false,
          time: next.livePosition,
          mediaInterrupted: false,
        },
      });
      break;
    }

    case 'TRACK_SET': {
      const trackId = event.trackId ? String(event.trackId) : null;
      const intent = event.intent === 'play' ? 'play' : 'pause';
      // Cambio de pista (o replay): cortar src anterior YA. Si no, el <audio>
      // sigue con la URL vieja y schedulePlay residual reanuda la canción anterior.
      push(effects, { type: 'clearSrc' });
      next = {
        ...state,
        trackId,
        intent,
        focus: 'own',
        sessionPosition: Number.isFinite(event.resumeAt) && event.resumeAt>0 ? event.resumeAt : null,
        yieldPosition: null,
        yieldTrackId: null,
        livePosition: 0,
        srcStatus: 'none',
      };
      if (intent === 'play' && trackId) {
        push(effects, { type: 'ensureStream', trackId });
        push(effects, {
          type: 'syncReact',
          patch: { playing: true, loadingAudio: true, time: 0, mediaInterrupted: false },
        });
      }
      break;
    }

    case 'USER_PLAY': {
      if (!state.trackId) break;
      next = {
        ...state,
        intent: 'play',
        focus: 'own',
        yieldPosition: null,
        yieldTrackId: null,
        sessionPosition: state.srcStatus !== 'ready' ? state.yieldPosition ?? state.sessionPosition : state.sessionPosition,
      };
      push(effects, {
        type: 'syncReact',
        patch: { playing: true, loadingAudio: true, mediaInterrupted: false },
      });
      if (state.srcStatus === 'ready') {
        const seekTo = resolveSeekOnPlay(state);
        if (seekTo != null) {
          push(effects, { type: 'seek', position: seekTo });
          next = { ...next, livePosition: seekTo };
        }
        push(effects, { type: 'play' });
        push(effects, { type: 'mediaSession', state: 'playing', position: seekTo ?? state.livePosition });
      } else {
        push(effects, { type: 'ensureStream', trackId: state.trackId });
      }
      break;
    }

    case 'MANUAL_OFFLINE': {
      if (!state.trackId) break;
      const pos = state.yieldPosition ?? state.sessionPosition ?? event.position ?? state.livePosition;
      next = { ...state, livePosition:pos, sessionPosition:pos, srcStatus:'none' };
      push(effects, {type:'clearSrc'});
      push(effects, {type:'syncReact', patch:{time:pos, playing:false, loadingAudio:canStartPlayback(state)}});
      push(effects, {type:'mediaSession', state:'paused', position:pos});
      if (canStartPlayback(state)) push(effects, {type:'ensureStream', trackId:state.trackId});
      break;
    }

    case 'USER_PAUSE': {
      next = {
        ...state,
        intent: 'pause',
        focus: 'own',
        yieldPosition: null,
        yieldTrackId: null,
      };
      push(effects, { type: 'pause', self: true });
      push(effects, { type: 'mediaSession', state: 'paused' });
      push(effects, {
        type: 'syncReact',
        patch: { playing: false, loadingAudio: false, mediaInterrupted: false },
      });
      break;
    }

    case 'USER_SEEK': {
      const position = Math.max(0, Number(event.position) || 0);
      next = {
        ...state,
        sessionPosition: null,
        yieldPosition: null,
        yieldTrackId: null,
        livePosition: position,
      };
      push(effects, { type: 'seek', position });
      push(effects, { type: 'syncReact', patch: { time: position } });
      break;
    }

    case 'STREAM_READY': {
      const trackId = event.trackId ? String(event.trackId) : null;
      if (trackId && state.trackId && trackId !== state.trackId) break;
      const url = event.url;
      next = {
        ...state,
        srcStatus: 'ready',
        trackId: trackId || state.trackId,
      };
      if (url) push(effects, { type: 'setSrc', url });

      if (canStartPlayback(state)) {
        // Nuevo src siempre arranca en 0 en el elemento: hay que seek explícito.
        // Prioridad: sesión (A12) → ancla yield (A10) → live SOLO si ya había src
        // (re-sign mid-play). Tras TRACK_SET srcStatus es 'none': SIEMPRE 0,
        // aunque un PLAYING residual haya contaminado livePosition.
        let seekTo = null;
        if (Number.isFinite(event.resumeAt) && event.resumeAt >= 0) {
          seekTo = event.resumeAt;
        } else if (state.sessionPosition != null && state.sessionPosition >= 1.5) {
          seekTo = state.sessionPosition;
        } else if (
          state.focus === 'yielded' &&
          state.yieldPosition != null &&
          state.yieldPosition >= 0
        ) {
          seekTo = state.yieldPosition;
        } else if (
          (state.srcStatus === 'ready' || state.srcStatus === 'stale') &&
          (state.livePosition || 0) > 1.5
        ) {
          seekTo = state.livePosition;
        } else {
          seekTo = 0;
        }
        push(effects, { type: 'seek', position: seekTo });
        next = { ...next, livePosition: seekTo };
        push(effects, { type: 'play' });
        push(effects, {
          type: 'mediaSession',
          state: 'playing',
          position: seekTo,
        });
        // Bug fix: NO setear loadingAudio:false aquí. El spinner debe seguir
        // visible hasta que play() realmente resuelva (onPlayOk en schedulePlay).
        // Si play() falla silenciosamente, el usuario ve "cargado pero en 0s".
        push(effects, {
          type: 'syncReact',
          patch: { playing: true },
        });
      }
      break;
    }

    case 'GESTURE_REQUIRED': {
      if (state.intent !== 'play' || state.focus === 'yielded') break;
      const position = state.sessionPosition ?? event.position ?? state.livePosition;
      next = { ...state, pendingGestureResume:true, livePosition:position, sessionPosition:position };
      push(effects, {type:'syncReact', patch:{playing:false, loadingAudio:false, time:position}});
      push(effects, {type:'mediaSession', state:'paused', position});
      break;
    }

    case 'STREAM_STALE': {
      next = { ...state, srcStatus: 'stale',
        sessionPosition: state.yieldPosition ?? state.sessionPosition ?? event.position ?? state.livePosition };
      push(effects, { type: 'clearSrc' });
      break;
    }

    case 'EXTERNAL_PAUSE': {
      // No active resource exists during TRACK_SET resolution. Native pause
      // from clearing the previous source must not yield the new track (A34).
      if (state.srcStatus === 'none') break;
      const hidden = event.hidden === true;
      const selfPause = event.selfPause === true;
      const position = Number.isFinite(event.position) ? event.position : state.livePosition;

      if (
        shouldYieldOnExternalPause({
          hidden,
          userWantsPlay: state.intent === 'play',
          selfPause,
          pendingFade: false,
          audioEnded: false,
          alreadyYielded: state.focus === 'yielded',
        })
      ) {
        next = {
          ...state,
          focus: 'yielded',
          yieldPosition: position,
          yieldTrackId: state.trackId,
          livePosition: position,
        };
        push(effects, { type: 'pause', self: true });
        push(effects, {
          type: 'mediaSession',
          state: 'paused',
          position,
        });
        push(effects, {
          type: 'syncReact',
          patch: { mediaInterrupted: true, time: position },
        });
        break;
      }

      // self pause o ya yielded: nada
      if (selfPause || state.focus === 'yielded' || state.intent !== 'play') break;

      // foreground ducking → soft play
      if (!hidden && state.intent === 'play' && state.srcStatus === 'ready') {
        push(effects, { type: 'play' });
      }
      break;
    }

    case 'PIPELINE_DEAD': {
      // A14: el detector (isAudioPipelineDead) confirma que Chrome cortó la
      // salida de audio aunque el elemento diga !paused (zombie silencioso).
      // Misma política que EXTERNAL_PAUSE, solo cambia el origen (detección).
      const hidden = event.hidden === true;
      const position = Number.isFinite(event.position) ? event.position : state.livePosition;

      // Foreground: el usuario está mirando; re-assert play (como ducking) y
      // dejar la reparación fina al stuckCheck/forceReacquire de App.
      if (!hidden) {
        if (state.intent === 'play' && state.focus !== 'yielded' && state.srcStatus === 'ready') {
          push(effects, { type: 'play' });
        }
        break;
      }

      // Sin intención o ya cedido: nada que hacer.
      if (state.intent !== 'play' || state.focus === 'yielded') break;

      // Background + pipeline muerto → yield honesto: pausar el elemento,
      // anclar posición (A10) y decir la verdad al OS (Media Session paused).
      next = {
        ...state,
        focus: 'yielded',
        yieldPosition: position,
        yieldTrackId: state.trackId,
        livePosition: position,
      };
      push(effects, { type: 'pause', self: true });
      push(effects, { type: 'mediaSession', state: 'paused', position });
      push(effects, {
        type: 'syncReact',
        patch: { mediaInterrupted: true, time: position },
      });
      break;
    }

    case 'DOC_VISIBLE': {
      if (state.intent !== 'play' || state.pendingGestureResume) break;
      const currentTime = Number.isFinite(event.currentTime) ? event.currentTime : state.livePosition;

      if (state.focus === 'yielded') {
        const saved = state.yieldPosition;
        const shouldSeek = canRestoreInterruptPosition({
          yieldedFocus: true,
          currentTime,
          savedPosition: saved,
        });
        next = {
          ...state,
          focus: 'own',
          yieldPosition: null,
          yieldTrackId: null,
        };
        if (shouldSeek && saved != null) {
          push(effects, { type: 'seek', position: saved });
          next = { ...next, livePosition: saved };
        }
        if (state.srcStatus === 'ready') {
          push(effects, { type: 'play' });
        } else if (state.trackId) {
          push(effects, { type: 'ensureStream', trackId: state.trackId });
        }
        push(effects, {
          type: 'syncReact',
          patch: { mediaInterrupted: false, playing: true },
        });
      } else if (state.srcStatus === 'ready') {
        push(effects, { type: 'play' });
      } else if (state.srcStatus === 'stale' && state.trackId) {
        push(effects, { type: 'ensureStream', trackId: state.trackId });
      }
      break;
    }

    case 'DOC_HIDDEN': {
      // no soft-recover; only update live position if provided
      if (state.srcStatus === 'ready' && Number.isFinite(event.position)) {
        next = { ...state, livePosition: event.position };
      }
      break;
    }

    case 'PLAYING': {
      const nativeResume = event.source === 'native' && state.focus === 'yielded'
        && state.intent === 'play' && state.srcStatus === 'ready' && !state.pendingGestureResume;
      if (!nativeResume && !canStartPlayback(state)) break;
      // Ignorar eventos del <audio> de la pista anterior (solape / race).
      if (event.trackId != null && state.trackId && String(event.trackId) !== String(state.trackId)) {
        break;
      }
      // Tras TRACK_SET no hay src aún: un onPlaying del elemento viejo no debe
      // clavar livePosition a mitad de la canción anterior.
      if (state.srcStatus === 'none') break;

      const position = Number.isFinite(event.position) ? event.position : state.livePosition;
      next = {
        ...state,
        focus: 'own',
        yieldPosition: null,
        yieldTrackId: null,
        livePosition: position,
        // consumir session una vez estamos tocando cerca de ella
        sessionPosition:
          state.sessionPosition != null &&
          Math.abs(position - state.sessionPosition) < 2
            ? null
            : state.sessionPosition,
      };
      push(effects, {
        type: 'syncReact',
        patch: { playing: true, loadingAudio: false, time: position, mediaInterrupted: false },
      });
      push(effects, { type: 'mediaSession', state: 'playing', position });
      break;
    }

    case 'PLAY_FAILED': {
      if (state.focus === 'yielded' || state.pendingGestureResume) break;
      if (state.intent !== 'play') {
        // A13: sin intención de play — limpiar src stale, no reintentar
        const resumePosition = typeof event.position === 'number'
          && Number.isFinite(event.position) && event.position >= 1.5
          ? event.position : null;
        next = {
          ...state,
          ...(resumePosition != null
            ? { livePosition: resumePosition, sessionPosition: resumePosition }
            : {}),
          srcStatus: state.srcStatus === 'stale' || state.srcStatus === 'ready' ? 'none' : state.srcStatus,
        };
        if (state.srcStatus === 'stale' || state.srcStatus === 'ready') {
          push(effects, { type: 'clearSrc' });
        }
        push(effects, {
          type: 'syncReact',
          patch: {
            playing: false,
            loadingAudio: false,
            ...(resumePosition != null ? { time: resumePosition } : {}),
          },
        });
        break;
      }
      // A47: play() can reject on an already cached URL. Re-entering
      // ensureStream synchronously would starve the native error and UI tasks.
      if (state.trackId && state.srcStatus === 'ready') {
        push(effects, { type: 'recoverSource', trackId: state.trackId });
      } else if (state.trackId && state.srcStatus === 'none') {
        // The new track is already resolving. Ignore a stale rejection.
        break;
      } else {
        next = { ...state, intent: 'pause' };
        push(effects, { type: 'syncReact', patch: { playing: false, loadingAudio: false } });
      }
      break;
    }

    case 'ENDED': {
      next = {
        ...state,
        intent: 'pause',
        focus: 'own',
        livePosition: 0,
        sessionPosition: null,
        yieldPosition: null,
        yieldTrackId: null,
      };
      // El evento ended detiene la intención del elemento actual. App decide
      // enseguida si repite, avanza o se detiene; esas acciones vuelven a
      // despachar USER_PLAY/TRACK_SET y no dependen de estado React residual.
      push(effects, { type: 'mediaSession', state: 'paused' });
      push(effects, {
        type: 'syncReact',
        patch: { playing: false, loadingAudio: false, time: 0 },
      });
      break;
    }

    default:
      break;
  }

  return { state: next, effects };
}

/** Seek al reanudar play: session (A12) o yield (A10) o null. */
function resolveSeekOnPlay(state) {
  if (
    state.sessionPosition != null &&
    shouldApplySessionResume({
      trackId: state.trackId,
      resumeTrackId: state.trackId,
      resumePosition: state.sessionPosition,
      currentTime: state.livePosition || 0,
    })
  ) {
    return state.sessionPosition;
  }
  if (
    state.focus === 'yielded' &&
    canRestoreInterruptPosition({
      yieldedFocus: true,
      currentTime: state.livePosition || 0,
      savedPosition: state.yieldPosition,
    })
  ) {
    return state.yieldPosition;
  }
  return null;
}
