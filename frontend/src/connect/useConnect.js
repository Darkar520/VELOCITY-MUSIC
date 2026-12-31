import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {api, getToken} from '../api.js';
import {normalizeTrack, trackById} from '../catalog.js';
import {usePlayerStore as player} from '../store/playerStore.js';
import {isManualOffline, useConnectionStore} from '../store/connectionStore.js';
import {connectTrack, connectState} from '../../../shared/connect.js';

export function playCommand(t, ids, opts={}, position=0) {
  const list=ids?.length?ids:[t.id];
  const i=list.indexOf(t.id);
  const start=Math.max(0,Math.min(i,list.length-500));
  const tracks=list.slice(start,start+500).map(id=>connectTrack(id===t.id?t:trackById(id))).filter(Boolean);
  if(!tracks.some(item=>item.id===t.id)) tracks.unshift(connectTrack(t));
  const seed=opts.radio && opts.radioSeed && connectTrack(trackById(opts.radioSeed));
  return {type:'play',tracks:tracks.slice(0,500),id:t.id,position,radio:!!opts.radio,mode:opts.radioMode,...(seed?{seed}:{}),...(opts.preserveOrder===true?{preserveOrder:true}:{})};
}

function snapshot(limit=12) {
  const s=player.getState();
  const i=s.queue.indexOf(s.track?.id);
  return connectState({...s,loading:s.loadingAudio,needsGesture:s.getMachineState().pendingGestureResume,
    seed:trackById(s.station?.seeds?.[0]),mode:s.station?.mode,collection:!!s.station?.collection,
    queue:s.queue.slice(i+1,i+1+limit).map(trackById)},limit);
}

export function applyCommand(c, local) {
  const s=player.getState();
  switch(c.type){
    case 'play': {
      const tracks=c.tracks.map(normalizeTrack);
      const track=tracks.find(t=>t.id===c.id);
      if(!track) return false;
      const seed=c.seed && normalizeTrack(c.seed);
      local.play(track,tracks.map(t=>t.id),{restart:true,radio:c.radio,radioMode:c.mode,resumeAt:c.position,
        ...(seed?{radioSeed:seed.id}:{}),...(c.paused?{paused:true}:{}),...(c.preserveOrder===true?{preserveOrder:true}:{})});
      return true;
    }
    case 'volume': local.setVol(c.value);return true;
    case 'shuffle': local.setShuffle(c.value);return true;
    case 'repeat': local.setRepeat(c.value);return true;
    case 'queue': return true;
    case 'jump':
      if(!s.queue.includes(c.id)||!trackById(c.id))return false;
      local.play(trackById(c.id),s.queue,{keepMix:true});return true;
    case 'remove':
      if(s.track?.id===c.id||!s.queue.includes(c.id))return false;
      local.removeFromQueue(c.id);return true;
    case 'move': {
      const from=s.queue.indexOf(c.id),to=s.queue.indexOf(c.to);
      if(from<0||to<0)return false;
      local.reorderQueue(from,to);return true;
    }
    case 'add': local.addToQueue(normalizeTrack(c.track).id);return true;
  }
  if(!s.track) return false;
  const active=s.getMachineState().intent==='play'||s.playing;
  switch(c.type){
    case 'transfer':
    case 'pause': if(active) local.togglePlay();break;
    case 'resume': if(!active) local.togglePlay();break;
    case 'next': local.next();break;
    case 'previous': local.prev();break;
    case 'seek': local.seek(Math.min(s.duration||c.value,c.value));break;
    default: return false;
  }
  return true;
}

