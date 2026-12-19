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
import { useAudioResumeGuard } from '../hooks/useAudioResumeGuard.js';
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
