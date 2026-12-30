import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api.js';
import { cacheTrack } from '../../catalog.js';
import { usePlayerStore as store } from '../../store/playerStore.js';
import { editStation, newStation, useStation, localStep } from '../useStation.js';

afterEach(()=>{
  cleanup();
  vi.restoreAllMocks();
  store.setState({station:null,queue:[],track:null});
});

function setup() {
  const track=cacheTrack({id:'root',title:'First',artist:'Test',artistId:'one'});
  const station=newStation('profile','root',['root']);
  store.setState({station,track,queue:['root']});
  const audioRef={current:new EventTarget()};
  const args={audioRef,account:'profile',trackId:'root',playing:true,autoplay:true,quality:'high',
    radioRef:{current:false},radioSeedRef:{current:null}};
  return {station,args};
}

it('rechecks manual edits before consuming a delayed page',async()=>{
  const {args,station}=setup();
  let release;
  const request=vi.spyOn(api,'stationRequest').mockResolvedValueOnce({grant:'test'})
    .mockImplementationOnce(()=>new Promise(resolve=>{ release=resolve; }))
    .mockResolvedValue({station:station.station,tracks:[]});
  renderHook(()=>useStation({...args,queue:store(s=>s.queue)}));
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(2));
  await act(async()=>{
    editStation('gone','remove');
    store.setState({queue:['root','manual']});
    release({station:station.station,tracks:[{id:'gone',title:'Late',artist:'Old'}]});
  });
  expect(store.getState().queue).toEqual(['root','manual']);
  expect(store.getState().station.removed).toEqual(['gone']);
  expect(store.getState().station.station).toBe(station.station);
});

it('adopts the current native queue and rejects a different profile',()=>{
  const {station,args}=setup();
  const audio=args.audioRef.current;
  renderHook(()=>useStation({...args,playing:false,queue:store(s=>s.queue)}));
  const deliver=account=>audio.dispatchEvent(new CustomEvent('stationqueue',{detail:{
    station:{...station,account},currentId:'second',items:[{id:'root'},{id:'second',title:'Next',artist:'Singer'}]}}));
  act(()=>{deliver('stranger');});
  expect(store.getState().queue).toEqual(['root']);
  act(()=>{deliver('profile');});
  expect(store.getState().queue).toEqual(['root','second']);
});

it('does not request a station while repeat or manual pause is active',()=>{
  const {args}=setup();
  const request=vi.spyOn(api,'stationRequest');
  const hook=renderHook(props=>useStation({...args,...props,queue:store(s=>s.queue)}),{initialProps:{repeat:true}});
  hook.rerender({playing:false});
  expect(request).not.toHaveBeenCalled();
});

it('defers manual entries without dropping them and borrows only related downloads',()=>{
  const {station}=setup();
  cacheTrack({id:'download',artistId:'one',artist:'Test',title:'Offline'});
  cacheTrack({id:'other',artistId:'two',artist:'Other',title:'Other'});
  const files=new Set(['other','download']);
  for (const q of [['root','manual'],['root','manual','download']]) {
    expect(localStep(station,q,'root',files)).toEqual({id:'download',queue:['root','download','manual']});
  }
  expect(localStep({...station,removed:['download']},['root'],'root',files)).toBeNull();
  expect(localStep(station,['download','root','manual'],'root',files))
    .toEqual({id:'download',queue:['root','download','manual']});
});

it('discards an old native window and does not cross profiles on cold startup',()=>{
  const {station,args}=setup();
  store.setState({station:{...station,nativePage:2}});
  renderHook(()=>useStation({...args,playing:false,queue:store(s=>s.queue)}));
  const data={station:{...station,nativePage:1},items:[{id:'other'}],currentId:'other',ts:Date.now()+1000};
  act(()=>{
    args.audioRef.current.dispatchEvent(new CustomEvent('stationqueue',{detail:data}));
    args.audioRef.current.dispatchEvent(new CustomEvent('stationsaved',{detail:{...data,
      station:{...data.station,account:'other'}}}));
  });
  expect(store.getState().queue).toEqual(['root']);
});

it('resumes exactly once if a page arrives after natural end',async()=>{
  const {args,station}=setup();
  let deliver;
  const resume=vi.fn();
  vi.spyOn(api,'stationRequest').mockResolvedValueOnce({grant:'test'})
    .mockImplementationOnce(()=>new Promise(resolve=>{ deliver=resolve; }))
    .mockResolvedValue({station:station.station,tracks:[]});
  const hook=renderHook(playing=>useStation({...args,playing,queue:store(s=>s.queue)}),{initialProps:true});
  await waitFor(()=>expect(deliver).toBeTypeOf('function'));
  act(()=>{
    args.audioRef.current.waitForStation(resume);
    hook.rerender(false);
  });
  await act(async()=>deliver({station:station.station,tracks:[{id:'fresh',title:'Next',artist:'Test'}]}));
  await waitFor(()=>expect(resume).toHaveBeenCalledTimes(1));
  expect(store.getState().queue).toEqual(['root','fresh']);
});

