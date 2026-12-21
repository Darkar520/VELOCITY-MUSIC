import {renderHook,act,waitFor,cleanup} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {api,setToken} from '../api.js';
import {cacheTrack} from '../catalog.js';
import {usePlayerStore as player} from '../store/playerStore.js';
import {initialState,reduce} from '../audio/audioMachine.js';
import {applyCommand,playCommand,useConnect} from './useConnect.js';

const a=cacheTrack({id:'screenA',artist:'Band',title:'First'});
const b=cacheTrack({id:'screenB',artist:'Band',title:'Second'});
const tv={kind:'tv',id:'abcd-123',state:{track:a,playing:true,time:12,queue:[]}};
it('sends the original personal radio seed to the receiver even when a different song opens the queue',()=>{
  const command=playCommand(b,[b.id,a.id],{radio:true,radioSeed:a.id});
  expect(command.id).toBe(b.id);
  expect(command.seed.id).toBe(a.id);
  expect(command.tracks.map(t=>t.id)).toEqual([b.id,a.id]);
});
afterEach(()=>{
  cleanup();
  vi.restoreAllMocks();
  player.setState({track:null,playing:false,queue:[]});
  setToken(null);
  localStorage.clear();
});

it('sends only catalog fields and delegates playback to the receiving player',()=>{
  const local={play:vi.fn(),addToQueue:vi.fn()};
  const cmd=playCommand({...a,url:'blob:local',token:'private'},[a.id,b.id],{radio:true},37);
  expect(JSON.stringify(cmd)).not.toMatch(/blob:|private/);
  expect(applyCommand(cmd,local)).toBe(true);
  expect(local.play).toHaveBeenCalledWith(expect.objectContaining({id:a.id}),[a.id,b.id],
    expect.objectContaining({resumeAt:37,radio:true,restart:true}));
  applyCommand({type:'add',track:b},local);
  expect(local.addToQueue).toHaveBeenCalledWith(b.id);
});

it('seeks only on an explicit transfer and clears the position at the next track',()=>{
  const start=reduce(initialState(),{type:'TRACK_SET',trackId:a.id,intent:'play',resumeAt:37});
  const ready=reduce(start.state,{type:'STREAM_READY',trackId:a.id,url:'stream'});
  expect(ready.effects).toContainEqual({type:'seek',position:37});
  const next=reduce(ready.state,{type:'TRACK_SET',trackId:b.id,intent:'play'});
  expect(next.state.sessionPosition).toBeNull();
});

it('uses the confirmed transfer position, not the last polled clock',async()=>{
  setToken('test');
  const play=vi.fn();
  const connect=vi.spyOn(api,'connect').mockImplementation(async body=>{
    if(body.action==='list') return {devices:[tv]};
    return {state:{track:a,time:37,playing:false,queue:[b]}};
  });
  const {result}=renderHook(()=>useConnect({authed:true,play}));
  expect(connect).not.toHaveBeenCalled();
  act(()=>result.current.setOpen(true));
  await waitFor(()=>expect(result.current.devices).toHaveLength(1));
  await act(()=>result.current.choose(tv));
  expect(play).not.toHaveBeenCalled();
  await act(()=>result.current.choose(null));
  expect(play).toHaveBeenCalledWith(expect.objectContaining({id:a.id}),[a.id,b.id],
    expect.objectContaining({resumeAt:37}));
  expect(result.current.selected).toBeNull();
});

it('routes selections to the chosen screen and never plays locally on failure',async()=>{
  setToken('test');
  const play=vi.fn(),showToast=vi.fn();
  vi.spyOn(api,'connect').mockImplementation(async body=>{
    if(body.action==='list')return {devices:[tv]};
    throw Object.assign(new Error(),{status:404});
  });
  const {result}=renderHook(()=>useConnect({authed:true,play,showToast}));
  await act(()=>result.current.choose(tv));
  await act(async()=>{await result.current.play(b,[b.id]);});
  expect(showToast).toHaveBeenCalledWith('Pantalla desconectada');
  expect(play).not.toHaveBeenCalled();
  act(()=>result.current.detach());
  expect(play).toHaveBeenCalledWith(expect.objectContaining({id:a.id}),[a.id],expect.objectContaining({paused:true,resumeAt:12}));
  result.current.play(a,[a.id]);
  expect(play).toHaveBeenCalledTimes(2);
});

it('unregisters the screen when disabled and remembers the choice',async()=>{
  setToken('test');
  const connect=vi.spyOn(api,'connect').mockImplementation(body=>{
    if(body.action==='listen') return new Promise(()=>{});
    return Promise.resolve({});
  });
  const {result}=renderHook(()=>useConnect({screen:'tv',authed:true}));
  await waitFor(()=>expect(connect).toHaveBeenCalled());
  const first=connect.mock.calls[0][0];
  expect(first).toMatchObject({action:'listen',kind:'tv'});
  act(()=>result.current.toggleReceiver());
  expect(connect).toHaveBeenCalledWith({action:'leave',key:first.key});
  expect(localStorage.getItem('velocity.receiver')).toBe('off');
});

it('takes a paused receiver at the acknowledged position with the correct seed and upcoming queue',async()=>{
  setToken('test');
  const play=vi.fn();
  vi.spyOn(api,'connect').mockImplementation(async body=>body.action==='list'?{devices:[tv]}:
    {state:{track:b,time:76.3,playing:false,resume:false,queue:[a],seed:a,mode:'discover'}});
  const {result}=renderHook(()=>useConnect({authed:true,play}));
  await act(()=>result.current.choose(tv));
  await act(()=>result.current.choose(null));
  expect(play).toHaveBeenCalledWith(expect.objectContaining({id:b.id}),[b.id,a.id],
    expect.objectContaining({paused:true,resumeAt:76.3,radio:true,radioMode:'discover',radioSeed:a.id}));
  expect(result.current.selected).toBeNull();
});

it('does not apply a remote queue edit to a track missing from the receiver',()=>{
  const local={play:vi.fn(),removeFromQueue:vi.fn(),reorderQueue:vi.fn()};
  player.setState({track:a,queue:[a.id,b.id]});
  expect(applyCommand({type:'remove',id:a.id},local)).toBe(false);
  expect(applyCommand({type:'move',id:b.id,to:'gone'},local)).toBe(false);
  expect(applyCommand({type:'jump',id:'gone'},local)).toBe(false);
  expect(applyCommand({type:'move',id:b.id,to:a.id},local)).toBe(true);
  expect(local.reorderQueue).toHaveBeenCalledExactlyOnceWith(1,0);
  expect(local.play).not.toHaveBeenCalled();
});
