import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  peekStreamUrl: vi.fn(() => null),
  peekPlaybackUrl: vi.fn(() => null),
  ensureStreamUrl: vi.fn(async () => '/api/stream-proxy?exp=1&sig=test'),
  // Never resolving keeps the queue plan publish out of the assertions.
  signQueue: vi.fn(() => new Promise(() => {})),
  isDirectPlaybackUrl: vi.fn(() => false),
  recordDirectPlaybackSuccess: vi.fn(() => false),
  streamUrl: vi.fn(() => '/api/stream-proxy'),
  recordHistory: vi.fn(async () => {}),
  updateNowPlaying: vi.fn(),
  saveTracks: vi.fn(async () => {}),
  warmStreamUrl: vi.fn(),
  radio: vi.fn(async () => []),
  upNext: vi.fn(async () => []),
}));

vi.mock('../api.js', () => ({ api: apiMock }));
vi.mock('../coverEnrich.js', () => ({ enrichCoverIfNeeded: vi.fn() }));
vi.mock('../audio/runAudioEffects.js', () => ({ runAudioEffects: vi.fn(), bumpAudioEpoch: vi.fn() }));

import { usePlaybackController } from '../hooks/usePlaybackController.js';
import { runAudioEffects } from '../audio/runAudioEffects.js';
import { useAudioResumeGuard } from '../hooks/useAudioResumeGuard.js';
import { useAudioElement } from '../hooks/useAudioElement.js';
import { useAudioErrorRecovery } from '../hooks/useAudioErrorRecovery.js';
import { useMediaSession } from '../hooks/useMediaSession.js';
import { persistAudioEvent } from '../playerSnapshot.js';
import { usePlayerStore } from '../store/playerStore.js';
import { useConnectionStore } from '../store/connectionStore.js';
import { initialState } from '../audio/audioMachine.js';
import { Media3Audio } from '../audio/Media3Audio.js';
import { makeTrack, resetStores, seedCatalog } from './uiFixtures.js';

function statePacket(over = {}) {
  return { event: 'state', ack: 1e9, trackId: 't1', index: 0, count: 1, positionMs: 0, durationMs: 200000,
    playWhenReady: true, playing: false, buffering: false, suppressed: false, ended: false,
    pauseReason: null, repeat: 'off', shuffle: false, hasNext: true, hasPrevious: false, url: null, ...over };
}

