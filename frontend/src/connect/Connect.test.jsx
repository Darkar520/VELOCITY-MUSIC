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
  vi.useRealTimers();
  vi.restoreAllMocks();
  player.setState({track:null,playing:false,queue:[]});
  setToken(null);
  localStorage.clear();
  sessionStorage.clear();
  delete window.__velocityNativeConnect;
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

function setVisibility(state){
  Object.defineProperty(document,'visibilityState',{configurable:true,value:state});
}

it('receiver survives hidden state and reuses the persistent key',async()=>{
  setToken('test');
  const connect=vi.spyOn(api,'connect').mockImplementation(body=>
    body.action==='listen'?new Promise(()=>{}):Promise.resolve({}));
  const first=renderHook(()=>useConnect({screen:'tv',authed:true}));
  await waitFor(()=>expect(connect).toHaveBeenCalled());
  const firstKey=connect.mock.calls.find(c=>c[0].action==='listen')[0].key;
  expect(firstKey).toMatch(/^[a-f0-9]{32}$/);
  expect(sessionStorage.getItem('velocity.connect.key')).toBe(firstKey);
  expect(localStorage.getItem('velocity.connect.key')).toBeNull();
  setVisibility('hidden');
  act(()=>document.dispatchEvent(new Event('visibilitychange')));
  expect(connect).not.toHaveBeenCalledWith(expect.objectContaining({action:'leave'}));
  setVisibility('visible');
  act(()=>document.dispatchEvent(new Event('visibilitychange')));
  expect(connect).not.toHaveBeenCalledWith(expect.objectContaining({action:'leave'}));
  first.unmount();
  const second=renderHook(()=>useConnect({screen:'tv',authed:true}));
  await waitFor(()=>expect(connect.mock.calls.filter(c=>c[0].action==='listen')).toHaveLength(2));
  const secondKey=connect.mock.calls.filter(c=>c[0].action==='listen')[1][0].key;
  expect(secondKey).toBe(firstKey);
  setVisibility('visible');
});

it('pagehide persisted false sends leave but persisted true does not',async()=>{
  setToken('test');
  const connect=vi.spyOn(api,'connect').mockImplementation(body=>
    body.action==='listen'?new Promise(()=>{}):Promise.resolve({}));
  renderHook(()=>useConnect({screen:'tv',authed:true}));
  await waitFor(()=>expect(connect).toHaveBeenCalled());
  const persistedEvent=persisted=>{
    const e=new Event('pagehide');
    Object.defineProperty(e,'persisted',{value:persisted});
    return e;
  };
  act(()=>window.dispatchEvent(persistedEvent(true)));
  expect(connect).not.toHaveBeenCalledWith(expect.objectContaining({action:'leave'}));
  act(()=>window.dispatchEvent(persistedEvent(false)));
  expect(connect).toHaveBeenCalledWith(expect.objectContaining({action:'leave'}));
});

it('guest never registers a receiver nor polls list',async()=>{
  setToken('test');
  const connect=vi.spyOn(api,'connect').mockImplementation(async()=>{});
  const {result}=renderHook(()=>useConnect({guest:true,device:{kind:'desktop',name:'PC'},authed:true,play:vi.fn()}));
  act(()=>result.current.setOpen(true));
  await new Promise(r=>setTimeout(r,20));
  expect(connect).not.toHaveBeenCalled();
  expect(result.current.canReceive).toBe(false);
});

it('list hysteresis shows reconnecting then disconnected and recovers',async()=>{
  setToken('test');
  const responses=[{devices:[tv]},{devices:[]},{devices:[tv]},{devices:[]},{devices:[]}];
  vi.spyOn(api,'connect').mockImplementation(async body=>{
    if(body.action==='list') return responses.shift()||{devices:[tv]};
    return {state:{track:a,time:12,playing:true,queue:[]}};
  });
  const {result}=renderHook(()=>useConnect({authed:true,play:vi.fn()}));
  act(()=>result.current.setOpen(true));
  await waitFor(()=>expect(result.current.devices).toHaveLength(1),{timeout:5000});
  await act(()=>result.current.choose(tv));
  await waitFor(()=>expect(result.current.error).toBe('Reconectando pantalla…'),{timeout:5000});
  expect(result.current.selected?.id).toBe(tv.id);
  await waitFor(()=>{expect(result.current.error).toBe('');expect(result.current.devices).toHaveLength(1);},{timeout:5000});
  await waitFor(()=>expect(result.current.error).toBe('Reconectando pantalla…'),{timeout:5000});
  await waitFor(()=>expect(result.current.error).toBe('Pantalla desconectada'),{timeout:5000});
},15000);