it('keeps the collection origin across edits and privileges different artists',()=>{
  setup();
  for (const [id,artistId] of [['a','one'],['b','two'],['c','three']]) {
    cacheTrack({id,artistId,title:id,artist:artistId});
  }
  const station=newStation('profile','a',['root','a','b','c'],{from:{kind:'album'}});
  store.setState({station});
  editStation('manual','add');
  editStation('a','skip');
  editStation('b','remove');
  expect(store.getState().station).toMatchObject({seeds:['root','b','c'],skipped:['a'],removed:['b'],revision:3});
});

it('waits offline and advances through the manual queue on reconnect without a new station',async()=>{
  const {args,station}=setup();
  const resume=vi.fn();
  const request=vi.spyOn(api,'stationRequest').mockResolvedValue({grant:'ticket'});
  store.setState({queue:['root','manual']});
  const hook=renderHook(backendDown=>useStation({...args,playing:false,backendDown,queue:store(s=>s.queue)}),
    {initialProps:true});
  act(()=>args.audioRef.current.waitForStation(resume));
  expect(resume).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  await act(async()=>hook.rerender(false));
  expect(resume).toHaveBeenCalledTimes(1);
  expect(store.getState().station.station).toBe(station.station);
});

it('never resumes a deferred song after the user pauses',async()=>{
  const {args}=setup();
  const resume=vi.fn();
  vi.spyOn(api,'stationRequest').mockResolvedValue({grant:'ticket'});
  const hook=renderHook(backendDown=>useStation({...args,playing:false,backendDown,queue:store(s=>s.queue)}),
    {initialProps:true});
  act(()=>args.audioRef.current.waitForStation(resume));
  act(()=>{
    store.getState().dispatchPolicy({type:'USER_PAUSE'});
    store.setState({queue:['root','late']});
  });
  await act(async()=>hook.rerender(false));
  expect(resume).not.toHaveBeenCalled();
});

describe('Smart Shuffle station integration', () => {
  afterEach(() => {
    store.setState({ shuffle: false, manualQueue: [], shuffleHistory: [], linearQueue: null });
  });

  it('adopt consumes manualQueue up to currentId and records shuffleHistory',()=>{
  const {station,args}=setup();
  store.setState({manualQueue:['gone','second','later'],shuffleHistory:['root']});
  renderHook(()=>useStation({...args,playing:false,queue:store(s=>s.queue)}));
  act(()=>args.audioRef.current.dispatchEvent(new CustomEvent('stationqueue',{detail:{
    station:{...station,account:'profile'},currentId:'second',
    items:[{id:'root'},{id:'second',title:'Next',artist:'Singer'},{id:'later',title:'Later',artist:'Singer'}]}})));
  expect(store.getState().queue).toEqual(['root','second','later']);
  expect(store.getState().manualQueue).toEqual(['later']);
  expect(store.getState().shuffleHistory).toEqual(['root','second']);
});

async function refillPage(shuffle,shuffleHistory){
  const {args,station}=setup();
  store.setState({shuffle,shuffleHistory});
  let release;
  const request=vi.spyOn(api,'stationRequest').mockResolvedValueOnce({grant:'test'})
    .mockImplementationOnce(()=>new Promise(resolve=>{ release=resolve; }))
    .mockResolvedValue({station:station.station,tracks:[]});
  renderHook(()=>useStation({...args,queue:store(s=>s.queue)}));
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(2));
  await act(async()=>release({station:station.station,tracks:[
    {id:'fresh',title:'Fresh',artist:'Fresh Artist'},
    {id:'fresh2',title:'Fresh Two',artist:'Fresh Two Artist'}]}));
  return request;
}

it('reposition includes shuffleHistory in history and preserves order when shuffle is off',async()=>{
  const request=await refillPage(false,['hist1','root','fresh']);
  expect(request.mock.calls[1][0].history).toEqual(['hist1','root','fresh']);
  expect(store.getState().queue).toEqual(['root','fresh','fresh2']);
});

it('reposition applies Smart Shuffle tail only when shuffle is on',async()=>{
  const request=await refillPage(true,['hist1','root','fresh']);
  expect(request.mock.calls[1][0].history).toEqual(['hist1','root','fresh']);
  expect(store.getState().queue).toEqual(['root','fresh2','fresh']);
});

it('reposition caps history at the last 200 ids',async()=>{
  const {args}=setup();
  store.setState({shuffleHistory:Array.from({length:210},(_,i)=>`h${i}`)});
  let release;
  const request=vi.spyOn(api,'stationRequest').mockResolvedValueOnce({grant:'test'})
    .mockImplementationOnce(()=>new Promise(resolve=>{ release=resolve; }));
  renderHook(()=>useStation({...args,queue:store(s=>s.queue)}));
  await waitFor(()=>expect(request).toHaveBeenCalledTimes(2));
  const history=request.mock.calls[1][0].history;
  expect(history).toHaveLength(200);
  expect(history[0]).toBe('h11');
  expect(history.at(-1)).toBe('root');
  expect(history).not.toContain('h0');
  expect(history).toContain('h209');
});
});
