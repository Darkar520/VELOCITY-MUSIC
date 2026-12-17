/**
 * Matriz de política de audio (anti-regresión cruzada A7–A13).
 *
 * Cada fila es un escenario real de producto. Si un fix futuro rompe otro,
 * esta matriz debe fallar ANTES de que el usuario lo note en Chrome.
 *
 * NO editar expectativas “para que pase el test”: si el producto cambia,
 * actualiza docs/AUDIO-REGRESSIONS.md y esta matriz juntos.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  playSyncStrategy,
  shouldYieldOnExternalPause,
  mediaSessionPlaybackState,
  canRestoreInterruptPosition,
  shouldApplySessionResume,
  isStreamUrlFresh,
  canForceReacquire,
  isExternalPause,
  hideRecoverDelays,
  isAudioPipelineDead,
} from '../frontend/src/audioContinuity.js';
import { initialState, reduce, canStartPlayback } from '../frontend/src/audio/audioMachine.js';

test('A47: only the current playing owner may recover a rejected stream', () => {
  const active = {...initialState(),trackId:'B',srcStatus:'ready',intent:'play'};
  for (const patch of [{}, {intent:'pause'}, {focus:'yielded'}, {pendingGestureResume:true}]) {
    const state = {...active,...patch};
    const {effects} = reduce(state,{type:'PLAY_FAILED',reason:'NotSupportedError'});
    assert.equal(effects.some(e=>e.type==='recoverSource'),Object.keys(patch).length===0);
    assert.ok(!effects.some(e=>e.type==='play'||e.type==='ensureStream'));
  }
});

/** @typedef {{ id: string, ids: string[], note?: string, check: () => void }} Scenario */