it('dual desktop registers kind+name, filters self and preserves name after queue',async()=>{
  setToken('test');
  let listenCount=0;
  const own={kind:'desktop',id:'own-123',name:'Mi PC',state:{track:a,playing:true,time:12,queue:[]}};
  const connect=vi.spyOn(api,'connect').mockImplementation(async body=>{
    if(body.action==='listen'){
      listenCount++;
      return listenCount===1?{ready:false,id:'own-123'}:new Promise(()=>{});
    }
    if(body.action==='list') return {devices:[tv,own]};
    return {state:{track:a,time:12,playing:true,queue:[]}};
  });
  const {result}=renderHook(()=>useConnect({device:{kind:'desktop',name:'Mi PC'},authed:true,guest:false,showQueue:true,play:vi.fn()}));
  await waitFor(()=>expect(connect.mock.calls.find(c=>c[0].action==='listen')[0]).toMatchObject({kind:'desktop',name:'Mi PC'}));
  act(()=>result.current.setOpen(true));
  await waitFor(()=>expect(result.current.devices).toHaveLength(1),{timeout:5000});
  expect(result.current.devices[0].id).toBe(tv.id);
  expect(result.current.canReceive).toBe(true);
  expect(result.current.receiverKind).toBe('desktop');
  await act(()=>result.current.choose(own));
  await waitFor(()=>expect(connect.mock.calls.some(c=>c[0].action==='command'&&c[0].target==='own-123'&&c[0].command.type==='queue')).toBe(true),{timeout:5000});
  expect(result.current.selected?.name).toBe('Mi PC');
},15000);

it('preserveOrder is preserved on transfer and omitted when not true',async()=>{
  const local={play:vi.fn()};
  applyCommand({type:'play',tracks:[a],id:a.id,position:5,preserveOrder:true},local);
  expect(local.play).toHaveBeenCalledWith(expect.objectContaining({id:a.id}),[a.id],
    expect.objectContaining({preserveOrder:true,resumeAt:5}));
  local.play.mockClear();
  applyCommand({type:'play',tracks:[a],id:a.id,position:5},local);
  expect('preserveOrder' in local.play.mock.calls[0][2]).toBe(false);
  expect(playCommand(a,[a.id,b.id],{preserveOrder:true}).preserveOrder).toBe(true);
  expect('preserveOrder' in playCommand(a,[a.id])).toBe(false);
  setToken('test');
  const play=vi.fn();
  vi.spyOn(api,'connect').mockImplementation(async body=>
    body.action==='list'?{devices:[tv]}:{state:{track:b,time:76.3,playing:false,resume:false,queue:[a],seed:a,mode:'discover'}});
  const {result}=renderHook(()=>useConnect({authed:true,play}));
  await act(()=>result.current.choose(tv));
  await act(()=>result.current.choose(null));
  expect(play).toHaveBeenCalledWith(expect.objectContaining({id:b.id}),[b.id,a.id],
    expect.objectContaining({preserveOrder:true,resumeAt:76.3}));
});

it('queues rapid interactive commands latest-wins without dropping user taps or blocking on queue reads',async()=>{
  setToken('test');
  const sent=[];
  const resolvers=[];
  vi.spyOn(api,'connect').mockImplementation(body=>{
    if(body.action==='list') return Promise.resolve({devices:[tv]});
    sent.push(body.command.type);
    return new Promise(resolve=>resolvers.push(resolve));
  });
  const {result}=renderHook(()=>useConnect({authed:true,play:vi.fn(),showToast:vi.fn()}));
  await act(()=>result.current.choose(tv));
  let p1,p2,p3;
  act(()=>{
    p1=result.current.command('next');
    p2=result.current.command('previous');
    p3=result.current.command('pause');
    // Passive queue read arriving while interactive is locked must not overwrite p3
    result.current.command('queue');
  });
  expect(sent).toEqual(['next']);
  resolvers[0]({state:{track:b,time:1,playing:true,queue:[]}});
  await act(async()=>{await p1;});
  expect(sent).toEqual(['next','pause']);
  resolvers[1]({state:{track:b,time:2,playing:false,queue:[]}});
  await act(async()=>{
    expect(await p2).toBe(false);
    expect(await p3).toMatchObject({playing:false});
  });
  // An interactive command arriving while a queue read is in flight still executes right after
  sent.length=0;resolvers.length=0;
  let qDone,nextDone;
  act(()=>{
    qDone=result.current.command('queue');
    nextDone=result.current.command('next');
  });
  expect(sent).toEqual(['queue']);
  resolvers[0]({state:{track:b,time:2,playing:false,queue:[]},timeline:[b]});
  await act(async()=>{await qDone;});
  expect(sent).toEqual(['queue','next']);
  resolvers[1]({state:{track:a,time:0,playing:true,queue:[]}});
  await act(async()=>{expect(await nextDone).toMatchObject({playing:true});});
});

