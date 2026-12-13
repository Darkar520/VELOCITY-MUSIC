import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useTrackPrebuffer } from '../useTrackPrebuffer.js';
import { useConnectionStore } from '../../store/connectionStore.js';
const warm = vi.hoisted(() => vi.fn());
vi.mock('../../api.js', () => ({ api: {warmStreamUrl:warm} }));
vi.mock('../../catalog.js', () => ({trackById:id => ({id,title:id,artist:'Artist'})}));

let args;
const original = Object.getOwnPropertyDescriptor(navigator,'connection');
beforeEach(() => {
  warm.mockClear();
  args = {track:{id:'a'}, queue:['a','b','c'], quality:'high', downloaded:new Set(), prefetchNext:vi.fn()};
  Object.defineProperty(navigator, 'connection', {configurable:true, value:{type:'wifi'}});
});
afterEach(() => {
  cleanup();
  useConnectionStore.setState({effectiveOffline:false});
  if (original) Object.defineProperty(navigator,'connection',original);
  else delete navigator.connection;
});
it('prepares the immediate successor through the controller and the second via the server on Wi-Fi', () => {
  const {unmount} = renderHook(() => useTrackPrebuffer(args));
  expect(args.prefetchNext).toHaveBeenCalledWith('a',args.queue,'high');
  expect(warm).toHaveBeenCalledWith(expect.objectContaining({id:'c',quality:'high'}),
    expect.objectContaining({purpose:'prefetch',playbackMode:'auto'}));
  expect(document.querySelectorAll('audio')).toHaveLength(0);
  const {signal} = warm.mock.calls[0][1];
  unmount();
  expect(signal.aborted).toBe(true);
});
it.each(['one-track','url-only','cellular','saveData','offline','downloaded','two tracks'])('omits second request for %s', scenario => {
  if (scenario === 'cellular') navigator.connection.type = scenario;
  if (scenario === 'saveData') navigator.connection.saveData = true;
  if (scenario === 'downloaded') args.downloaded.add('c');
  if (scenario === 'two tracks') args.queue.pop();
  if (scenario === 'offline') useConnectionStore.setState({effectiveOffline:true});
  renderHook(() => useTrackPrebuffer({...args,mode:['one-track','url-only'].includes(scenario) ? scenario : 'current'}));
  expect(warm).not.toHaveBeenCalled();
});
it('cancels obsolete work and keeps queue wraparound and negotiated quality', () => {
  const {rerender} = renderHook(p => useTrackPrebuffer(p), {initialProps:args});
  const {signal} = warm.mock.calls[0][1];
  rerender({...args,track:{id:'c'}, quality:'Standard',playbackMode:'proxy'});
  expect(signal.aborted).toBe(true);
  expect(warm.mock.calls[1][0]).toMatchObject({id:'b',quality:'medium'});
  expect(warm.mock.calls[1][1].playbackMode).toBe('proxy');
});