function setup({ intent = 'play' } = {}) {
  const track = makeTrack();
  const other = makeTrack({ id: 't2', title: 'Aerials' });
  seedCatalog([track, other]);
  usePlayerStore.getState().patchMachine({ ...initialState(), trackId: track.id, intent,
    livePosition: 32, sessionPosition: 32, srcStatus: 'ready' });
  usePlayerStore.setState({ track, time: 32, duration: 200, queue: [track.id, other.id],
    playing: intent === 'play', loadingAudio: false, playSrc: track.url, downloaded: new Set() });

  const send = vi.fn(() => true);
  const audio = new Media3Audio({ send,
    currentTrack: () => usePlayerStore.getState().getMachineState().trackId,
    describe: () => ({}), loadBlob: async () => null });
  audio.setAttribute('src', track.url);
  audio.play();
  audio.receive(statePacket({ trackId: track.id, positionMs: 32000, playWhenReady: true, playing: true }));

  const refs = Object.fromEntries([
    'selfPauseRef', 'playingRef', 'fadeRafRef', 'fadeSafetyRef', 'pendingFadeRef',
    'objUrlRef', 'radioRef', 'radioSeedRef', 'nextTrackActionRef', 'prevTrackActionRef',
    'sessionResumeRef', 'systemPausedRef', 'interruptPositionRef', 'interruptTrackIdRef',
    'reacquireInFlight', 'stuckCheckRef', 'bgLastCtRef', 'bgLastProgressRef',
  ].map(name => [name, { current: name === 'reacquireInFlight' ? false : null }]));
  refs.playingRef.current = intent === 'play';
  refs.bgLastProgressRef.current = Date.now();
  const setter = key => value => usePlayerStore.setState(s => ({
    [key]: typeof value === 'function' ? value(s[key]) : value,
  }));
  const onStallTimeout = vi.fn();
  const deps = {
    ...refs, account: { name: 'tester' }, audioRef: { current: audio },
    trackRef: { current: track }, queueRef: { current: [track.id, other.id] },
    mixSessionRef: { current: { label: null, used: new Set() } },
    track, queue: [track.id, other.id], playing: intent === 'play', vol: 1, shuffle: false,
    quality: 'high', backendDown: false, downloaded: new Set(),
    playErrorRef: { current: { id: null, n: 0 } }, consecutiveFailsRef: { current: 0 },
    setTrack: setter('track'), setPlaying: setter('playing'), setTime: setter('time'),
    setPlaySrc: setter('playSrc'), setLoadingAudio: setter('loadingAudio'),
    setMediaInterrupted: setter('mediaInterrupted'), setQueue: setter('queue'),
    setRecent: vi.fn(), setPlayingFrom: vi.fn(), showToast: vi.fn(),
    recordPlayStat: vi.fn(), setMediaSessionState: vi.fn(),
  };
  const hook = renderHook(() => {
    const controller = usePlaybackController(deps);
    useAudioResumeGuard({ audioRef: deps.audioRef, authed: true,
      playingRef: refs.playingRef, selfPauseRef: refs.selfPauseRef,
      systemPausedRef: refs.systemPausedRef, reacquireInFlight: refs.reacquireInFlight,
      lastTimeRef: { current: 0 }, stuckCheckRef: refs.stuckCheckRef,
      bgLastCtRef: refs.bgLastCtRef, bgLastProgressRef: refs.bgLastProgressRef,
      vol: 1, getMachine: controller.getMachine, dispatchAudio: controller.dispatchAudio,
      onStallTimeout, playErrorRef: deps.playErrorRef });
    return controller;
  });
  audio.addEventListener('nativestate', e => hook.result.current.reconcileNative(e.detail));
  return { ...hook, audio, send, track, other, deps, onStallTimeout };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android VelocityAndroid/3.48.0');
  apiMock.ensureStreamUrl.mockClear();
  apiMock.signQueue.mockClear();
  resetStores();
});
afterEach(() => {
  cleanup();
  useConnectionStore.getState().setManualOffline(false, false);
  usePlayerStore.getState().setPolicyEffectCtx(null);
  usePlayerStore.getState().patchMachine(initialState());
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('leaves native clocks alone past both watchdog budgets while hidden', async () => {
  const { onStallTimeout, audio } = setup();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(onStallTimeout).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(onStallTimeout).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().getMachineState()).toMatchObject({ intent: 'play', focus: 'own' });
    expect(usePlayerStore.getState().playing).toBe(true);
    expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
    expect(audio.currentTime).toBe(32);
  } finally { delete document.visibilityState; }
});

it('adopts a native auto-advance without issuing a single device command', () => {
  const { audio, send, other } = setup();
  const before = send.mock.calls.length;
  const url = location.origin + '/api/stream-proxy?exp=1&sig=t2';
  act(() => audio.receive(statePacket({ trackId: other.id, url, positionMs: 58000,
    durationMs: 170000, playWhenReady: true, playing: true })));
  expect(usePlayerStore.getState().getMachineState()).toMatchObject({ trackId: other.id, intent: 'play', srcStatus: 'ready' });
  expect(usePlayerStore.getState().track.id).toBe(other.id);
  expect(usePlayerStore.getState().playing).toBe(true);
  expect(usePlayerStore.getState().time).toBe(58);
  expect(send.mock.calls.length).toBe(before);
  expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
});

it('mirrors a remote user pause as an honest pause, never a focus loss', () => {
  const { audio } = setup();
  act(() => audio.receive(statePacket({ playWhenReady: false, playing: false,
    pauseReason: 'user', positionMs: 32000 })));
  expect(usePlayerStore.getState().getMachineState()).toMatchObject({ intent: 'pause', focus: 'own' });
  expect(usePlayerStore.getState().playing).toBe(false);
});

it('anchors an external focus loss as an interruption that resumes on return', () => {
  const { audio } = setup();
  act(() => audio.receive(statePacket({ playWhenReady: false, playing: false, suppressed: true,
    pauseReason: 'focus-loss', positionMs: 32000 })));
  expect(usePlayerStore.getState().getMachineState()).toMatchObject({ intent: 'play', focus: 'yielded', yieldPosition: 32 });
  expect(usePlayerStore.getState().mediaInterrupted).toBe(true);
  expect(usePlayerStore.getState().playing).toBe(true);
});