const scenarios = [
  {
    id: 'A41-only-an-owned-playing-resource-can-advance-offline', ids: ['A7', 'A13', 'A40', 'A41'],
    check() {
      const playing = {...initialState(), trackId:'remote', intent:'play', focus:'own', srcStatus:'ready'};
      assert.equal(canStartPlayback(playing), true);
      const yielded = reduce(playing, {type:'EXTERNAL_PAUSE', hidden:true, position:21}).state;
      assert.equal(canStartPlayback(yielded), false);
      const paused = reduce(playing, {type:'USER_PAUSE', position:21}).state;
      assert.equal(canStartPlayback(paused), false);
    },
  },
  {
    id: 'A34-next-transition-versus-real-interruption', ids: ['A7', 'A10', 'A11', 'A34'],
    check() {
      const loading = { ...initialState(), intent: 'play', trackId: 'next' };
      const pause = { type: 'EXTERNAL_PAUSE', hidden: true, position: 125 };
      assert.equal(reduce(loading, pause).state.focus, 'own');
      const ready = reduce(loading, { type: 'STREAM_READY', trackId: 'next', url: 'blob:next' });
      assert.ok(ready.effects.some(e => e.type === 'play'));
      const external = reduce(ready.state, pause);
      assert.equal(external.state.focus, 'yielded');
      assert.equal(canStartPlayback(external.state), false);
      assert.equal(selectHidden(external.state), 'noop');
      function selectHidden(state) {
        return playSyncStrategy({ playing: state.intent === 'play', hasSrc: true, yieldedFocus: state.focus === 'yielded', visible: false });
      }
    },
  },
  {
    id: 'A29-no-replay-of-active-native-element', ids: ['A7', 'A11', 'A29'],
    check() {
      const state = { playing: true, hasSrc: true, yieldedFocus: false, visible: false };
      assert.equal(playSyncStrategy({ ...state, audioPaused: false }), 'noop');
      assert.equal(playSyncStrategy({ ...state, audioPaused: true }), 'soft-play');
      assert.equal(playSyncStrategy({ ...state, audioPaused: true, yieldedFocus: true }), 'noop');
    },
  },
  {
    id: 'A25-ready-during-yield-does-not-reclaim', ids: ['A7', 'A11', 'A25'],
    check() {
      const yielded = { ...initialState(), intent: 'play', focus: 'yielded', trackId: 'a' };
      const ready = reduce(yielded, { type: 'STREAM_READY', trackId: 'a', url: '/audio' });
      assert.equal(ready.effects.some(e => e.type === 'play'), false);
      assert.equal(canStartPlayback(ready.state), false);
      const resumed = reduce(ready.state, { type: 'USER_PLAY' });
      assert.equal(canStartPlayback(resumed.state), true);
      assert.ok(resumed.effects.some(e => e.type === 'play'));
    },
  },
  // ── A7 / A11: play oculto ──
  {
    id: 'A7-hidden-yielded-no-steal',
    ids: ['A7', 'A11'],
    note: 'Instagram tiene el foco: no play() oculto',
    check() {
      assert.equal(playSyncStrategy({
        playing: true, hasSrc: true, yieldedFocus: true, visible: false,
      }), 'noop');
    },
  },
  {
    id: 'A11-hidden-not-yielded-lock-next',
    ids: ['A7', 'A11'],
    note: 'Lock screen next: play oculto SÍ (no yielded)',
    check() {
      assert.equal(playSyncStrategy({
        playing: true, hasSrc: true, yieldedFocus: false, visible: false,
      }), 'soft-play');
    },
  },
  {
    id: 'A7-visible-after-yield-resume',
    ids: ['A7', 'A4'],
    note: 'Volver a Velocity tras vídeo: soft-play',
    check() {
      assert.equal(playSyncStrategy({
        playing: true, hasSrc: true, yieldedFocus: true, visible: true,
      }), 'soft-play');
    },
  },
  {
    id: 'A13-no-src-no-play',
    ids: ['A13'],
    note: 'Sin URL fresca: noop aunque playing',
    check() {
      assert.equal(playSyncStrategy({
        playing: true, hasSrc: false, yieldedFocus: false, visible: true,
      }), 'noop');
    },
  },

  // ── Yield ──
  {
    id: 'A7-yield-on-external-pause-hidden',
    ids: ['A7'],
    check() {
      assert.equal(shouldYieldOnExternalPause({
        hidden: true, userWantsPlay: true, selfPause: false,
        pendingFade: false, audioEnded: false, alreadyYielded: false,
      }), true);
    },
  },
  {
    id: 'A7-no-yield-foreground-duck',
    ids: ['A7'],
    check() {
      assert.equal(shouldYieldOnExternalPause({
        hidden: false, userWantsPlay: true, selfPause: false,
        pendingFade: false, audioEnded: false, alreadyYielded: false,
      }), false);
    },
  },
  {
    id: 'A7-no-yield-self-pause',
    ids: ['A7', 'A13'],
    check() {
      assert.equal(shouldYieldOnExternalPause({
        hidden: true, userWantsPlay: true, selfPause: true,
        pendingFade: false, audioEnded: false, alreadyYielded: false,
      }), false);
    },
  },

  // ── A10 ancla vs A12 sesión (NO mezclar) ──
  {
    id: 'A10-no-anchor-restore-without-yield',
    ids: ['A10'],
    note: 'Seek a 0 no se clava al min 2',
    check() {
      assert.equal(canRestoreInterruptPosition({
        yieldedFocus: false, currentTime: 0, savedPosition: 154,
      }), false);
    },
  },
  {
    id: 'A10-anchor-restore-only-when-yielded',
    ids: ['A10', 'A4'],
    check() {
      assert.equal(canRestoreInterruptPosition({
        yieldedFocus: true, currentTime: 0, savedPosition: 154,
      }), true);
    },
  },
  {
    id: 'A12-session-same-track-from-zero',
    ids: ['A12'],
    note: 'Reabrir app: seek al segundo guardado',
    check() {
      assert.equal(shouldApplySessionResume({
        trackId: 'rob', resumeTrackId: 'rob', resumePosition: 50, currentTime: 0,
      }), true);
    },
  },
  {
    id: 'A12-session-not-other-track',
    ids: ['A12', 'A10'],
    note: 'Lonely Day no hereda el segundo de Aerials',
    check() {
      assert.equal(shouldApplySessionResume({
        trackId: 'lonely', resumeTrackId: 'aerials', resumePosition: 154, currentTime: 0,
      }), false);
    },
  },
  {
    id: 'A12-session-no-rewind-if-ahead',
    ids: ['A12'],
    check() {
      assert.equal(shouldApplySessionResume({
        trackId: 'rob', resumeTrackId: 'rob', resumePosition: 50, currentTime: 90,
      }), false);
    },
  },
  {
    id: 'A10-and-A12-orthogonal',
    ids: ['A10', 'A12'],
    note: 'Sin yield no ancla; sesión sí puede aplicar (sistemas distintos)',
    check() {
      assert.equal(canRestoreInterruptPosition({
        yieldedFocus: false, currentTime: 0, savedPosition: 50,
      }), false);
      assert.equal(shouldApplySessionResume({
        trackId: 'x', resumeTrackId: 'x', resumePosition: 50, currentTime: 0,
      }), true);
    },
  },

  // ── A13 URL ──
  {
    id: 'A13-stale-signed-url',
    ids: ['A13'],
    check() {
      const now = 1_700_000_000;
      assert.equal(isStreamUrlFresh(`/api/stream-proxy?exp=${now - 10}&sig=x`, now), false);
      assert.equal(isStreamUrlFresh(`/api/stream-proxy?exp=${now + 200}&sig=x`, now), true);
      assert.equal(isStreamUrlFresh('/api/stream-proxy?artist=a'), false);
    },
  },

  // ── Media Session / reacquire ──
  {
    id: 'A4-ms-paused-when-yielded',
    ids: ['A4', 'A7', 'A14'],
    note: 'MS honesto al ceder: el elemento está pausado → reportar paused (mentir = zombie A14)',
    check() {
      assert.equal(mediaSessionPlaybackState({
        userWantsPlay: true, yieldedFocus: true,
      }), 'paused');
    },
  },
  // ── A14: detección de pipeline muerto (no esperanza) ──
  {
    id: 'A14-detects-frozen-clock-with-buffer',
    ids: ['A14'],
    note: '!paused + buffer + reloj congelado ≥4.5s = pipeline cortado por Chrome',
    check() {
      assert.equal(isAudioPipelineDead({
        userWantsPlay: true, yieldedFocus: false, selfPause: false, ended: false,
        paused: false, currentTime: 120, readyState: 4, stallMs: 6000,
      }), true);
    },
  },
  {
    id: 'A14-detects-external-pause',
    ids: ['A14', 'A7'],
    note: 'pause externo en background = pipeline cortado (aunque el evento pause se pierda)',
    check() {
      assert.equal(isAudioPipelineDead({
        userWantsPlay: true, yieldedFocus: false, selfPause: false, ended: false,
        paused: true, currentTime: 120, readyState: 4, stallMs: 0,
      }), true);
    },
  },
  {
    id: 'A14-no-false-positive-healthy-playback',
    ids: ['A14'],
    note: 'reloj avanzando = sano, aunque el tick del timer se retrase',
    check() {
      assert.equal(isAudioPipelineDead({
        userWantsPlay: true, yieldedFocus: false, selfPause: false, ended: false,
        paused: false, currentTime: 120, readyState: 4, stallMs: 1500,
      }), false);
    },
  },
  {
    id: 'A14-no-false-positive-network-stall',
    ids: ['A14', 'A13'],
    note: 'sin buffer (readyState<3) = hambre de red, no pipeline muerto',
    check() {
      assert.equal(isAudioPipelineDead({
        userWantsPlay: true, yieldedFocus: false, selfPause: false, ended: false,
        paused: false, currentTime: 120, readyState: 2, stallMs: 30000,
      }), false);
    },
  },
  {
    id: 'A14-no-fire-when-yielded-or-paused-by-user',
    ids: ['A14', 'A7'],
    note: 'yield a IG o pausa del usuario: estados honestos, no muerte',
    check() {
      assert.equal(isAudioPipelineDead({
        userWantsPlay: true, yieldedFocus: true, selfPause: false, ended: false,
        paused: false, currentTime: 120, readyState: 4, stallMs: 60000,
      }), false);
      assert.equal(isAudioPipelineDead({
        userWantsPlay: false, yieldedFocus: false, selfPause: false, ended: false,
        paused: true, currentTime: 120, readyState: 4, stallMs: 60000,
      }), false);
      assert.equal(isAudioPipelineDead({
        userWantsPlay: true, yieldedFocus: false, selfPause: false, ended: true,
        paused: true, currentTime: 120, readyState: 4, stallMs: 60000,
      }), false);
    },
  },
  {
    id: 'A14-no-fire-while-track-starting',
    ids: ['A14', 'A12'],
    note: 'currentTime≈0 = pista arrancando (lo gestiona PLAY_FAILED, no el detector)',
    check() {
      assert.equal(isAudioPipelineDead({
        userWantsPlay: true, yieldedFocus: false, selfPause: false, ended: false,
        paused: false, currentTime: 0, readyState: 4, stallMs: 60000,
      }), false);
    },
  },
  {
    id: 'A1-force-reacquire-only-visible',
    ids: ['A1'],
    check() {
      assert.equal(canForceReacquire(false), false);
      assert.equal(canForceReacquire(true), true);
    },
  },
  {
    id: 'A13-external-pause-requires-intent',
    ids: ['A13'],
    check() {
      assert.equal(isExternalPause({
        selfPause: false, pendingFade: false, userWantsPlay: false, audioEnded: false,
      }), false);
      assert.equal(isExternalPause({
        selfPause: false, pendingFade: false, userWantsPlay: true, audioEnded: false,
      }), true);
    },
  },

  // ── Anti soft-recover ──
  {
    id: 'A7-no-hide-recover-delays',
    ids: ['A7', 'A11'],
    note: 'Nunca reintroducir soft-recover timers en hide',
    check() {
      assert.deepEqual(hideRecoverDelays(), []);
    },
  },
];

