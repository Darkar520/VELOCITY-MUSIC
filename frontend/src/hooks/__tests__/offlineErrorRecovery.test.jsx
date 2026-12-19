import { renderHook, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAudioErrorRecovery } from '../useAudioErrorRecovery.js';
import { api } from '../../api.js';
vi.mock('../../api.js', () => ({ api: {
  reportPlaybackError: vi.fn(async () => {}),
  ensureStreamUrl: vi.fn(), peekStreamUrl:vi.fn(() => null),
  isDirectPlaybackUrl: vi.fn(() => false),
  recordDirectPlaybackFailure: vi.fn(() => true),
} }));
beforeEach(() => {
  api.reportPlaybackError.mockReset().mockResolvedValue(undefined);
  api.ensureStreamUrl.mockReset();
  api.isDirectPlaybackUrl.mockReset().mockReturnValue(false);
  api.recordDirectPlaybackFailure.mockReset().mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

it.each([
  ['network',true,'play','own',2,false,true],
  ['network paused',true,'pause','own',2,false,false],
  ['focus yielded',true,'play','yielded',2,false,false],
  ['manual abort',true,'play','own',1,false,false],
  ['autoplay disabled',false,'play','own',2,false,false],
  ['blocked playback',true,'play','own',2,true,false],
  ['depleted',true,'play','own',0,false,true],
])('offline handoff: %s', (_case,allowOfflineAdvance,intent,focus,code,pendingGestureResume,expected) => {
  vi.useFakeTimers();
  Object.defineProperty(navigator,'onLine',{configurable:true,value:false});
  try {
    const next = vi.fn(()=>true);
    const track = {id:'song',title:'Remote',artist:'Music'};
    const audio = {getAttribute:()=>'/audio',currentTime:32,duration:200,readyState:2,paused:!!code,error:code?{code}:null};
    const {result} = renderHook(()=>useAudioErrorRecovery({
      audioRef:{current:audio}, effectCtxRef:{current:{}}, selfPauseRef:{current:false},
      playingRef:{current:true}, trackRef:{current:track}, playErrorRef:{current:{id:null,n:0}},
      consecutiveFailsRef:{current:0}, track, queue:[track.id], quality:'high', allowOfflineAdvance,
      getMachine:()=>({trackId:track.id,intent,focus,pendingGestureResume,srcStatus:'ready'}),
      dispatchAudio:vi.fn(), setTrack:vi.fn(), setLoadingAudio:vi.fn(), setPlaying:vi.fn(), showToast:vi.fn(),next,
    }));
    result.current.handleAudioError(code ? undefined : {kind:'offline-stall'});
    expect(next).toHaveBeenCalledTimes(expected ? 1 : 0);
    if (expected) expect(next).toHaveBeenCalledWith({automatic:true,offlineOnly:true});
  } finally { delete navigator.onLine; vi.clearAllTimers(); }
});

it('treats an error in the last two seconds as the end of the track', () => {
  const track = { id: 'ending', title: 'Fin', artist: 'Art' };
  const signed = location.origin + '/api/stream-proxy?exp=1&sig=s';
  const audio = { getAttribute: () => signed, currentSrc: signed, currentTime: 199,
    duration: 200, readyState: 4, paused: false, ended: false, error: { code: 2 } };
  const dispatchAudio = vi.fn();
  const onTrackEnded = vi.fn();
  const playError = { current: { id: null, n: 0 } };
  const { result } = renderHook(() => useAudioErrorRecovery({
    audioRef: { current: audio }, effectCtxRef: { current: {} }, selfPauseRef: { current: false },
    playingRef: { current: true }, trackRef: { current: track }, playErrorRef: playError,
    consecutiveFailsRef: { current: 0 }, track, queue: [track.id, 'next'], quality: 'high',
    getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'own', srcStatus: 'ready' }),
    dispatchAudio, setTrack: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(),
    showToast: vi.fn(), next: vi.fn(), onTrackEnded,
  }));
  result.current.handleAudioError();
  expect(dispatchAudio).toHaveBeenCalledWith({ type: 'ENDED' });
  expect(onTrackEnded).toHaveBeenCalledOnce();
  expect(api.ensureStreamUrl).not.toHaveBeenCalled();
  expect(playError.current).toEqual({ id: null, n: 0 });
});

