import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAudioResumeGuard } from '../useAudioResumeGuard.js';

function setup({ status = 'ready', paused = false, position = 0.8 } = {}) {
  const machine = { trackId: 'second', intent: 'play', focus: 'own', srcStatus: status };
  const audio = Object.assign(new EventTarget(), { paused, ended: false, readyState: status === 'ready' ? 4 : 0,
    currentTime: position, volume: 1, getAttribute: () => status === 'ready' ? '/second' : '' });
  const deps = { audioRef: { current: audio }, onStallTimeout:vi.fn(), preloadAudioRef: { current: null }, preloadAudio2Ref: { current: null },
    playingRef: { current: true }, selfPauseRef: { current: false }, systemPausedRef: { current: false },
    reacquireInFlight: { current: false }, lastTimeRef: { current: 170 }, stuckCheckRef: { current: null },
    bgLastCtRef: { current: 170 }, bgLastProgressRef: { current: Date.now() - 9000 },
    preloadEpochRef: { current: 0 }, setPreloadEpoch: vi.fn(), vol: 1,
    getMachine: () => machine, dispatchAudio: vi.fn() };
  return { ...renderHook(() => useAudioResumeGuard(deps)), machine, audio, deps };
}
beforeEach(() => { vi.useFakeTimers(); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); });
afterEach(() => { cleanup(); vi.clearAllTimers(); vi.useRealTimers(); delete document.visibilityState; });

it('observes an exhausted stream only after progress stops, once, while offline and hidden', async () => {
  Object.defineProperty(navigator,'onLine',{configurable:true,value:false});
  try {
    const { deps, audio, machine } = setup({position:32});
    audio.readyState = 2;
    for (let i=0;i<5;i++) {
      audio.currentTime++;
      await act(()=>vi.advanceTimersByTimeAsync(1500));
    }
    expect(deps.onStallTimeout).not.toHaveBeenCalled();
    await act(()=>vi.advanceTimersByTimeAsync(4500));
    expect(deps.onStallTimeout).toHaveBeenCalledWith({kind:'offline-stall',position:37});
    await act(()=>vi.advanceTimersByTimeAsync(9000));
    expect(deps.onStallTimeout).toHaveBeenCalledTimes(1);
    machine.focus='yielded';
    audio.currentTime++;
    await act(()=>vi.advanceTimersByTimeAsync(9000));
    expect(deps.onStallTimeout).toHaveBeenCalledTimes(1);
    expect(deps.dispatchAudio).not.toHaveBeenCalled();
  } finally { delete navigator.onLine; }
});

it('defers to the native player: no WebView watchdog, only a sync on return to foreground', async () => {
  const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android VelocityAndroid/3.48.0');
  try {
    const { deps, audio } = setup({ position: 32 });
    audio.readyState = 2;
    audio.sync = vi.fn(() => true);
    // Clocks frozen far beyond the 5 s and 15 s budgets: Media3 owns them.
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(deps.onStallTimeout).not.toHaveBeenCalled();
    expect(deps.dispatchAudio).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(15000));
    expect(deps.onStallTimeout).not.toHaveBeenCalled();
    expect(deps.dispatchAudio).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'PIPELINE_DEAD' }));
    expect(deps.stuckCheckRef.current).toBeNull();
    expect(audio.sync).not.toHaveBeenCalled();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(audio.sync).toHaveBeenCalledOnce();
    expect(deps.dispatchAudio).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'PIPELINE_DEAD' }));
  } finally { ua.mockRestore(); }
});

it('does not classify the paused element during next-track preparation as loss of audio focus', async () => {
  const { deps } = setup({ status: 'none', paused: true, position: 0 });
  await act(() => vi.advanceTimersByTimeAsync(12000));
  expect(deps.dispatchAudio).not.toHaveBeenCalled();
});

it.each([[0,0,45000],[0,1,17000],[26,2,10000]])(
  'recovers a hidden online stream stuck at %s with readyState %s once within its %s ms budget',async(position,readyState,limit)=>{
    const {deps,audio}=setup({position});
    audio.readyState=readyState;
    audio.getAttribute=()=>'/second?startupMs='+limit;
    await act(()=>vi.advanceTimersByTimeAsync(limit));
    expect(deps.onStallTimeout).not.toHaveBeenCalled();
    await act(()=>vi.advanceTimersByTimeAsync(6000));
    expect(deps.onStallTimeout).toHaveBeenCalledExactlyOnceWith({kind:'stall',position});
    expect(deps.dispatchAudio).not.toHaveBeenCalled();
  });