it('aborts command requests at 14000ms timeout',async()=>{
  vi.useFakeTimers();
  setToken('test');
  const showToast=vi.fn();
  let aborted=false;
  vi.spyOn(api,'connect').mockImplementation((body,signal)=>{
    if(body.action==='list') return Promise.resolve({devices:[tv]});
    return new Promise((_resolve,reject)=>{
      signal.addEventListener('abort',()=>{
        aborted=true;
        reject(Object.assign(new Error('Aborted'),{name:'AbortError'}));
      });
    });
  });
  const {result}=renderHook(()=>useConnect({authed:true,play:vi.fn(),showToast}));
  await act(async()=>{await result.current.choose(tv);});
  let cmdPromise;
  act(()=>{cmdPromise=result.current.command('next');});
  await act(async()=>{await vi.advanceTimersByTimeAsync(13999);});
  expect(aborted).toBe(false);
  await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  expect(aborted).toBe(true);
  expect(await cmdPromise).toBe(false);
  expect(showToast).toHaveBeenCalledWith('La pantalla no confirmó la orden');
});

it('waits for listen to resolve before setting ready and backs off 5000ms on superseded',async()=>{
  vi.useFakeTimers();
  setToken('test');
  let listenCalls=0;
  let publishCalls=0;
  let resolveFirst;
  vi.spyOn(api,'connect').mockImplementation(body=>{
    if(body.action==='listen'){
      listenCalls++;
      if(listenCalls===1) return new Promise(r=>{resolveFirst=r;});
      return Promise.resolve({id:'tv-1',ready:false,superseded:listenCalls===2});
    }
    if(body.action==='publish'){
      publishCalls++;
      return Promise.resolve({ok:true});
    }
    return Promise.resolve({});
  });
  renderHook(()=>useConnect({screen:'tv',authed:true}));
  await act(async()=>{await vi.advanceTimersByTimeAsync(0);});
  expect(listenCalls).toBe(1);
  // Before listen resolves, state changes must not publish
  act(()=>player.setState({track:a,playing:true,time:1}));
  await act(async()=>{await vi.advanceTimersByTimeAsync(300);});
  expect(publishCalls).toBe(0);
  // Resolve first poll as healthy -> listen #2 fires and returns superseded: true
  resolveFirst({id:'tv-1',ready:false});
  await act(async()=>{await vi.advanceTimersByTimeAsync(0);});
  expect(listenCalls).toBe(2);
  // During 5000ms superseded backoff, even online/visibility wake must not loop
  await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
  act(()=>window.dispatchEvent(new Event('online')));
  await act(async()=>{await vi.advanceTimersByTimeAsync(3999);});
  expect(listenCalls).toBe(2);
  await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
  expect(listenCalls).toBe(3);
});

it('recovers receiver on publish 404 while respecting 1500ms rejoin cooldown',async()=>{
  vi.useFakeTimers();
  setToken('test');
  let listenCalls=0;
  let publishCalls=0;
  vi.spyOn(api,'connect').mockImplementation((body,signal)=>{
    if(body.action==='listen'){
      listenCalls++;
      if(listenCalls===1||listenCalls===3) return Promise.resolve({id:'tv-1',ready:false});
      return new Promise((_r,reject)=>{
        signal?.addEventListener('abort',()=>reject(Object.assign(new Error('abort'),{name:'AbortError'})));
      });
    }
    if(body.action==='publish'){
      publishCalls++;
      return Promise.reject(Object.assign(new Error('gone'),{status:404}));
    }
    return Promise.resolve({});
  });
  player.setState({track:a,playing:true,time:0});
  renderHook(()=>useConnect({screen:'tv',authed:true}));
  await act(async()=>{await vi.advanceTimersByTimeAsync(10);});
  expect(listenCalls).toBe(2);
  // First publish 404 triggers rejoin immediately (listen #3 resolves, opening #4)
  act(()=>player.setState({track:a,playing:true,time:5}));
  await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
  expect(publishCalls).toBe(1);
  expect(listenCalls).toBe(4);
  // Second publish 404 inside 1500ms cooldown waits until cooldown elapses
  act(()=>window.dispatchEvent(new Event('online')));
  await act(async()=>{await vi.advanceTimersByTimeAsync(500);});
  expect(publishCalls).toBe(2);
  expect(listenCalls).toBe(4);
  await act(async()=>{await vi.advanceTimersByTimeAsync(1100);});
  expect(listenCalls).toBe(5);
});