it('renews mid-track errors after a retry delay, not as a finished track', async () => {
  vi.useFakeTimers();
  try {
    const track = { id: 'midway', title: 'Mid', artist: 'Art' };
    const signed = location.origin + '/api/stream-proxy?exp=1&sig=s';
    const audio = { getAttribute: () => signed, currentSrc: signed, currentTime: 40,
      duration: 200, readyState: 4, paused: false, ended: false, error: { code: 2 } };
    const dispatchAudio = vi.fn();
    const onTrackEnded = vi.fn();
    const { result } = renderHook(() => useAudioErrorRecovery({
      audioRef: { current: audio }, effectCtxRef: { current: {} }, selfPauseRef: { current: false },
      playingRef: { current: true }, trackRef: { current: track }, playErrorRef: { current: { id: null, n: 0 } },
      consecutiveFailsRef: { current: 0 }, track, queue: [track.id], quality: 'high',
      getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'own', srcStatus: 'ready' }),
      dispatchAudio, setTrack: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(),
      showToast: vi.fn(), next: vi.fn(), onTrackEnded,
    }));
    result.current.handleAudioError();
    expect(dispatchAudio).not.toHaveBeenCalledWith({ type: 'ENDED' });
    expect(onTrackEnded).not.toHaveBeenCalled();
    expect(api.ensureStreamUrl).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(180);
    expect(api.ensureStreamUrl).toHaveBeenCalledTimes(1);
    expect(api.ensureStreamUrl).toHaveBeenCalledWith(expect.objectContaining({ id: 'midway' }),
      expect.objectContaining({ forceRefresh: true, purpose: 'recovery' }));
  } finally { vi.useRealTimers(); }
});

it('reports a final Media3 error as is, without a WebView retry ladder', () => {
  const track = { id: 'native-fail', title: 'N', artist: 'A' };
  const signed = location.origin + '/api/stream-proxy?exp=1&sig=s';
  const audio = { getAttribute: () => signed, currentSrc: signed, currentTime: 40,
    duration: 200, readyState: 4, paused: false, ended: false,
    error: { final: true, code: 3, nativeCode: 'EXO_DECODER_INIT', message: 'Codec no soportado' } };
  const dispatchAudio = vi.fn();
  const showToast = vi.fn();
  const onTrackEnded = vi.fn();
  const next = vi.fn();
  const { result } = renderHook(() => useAudioErrorRecovery({
    audioRef: { current: audio }, effectCtxRef: { current: {} }, selfPauseRef: { current: false },
    playingRef: { current: true }, trackRef: { current: track }, playErrorRef: { current: { id: null, n: 0 } },
    consecutiveFailsRef: { current: 0 }, track, queue: [track.id, 'next'], quality: 'high',
    getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'own', srcStatus: 'ready' }),
    dispatchAudio, setTrack: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(),
    showToast, next, onTrackEnded,
  }));
  result.current.handleAudioError();
  expect(dispatchAudio).toHaveBeenCalledWith({ type: 'USER_PAUSE' });
  expect(showToast).toHaveBeenCalledWith('Codec no soportado');
  expect(api.reportPlaybackError).toHaveBeenCalledWith(expect.objectContaining({
    errorCode: 'EXO_DECODER_INIT', errorMessage: 'Codec no soportado',
  }));
  expect(api.ensureStreamUrl).not.toHaveBeenCalled();
  expect(onTrackEnded).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});