it.each(['focus-loss','user'])('waits for a fresh sync before handling %s on return', async pauseReason => {
  const { audio, send } = setup();
  const real = await vi.importActual('../audio/runAudioEffects.js');
  runAudioEffects.mockImplementation(real.runAudioEffects);
  try {
    const paused = statePacket({ playWhenReady:false, playing:false, pauseReason:'focus-loss', positionMs:32000 });
    act(() => audio.receive(paused));
    send.mockClear();
    act(() => window.dispatchEvent(new Event('focus')));
    const sync = send.mock.calls.at(-1)[0];
    expect(sync.op).toBe('sync');
    act(() => audio.receive({...paused,ack:sync.seq-1}));
    expect(send.mock.calls.map(([p])=>p.op)).toEqual(['sync']);
    await act(async () => audio.receive({...paused,pauseReason,ack:sync.seq,session:audio.session}));
    expect(send.mock.calls.map(([p])=>p.op)).toEqual(pauseReason === 'user' ? ['sync'] : ['sync','play']);
    expect(usePlayerStore.getState().getMachineState()).toMatchObject({
      intent:pauseReason === 'user' ? 'pause' : 'play', focus:'own',
    });
  } finally { runAudioEffects.mockReset(); }
});

it('moves a user skip onto the native timeline without resolving anything JS-side', () => {
  const { audio, send, result, track } = setup();
  const before = send.mock.calls.length;
  act(() => { result.current.next(); });
  expect(send.mock.calls.length).toBe(before + 1);
  expect(send.mock.calls.at(-1)[0].op).toBe('next');
  expect(usePlayerStore.getState().getMachineState().trackId).toBe(track.id);
  expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
});

it('rewinds through the native timeline on prev and restarts the item when it cannot', () => {
  const { audio, send, result } = setup();
  const before = send.mock.calls.length;
  act(() => { result.current.prev(); });
  expect(send.mock.calls.length).toBe(before + 1);
  expect(send.mock.calls.at(-1)[0].op).toBe('prev');
  // A device without native state falls back to a JS rewind of the same item.
  audio.nativeState = null;
  act(() => { result.current.prev(); });
  expect(usePlayerStore.getState().getMachineState()).toMatchObject({ intent: 'play' });
  expect(usePlayerStore.getState().time).toBe(0);
});

it('adopts live native playback over a paused hydrated blob and adopts paused cold states', () => {
  const { audio, other } = setup({ intent: 'pause' });
  const t3 = makeTrack({ id: 't3', title: 'Chop Suey' });
  seedCatalog([t3]);
  // Simulate cold hydration of a downloaded blob with intent='pause', opened=false.
  audio.reset();
  audio.id = 't1';
  audio.source = 'blob:' + location.origin + '/hydrated';
  audio.opened = false;
  usePlayerStore.getState().patchMachine({ ...initialState(), trackId: 't1', intent: 'pause', srcStatus: 'ready' });
  act(() => audio.receive(statePacket({ trackId: t3.id, positionMs: 44000, durationMs: 210000, playWhenReady: true, playing: true })));
  expect(usePlayerStore.getState().track.id).toBe(t3.id);
  expect(usePlayerStore.getState().playing).toBe(true);
  expect(usePlayerStore.getState().time).toBe(44);

  // Cold reconnect with empty device.source also adopts paused focus-loss state.
  audio.reset();
  usePlayerStore.getState().patchMachine({ ...initialState(), trackId: null, intent: 'pause', srcStatus: 'none' });
  act(() => audio.receive(statePacket({ trackId: other.id, positionMs: 12000, playWhenReady: false, playing: false, pauseReason: 'focus-loss' })));
  expect(usePlayerStore.getState().track.id).toBe(other.id);
  expect(usePlayerStore.getState().getMachineState()).toMatchObject({ focus: 'yielded', yieldPosition: 12 });
});