it.each(['stalled','playing','yielded','paused','replace','progress','unmount'])(
  'enforces the waiting deadline when background polling stops, case %s',async action=>{
    const {deps,audio,machine,unmount,rerender}=setup({position:0});
    audio.readyState=0;
    audio.dispatchEvent(new Event('waiting'));
    await act(()=>vi.advanceTimersByTimeAsync(42000));
    clearInterval(deps.stuckCheckRef.current);
    audio.dispatchEvent(new Event('waiting'));
    deps.vol=0.65;
    rerender();
    if(action==='playing')audio.dispatchEvent(new Event('playing'));
    if(action==='yielded')machine.focus='yielded';
    if(action==='paused')audio.paused=true;
    if(action==='replace')audio.getAttribute=()=>'/new';
    if(action==='progress')audio.currentTime=4;
    if(action==='unmount')unmount();
    await act(()=>vi.advanceTimersByTimeAsync(2999));
    expect(deps.onStallTimeout).not.toHaveBeenCalled();
    await act(()=>vi.advanceTimersByTimeAsync(1));
    expect(deps.onStallTimeout).toHaveBeenCalledTimes(action==='stalled'?1:0);
  });

it.each(['yielded','pause','gesture','seeking','wrong-source','local','progress'])(
  'does not renew a hidden stream for %s',async(reason)=>{
    const {deps,audio,machine}=setup({position:0});
    audio.readyState=1;
    if(reason==='yielded')machine.focus='yielded';
    if(reason==='pause')machine.intent='pause';
    if(reason==='gesture')machine.pendingGestureResume=true;
    if(reason==='seeking')audio.seeking=true;
    if(reason==='wrong-source')audio.currentSrc=new URL('/old',location.href).href;
    if(reason==='local')audio.getAttribute=()=>'blob:song';
    for(let i=0;i<12;i++){
      if(reason==='progress')audio.currentTime+=5;
      await act(()=>vi.advanceTimersByTimeAsync(5000));
    }
    expect(deps.onStallTimeout).not.toHaveBeenCalled();
    expect(deps.dispatchAudio).not.toHaveBeenCalled();
  });

it('starts a fresh progress baseline when a new source resets currentTime', async () => {
  const { deps, audio } = setup();
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(deps.dispatchAudio).not.toHaveBeenCalled();
  audio.currentTime = 2.3;
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(deps.dispatchAudio).not.toHaveBeenCalled();
});

it('still reports a confirmed stopped clock with a ready source', async () => {
  const { deps } = setup();
  await act(() => vi.advanceTimersByTimeAsync(7500));
  expect(deps.dispatchAudio).toHaveBeenCalledWith({ type: 'PIPELINE_DEAD', hidden: true, position: 0.8 });
});

it('does not infer a stopped clock from a single sample when the window gains focus', async () => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  const { deps } = setup({ position: 42 });
  deps.lastTimeRef.current = 42;
  act(() => window.dispatchEvent(new Event('focus')));
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(deps.dispatchAudio).not.toHaveBeenCalled();
});

it.each(['loading', 'previous-source'])('does not anchor an old clock while the next resource is %s', async mode => {
  const { deps, audio } = setup({ paused: true, position: 145 });
  audio.readyState = mode === 'loading' ? 0 : 4;
  audio.currentSrc = new URL('/previous', location.href).href;
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(deps.dispatchAudio).not.toHaveBeenCalled();
  audio.currentSrc = new URL('/second', location.href).href;
  audio.readyState = 4;
  audio.currentTime = 0;
  audio.paused = false;
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(deps.dispatchAudio).not.toHaveBeenCalled();
});

it('still resumes an actually paused source on return', async () => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  const { deps } = setup({ position: 42, paused: true });
  act(() => window.dispatchEvent(new Event('focus')));
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(deps.dispatchAudio).toHaveBeenCalledWith({ type: 'DOC_VISIBLE', currentTime: 42 });
});
it.each([[0,'',45000,0],[0,'?startupMs=17000',17000,1],[32,'?startupMs=39000',10000,2],[0,'',10000,2]])(
  'respects the remaining first-byte budget at %s seconds (%s, %s ms)',async (position,query,limit,state)=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});
    const {deps,audio}=setup({position});
    audio.getAttribute=()=>'/second'+query;
    audio.readyState=state;
    await act(()=>vi.advanceTimersByTimeAsync(limit));
    expect(deps.onStallTimeout).not.toHaveBeenCalled();
    await act(()=>vi.advanceTimersByTimeAsync(3000));
    expect(deps.onStallTimeout).toHaveBeenCalledTimes(1);
  });