it('replaces a failed direct URL with the signed proxy once and preserves position', async () => {
  vi.useFakeTimers();
  const directUrl = 'https://rr1.googlevideo.com/videoplayback?expire=1900000000';
  const track = { id: 'direct-track', artist: 'Artist', title: 'Song' };
  const audio = { getAttribute: () => directUrl, currentSrc: directUrl, currentTime: 32, duration: 200, error: { code: 4 } };
  const dispatchAudio = vi.fn();
  const setTrack = vi.fn();
  const playingRef = { current: true };
  api.isDirectPlaybackUrl.mockReturnValue(true);
  api.peekStreamUrl.mockReturnValueOnce('/api/stream-proxy?exp=1900000000&sig=signed');
  const { result } = renderHook(() => useAudioErrorRecovery({
    audioRef: { current: audio }, effectCtxRef: { current: {} }, selfPauseRef: { current: false },
    playingRef, trackRef: { current: track }, playErrorRef: { current: { id: null, n: 0 } },
    consecutiveFailsRef: { current: 0 }, track, queue: [track.id], quality: 'high',
    getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'own' }), dispatchAudio,
    setTrack, setLoadingAudio: vi.fn(), setPlaying: vi.fn(), showToast: vi.fn(), next: vi.fn(),
  }));

  result.current.handleAudioError();
  expect(api.ensureStreamUrl).not.toHaveBeenCalled();
  expect(api.recordDirectPlaybackFailure).toHaveBeenCalledWith(directUrl);
  expect(dispatchAudio).toHaveBeenCalledWith(expect.objectContaining({ type: 'STREAM_READY', url: expect.stringContaining('/api/stream-proxy') }));
  expect(dispatchAudio).toHaveBeenCalledWith(expect.objectContaining({type:'STREAM_READY',resumeAt:32}));
  expect(api.reportPlaybackError).toHaveBeenCalledWith(expect.objectContaining({
    errorCode: 'DIRECT_FALLBACK_PROXY_MOUNTED',
  }));
  vi.useRealTimers();
});

it('requests a different extraction path on a proxy stall and resumes at the interrupted second', async () => {
  vi.useFakeTimers();
  const track = {id:'stalled',artist:'Artist',title:'Song'};
  const audio = {getAttribute:()=>'/api/stream-proxy',currentTime:25,duration:170};
  const dispatchAudio = vi.fn();
  api.ensureStreamUrl.mockResolvedValueOnce('/api/stream-proxy?fresh=1');
  const {result} = renderHook(()=>useAudioErrorRecovery({
    audioRef:{current:audio}, effectCtxRef:{current:{}}, selfPauseRef:{current:false},
    playingRef:{current:true}, trackRef:{current:track}, playErrorRef:{current:{id:null,n:0}},
    consecutiveFailsRef:{current:0}, track, queue:[track.id], quality:'high',
    getMachine:()=>({trackId:track.id,intent:'play',focus:'own'}), dispatchAudio,
    setTrack:vi.fn(), setLoadingAudio:vi.fn(), setPlaying:vi.fn(), showToast:vi.fn(), next:vi.fn(),
  }));
  result.current.handleAudioError({kind:'stall',position:25});
  await vi.advanceTimersByTimeAsync(190);
  expect(api.ensureStreamUrl).toHaveBeenCalledWith(expect.objectContaining({id:'stalled'}),
    expect.objectContaining({forceRefresh:true,playbackMode:'proxy',purpose:'recovery'}));
  expect(dispatchAudio).toHaveBeenCalledWith(expect.objectContaining({type:'STREAM_READY',resumeAt:25}));
});