it('keeps adopted offline-audio tracks alive when manual offline is enabled and avoids blind skip on mixed queues', () => {
  const { audio, send, track, other, result } = setup();
  audio.adopt({ trackId: track.id, url: null, positionMs: 10000, playWhenReady: true });
  expect(audio.source).toBe('/offline-audio/' + track.id);
  act(() => useConnectionStore.getState().setManualOffline(true, false));
  expect(usePlayerStore.getState().getMachineState().srcStatus).toBe('ready');

  // With mixed queue [t1 (downloaded), t2 (online)], offline next()/prev() must not call blind native skip().
  const t3 = makeTrack({ id: 't3', title: 'Local Three' });
  seedCatalog([t3]);
  usePlayerStore.setState({ downloaded: new Set([track.id, t3.id]), queue: [track.id, other.id, t3.id] });
  audio.nativeState = statePacket({ trackId: track.id, hasNext: true, hasPrevious: true, positionMs: 1000 });
  audio.position = 1;
  send.mockClear();
  act(() => { result.current.next(); });
  expect(send.mock.calls.some(c => c[0].op === 'next')).toBe(false);
  expect(usePlayerStore.getState().getMachineState().trackId).toBe(t3.id);
  send.mockClear();
  act(() => { result.current.prev(); });
  expect(send.mock.calls.some(c => c[0].op === 'prev')).toBe(false);
});

it('resolves foreground yielded+paused+ended deadlock while preserving background A7', () => {
  const track = makeTrack();
  const endedCalls = [];
  const dispatched = [];
  const audio = Object.assign(new EventTarget(), {
    paused: true, ended: true, readyState: 4, currentTime: 200, duration: 200,
    getAttribute: () => track.url, currentSrc: new URL(track.url, location.href).href,
  });
  const ref = { current: audio };
  const hook = renderHook(() => useAudioElement({
    audioRef: ref, effectCtxRef: { current: {} },
    systemPausedRef: { current: true }, selfPauseRef: { current: false }, playingRef: { current: true },
    pendingFadeRef: { current: false }, trackRef: { current: track },
    playErrorRef: { current: { id: null, n: 0 } }, consecutiveFailsRef: { current: 0 },
    sustainedPlayRef: { current: false }, bgLastProgressRef: { current: 0 },
    mediaInterrupted: true, loadingAudio: false, playing: true, vol: 1, quality: 'high',
    setTime: vi.fn(), setDur: vi.fn(), setTrack: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(),
    getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'yielded', srcStatus: 'ready', pendingGestureResume: false }),
    dispatchAudio: e => dispatched.push(e),
    applySessionResume: vi.fn(), restoreInterruptPosition: vi.fn(),
    fadeInAudio: vi.fn(), setMediaSessionState: vi.fn(),
    onTrackEnded: () => endedCalls.push('ended'),
  }));
  // Background: A7 holds — stale ended while paused & yielded is ignored.
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  try {
    hook.result.current.onEnded();
    expect(endedCalls).toEqual([]);
  } finally { delete document.visibilityState; }
  // Foreground: natural end advances instead of deadlocking.
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  try {
    hook.result.current.onEnded();
    expect(endedCalls).toEqual(['ended']);
    expect(dispatched).toContainEqual({ type: 'ENDED' });
  } finally { delete document.visibilityState; }
});

it('keeps MediaSession untouched under Media3 and calls sync on focus/pageshow', () => {
  const setActionHandler = vi.fn();
  const setPositionState = vi.fn();
  const mediaSession = { playbackState: 'none', setActionHandler, setPositionState };
  Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: mediaSession });
  const audio = { native: true, sync: vi.fn(() => true), duration: 200, currentTime: 10, paused: false };
  const ref = { current: audio };
  renderHook(() => {
    useMediaSession({
      track: makeTrack(), playing: true, dur: 200, vol: 1, mediaInterrupted: false,
      interruptPositionRef: { current: null }, audioRef: ref,
      ctlRef: { current: null }, nextTrackActionRef: { current: null }, prevTrackActionRef: { current: null },
    });
    useAudioResumeGuard({
      audioRef: ref, authed: true, playingRef: { current: true }, selfPauseRef: { current: false },
      systemPausedRef: { current: false }, reacquireInFlight: { current: false },
      lastTimeRef: { current: 0 }, stuckCheckRef: { current: null },
      bgLastCtRef: { current: 0 }, bgLastProgressRef: { current: 0 },
      vol: 1, getMachine: () => ({ intent: 'play', focus: 'own', srcStatus: 'ready', trackId: 't1' }),
      dispatchAudio: vi.fn(), onStallTimeout: vi.fn(), playErrorRef: { current: {} },
    });
  });
  expect(setActionHandler).not.toHaveBeenCalled();
  expect(setPositionState).not.toHaveBeenCalled();
  expect(mediaSession.playbackState).toBe('none');
  window.dispatchEvent(new Event('focus'));
  window.dispatchEvent(new Event('pageshow'));
  expect(audio.sync).toHaveBeenCalledTimes(2);
});