it('auto-rebinds on list rotation and retries once on send 404 without playing locally',async()=>{
  setToken('test');
  const oldTv={kind:'tv',id:'tv-old',name:'TV Android',state:{track:a,playing:true,time:10,queue:[]}};
  const newTv={kind:'tv',id:'tv-new',name:'TV Android',state:{track:a,playing:true,time:15,queue:[]}};
  const play=vi.fn(),showToast=vi.fn();
  const cmdTargets=[];
  let phase='old';
  vi.spyOn(api,'connect').mockImplementation(async body=>{
    if(body.action==='list') return {devices:phase==='old'?[oldTv]:[newTv]};
    cmdTargets.push(body.target);
    if(body.target==='tv-old') throw Object.assign(new Error('gone'),{status:404});
    return {state:{track:b,time:0,playing:true,queue:[]}};
  });
  const {result}=renderHook(()=>useConnect({authed:true,play,showToast}));
  await act(()=>result.current.choose(oldTv));
  phase='new';
  let state;
  await act(async()=>{state=await result.current.play(b,[b.id]);});
  expect(cmdTargets).toEqual(['tv-old','tv-new']);
  expect(state).toMatchObject({playing:true});
  expect(result.current.selected?.id).toBe('tv-new');
  expect(result.current.error).toBe('');
  expect(play).not.toHaveBeenCalled();

  // Ambiguous rotation: two matching TVs -> no rebind, stays disconnected, no local playback
  const dupA={kind:'tv',id:'dup-1',name:'TV Android',state:{track:a,playing:true,time:0,queue:[]}};
  const dupB={kind:'tv',id:'dup-2',name:'TV Android',state:{track:a,playing:true,time:0,queue:[]}};
  cmdTargets.length=0;
  api.connect.mockImplementation(async body=>{
    if(body.action==='list') return {devices:[dupA,dupB]};
    cmdTargets.push(body.target);
    throw Object.assign(new Error('gone'),{status:404});
  });
  await act(async()=>{state=await result.current.command('pause');});
  expect(state).toBe(false);
  expect(cmdTargets).toEqual(['tv-new']);
  expect(result.current.error).toBe('Pantalla desconectada');
  expect(showToast).toHaveBeenCalledWith('Pantalla desconectada');
  expect(play).not.toHaveBeenCalled();
});

it('auto-rebinds silently during list polling when device id rotates uniquely',async()=>{
  setToken('test');
  const oldTv={kind:'tv',id:'rot-1',name:'TV Sala',state:{track:a,playing:true,time:1,queue:[]}};
  const newTv={kind:'tv',id:'rot-2',name:'TV Sala',state:{track:a,playing:true,time:5,queue:[]}};
  let step=0;
  vi.spyOn(api,'connect').mockImplementation(async body=>{
    if(body.action==='list'){step++;return {devices:step<=1?[oldTv]:[newTv]};}
    return {state:{track:a,time:5,playing:true,queue:[]}};
  });
  const {result}=renderHook(()=>useConnect({authed:true,play:vi.fn()}));
  await act(()=>result.current.choose(oldTv));
  await waitFor(()=>expect(result.current.selected?.id).toBe('rot-2'),{timeout:5000});
  expect(result.current.error).toBe('');
});

it('skips JS receive when native Connect is active and forwards connect-config/connect-stop',async()=>{
  setToken('test');
  window.__velocityNativeConnect=true;
  const connect=vi.spyOn(api,'connect').mockResolvedValue({});
  const audio=Object.assign(new EventTarget(),{command:vi.fn()});
  const {result}=renderHook(()=>useConnect({screen:'tv',device:{kind:'tv',name:'TV Android'},authed:true,audioRef:{current:audio},quality:'high'}));
  await act(async()=>{await new Promise(r=>setTimeout(r,20));});
  expect(connect).not.toHaveBeenCalled();
  expect(audio.command).toHaveBeenCalledWith('connect-config',expect.objectContaining({
    enabled:true,token:'test',kind:'tv',name:'TV Android',quality:'high',
  }));
  act(()=>audio.dispatchEvent(new CustomEvent('connectid',{detail:{id:'abcd1234',active:true}})));
  expect(result.current.code).toBe('ABCD');
  act(()=>result.current.toggleReceiver());
  expect(audio.command).toHaveBeenCalledWith('connect-stop');
});