it.each(['recover','progress','pause','yield','replace'])('shares an in-flight renewal and rechecks the source before %s',async action=>{
  vi.useFakeTimers();
  const track={id:'test-id',artist:'Artist',title:'Song'};
  const machine={trackId:track.id,intent:'play',focus:'own',srcStatus:'ready'};
  let src='/api/stream-proxy?original';
  const audio={getAttribute:()=>src,currentTime:15,duration:110};
  const dispatchAudio=vi.fn();
  let finish;
  api.ensureStreamUrl.mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}));
  const {result}=renderHook(()=>useAudioErrorRecovery({
    audioRef:{current:audio}, effectCtxRef:{current:{}}, selfPauseRef:{current:false},
    playingRef:{current:true}, trackRef:{current:track}, playErrorRef:{current:{id:null,n:0}},
    consecutiveFailsRef:{current:0}, track, queue:[track.id], quality:'high',
    getMachine:()=>machine, dispatchAudio, setTrack:vi.fn(), setLoadingAudio:vi.fn(),
    setPlaying:vi.fn(), showToast:vi.fn(), next:vi.fn(),
  }));
  result.current.handleAudioError({kind:'stall',position:15});
  await vi.advanceTimersByTimeAsync(300);
  result.current.handleAudioError({kind:'play-rejected'});
  await vi.advanceTimersByTimeAsync(1000);
  expect(api.ensureStreamUrl).toHaveBeenCalledOnce();
  if(action==='progress')audio.currentTime=17;
  if(action==='pause')machine.intent='pause';
  if(action==='yield')machine.focus='yielded';
  if(action==='replace')src='/api/stream-proxy?another';
  finish('/api/stream-proxy?renewed');
  await vi.advanceTimersByTimeAsync(100);
  expect(dispatchAudio).toHaveBeenCalledTimes(action==='recover'?1:0);
});

it('does not start proxy fallback after another app has received audio focus', async () => {
  vi.useFakeTimers();
  const directUrl = 'https://rr1.googlevideo.com/videoplayback?expire=1900000000';
  const track = { id: 'yielded-track', artist: 'Artist', title: 'Song' };
  api.isDirectPlaybackUrl.mockReturnValue(true);
  const { result } = renderHook(() => useAudioErrorRecovery({
    audioRef: { current: { getAttribute: () => directUrl, currentSrc: directUrl, currentTime: 0, duration: 200, error: { code: 4 } } },
    effectCtxRef: { current: {} }, selfPauseRef: { current: false }, playingRef: { current: true },
    trackRef: { current: track }, playErrorRef: { current: { id: null, n: 0 } }, consecutiveFailsRef: { current: 0 },
    track, queue: [track.id], quality: 'high', getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'yielded' }),
    dispatchAudio: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(), showToast: vi.fn(), next: vi.fn(),
  }));
  result.current.handleAudioError();
  await vi.advanceTimersByTimeAsync(450);
  expect(api.ensureStreamUrl).not.toHaveBeenCalled();
  vi.useRealTimers();
});

it('does not record a direct-provider failure for a proxied source', () => {
  const track = { id: 'proxied-track', artist: 'Artist', title: 'Song' };
  api.isDirectPlaybackUrl.mockReturnValue(false);
  const { result } = renderHook(() => useAudioErrorRecovery({
    audioRef: { current: { getAttribute: () => '/api/stream-proxy?exp=1&sig=x', currentSrc: 'http://localhost/api/stream-proxy?exp=1&sig=x', currentTime: 0, duration: 200, error: { code: 4 } } },
    effectCtxRef: { current: {} }, selfPauseRef: { current: false }, playingRef: { current: true },
    trackRef: { current: track }, playErrorRef: { current: { id: null, n: 0 } }, consecutiveFailsRef: { current: 0 },
    track, queue: [track.id], quality: 'high', getMachine: () => ({ trackId: track.id, intent: 'play', focus: 'own' }),
    dispatchAudio: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(), showToast: vi.fn(), next: vi.fn(),
  }));
  result.current.handleAudioError();
  expect(api.recordDirectPlaybackFailure).not.toHaveBeenCalled();
});

