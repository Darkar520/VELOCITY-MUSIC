import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ blob: vi.fn(), peek: vi.fn(), ensure: vi.fn(), offlineCompatible: vi.fn() }));
vi.mock('../../audio/playbackFormat.js', () => ({ canUseOfflineAudio: mocks.offlineCompatible }));
vi.mock('../../api.js', () => ({ api: {
  peekStreamUrl: mocks.peek, peekPlaybackUrl: mocks.peek, ensureStreamUrl: mocks.ensure, streamUrl: () => '/api/unsigned',
  warmStreamUrl: vi.fn(), recordHistory: async () => {}, updateNowPlaying: vi.fn(), saveTracks: async () => {},
  reportPlaybackError: async () => {}, isDirectPlaybackUrl: () => false, recordDirectPlaybackSuccess: () => false,
} }));
vi.mock('../../offline.js', () => ({ getBlob: mocks.blob }));
vi.mock('../../coverEnrich.js', () => ({ enrichCoverIfNeeded: vi.fn() }));
import { usePlaybackController } from '../usePlaybackController.js';
import { useAudioElement } from '../useAudioElement.js';
import { usePlayerStore } from '../../store/playerStore.js';
import { initialState } from '../../audio/audioMachine.js';
import { cacheTrack } from '../../catalog.js';
import { useConnectionStore } from '../../store/connectionStore.js';

function setup(downloaded = false) {
  const track = { id: 'source-test', artist: 'Artist', title: 'Song' };
  cacheTrack(track);
  const refs = Object.fromEntries(['selfPauseRef','playingRef','fadeRafRef','fadeSafetyRef','pendingFadeRef','objUrlRef','radioRef','radioSeedRef',
    'nextTrackActionRef','prevTrackActionRef','sessionResumeRef','systemPausedRef','interruptPositionRef','interruptTrackIdRef'].map(k => [k, { current: null }]));
  const audio = document.createElement('audio');
  const set = key => value => usePlayerStore.setState(s => ({ [key]: typeof value === 'function' ? value(s[key]) : value }));
  const deps = { ...refs, audioRef: { current: audio }, trackRef: { current: track }, queueRef: { current: [] },
    mixSessionRef: { current: { used: new Set() } }, vol: 1, quality: 'high', downloaded: new Set(downloaded ? [track.id] : []), queue: [],
    setTrack: set('track'), setTime: set('time'), setPlaying: set('playing'), setPlaySrc: set('playSrc'), setQueue: set('queue'),
    setLoadingAudio: set('loadingAudio'), setMediaInterrupted: set('mediaInterrupted'), setRecent: vi.fn(), showToast: vi.fn() };
  return { ...renderHook(() => usePlaybackController(deps)), track, audio, deps };
}
beforeEach(() => {
  vi.useFakeTimers();
  mocks.blob.mockReset().mockResolvedValue(null);
  mocks.offlineCompatible.mockReset().mockReturnValue(true);
  mocks.peek.mockReset().mockReturnValue(null);
  mocks.ensure.mockReset().mockResolvedValue('/api/stream-proxy?signed');
  usePlayerStore.getState().patchMachine(initialState());
  usePlayerStore.setState({ track: null, playing: false, queue: [] });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});