function identity(){
  return Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
}
function persistentKey(){
  try{
    const stored=localStorage.getItem('velocity.connect.key');
    if(/^[a-f0-9]{32}$/.test(stored||'')) return stored;
  }catch{}
  const key=identity();
  try{localStorage.setItem('velocity.connect.key',key);}catch{}
  return key;
}
async function request(body, signal, limit=10000) {
  const ctrl=new AbortController();
  const cancel=()=>ctrl.abort();
  if(signal.aborted) cancel();
  signal.addEventListener('abort',cancel,{once:true});
  const timer=setTimeout(cancel,limit);
  try {return await api.connect(body,ctrl.signal);}
  finally {clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}

function receive(kind, name, token, local, identify) {
  const key=persistentKey(), ctrl=new AbortController();
  let revision=Date.now(), timer, ready=false, update, heartbeatTimer, waitingBackoff=false;
  const alive=()=>!ctrl.signal.aborted && getToken()===token && !isManualOffline();
  const send=(action,fields)=>request({action,key,...fields},ctrl.signal,20000);
  const publish=fields=>send('publish',{state:snapshot(),revision:++revision,...fields});
  function changed(s,prev) {
    if(!ready||!alive()||update) return;
    if(s.track===prev.track && s.playing===prev.playing && s.loadingAudio===prev.loadingAudio &&
      s.mediaInterrupted===prev.mediaInterrupted && s.volume===prev.volume && s.queue===prev.queue &&
      s.repeat===prev.repeat && s.shuffle===prev.shuffle && s.duration===prev.duration && Math.abs(s.time-prev.time)<1) return;
    update=setTimeout(()=>{
      update=null;
      if(alive()) publish().catch(()=>{});
    },130);
  }
  async function listen() {
    waitingBackoff=false;
    if(!alive()) return;
    try {
      const poll=send('listen',{kind,...(name?{name}:{}),state:snapshot()});
      ready=true;
      const {ready:available,id}=await poll;
      if(!alive()) return;
      identify(id);
      if(available){
        const {command,receipt}=await send('take');
        if(!alive()) return;
        if(command){
          const before=player.getState();
          const resume=before.playing || before.getMachineState().intent==='play';
          let accepted=false;
          try {accepted=applyCommand(command,local.current);} catch { /* reject invalid playback */ }
          const state=snapshot(command.type==='transfer'?499:12);
          if(command.type==='transfer')state.resume=resume;
          if(['queue','remove','move'].includes(command.type)){
            const s=player.getState();
            const start=Math.max(0,Math.min(s.queue.indexOf(s.track?.id),s.queue.length-500));
            state.timeline=s.queue.slice(start,start+500).map(trackById).map(connectTrack).filter(Boolean);
          }
          await publish({receipt,accepted,state});
        }
      }
      if(alive()) timer=setTimeout(listen,0);
    }catch(err){
      ready=false;
      if(alive()&&err.status!==401){
        waitingBackoff=true;
        timer=setTimeout(()=>{waitingBackoff=false;listen();},3000);
      }
    }
  }
  function onWake(){
    if(ready && alive()) publish().catch(()=>{});
    if(waitingBackoff){
      clearTimeout(timer);
      waitingBackoff=false;
      listen();
    }
  }
  function onVisible(){
    if(document.visibilityState==='visible') onWake();
  }
  const unsubscribe=player.subscribe(changed);
  function heartbeat(){
    heartbeatTimer=setTimeout(()=>{
      if(ready && alive()) publish().catch(()=>{});
      heartbeat();
    },player.getState().playing && document.visibilityState!=='hidden'?4000:20000);
  }
  heartbeat();
  document.addEventListener('visibilitychange',onVisible);
  window.addEventListener('online',onWake);
  timer=setTimeout(listen,0);
  return ()=>{
    ctrl.abort();unsubscribe();clearTimeout(heartbeatTimer);clearTimeout(timer);clearTimeout(update);
    document.removeEventListener('visibilitychange',onVisible);
    window.removeEventListener('online',onWake);
    identify('');
    if(getToken()===token&&!isManualOffline()) api.connect({action:'leave',key}).catch(()=>{});
  };
}

function displayDevice(device,state=device.state){
  const view=connectState(state);
  if(view.track) {
    const prior=trackById(view.track.id);
    view.track=prior && prior.title===view.track.title && prior.artist===view.track.artist && prior.cover===view.track.cover
      ? prior : normalizeTrack(view.track);
  }
  view.sampledAt=Date.now()-Math.min(15000,state.age||0);
  return {...device,name:device.name||'',state:view};
}

export function useConnect({screen,device,authed,guest=false,backendDown,showQueue,receiverKind:receiverKindProp, ...controls}) {
  const receiverKind=receiverKindProp||screen||device?.kind||'';
  const receiverName=device?.name||'';
  const token=authed?getToken():null;
  const manual=useConnectionStore(s=>s.manualOffline);
  const online=!!token && !backendDown && !manual;
  const local=useRef(controls);
  useLayoutEffect(()=>{local.current=controls;});
  const [open,setOpen]=useState(false);
  const [devices,setDevices]=useState([]);
  const [selected,select]=useState(null);
  const [timeline,setTimeline]=useState(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [receiverId,setReceiverId]=useState('');
  const receiverIdRef=useRef('');
  function identify(id){receiverIdRef.current=id;setReceiverId(id);}
  const [enabled,setEnabled]=useState(()=>{try{return localStorage.getItem('velocity.receiver')!=='off';}catch{return true;}});
  const session=useRef(null);
  const sequence=useRef(0);
  const locked=useRef(false);
  const selectedRef=useRef(null);
  useEffect(()=>{
    const ctrl=new AbortController();
    session.current=ctrl;
    setOpen(false);setDevices([]);select(null);setBusy(false);setError('');locked.current=false;
    receiverIdRef.current='';setReceiverId('');
    return ()=>ctrl.abort();
  },[token,receiverKind]);
  useEffect(()=>{
    if(!online || !receiverKind || guest || !enabled) return;
    let stop;
    function start(){if(!stop) stop=receive(receiverKind,receiverName,token,local,identify);}
    function end(){stop?.();stop=null;receiverIdRef.current='';identify('');}
    function pageHide(e){if(!e.persisted) end();}
    start();
    window.addEventListener('beforeunload',end);
    window.addEventListener('pagehide',pageHide);
    window.addEventListener('pageshow',start);
    return ()=>{
      window.removeEventListener('beforeunload',end);
      window.removeEventListener('pagehide',pageHide);
      window.removeEventListener('pageshow',start);
      end();
    };
  },[receiverKind,receiverName,token,enabled,online,guest]);
  const target=selected?.id;
  selectedRef.current=selected;
  useEffect(()=>{
    if(guest||(!open&&!target))return;
    if(!online){setDevices([]);setError('Sin conexión');return;}
    const ctrl=new AbortController();
    let timer, missCount=0, listErrorCount=0;
    async function refresh(){
      const version=sequence.current;
      try{
        const result=await request({action:'list',target},ctrl.signal,6500);
        if(ctrl.signal.aborted || version!==sequence.current) return;
        listErrorCount=0;
        setDevices(result.devices.filter(d=>d.id!==receiverIdRef.current));
        const device=result.devices.find(d=>d.id===target);
        if(device){
          missCount=0;
          select(displayDevice(device));
          setError('');
        }else if(target){
          missCount+=1;
          setError(missCount===1?'Reconectando pantalla…':'Pantalla desconectada');
        }else{missCount=0;setError('');}
      }catch{
        if(!ctrl.signal.aborted){
          listErrorCount+=1;
          if(listErrorCount>=2){setDevices([]);setError('No se pudo consultar las pantallas');}
        }
      }
      finally{
        if(!ctrl.signal.aborted)timer=setTimeout(refresh,target?1400:2400);
      }
    }
    refresh();
    return ()=>{ctrl.abort();clearTimeout(timer);};
  },[open,target,online,guest]);

  const send=useCallback(async (device,command)=>{
    const ctrl=session.current;
    if(!device||!online||ctrl?.signal.aborted||locked.current) return false;
    locked.current=true;setBusy(true);sequence.current++;
    try{
      const {state,timeline:items}=await request({action:'command',target:device.id,command},ctrl.signal);
      if(ctrl.signal.aborted || token!==getToken()) return false;
      sequence.current++;
      if(items) setTimeline(items.map(normalizeTrack));
      select(displayDevice(device,state));setError('');
      if(state.needsGesture)local.current.showToast('Pulsa OK en la pantalla para activar el sonido');
      return state;
    }catch(err){
      if(!ctrl.signal.aborted) {
        const msg=err.status===404?'Pantalla desconectada':'La pantalla no confirmó la orden';
        setError(msg);local.current.showToast(msg);
      }
      return false;
    }finally{
      if(!ctrl.signal.aborted){locked.current=false;setBusy(false);}
    }
  },[online,token]);

  const kind=selected?.kind;
  const preview=selected?.state?.queue?.map(t=>t.id).join(',');
  const queueKey=showQueue && target && selected.state.track?.id;
  useEffect(()=>{
    setTimeline(null);
    if(!queueKey || !online) return;
    let timer;
    function read(){
      if(locked.current)timer=setTimeout(read,150);
      else send(selectedRef.current||{id:target,kind},{type:'queue'});
    }
    timer=setTimeout(read,150);
    return ()=>clearTimeout(timer);
  },[target,kind,queueKey,preview,online,send]);

  function continuation(state,paused){
    return {type:'play',tracks:[state.track,...state.queue],id:state.track.id,position:state.time,
      paused,radio:!!state.seed&&!state.collection,seed:state.seed,mode:state.mode,preserveOrder:true};
  }
  function detach(){
    if(locked.current)return;
    // Without a confirmed stop the other device may still be audible.
    const state=selected?.state;
    if(state?.track) applyCommand(continuation(state,true),local.current);
    select(null);setOpen(false);setError('');
  }
  async function choose(device) {
    if(locked.current || (device && !online)) return;
    const s=player.getState();
    if(!device && (error||!online)){detach();return;}
    const moving=selected?.state?.track && device?.id!==target;
    const from=moving?await send(selected,{type:'transfer'}):null;
    if(moving && !from) return;
    const cmd=from?.track?continuation(from,!(from.resume??selected.state.playing)):null;
    if(!device){
      if(cmd) applyCommand(cmd,local.current);
      select(null);
    }else if(device.id!==target){
      if(cmd){
        if(!await send(device,cmd)) return;
      }else if(!selected && s.track && (!device.state.track||s.playing||s.getMachineState().intent==='play')){
        const current=playCommand(s.track,s.queue,{radio:s.station&&!s.station.collection,radioMode:s.station?.mode,preserveOrder:true},s.time);
        current.seed=connectTrack(trackById(s.station?.seeds?.[0]));
        current.paused=!(s.playing||s.getMachineState().intent==='play');
        if(!current.paused)local.current.togglePlay();
        if(!await send(device,current)) return;
      }else {
        select(displayDevice(device));
        if(!device.state.track)s.setExpanded(false);
      }
    }
    setOpen(false);setError('');
  }
  const routedPlay=useCallback((track,ids,opts)=>{
    if(!selected) return local.current.play(track,ids,opts);
    if(track) return send(selected,playCommand(track,ids,opts));
  },[selected,send]);
  return {selected,devices,open,setOpen,choose,busy,error,enabled,receiver:screen,canReceive:!!receiverKind&&!guest,receiverKind,code:receiverId?.slice(0,4).toUpperCase(),
    toggleReceiver:()=>{
      try{localStorage.setItem('velocity.receiver',enabled?'off':'on');}catch{ /* in memory */ }
      setEnabled(!enabled);
    },
    detach,
    timeline,
    remove:id=>selected?send(selected,{type:'remove',id}):local.current.removeFromQueueToast(id),
    jump:id=>send(selected,{type:'jump',id}),
    move:(id,to)=>send(selected,{type:'move',id,to}),
    command:(type,value)=>send(selected,{type,value}),
    play:routedPlay,
    add:id=>selected?send(selected,{type:'add',track:connectTrack(trackById(id))}):local.current.addToQueue(id)};
}