it('does not start proxy fallback after the user pauses while the retry is pending', async () => {
  vi.useFakeTimers();
  const directUrl = 'https://rr1.googlevideo.com/videoplayback?expire=1900000000';
  const track = { id: 'paused-track', artist: 'Artist', title: 'Song' };
  const playingRef = { current: true };
  api.isDirectPlaybackUrl.mockReturnValue(true);
  const { result } = renderHook(() => useAudioErrorRecovery({
    audioRef: { current: { getAttribute: () => directUrl, currentSrc: directUrl, currentTime: 0, duration: 200, error: { code: 4 } } },
    effectCtxRef: { current: {} }, selfPauseRef: { current: false }, playingRef,
    trackRef: { current: track }, playErrorRef: { current: { id: null, n: 0 } }, consecutiveFailsRef: { current: 0 },
    track, queue: [track.id], quality: 'high', getMachine: () => ({ trackId: track.id, intent: playingRef.current ? 'play' : 'pause', focus: 'own' }),
    dispatchAudio: vi.fn(), setLoadingAudio: vi.fn(), setPlaying: vi.fn(), showToast: vi.fn(), next: vi.fn(),
  }));
  result.current.handleAudioError();
  playingRef.current = false;
  await vi.advanceTimersByTimeAsync(450);
  expect(api.ensureStreamUrl).not.toHaveBeenCalled();
  vi.useRealTimers();
});

it('renews a failed local URL once with the same saved bytes, then stops without skipping or fetching online', () => {
  const track = { id: 'downloaded', title: 'Song', artist: 'Artist' };
  const retrySource = vi.fn();
  const next = vi.fn();
  const playErrorRef = { current: { id: null, n: 0 } };
  const dispatchAudio = vi.fn();
  const props = { audioRef: { current: { currentSrc: 'blob:broken', currentTime: 0, duration: NaN, error: { code: 4 } } },
    effectCtxRef: { current: {} }, selfPauseRef: { current: false }, playingRef: { current: true }, trackRef: { current: track },
    playErrorRef, consecutiveFailsRef: { current: 0 }, track, queue: [track.id, 'next'],
    getMachine: () => ({ trackId: track.id, intent: 'play' }), dispatchAudio, setLoadingAudio: vi.fn(), setPlaying: vi.fn(),
    showToast: vi.fn(), next, retrySource };
  const { result } = renderHook(() => useAudioErrorRecovery(props));
  result.current.handleAudioError();
  expect(retrySource).toHaveBeenLastCalledWith(track.id);
  result.current.handleAudioError();
  expect(retrySource).toHaveBeenCalledOnce();
  props.audioRef.current.currentSrc = 'blob:fresh-but-also-fails';
  result.current.handleAudioError();
  expect(retrySource).toHaveBeenCalledOnce();
  expect(next).not.toHaveBeenCalled();
  expect(dispatchAudio).toHaveBeenCalledWith({ type: 'USER_PAUSE' });
});

it.each([
  { attr: null, current: 'blob:old', error: { code: 4 } },
  { attr: '', current: 'blob:old', error: { code: 4 } },
  { attr: 'blob:new', current: 'blob:old', error: { code: 4 } },
  { attr: 'blob:new', current: 'blob:new', error: null },
])('ignores a queued error belonging to an emptied/replaced source: %j', state => {
  const retrySource = vi.fn(), dispatchAudio = vi.fn(), next = vi.fn();
  const { result } = renderHook(() => useAudioErrorRecovery({
    effectCtxRef: { current: {} }, audioRef: { current: { getAttribute: () => state.attr, currentSrc: state.current, error: state.error } },
    track: { id: 'new' }, retrySource, dispatchAudio, next, queue: ['new', 'next'],
    selfPauseRef: { current: false }, playErrorRef: { current: { id: null, n: 0 } },
    consecutiveFailsRef: { current: 0 }, getMachine: () => ({ trackId: 'new', intent: 'play' }),
    setLoadingAudio: vi.fn(), setPlaying: vi.fn(), showToast: vi.fn(),
  }));
  result.current.handleAudioError();
  expect(retrySource).not.toHaveBeenCalled();
  expect(dispatchAudio).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});