it('keeps waiting stall deadline for legacy AndroidAudio 3.47.1 without firing PIPELINE_DEAD', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android VelocityAndroid/3.47.1');
  const audio = Object.assign(new EventTarget(), {
    paused: false, ended: false, seeking: false, readyState: 1, currentTime: 0, error: null,
    getAttribute: () => '/api/stream-proxy?startupMs=5000',
    currentSrc: location.origin + '/api/stream-proxy?startupMs=5000',
  });
  const onStallTimeout = vi.fn();
  const dispatchAudio = vi.fn();
  renderHook(() => useAudioResumeGuard({
    audioRef: { current: audio }, authed: true, playingRef: { current: true }, selfPauseRef: { current: false },
    systemPausedRef: { current: false }, reacquireInFlight: { current: false },
    lastTimeRef: { current: 0 }, stuckCheckRef: { current: null },
    bgLastCtRef: { current: 0 }, bgLastProgressRef: { current: 0 },
    vol: 1, getMachine: () => ({ intent: 'play', focus: 'own', srcStatus: 'ready', trackId: 't1' }),
    dispatchAudio, onStallTimeout, playErrorRef: { current: {} },
  }));
  await act(async () => {
    audio.dispatchEvent(new Event('waiting'));
    await vi.advanceTimersByTimeAsync(6000);
  });
  expect(onStallTimeout).toHaveBeenCalledWith(expect.objectContaining({ kind: 'stall' }));
  expect(dispatchAudio).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'PIPELINE_DEAD' }));
});

it('allows A41 offline fallback when Media3 reports a final network error while offline', () => {
  const track = makeTrack();
  usePlayerStore.setState({ track, queue: [track.id, 't2'], downloaded: new Set(['t2']) });
  const audio = {
    native: true, paused: true, ended: false, readyState: 0,
    error: { code: 2, nativeCode: 'ERROR_CODE_IO_NETWORK_CONNECTION_FAILED', message: 'net', final: true },
    getAttribute: () => '/api/stream-proxy?id=t1',
    currentSrc: location.origin + '/api/stream-proxy?id=t1',
  };
  const next = vi.fn(() => true);
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
  try {
    const { result } = renderHook(() => useAudioErrorRecovery({
      audioRef: { current: audio }, effectCtxRef: { current: {} },
      selfPauseRef: { current: false }, playingRef: { current: true }, trackRef: { current: track },
      playErrorRef: { current: { id: track.id, n: 0 } }, consecutiveFailsRef: { current: 0 },
      track, queue: [track.id, 't2'], quality: 'high',
      getPlayerState: usePlayerStore.getState,
      getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'own', srcStatus: 'ready' }),
      dispatchAudio: vi.fn(), setTrack: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(),
      showToast: vi.fn(), next, allowOfflineAdvance: true,
    }));
    result.current.handleAudioError({});
    expect(next).toHaveBeenCalledWith({ automatic: true, offlineOnly: true });
  } finally { delete navigator.onLine; }
});

it('persists player snapshot on NATIVE_ADOPT', () => {
  const track = makeTrack({ id: 't9' });
  usePlayerStore.setState({ track, queue: ['t9'], time: 55, duration: 180 });
  usePlayerStore.getState().patchMachine({ ...initialState(), trackId: 't9', intent: 'play', livePosition: 55, srcStatus: 'ready' });
  localStorage.removeItem('velocity.player');
  persistAudioEvent(usePlayerStore, null, { type: 'NATIVE_ADOPT' });
  const saved = JSON.parse(localStorage.getItem('velocity.player') || 'null');
  expect(saved?.track?.id).toBe('t9');
  expect(saved?.t).toBe(55);
});