afterEach(() => { cleanup(); usePlayerStore.getState().setPolicyEffectCtx(null); vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

it('reads one offline blob and mounts one object URL per track selection', async () => {
  mocks.blob.mockResolvedValue(new Blob(['audio'], { type: 'audio/webm' }));
  const create = vi.spyOn(URL, 'createObjectURL');
  const { result, track } = setup(true);
  await act(async () => { result.current.play(track); });
  expect(mocks.blob).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledOnce();
  expect(mocks.ensure).not.toHaveBeenCalled();
});

it('finds a stored file even when the React download index has not hydrated yet', async () => {
  mocks.blob.mockResolvedValue(new Blob(['audio'], { type: 'audio/webm' }));
  const { result, track } = setup(false);
  await act(async () => { result.current.play(track); });
  expect(mocks.blob).toHaveBeenCalledWith(track.id);
  expect(mocks.ensure).not.toHaveBeenCalled();
});

it('plays local bytes without requiring artist metadata used only by the server', async () => {
  mocks.blob.mockResolvedValue(new Blob(['audio'], { type: 'audio/webm' }));
  const { result, track } = setup(true);
  await act(async () => { result.current.play({ ...track, id: 'local-no-artist', artist: '' }); });
  expect(mocks.blob).toHaveBeenCalledWith('local-no-artist');
  expect(mocks.ensure).not.toHaveBeenCalled();
  expect(usePlayerStore.getState().playSrc).toContain('blob:');
});

it('keeps the failure budget when advancing a queue instead of resetting it at every skipped song', async () => {
  const { deps, track } = setup();
  const failures = { current: 2 };
  const { result } = renderHook(() => usePlaybackController({ ...deps, consecutiveFailsRef: failures }));
  await act(async () => { result.current.play({ ...track, id: 'next-in-queue' }, ['source-test','next-in-queue'], { keepMix: true }); });
  expect(failures.current).toBe(2);
});

it('detaches an active blob before revoking its URL, including a local retry', async () => {
  mocks.blob.mockResolvedValue(new Blob(['audio'], { type: 'audio/webm' }));
  const { result, track, audio } = setup(true);
  await act(async () => { result.current.play(track); });
  const previous = audio.getAttribute('src');
  const revoked = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(url => {
    expect(audio.getAttribute('src')).not.toBe(url);
  });
  await act(async () => { await result.current.retrySource(track.id); });
  expect(revoked).toHaveBeenCalledWith(previous);
  await act(async () => { result.current.play({ ...track, id: 'following-local' }, [track.id,'following-local'], { keepMix: true }); });
  expect(mocks.ensure).not.toHaveBeenCalled();
});

it('starts a cached signed source once, without a second STREAM_READY from the caller', async () => {
  mocks.peek.mockReturnValue('/api/stream-proxy?cached');
  const { result, track, audio } = setup();
  await act(async () => { result.current.play(track); });
  expect(audio.play).toHaveBeenCalledOnce();
  expect(mocks.ensure).not.toHaveBeenCalled();
});

it('starts a prepared remote queue track synchronously even when IndexedDB is suspended', () => {
  mocks.peek.mockReturnValue('/api/stream-proxy?cached');
  mocks.blob.mockImplementation(() => new Promise(() => {}));
  const { result, track, audio } = setup();
  act(() => result.current.play(track, [track.id], { keepMix: true }));
  expect(audio.getAttribute('src')).toBe('/api/stream-proxy?cached');
  expect(audio.play).toHaveBeenCalledOnce();
  expect(mocks.blob).not.toHaveBeenCalled();
  expect(mocks.ensure).not.toHaveBeenCalled();
});

it('keeps a known download local even with a prepared remote URL', async () => {
  mocks.peek.mockReturnValue('/api/stream-proxy?cached');
  mocks.blob.mockResolvedValue(new Blob(['audio'], { type: 'audio/webm' }));
  const { result, track, audio } = setup(true);
  await act(async () => { result.current.play(track); });
  expect(audio.getAttribute('src')).toContain('blob:');
  expect(mocks.blob).toHaveBeenCalledOnce();
  expect(mocks.ensure).not.toHaveBeenCalled();
});

it.each(['online','paused','offline'])('bounds a suspended known-download read on automatic advance (%s)',async mode=>{
  Object.defineProperty(document,'visibilityState',{value:'hidden',configurable:true});
  let release;
  mocks.blob.mockImplementation(()=>new Promise(resolve=>{release=resolve;}));
  const {result,track,audio}=setup(true);
  try{
    if(mode==='offline')useConnectionStore.getState().setManualOffline(true,false);
    act(()=>result.current.play(track,[track.id],{keepMix:true,automatic:true}));
    await act(()=>vi.advanceTimersByTimeAsync(1000));
    expect(mocks.ensure).not.toHaveBeenCalled();
    if(mode==='paused')act(()=>result.current.dispatchAudio({type:'USER_PAUSE'}));
    await act(()=>vi.advanceTimersByTimeAsync(3000));
    expect(mocks.ensure).toHaveBeenCalledTimes(mode==='online'?1:0);
    const src=audio.getAttribute('src');
    if(mode==='online')expect(src).toContain('stream-proxy');
    await act(async()=>release(new Blob(['audio'],{type:'audio/webm'})));
    if(mode==='offline')expect(audio.getAttribute('src')).toContain('blob:');
    else expect(audio.getAttribute('src')).toBe(src);
  }finally{
    useConnectionStore.getState().setManualOffline(false,false);
    delete document.visibilityState;
  }
});

it('advances two ended events while hidden without waiting for storage or React ref mirrors', () => {
  mocks.peek.mockImplementation(params => '/api/stream-proxy?track=' + params.id);
  mocks.blob.mockImplementation(() => new Promise(() => {}));
  const { result, track, audio, deps } = setup();
  const tracks = [track, { ...track, id: 'second' }, { ...track, id: 'third' }];
  tracks.forEach(cacheTrack);
  const queue = tracks.map(t => t.id);
  Object.defineProperties(audio, {
    readyState: { configurable: true, get: () => 4 },
    currentSrc: { configurable: true, get: () => audio.getAttribute('src') ? new URL(audio.getAttribute('src'), location.href).href : '' },
    ended: { configurable: true, get: () => true },
  });
  const handlers = renderHook(() => useAudioElement({
    ...deps, getMachine: result.current.getMachine,
    dispatchAudio: result.current.dispatchAudio, onTrackEnded: result.current.next,
  }));
  act(() => result.current.play(track, queue));
  for (const nextTrack of tracks.slice(1)) {
    act(() => handlers.result.current.onEnded());
    expect(usePlayerStore.getState().track.id).toBe(nextTrack.id);
    expect(audio.getAttribute('src')).toBe('/api/stream-proxy?track=' + nextTrack.id);
    expect(result.current.getMachine()).toMatchObject({ trackId: nextTrack.id, intent: 'play', focus: 'own', srcStatus: 'ready' });
  }
  expect(audio.play).toHaveBeenCalledTimes(3);
  expect(mocks.blob).toHaveBeenCalledTimes(3);
  expect(mocks.blob).toHaveBeenCalledWith('second');
  expect(mocks.blob).toHaveBeenCalledWith('third');
  expect(mocks.ensure).not.toHaveBeenCalled();
  expect(deps.trackRef.current.id).toBe(track.id);
});

it('cycles through downloaded tracks while hidden and ignores a late ended after focus loss', async () => {
  const {result,track,audio,deps} = setup(true);
  const other = {...track,id:'other-local'};
  cacheTrack(other);
  cacheTrack({...track,id:'remote-only'});
  const ids = [track.id,'remote-only',other.id];
  deps.downloaded.add(other.id);
  const old = usePlayerStore.getState().downloaded;
  usePlayerStore.setState({downloaded:deps.downloaded});
  mocks.blob.mockImplementation(async id => deps.downloaded.has(id) ? new Blob([id],{type:'audio/mp4'}) : null);
  Object.defineProperties(audio,{
    readyState:{get:()=>4}, ended:{get:()=>true},
    currentSrc:{get:()=>audio.getAttribute('src') || ''},
  });
  const handlers = renderHook(() => useAudioElement({
    ...deps, getMachine:result.current.getMachine, dispatchAudio:result.current.dispatchAudio, onTrackEnded:result.current.next,
  }));
  vi.spyOn(document,'visibilityState','get').mockReturnValue('hidden');
  useConnectionStore.getState().setManualOffline(true,false);
  try {
    await act(async () => { result.current.play(track,ids); });
    for (let i=0; i<8; i++) {
      await act(async () => { handlers.result.current.onEnded(); });
      expect(result.current.getMachine()).toMatchObject({trackId:i%2 ? track.id : other.id,intent:'play',srcStatus:'ready'});
      expect(usePlayerStore.getState().queue).toEqual(ids);
    }
    expect(mocks.ensure).not.toHaveBeenCalled();
    expect(mocks.blob).not.toHaveBeenCalledWith('remote-only');
    usePlayerStore.getState().patchMachine({focus:'yielded'});
    audio.play.mockClear();
    act(() => handlers.result.current.onEnded());
    expect(result.current.getMachine().focus).toBe('yielded');
    expect(audio.play).not.toHaveBeenCalled();
  } finally {
    useConnectionStore.getState().setManualOffline(false,false);
    usePlayerStore.setState({downloaded:old});
  }
});

it('advances a finished track despite a stale yield marker instead of arming a 0:00 replay', () => {
  mocks.peek.mockImplementation(params => '/api/stream-proxy?track=' + params.id);
  mocks.blob.mockImplementation(() => new Promise(() => {}));
  const { result, track, audio, deps } = setup();
  const second = { ...track, id: 'second' };
  cacheTrack(second);
  const queue = [track.id, second.id];
  // Natural completion keeps the element unpaused; only the yield marker is stale.
  Object.defineProperties(audio, {
    readyState: { configurable: true, get: () => 4 },
    currentSrc: { configurable: true, get: () => audio.getAttribute('src') ? new URL(audio.getAttribute('src'), location.href).href : '' },
    ended: { configurable: true, get: () => true },
    paused: { configurable: true, get: () => false },
  });
  const handlers = renderHook(() => useAudioElement({
    ...deps, getMachine: result.current.getMachine,
    dispatchAudio: result.current.dispatchAudio, onTrackEnded: result.current.next,
  }));
  act(() => result.current.play(track, queue));
  usePlayerStore.getState().patchMachine({ focus: 'yielded' });
  act(() => handlers.result.current.onEnded());
  expect(usePlayerStore.getState().track.id).toBe('second');
  expect(result.current.getMachine()).toMatchObject({ trackId: 'second', intent: 'play', focus: 'own', srcStatus: 'ready' });
  expect(usePlayerStore.getState().time).toBe(0);
});

it('preloads a downloaded next track before background and starts it from the prepared blob', async () => {
  let resolveNextBlob;
  mocks.peek.mockImplementation(params => '/api/stream-proxy?track=' + params.id);
  mocks.blob.mockImplementation(id => id === 'second'
    ? new Promise(resolve => { resolveNextBlob = resolve; })
    : Promise.resolve(null));
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:prepared-second');
  const { result, track, audio, deps } = setup();
  const second = { ...track, id: 'second' };
  const queue = [track.id, second.id];
  deps.downloaded.add(second.id);
  cacheTrack(second);
  Object.defineProperties(audio, {
    readyState: { configurable: true, get: () => 4 },
    currentSrc: { configurable: true, get: () => audio.getAttribute('src') ? new URL(audio.getAttribute('src'), location.href).href : '' },
    ended: { configurable: true, get: () => true },
  });
  const handlers = renderHook(() => useAudioElement({
    ...deps, getMachine: result.current.getMachine,
    dispatchAudio: result.current.dispatchAudio, onTrackEnded: result.current.next,
  }));

  act(() => result.current.play(track, queue));
  expect(mocks.blob).toHaveBeenCalledWith(second.id);
  await act(async () => { resolveNextBlob(new Blob(['audio'], { type: 'audio/webm' })); });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

  act(() => handlers.result.current.onEnded());

  expect(usePlayerStore.getState().track.id).toBe(second.id);
  expect(audio.getAttribute('src')).toBe('blob:prepared-second');
  expect(audio.play).toHaveBeenCalledTimes(2);
});

it('resolves an online next track when its hidden IndexedDB read is still pending', async () => {
  let resolveNextUrl;
  mocks.peek.mockImplementation(({ id }) => id === 'source-test' ? '/api/stream-proxy?track=source-test' : null);
  mocks.ensure.mockImplementation(({ id }) => id === 'second'
    ? new Promise(resolve => { resolveNextUrl = resolve; })
    : Promise.resolve('/api/stream-proxy?track=' + id));
  mocks.blob.mockImplementation(id => id === 'second'
    ? new Promise(() => {})
    : Promise.resolve(null));
  const { result, track, audio, deps } = setup();
  const second = { ...track, id: 'second' };
  const queue = [track.id, second.id];
  cacheTrack(second);
  Object.defineProperties(audio, {
    readyState: { configurable: true, get: () => 4 },
    currentSrc: { configurable: true, get: () => audio.getAttribute('src') ? new URL(audio.getAttribute('src'), location.href).href : '' },
    ended: { configurable: true, get: () => true },
  });
  const handlers = renderHook(() => useAudioElement({
    ...deps,
    getMachine: result.current.getMachine,
    dispatchAudio: result.current.dispatchAudio,
    onTrackEnded: result.current.next,
  }));

  act(() => result.current.play(track, queue));
  expect(audio.getAttribute('src')).toBe('/api/stream-proxy?track=source-test');
  expect(mocks.blob).toHaveBeenCalledWith(second.id);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

  act(() => handlers.result.current.onEnded());
  expect(usePlayerStore.getState().track.id).toBe(second.id);
  expect(mocks.ensure).toHaveBeenCalledWith(
    expect.objectContaining({ id: second.id }),
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );

  await act(async () => { resolveNextUrl('/api/stream-proxy?track=second'); });
  expect(audio.getAttribute('src')).toBe('/api/stream-proxy?track=second');
  expect(audio.play).toHaveBeenCalledTimes(2);
  expect(result.current.getMachine()).toMatchObject({ trackId: second.id, intent: 'play', focus: 'own', srcStatus: 'ready' });
});

it('does not publish an offline blob that finishes reading after unmount', async () => {
  let resolve;
  mocks.blob.mockImplementation(() => new Promise(r => { resolve = r; }));
  const { result, track, unmount } = setup(true);
  act(() => result.current.play(track));
  unmount();
  const create = vi.spyOn(URL, 'createObjectURL');
  await act(async () => { resolve(new Blob(['audio'])); });
  expect(create).not.toHaveBeenCalled();
});

it('uses the online source once when offline storage cannot read the downloaded file', async () => {
  mocks.blob.mockRejectedValue(new Error('IndexedDB unavailable'));
  const { result, track, audio } = setup(true);
  await act(async () => { result.current.play(track); });
  expect(mocks.blob).toHaveBeenCalledOnce();
  expect(mocks.ensure).toHaveBeenCalledOnce();
  expect(audio.getAttribute('src')).toContain('stream-proxy');
});

it('keeps an incompatible downloaded file and uses the online compatible source', async () => {
  mocks.blob.mockResolvedValue(new Blob(['audio'], { type: 'audio/webm' }));
  mocks.offlineCompatible.mockReturnValue(false);
  const create = vi.spyOn(URL, 'createObjectURL');
  const { result, track, audio } = setup(true);
  await act(async () => { result.current.play(track); });
  expect(create).not.toHaveBeenCalled();
  expect(mocks.ensure).toHaveBeenCalledOnce();
  expect(audio.getAttribute('src')).toContain('stream-proxy');
});

it.each([0, 201])('a new selection replaces the previous duration with its own metadata (%s seconds)', async durationSeconds => {
  const { result, track } = setup();
  usePlayerStore.setState({ duration: 127.941 });
  await act(async () => { result.current.play({ ...track, id: 'new-duration-' + durationSeconds, durationSeconds }); });
  expect(usePlayerStore.getState().duration).toBe(durationSeconds);
});

it('does not wait for a stalled IDB read on a first online selection', async () => {
  mocks.blob.mockImplementation(() => new Promise(() => {}));
  const {result, track, audio} = setup();
  await act(async () => { result.current.play(track); });
  expect(mocks.ensure).toHaveBeenCalledOnce();
  expect(audio.getAttribute('src')).toBe('/api/stream-proxy?signed');
});
