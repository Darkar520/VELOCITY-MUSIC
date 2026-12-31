import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => ({
  peekStreamUrl: vi.fn(() => null),
  peekPlaybackUrl: vi.fn(() => null),
  ensureStreamUrl: vi.fn(async () => '/api/stream-proxy?exp=1&sig=test'),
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

vi.mock('../../api.js', () => ({ api: apiMock }));
vi.mock('../../coverEnrich.js', () => ({ enrichCoverIfNeeded: vi.fn() }));
// DOM effects are a separate tested layer. Keep the real state reducer and
// controller here, and observe whether selecting a track resets them.
vi.mock('../../audio/runAudioEffects.js', () => ({
  runAudioEffects: vi.fn(),
  bumpAudioEpoch: vi.fn(),
}));

import { usePlaybackController } from '../usePlaybackController.js';
import { usePlayerStore } from '../../store/playerStore.js';
import { useConnectionStore } from '../../store/connectionStore.js';
import { initialState } from '../../audio/audioMachine.js';
import { makeTrack, resetStores, seedCatalog } from '../../__tests__/uiFixtures.js';

function setup({ intent = 'play', ended = false, readyState = 4, error = null, loading = false } = {}) {
  const track = makeTrack();
  const other = makeTrack({ id: 't2', title: 'Aerials' });
  const ids = [track.id, other.id];
  seedCatalog([track, other]);
  usePlayerStore.getState().patchMachine({
    ...initialState(), trackId: track.id, intent,
    livePosition: 32, sessionPosition: 32, srcStatus: readyState ? 'ready' : 'none',
  });
  usePlayerStore.setState({ track, time: 32, duration: 200, queue: ids,
    playing: intent === 'play', loadingAudio: loading, playSrc: track.url });

  const audio = { currentTime: 32, readyState, error, ended, paused: intent !== 'play',
    volume: 1, pause: vi.fn(), play: vi.fn(async () => {}) };
  const refs = Object.fromEntries([
    'selfPauseRef', 'playingRef', 'fadeRafRef', 'fadeSafetyRef', 'pendingFadeRef',
    'objUrlRef', 'radioRef', 'radioSeedRef', 'nextTrackActionRef', 'prevTrackActionRef',
    'sessionResumeRef', 'systemPausedRef', 'interruptPositionRef', 'interruptTrackIdRef',
  ].map(name => [name, { current: null }]));
  const setter = key => value => usePlayerStore.setState(s => ({
    [key]: typeof value === 'function' ? value(s[key]) : value,
  }));
  const recordPlayStat = vi.fn();
  const deps = {
    ...refs, audioRef: { current: audio }, trackRef: { current: track },
    queueRef: { current: ids }, mixSessionRef: { current: { label: null, used: new Set() } },
    track, queue: ids, playing: intent === 'play', vol: 1, shuffle: false,
    quality: 'high', backendDown: false, downloaded: new Set(),
    setTrack: setter('track'), setPlaying: setter('playing'), setTime: setter('time'),
    setPlaySrc: setter('playSrc'), setLoadingAudio: setter('loadingAudio'),
    setMediaInterrupted: setter('mediaInterrupted'), setQueue: setter('queue'),
    setRecent: vi.fn(), setPlayingFrom: vi.fn(), showToast: vi.fn(),
    recordPlayStat, setMediaSessionState: vi.fn(),
  };
  const hook = renderHook(() => usePlaybackController(deps));
  return { ...hook, audio, track, other, ids, recordPlayStat, deps };
}

describe('selecting the current track', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.isDirectPlaybackUrl.mockReturnValue(false);
    vi.useFakeTimers();
    resetStores();
  });
  afterEach(() => {
    cleanup();
    useConnectionStore.getState().setManualOffline(false, false);
    usePlayerStore.getState().setPolicyEffectCtx(null);
    usePlayerStore.getState().patchMachine(initialState());
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('opens the player without restarting, replacing the queue or preparing another stream', () => {
    const { result, track, audio, ids, recordPlayStat } = setup();
    act(() => result.current.play(track, [track.id], { radio: true }));
    expect(usePlayerStore.getState().expanded).toBe(true);
    expect(usePlayerStore.getState().time).toBe(32);
    expect(usePlayerStore.getState().queue).toEqual(ids);
    expect(result.current.getMachine().livePosition).toBe(32);
    expect(result.current.playGenRef.current).toBe(0);
    expect(audio.pause).not.toHaveBeenCalled();
    expect(apiMock.peekStreamUrl).not.toHaveBeenCalled();
    expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
    expect(recordPlayStat).not.toHaveBeenCalled();
  });

  it('hydrates a paused receiver without playing audio or counting a listen',()=>{
    const {result,track,other,audio,recordPlayStat}=setup({intent:'pause'});
    act(()=>result.current.play(other,[other.id,track.id],{paused:true,restart:true,resumeAt:63.25,radioSeed:track.id,radio:true}));
    const state=usePlayerStore.getState();
    expect(state.track.id).toBe(other.id);
    expect(state.queue).toEqual([other.id,track.id]);
    expect(state.station.seeds).toEqual([track.id]);
    expect(state.time).toBe(63.25);
    expect(state.getMachineState()).toMatchObject({intent:'pause',sessionPosition:63.25,srcStatus:'stale'});
    expect(recordPlayStat).not.toHaveBeenCalled();
    expect(audio.play).not.toHaveBeenCalled();
    expect(apiMock.ensureStreamUrl).not.toHaveBeenCalled();
  });

  it('opens a track still loading without cancelling or restarting preparation', () => {
    const { result, track, audio } = setup({ readyState: 0, loading: true });
    act(() => result.current.play(track));
    expect(usePlayerStore.getState().expanded).toBe(true);
    expect(usePlayerStore.getState().loadingAudio).toBe(true);
    expect(result.current.playGenRef.current).toBe(0);
    expect(audio.pause).not.toHaveBeenCalled();
  });

  const radioOptions = { radio:true, lightRadio:true, newRadio:true };
  const suggestions = Array.from({length:10}, (_, i) => makeTrack({
    id:`song-${i}`, title:`Song ${i}`, artist:`Artist ${i}`,
  }));

  it('keeps the verified opening and tuner when a radio is restarted without interrupting playback', async () => {
    const {result, track, audio} = setup();
    const rows = suggestions.map((t,i)=>({...t,type:'song',musicVideoType:'MUSIC_VIDEO_TYPE_ATV',artistId:'UC'+i,radioScore:100-i}));
    apiMock.upNext.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows);
    for (let i=0;i<2;i++) {
      await act(async()=>result.current.play(track,[track.id],{...radioOptions,radioMode:'discover'}));
      expect(apiMock.upNext).toHaveBeenCalledWith(track.id, expect.any(AbortSignal), 'discover');
      expect(usePlayerStore.getState().queue).toEqual([track.id,...rows.map(t=>t.id)]);
    }
    expect(audio.pause).not.toHaveBeenCalled();
  });

  it('rotates legacy unscored rows without restarting the current track', async () => {
    const { result, track, audio, recordPlayStat, deps } = setup();
    apiMock.upNext.mockResolvedValueOnce(suggestions).mockResolvedValueOnce(suggestions);
    await act(async () => result.current.play(track, [track.id], radioOptions));
    const first = usePlayerStore.getState().queue;
    expect(first).toEqual([track.id,...suggestions.map(t => t.id)]);
    await act(async () => result.current.play(track, [track.id], radioOptions));
    const next = usePlayerStore.getState().queue;
    expect(next[0]).toBe(track.id);
    expect(next[1]).not.toBe(first[1]);
    expect(new Set(next)).toEqual(new Set(first));
    expect(deps.radioSeedRef.current).toBe(track.id);
    expect(deps.radioRef.current).toBe(true);
    expect(deps.setPlayingFrom).toHaveBeenCalledWith(null);
    expect(apiMock.radio).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().time).toBe(32);
    expect(result.current.playGenRef.current).toBe(0);
    expect(audio.pause).not.toHaveBeenCalled();
    expect(recordPlayStat).not.toHaveBeenCalled();
  });

  it('falls back to full radio when up-next only returns the seed', async () => {
    const { result, track, other } = setup();
    apiMock.upNext.mockResolvedValueOnce([other]);
    apiMock.radio.mockResolvedValueOnce([track]);
    await act(async () => result.current.play(other, [other.id], radioOptions));
    expect(apiMock.radio).toHaveBeenCalledWith(other.id, 40, expect.any(AbortSignal));
    expect(usePlayerStore.getState().queue).toEqual([other.id,track.id]);
  });

  it('refills from the original station and filters a drifting neighbor when the seed is exhausted', async () => {
    const { result, track, other, ids, deps } = setup();
    deps.radioRef.current = true;
    deps.radioSeedRef.current = track.id;
    const related = makeTrack({id:'related', title:'Another hit', artist:other.artist});
    const unrelated = makeTrack({id:'noise',title:'Outlier',artist:'Unrelated',artistId:'foreign'});
    apiMock.radio.mockResolvedValueOnce([other]);
    apiMock.upNext.mockResolvedValueOnce([unrelated,related]);
    await act(async () => result.current.play(other, ids, {keepMix:true}));
    expect(apiMock.radio).toHaveBeenCalledWith(track.id,100,expect.any(AbortSignal));
    expect(apiMock.upNext).toHaveBeenCalledWith(other.id,expect.any(AbortSignal));
    expect(usePlayerStore.getState().queue).toEqual([...ids,related.id]);
  });

  it('keeps the old queue and origin if both radio requests fail', async () => {
    const { result, track, ids, deps } = setup();
    apiMock.upNext.mockRejectedValueOnce(new Error('network'));
    apiMock.radio.mockRejectedValueOnce(new Error('network'));
    await act(async () => result.current.play(track, [track.id], radioOptions));
    expect(usePlayerStore.getState().queue).toBe(ids);
    expect(deps.setPlayingFrom).not.toHaveBeenCalled();
    expect(deps.radioSeedRef.current).toBeNull();
    expect(deps.showToast).toHaveBeenCalledTimes(1);
  });

  it('keeps manual queue edits made while a new radio is pending', async () => {
    const { result, track, ids, deps } = setup();
    let finish;
    apiMock.upNext.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    act(() => result.current.play(track, [track.id], radioOptions));
    const edited = [...ids, 'manually-added'];
    act(() => usePlayerStore.setState({ queue:edited }));
    await act(async () => finish(suggestions));
    expect(usePlayerStore.getState().queue).toBe(edited);
    expect(deps.radioSeedRef.current).toBeNull();
    expect(apiMock.radio).not.toHaveBeenCalled();
  });

  it('ignores a late result after switching seed and does not duplicate pending requests', async () => {
    const { result, track, other, deps } = setup();
    let finish;
    apiMock.upNext.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce([suggestions[0]]);
    act(() => {
      result.current.play(track, [track.id], radioOptions);
      result.current.play(track, [track.id], radioOptions);
    });
    expect(apiMock.upNext).toHaveBeenCalledTimes(1);
    const firstRequest = apiMock.upNext.mock.calls[0][1];
    await act(async () => result.current.play(other, [other.id], radioOptions));
    expect(firstRequest.aborted).toBe(true);
    await act(async () => finish(suggestions));
    expect(usePlayerStore.getState().queue).toEqual([other.id,suggestions[0].id]);
    expect(deps.radioSeedRef.current).toBe(other.id);
  });

  it('cancels a pending request when going offline, even if connectivity returns before the response', async () => {
    const { result, track, ids } = setup();
    let finish;
    apiMock.upNext.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    act(() => result.current.play(track, [track.id], radioOptions));
    act(() => {
      useConnectionStore.getState().setNetworkDown(true);
      useConnectionStore.getState().setNetworkDown(false);
    });
    expect(apiMock.upNext.mock.calls[0][1].aborted).toBe(true);
    await act(async () => finish([]));
    expect(usePlayerStore.getState().queue).toBe(ids);
    expect(apiMock.radio).not.toHaveBeenCalled();
  });

  it('never starts radio requests or switches tracks when offline', async () => {
    useConnectionStore.getState().setManualOffline(true, false);
    const { result, track, other, ids } = setup();
    await act(async () => result.current.play(other, [other.id], radioOptions));
    expect(usePlayerStore.getState().track.id).toBe(track.id);
    expect(usePlayerStore.getState().queue).toBe(ids);
    expect(apiMock.upNext).not.toHaveBeenCalled();
    expect(apiMock.radio).not.toHaveBeenCalled();
  });

  it('preserves the DOM effect context and epoch across React renders', () => {
    const { result, rerender } = setup();
    const context = result.current.effectCtxRef.current;
    context._audioEpoch = 9;
    context._pendingSeek = 42;
    rerender();
    expect(result.current.effectCtxRef.current).toBe(context);
    expect(result.current.effectCtxRef.current._audioEpoch).toBe(9);
    expect(result.current.effectCtxRef.current._pendingSeek).toBe(42);
  });

  it('keeps fade-in volume in range when the animation timestamp precedes its start time', () => {
    const { result, audio } = setup();
    vi.spyOn(window.performance, 'now').mockReturnValue(100);
    vi.spyOn(window, 'requestAnimationFrame')
      .mockImplementationOnce((callback) => { callback(99); return 1; })
      .mockReturnValue(2);

    act(() => result.current.fadeInAudio());

    expect(audio.volume).toBe(0);
  });

  it('records a trusted direct source only after native playback starts', () => {
    const { result } = setup();
    const directUrl = 'https://rr1.googlevideo.com/videoplayback?expire=1900000000';
    apiMock.isDirectPlaybackUrl.mockReturnValue(true);
    act(() => result.current.effectCtxRef.current.onPlayOk({ currentSrc: directUrl }));
    expect(apiMock.recordDirectPlaybackSuccess).toHaveBeenCalledWith(directUrl);
  });

  it('resumes a paused track from its existing position and opens the player', () => {
    const { result, track, audio } = setup({ intent: 'pause' });
    act(() => result.current.play(track));
    expect(usePlayerStore.getState().expanded).toBe(true);
    expect(result.current.getMachine().intent).toBe('play');
    expect(result.current.getMachine().livePosition).toBe(32);
    expect(usePlayerStore.getState().time).toBe(32);
    expect(audio.pause).not.toHaveBeenCalled();
  });

  it('still starts a different track at zero', () => {
    const { result, other, audio } = setup();
    act(() => result.current.play(other, [other.id]));
    expect(result.current.getMachine().trackId).toBe(other.id);
    expect(usePlayerStore.getState().time).toBe(0);
    expect(usePlayerStore.getState().queue).toEqual([other.id]);
    expect(audio.pause).toHaveBeenCalledOnce();
  });

  it('aborts next-track URL preparation when the queue moves to a different next track', () => {
    const requests = [];
    const createPendingWarm = (_params, { signal } = {}) => {
      requests.push(signal);
      return new Promise(() => {});
    };
    apiMock.warmStreamUrl.mockImplementationOnce(createPendingWarm).mockImplementationOnce(createPendingWarm);
    const { result, track, other, ids } = setup();

    act(() => { result.current.prefetchNext(track.id, ids, 'high'); });
    act(() => { result.current.prefetchNext(other.id, ids, 'high'); });

    expect(apiMock.warmStreamUrl).toHaveBeenCalledTimes(2);
    expect(requests[0].aborted).toBe(true);
    expect(requests[1].aborted).toBe(false);
  });

  it('consecutive notification next actions advance even before React mirrors the selected track', () => {
    const { result, track, other } = setup();
    act(() => result.current.next());
    expect(result.current.getMachine().trackId).toBe(other.id);
    act(() => result.current.next());
    expect(result.current.getMachine().trackId).toBe(track.id);
    expect(usePlayerStore.getState().time).toBe(0);
  });

  it('allows replaying a track that has ended', () => {
    const { result, track } = setup({ intent: 'pause', ended: true });
    act(() => result.current.play(track));
    expect(result.current.playGenRef.current).toBe(1);
    expect(usePlayerStore.getState().time).toBe(0);
    expect(result.current.getMachine().intent).toBe('play');
  });

  it('lets a failed track be retried instead of only opening the player', () => {
    const { result, track } = setup({ intent: 'pause', readyState: 0, error: { code: 4 } });
    act(() => result.current.play(track));
    expect(result.current.playGenRef.current).toBe(1);
    expect(result.current.getMachine().intent).toBe('play');
    expect(usePlayerStore.getState().time).toBe(0);
  });

  it.each([{ keepMix: true }, { restart: true }])('preserves explicit and automatic replay: %j', opts => {
    const { result, track } = setup();
    act(() => result.current.play(track, [track.id], opts));
    expect(result.current.playGenRef.current).toBe(1);
    expect(usePlayerStore.getState().time).toBe(0);
    expect(usePlayerStore.getState().expanded).toBe(false);
  });
});