test('matriz de política audio: todos los escenarios A7–A13', () => {
  const failed = [];
  for (const s of scenarios) {
    try {
      s.check();
    } catch (e) {
      failed.push(`${s.id} [${(s.ids || []).join(',')}] ${s.note || ''}: ${e.message}`);
    }
  }
  assert.equal(
    failed.length,
    0,
    failed.length
      ? `Fallaron ${failed.length}/${scenarios.length} escenarios:\n- ${failed.join('\n- ')}`
      : '',
  );
});

test('matriz: cobertura mínima de IDs de regresión', () => {
  const covered = new Set(scenarios.flatMap((s) => s.ids || []));
  for (const id of ['A1', 'A4', 'A7', 'A10', 'A11', 'A12', 'A13']) {
    assert.ok(covered.has(id), `falta escenario que cubra ${id}`);
  }
});

test('A38 hidden yield never triggers JS play, including a delayed promise', async () => {
  const { initialState, reduce } = await import('../frontend/src/audio/audioMachine.js');
  let state = {...initialState(),trackId:'current',intent:'play',srcStatus:'ready'};
  for (const event of [{type:'DOC_HIDDEN'}, {type:'EXTERNAL_PAUSE',hidden:true}, {type:'PLAYING'}, {type:'PIPELINE_DEAD',hidden:true}]) {
    const result = reduce(state,event);
    assert.ok(!result.effects.some(e => e.type === 'play'));
    state = result.state;
  }
  assert.equal(state.focus,'yielded');
});
