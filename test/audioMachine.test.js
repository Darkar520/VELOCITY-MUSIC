/**
 * TDD: máquina de estados de audio — reduce puro.
 * App.jsx no se toca en estos tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initialState,
  reduce,
  selectPlaySync,
} from '../frontend/src/audio/audioMachine.js';

function effectsOfType(effects, type) {
  return (effects || []).filter((e) => e.type === type);
}

function hasEffect(effects, type) {
  return effectsOfType(effects, type).length > 0;
}

function reduceAll(state, events) {
  let s = state;
  let all = [];
  for (const ev of events) {
    const out = reduce(s, ev);
    s = out.state;
    all = all.concat(out.effects || []);
  }
  return { state: s, effects: all };
}

// ── initial ──

test('A25: late PLAYING cannot override pause or yielded focus', () => {
  for (const patch of [{ intent: 'pause' }, { intent: 'play', focus: 'yielded' }]) {
    const s = { ...initialState(), trackId: 'a', srcStatus: 'ready', ...patch };
    assert.deepEqual(reduce(s, { type: 'PLAYING', trackId: 'a', position: 42 }), { state: s, effects: [] });
  }
});

test('initialState: pausado, sin yield, sin src', () => {
  const s = initialState();
  assert.equal(s.intent, 'pause');
  assert.equal(s.focus, 'own');
  assert.equal(s.trackId, null);
  assert.equal(s.sessionPosition, null);
  assert.equal(s.yieldPosition, null);
  assert.equal(s.srcStatus, 'none');
});

// ── A7 EXTERNAL_PAUSE ──

test('A7: EXTERNAL_PAUSE hidden + intent play → yield + pause + MS paused', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    focus: 'own',
    trackId: 'ig-track',
    livePosition: 42,
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, {
    type: 'EXTERNAL_PAUSE',
    hidden: true,
    selfPause: false,
    position: 42,
  });
  assert.equal(state.focus, 'yielded');
  assert.equal(state.intent, 'play', 'intención de usuario se mantiene');
  assert.equal(state.yieldPosition, 42);
  assert.equal(state.yieldTrackId, 'ig-track');
  assert.ok(hasEffect(effects, 'pause'));
  // MS honesto: el elemento ESTÁ pausado tras ceder → reportar 'paused'.
  // (Mentir 'playing' aquí fue el zombie A14: notificación avanzando en silencio.)
  const ms = effectsOfType(effects, 'mediaSession')[0];
  assert.ok(ms);
  assert.equal(ms.state, 'paused');
  assert.equal(selectPlaySync(state, { visible: false }), 'noop');
});

test('A7: EXTERNAL_PAUSE visible → no yield (ducking)', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    focus: 'own',
    trackId: 't1',
    livePosition: 10,
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, {
    type: 'EXTERNAL_PAUSE',
    hidden: false,
    selfPause: false,
    position: 10,
  });
  assert.equal(state.focus, 'own');
  assert.equal(state.yieldPosition, null);
  // soft kick en foreground: un play
  assert.ok(hasEffect(effects, 'play'), 'foreground ducking → soft play');
});

test('A7: EXTERNAL_PAUSE selfPause → no-op de yield', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    focus: 'own',
    trackId: 't1',
    livePosition: 5,
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, {
    type: 'EXTERNAL_PAUSE',
    hidden: true,
    selfPause: true,
    position: 5,
  });
  assert.equal(state.focus, 'own');
  assert.ok(!hasEffect(effects, 'pause') || effects.length === 0);
});

// ── A14 PIPELINE_DEAD (zombie silencioso detectado) ──

test('A14: PIPELINE_DEAD hidden + intent play → yield honesto + pause + MS paused', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    focus: 'own',
    trackId: 'zombie-track',
    livePosition: 77,
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, {
    type: 'PIPELINE_DEAD',
    hidden: true,
    position: 77,
  });
  assert.equal(state.focus, 'yielded');
  assert.equal(state.intent, 'play', 'intención se mantiene para reanudar al volver');
  assert.equal(state.yieldPosition, 77, 'ancla A10 para reanudar en el mismo segundo');
  assert.equal(state.yieldTrackId, 'zombie-track');
  assert.equal(state.livePosition, 77);
  assert.ok(hasEffect(effects, 'pause'), 'pausar el elemento zombie (dejar de fingir)');
  const ms = effectsOfType(effects, 'mediaSession')[0];
  assert.ok(ms, 'Media Session debe reflejar la realidad');
  assert.equal(ms.state, 'paused');
  assert.equal(ms.position, 77);
  const sync = effectsOfType(effects, 'syncReact')[0];
  assert.ok(sync && sync.patch.mediaInterrupted === true);
  // Tras el yield, oculto no se pelea (A7)…
  assert.equal(selectPlaySync(state, { visible: false }), 'noop');
  // …y al volver, DOC_VISIBLE reanuda desde el ancla.
  const back = reduce(state, { type: 'DOC_VISIBLE', currentTime: 77 });
  assert.equal(back.state.focus, 'own');
  assert.ok(hasEffect(back.effects, 'play'));
});

test('A14: PIPELINE_DEAD visible → soft re-assert play, sin yield', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    focus: 'own',
    trackId: 't1',
    livePosition: 10,
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, {
    type: 'PIPELINE_DEAD',
    hidden: false,
    position: 10,
  });
  assert.equal(state.focus, 'own', 'en foreground no se cede el foco');
  assert.equal(state.yieldPosition, null);
  assert.ok(hasEffect(effects, 'play'));
  assert.ok(!hasEffect(effects, 'pause'));
  assert.equal(effectsOfType(effects, 'mediaSession').length, 0);
});

test('A14: PIPELINE_DEAD sin intent play o ya yielded → no-op', () => {
  const pausedBase = { ...initialState(), intent: 'pause', trackId: 't1', srcStatus: 'ready' };
  const r1 = reduce(pausedBase, { type: 'PIPELINE_DEAD', hidden: true, position: 5 });
  assert.equal(r1.state.focus, 'own');
  assert.equal(r1.effects.length, 0);

  const yieldedBase = {
    ...initialState(),
    intent: 'play',
    focus: 'yielded',
    trackId: 't1',
    yieldPosition: 30,
    yieldTrackId: 't1',
    srcStatus: 'ready',
  };
  const r2 = reduce(yieldedBase, { type: 'PIPELINE_DEAD', hidden: true, position: 30 });
  assert.equal(r2.state.focus, 'yielded');
  assert.equal(r2.state.yieldPosition, 30, 'no pisar el ancla original');
  assert.equal(r2.effects.length, 0);
});

// ── A11 next / TRACK_SET / STREAM_READY ──

test('A11: TRACK_SET limpia anclas; STREAM_READY + intent play emite play aunque (lógica) hidden', () => {
  const { state, effects } = reduceAll(initialState(), [
    {
      type: 'TRACK_SET',
      trackId: 'next-song',
      intent: 'play',
    },
    {
      type: 'STREAM_READY',
      trackId: 'next-song',
      url: '/api/stream-proxy?exp=9999999999&sig=abc',
    },
  ]);
  assert.equal(state.trackId, 'next-song');
  assert.equal(state.intent, 'play');
  assert.equal(state.focus, 'own');
  assert.equal(state.sessionPosition, null);
  assert.equal(state.yieldPosition, null);
  assert.equal(state.srcStatus, 'ready');
  assert.ok(hasEffect(effects, 'setSrc'));
  assert.ok(hasEffect(effects, 'seek'));
  assert.equal(effectsOfType(effects, 'seek')[0].position, 0);
  assert.ok(hasEffect(effects, 'play'));
  assert.equal(selectPlaySync(state, { visible: false }), 'soft-play');
});

// ── Anti-race: no clavar mitad de canción / pista anterior ──

test('TRACK_SET emite clearSrc y STREAM_READY tras TRACK_SET busca 0 aunque live esté contaminado', () => {
  // Simula: canción A en 120s → click en B → PLAYING residual no debe clavar B a 120.
  let { state, effects } = reduce(
    {
      ...initialState(),
      intent: 'play',
      trackId: 'song-a',
      livePosition: 120,
      sessionPosition: 120,
      srcStatus: 'ready',
    },
    { type: 'TRACK_SET', trackId: 'song-b', intent: 'play' },
  );
  assert.ok(hasEffect(effects, 'clearSrc'), 'debe cortar src de la pista anterior');
  assert.equal(state.livePosition, 0);
  assert.equal(state.sessionPosition, null);
  assert.equal(state.srcStatus, 'none');

  // Contaminación residual (bug histórico): PLAYING del <audio> viejo
  const polluted = reduce(state, { type: 'PLAYING', position: 120, trackId: 'song-a' });
  assert.equal(polluted.state.livePosition, 0, 'PLAYING de otra pista se ignora');
  assert.equal(polluted.state.srcStatus, 'none');

  const polluted2 = reduce(state, { type: 'PLAYING', position: 99 });
  assert.equal(polluted2.state.livePosition, 0, 'PLAYING con src none se ignora');

  // Forzar livePosition sucio (como si un race lo hubiera escrito) + src none
  const dirty = { ...state, livePosition: 120, sessionPosition: null };
  const ready = reduce(dirty, {
    type: 'STREAM_READY',
    trackId: 'song-b',
    url: '/api/stream-proxy?exp=999&sig=x',
  });
  // srcStatus none → seek 0 aunque live sea 120
  const seeks = effectsOfType(ready.effects, 'seek');
  assert.ok(seeks.some((s) => s.position === 0), 'nueva pista arranca en 0');
  assert.ok(!seeks.some((s) => s.position === 120), 'no clavar minuto 2 de la anterior');
  assert.ok(hasEffect(ready.effects, 'play'));
});

test('STREAM_READY mid-play (src stale) conserva livePosition para re-sign', () => {
  const { effects } = reduce(
    {
      ...initialState(),
      intent: 'play',
      trackId: 'same',
      livePosition: 42,
      srcStatus: 'stale',
    },
    {
      type: 'STREAM_READY',
      trackId: 'same',
      url: '/api/stream-proxy?exp=999&sig=y',
    },
  );
  const seeks = effectsOfType(effects, 'seek');
  assert.ok(seeks.some((s) => s.position === 42), 're-sign mantiene posición');
});

// ── A10 seek ──

test('A10: USER_SEEK limpia yield y session; emite seek', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    trackId: 't1',
    sessionPosition: 50,
    yieldPosition: 40,
    yieldTrackId: 't1',
    livePosition: 40,
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, { type: 'USER_SEEK', position: 0 });
  assert.equal(state.sessionPosition, null);
  assert.equal(state.yieldPosition, null);
  assert.equal(state.yieldTrackId, null);
  assert.equal(state.livePosition, 0);
  assert.ok(hasEffect(effects, 'seek'));
  assert.equal(effectsOfType(effects, 'seek')[0].position, 0);
});

// ── A12 hydrate + USER_PLAY ──

test('A12: HYDRATE con posición y URL stale → pause, session, clearSrc, no play', () => {
  const { state, effects } = reduce(initialState(), {
    type: 'HYDRATE',
    trackId: 'rob-zombie',
    position: 50,
    urlFresh: false,
  });
  assert.equal(state.intent, 'pause');
  assert.equal(state.trackId, 'rob-zombie');
  assert.equal(state.sessionPosition, 50);
  assert.equal(state.srcStatus, 'stale');
  assert.ok(hasEffect(effects, 'clearSrc'));
  assert.ok(!hasEffect(effects, 'play'));
  assert.ok(!hasEffect(effects, 'ensureStream'));
});

test('A12: USER_PLAY tras hydrate → ensureStream; STREAM_READY seek session + play', () => {
  let { state } = reduce(initialState(), {
    type: 'HYDRATE',
    trackId: 'rob-zombie',
    position: 50,
    urlFresh: false,
  });
  let out = reduce(state, { type: 'USER_PLAY' });
  state = out.state;
  assert.equal(state.intent, 'play');
  assert.ok(hasEffect(out.effects, 'ensureStream'));
  assert.ok(!hasEffect(out.effects, 'play'), 'aún no play sin stream');

  out = reduce(state, {
    type: 'STREAM_READY',
    trackId: 'rob-zombie',
    url: '/api/stream-proxy?exp=9999999999&sig=x',
  });
  assert.equal(out.state.srcStatus, 'ready');
  assert.ok(hasEffect(out.effects, 'setSrc'));
  const seeks = effectsOfType(out.effects, 'seek');
  assert.ok(seeks.some((s) => s.position === 50), 'seek a session 50');
  assert.ok(hasEffect(out.effects, 'play'));
});

test('A47: a rejected ready resource delegates recovery without mounting the cached URL again', () => {
  const s = {...initialState(),trackId:'B',intent:'play',srcStatus:'ready',livePosition:12};
  const step = reduce(s,{type:'PLAY_FAILED',reason:'NotSupportedError'});
  assert.deepEqual(step.effects,[{type:'recoverSource',trackId:'B'}]);
  assert.deepEqual(step.state,s);
  assert.deepEqual(reduce({...s,srcStatus:'none'},{type:'PLAY_FAILED'}).effects,[]);
});

// ── A13 PLAY_FAILED sin intent ──

test('A13: PLAY_FAILED con intent pause → clearSrc si stale, no play', () => {
  const base = {
    ...initialState(),
    intent: 'pause',
    trackId: 't1',
    srcStatus: 'stale',
  };
  const { state, effects } = reduce(base, { type: 'PLAY_FAILED', reason: 'error' });
  assert.equal(state.intent, 'pause');
  assert.ok(hasEffect(effects, 'clearSrc') || state.srcStatus === 'none' || hasEffect(effects, 'syncReact'));
  assert.ok(!hasEffect(effects, 'play'));
  assert.ok(!hasEffect(effects, 'ensureStream'));
});

test('A13: fallo pausado conserva posición para el siguiente Play explícito', () => {
  const base = {
    ...initialState(),
    intent: 'pause',
    trackId: 't1',
    srcStatus: 'ready',
  };
  const failed = reduce(base, { type: 'PLAY_FAILED', reason: 'stale', position: 32 });
  assert.equal(failed.state.intent, 'pause');
  assert.equal(failed.state.srcStatus, 'none');
  assert.equal(failed.state.livePosition, 32);
  assert.equal(failed.state.sessionPosition, 32);
  assert.ok(hasEffect(failed.effects, 'clearSrc'));
  assert.ok(!hasEffect(failed.effects, 'play'));
  assert.ok(!hasEffect(failed.effects, 'ensureStream'));

  const resumed = reduce(failed.state, { type: 'USER_PLAY' });
  assert.ok(hasEffect(resumed.effects, 'ensureStream'));
  const ready = reduce(resumed.state, {
    type: 'STREAM_READY', trackId: 't1', url: '/api/stream-proxy?signed',
  });
  assert.equal(effectsOfType(ready.effects, 'seek')[0].position, 32);
});

// ── DOC_VISIBLE resume after yield ──

test('A4/A7: DOC_VISIBLE con yield + intent play → clear yield, seek ancla, play', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    focus: 'yielded',
    trackId: 't1',
    yieldPosition: 33,
    yieldTrackId: 't1',
    livePosition: 1,
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, {
    type: 'DOC_VISIBLE',
    currentTime: 1,
  });
  assert.equal(state.focus, 'own');
  assert.ok(hasEffect(effects, 'seek') || hasEffect(effects, 'play'));
  assert.ok(hasEffect(effects, 'play'));
  const seek = effectsOfType(effects, 'seek')[0];
  if (seek) assert.equal(seek.position, 33);
});

// ── USER_PAUSE ──

test('A34: clearing the previous track cannot yield or transfer its clock to the next', () => {
  let state = { ...initialState(), intent: 'play', trackId: 'old', srcStatus: 'ready', livePosition: 142 };
  state = reduce(state, { type: 'TRACK_SET', trackId: 'next', intent: 'play' }).state;
  for (const event of [
    { type: 'EXTERNAL_PAUSE', hidden: true, position: 142 },
    { type: 'DOC_HIDDEN', position: 142 },
  ]) state = reduce(state, event).state;
  assert.equal(state.focus, 'own');
  assert.equal(state.livePosition, 0);
  assert.equal(state.yieldPosition, null);
  const ready = reduce(state, { type: 'STREAM_READY', trackId: 'next', url: 'blob:next' });
  assert.ok(ready.effects.some(e => e.type === 'play'));
  assert.deepEqual(effectsOfType(ready.effects, 'seek'), [{ type: 'seek', position: 0 }]);
});

test('USER_PAUSE: intent pause, focus own, pause effect, no yield anchors', () => {
  const base = {
    ...initialState(),
    intent: 'play',
    focus: 'yielded',
    trackId: 't1',
    yieldPosition: 20,
    yieldTrackId: 't1',
    srcStatus: 'ready',
  };
  const { state, effects } = reduce(base, { type: 'USER_PAUSE' });
  assert.equal(state.intent, 'pause');
  assert.equal(state.focus, 'own');
  assert.equal(state.yieldPosition, null);
  assert.ok(hasEffect(effects, 'pause'));
  assert.ok(!hasEffect(effects, 'play'));
});

// ── selectPlaySync integration ──

test('selectPlaySync: yielded+hidden=noop; own+hidden+play+ready=soft-play', () => {
  assert.equal(
    selectPlaySync(
      { intent: 'play', focus: 'yielded', srcStatus: 'ready' },
      { visible: false },
    ),
    'noop',
  );
  assert.equal(
    selectPlaySync(
      { intent: 'play', focus: 'own', srcStatus: 'ready' },
      { visible: false },
    ),
    'soft-play',
  );
  assert.equal(
    selectPlaySync(
      { intent: 'play', focus: 'own', srcStatus: 'none' },
      { visible: true },
    ),
    'noop',
  );
  assert.equal(
    selectPlaySync(
      { intent: 'pause', focus: 'own', srcStatus: 'ready' },
      { visible: true },
    ),
    'pause',
  );
});

test('A38 grants only native recovery for the current ready resource, never a stale JS play', () => {
  const active = {...initialState(),trackId:'a',intent:'play',srcStatus:'ready'};
  const hidden = reduce(active,{type:'DOC_HIDDEN',position:20}).state;
  const yielded = reduce(hidden,{type:'EXTERNAL_PAUSE',position:20,hidden:true}).state;
  assert.equal(yielded.focus,'yielded');
  for (const event of [{type:'PLAYING'}, {type:'PLAYING',source:'native',trackId:'other'}])
    assert.deepEqual(reduce(yielded,event).effects,[]);
  const resumed = reduce(yielded,{type:'PLAYING',source:'native',trackId:'a',position:20});
  assert.equal(resumed.state.focus,'own');
  assert.equal(resumed.state.yieldPosition,null);
  assert.equal(resumed.state.yieldTrackId,null);
  assert.ok(resumed.effects.some(e => e.type === 'mediaSession' && e.state === 'playing'));
  assert.ok(!hasEffect(resumed.effects,'play'));
  const manual = reduce(yielded,{type:'USER_PLAY'});
  assert.equal(manual.state.yieldPosition,null);
  assert.equal(manual.state.yieldTrackId,null);
  const visible = reduce(yielded,{type:'DOC_VISIBLE',currentTime:0});
  const waiting = reduce(visible.state,{type:'GESTURE_REQUIRED',position:20}).state;
  assert.equal(waiting.pendingGestureResume,true);
  assert.equal(waiting.sessionPosition,20);
  assert.equal(waiting.intent,'play');
  assert.deepEqual(reduce(waiting,{type:'DOC_VISIBLE'}).effects,[]);
  assert.equal(reduce(waiting,{type:'USER_PLAY'}).state.pendingGestureResume,false);
  const stale = reduce(yielded,{type:'STREAM_STALE'}).state;
  const refresh = reduce(stale,{type:'DOC_VISIBLE'});
  assert.ok(hasEffect(refresh.effects,'ensureStream'));
  assert.equal(refresh.state.sessionPosition,20);
});

test('A41: a valid end does not replay the old resource when starting a temporary download', () => {
  const previous = {...initialState(),trackId:'remote',intent:'play',srcStatus:'ready',livePosition:160};
  const end = reduce(previous,{type:'ENDED'});
  assert.equal(end.state.intent,'pause');
  assert.equal(hasEffect(end.effects,'play'),false);
  const local = reduce(end.state,{type:'TRACK_SET',trackId:'download',intent:'play'});
  assert.equal(local.state.livePosition,0);
  assert.deepEqual(effectsOfType(local.effects,'ensureStream'),[{type:'ensureStream',trackId:'download'}]);
  assert.equal(hasEffect(local.effects,'play'),false);
});