describe('Smart Shuffle and FIFO manualQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiMock.isDirectPlaybackUrl.mockReturnValue(false);
    vi.useFakeTimers();
    resetStores();
  });
  afterEach(() => {
    cleanup();
    useConnectionStore.getState().setManualOffline(false, false);
    usePlayerStore.getState().setPolicyEffectCtx(null);
    usePlayerStore.getState().patchMachine(initialState());
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('plays manualQueue FIFO then the next Smart Shuffle pick', () => {
    const { result, track, other, ids, deps } = setup();
    const a = makeTrack({ id: 'a', title: 'A', artist: 'Artist A', artistId: 'ART-A' });
    const b = makeTrack({ id: 'b', title: 'B', artist: 'Artist B', artistId: 'ART-B' });
    seedCatalog([a, b]);
    act(() => usePlayerStore.setState({ shuffle: true }));
    act(() => result.current.addToQueue('a'));
    act(() => result.current.addToQueue('b'));
    expect(usePlayerStore.getState().manualQueue).toEqual(['a', 'b']);
    expect(usePlayerStore.getState().queue).toEqual([track.id, 'a', 'b', other.id]);
    expect(deps.showToast).toHaveBeenCalledTimes(2);
    expect(deps.showToast).toHaveBeenLastCalledWith('Se reproducirá a continuación');
    act(() => result.current.next());
    expect(result.current.getMachine().trackId).toBe('a');
    expect(usePlayerStore.getState().manualQueue).toEqual(['b']);
    expect(usePlayerStore.getState().shuffleHistory).toContain('a');
    act(() => result.current.next());
    expect(result.current.getMachine().trackId).toBe('b');
    expect(usePlayerStore.getState().manualQueue).toEqual([]);
    expect(usePlayerStore.getState().shuffleHistory).toContain('b');
    act(() => result.current.next());
    const picked = result.current.getMachine().trackId;
    expect(picked).not.toBe('b');
    expect(ids).toContain(picked);
  });

  it('does not duplicate the playing track or an already queued manual track', () => {
    const { result, track, other, ids, deps } = setup();
    act(() => usePlayerStore.setState({ shuffle: true }));
    act(() => result.current.addToQueue(track.id));
    expect(deps.showToast).toHaveBeenLastCalledWith('Ya se está reproduciendo');
    expect(usePlayerStore.getState().queue).toEqual(ids);
    expect(usePlayerStore.getState().manualQueue).toEqual([]);
    act(() => result.current.addToQueue(other.id));
    expect(deps.showToast).toHaveBeenLastCalledWith('Se reproducirá a continuación');
    act(() => result.current.addToQueue(other.id));
    expect(deps.showToast).toHaveBeenLastCalledWith('Ya está a continuación');
    expect(usePlayerStore.getState().manualQueue).toEqual([other.id]);
    expect(usePlayerStore.getState().queue).toEqual(ids);
  });

  it('keeps mergeRadioTail order when Shuffle is OFF', async () => {
    const { result, track } = setup();
    const low = makeTrack({ id: 'low', title: 'Low', artist: 'Low Artist', artistId: 'LOW' });
    const high = makeTrack({ id: 'high', title: 'High', artist: 'High Artist', artistId: 'HIGH' });
    apiMock.upNext.mockResolvedValueOnce([
      { ...low, type: 'song', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV', radioScore: 10 },
      { ...high, type: 'song', musicVideoType: 'MUSIC_VIDEO_TYPE_ATV', radioScore: 90 },
    ]);
    await act(async () => result.current.play(track, [track.id], { radio: true, lightRadio: true, newRadio: true }));
    expect(usePlayerStore.getState().shuffle).toBe(false);
    expect(usePlayerStore.getState().queue).toEqual([track.id, 'low', 'high']);
  });

  it('reconcileNative consumes manualQueue and records shuffleHistory on track change', () => {
    const { result, audio, other } = setup();
    act(() => usePlayerStore.setState({ manualQueue: [other.id] }));
    audio.adopt = vi.fn();
    act(() => result.current.reconcileNative({
      change: 'track',
      packet: { trackId: other.id, durationMs: 200000, playWhenReady: true },
      device: audio,
    }));
    expect(audio.adopt).toHaveBeenCalled();
    expect(result.current.getMachine().trackId).toBe(other.id);
    expect(usePlayerStore.getState().manualQueue).toEqual([]);
    expect(usePlayerStore.getState().shuffleHistory).toContain(other.id);
  });
  it('prefetchNext and next pick the same new-cycle track at end of list', () => {
    const { result, track, other } = setup();
    const third = makeTrack({ id: 't3', title: 'Third', artist: 'Third Artist', artistId: 'ART3' });
    seedCatalog([third]);
    const ids = [track.id, other.id, third.id];
    act(() => {
      usePlayerStore.setState({ shuffle: true, track: third, queue: ids });
      result.current.patchMachine({ ...initialState(), trackId: third.id, intent: 'play', srcStatus: 'ready' });
    });
    act(() => result.current.prefetchNext(third.id, [...ids], 'high'));
    const candidate = apiMock.warmStreamUrl.mock.calls.at(-1)?.[0]?.id;
    expect(candidate).toBeTruthy();
    expect(candidate).not.toBe(third.id);
    expect(ids).toContain(candidate);
    act(() => result.current.next());
    expect(result.current.getMachine().trackId).toBe(candidate);
  });

});
