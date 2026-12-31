import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {api, getToken} from '../api.js';
import {normalizeTrack, trackById} from '../catalog.js';
import {usePlayerStore as player} from '../store/playerStore.js';
import {isManualOffline, useConnectionStore} from '../store/connectionStore.js';
import {usesNativeConnect} from '../installPlatform.js';
import {connectTrack, connectState} from '../../../shared/connect.js';
import {CONNECT_TIMEOUTS, findRebindCandidate} from './connectMatch.js';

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
    const stored=sessionStorage.getItem('velocity.connect.key');
    if(/^[a-f0-9]{32}$/.test(stored||'')) return stored;
  }catch{}
  const key=identity();
  try{sessionStorage.setItem('velocity.connect.key',key);}catch{}
  return key;
}
async function request(body, signal, limit=CONNECT_TIMEOUTS.command) {
  const ctrl=new AbortController();
  const cancel=()=>ctrl.abort();
  if(signal.aborted) cancel();
  signal.addEventListener('abort',cancel,{once:true});
  const timer=setTimeout(cancel,limit);
  try {return await api.connect(body,ctrl.signal);}
  finally {clearTimeout(timer);signal.removeEventListener('abort',cancel);}
}

function commandState(command, resume) {
  const state=snapshot(command.type==='transfer'?499:12);
  if(command.type==='transfer') state.resume=resume;
  if(['queue','remove','move'].includes(command.type)){
    const s=player.getState();
    const start=Math.max(0,Math.min(s.queue.indexOf(s.track?.id),s.queue.length-500));
    state.timeline=s.queue.slice(start,start+500).map(trackById).map(connectTrack).filter(Boolean);
  }
  return state;
}

function receive(kind, name, token, local, identify) {
  const key=persistentKey(), ctrl=new AbortController();
  let revision=Date.now(), timer, rejoinTimer=null, ready=false, update, heartbeatTimer;
  let waitingBackoff=false, supersededBackoff=false, pollGen=0, pollCtrl=null, lastRejoinAt=0;
  const alive=()=>!ctrl.signal.aborted && getToken()===token && !isManualOffline();
  const send=(action,fields,signal=ctrl.signal)=>request({action,key,...fields},signal,CONNECT_TIMEOUTS.poll);
  function scheduleRejoin(){
    ready=false;
    if(!alive()) return;
    const elapsed=Date.now()-lastRejoinAt;
    if(elapsed>=CONNECT_TIMEOUTS.rejoinCooldown){
      lastRejoinAt=Date.now();
      clearTimeout(rejoinTimer);rejoinTimer=null;
      clearTimeout(timer);
      waitingBackoff=false;supersededBackoff=false;
      timer=setTimeout(listen,0);
    }else if(!rejoinTimer){
      const wait=CONNECT_TIMEOUTS.rejoinCooldown-elapsed;
      rejoinTimer=setTimeout(()=>{
        rejoinTimer=null;
        if(!alive()) return;
        lastRejoinAt=Date.now();
        clearTimeout(timer);
        waitingBackoff=false;supersededBackoff=false;
        listen();
      },wait);
    }
  }
  const publish=(fields,autoRejoin=true)=>send('publish',{state:snapshot(),revision:++revision,...fields}).catch(err=>{
    if(autoRejoin && err?.status===404) scheduleRejoin();
    throw err;
  });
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
    const gen=++pollGen;
    pollCtrl?.abort();
    const myPollCtrl=new AbortController();
    pollCtrl=myPollCtrl;
    const onParentAbort=()=>myPollCtrl.abort();
    if(ctrl.signal.aborted) myPollCtrl.abort();
    ctrl.signal.addEventListener('abort',onParentAbort,{once:true});
    waitingBackoff=false;
    supersededBackoff=false;
    if(!alive()){
      ctrl.signal.removeEventListener('abort',onParentAbort);
      return;
    }
    try {
      const poll=send('listen',{kind,...(name?{name}:{}),state:snapshot()},myPollCtrl.signal);
      const {ready:available,id,superseded}=await poll;
      if(gen!==pollGen||!alive()) return;
      if(id) identify(id);
      if(superseded){
        ready=false;
        supersededBackoff=true;
        timer=setTimeout(()=>{supersededBackoff=false;listen();},CONNECT_TIMEOUTS.supersededBackoff);
        return;
      }
      ready=true;
      if(available){
        const {command,receipt}=await send('take');
        if(gen!==pollGen||!alive()) return;
        if(command){
          const before=player.getState();
          const resume=before.playing || before.getMachineState().intent==='play';
          let accepted=false;
          try {accepted=applyCommand(command,local.current);} catch { /* reject invalid playback */ }
          await publish({receipt,accepted,state:commandState(command,resume)},false);
        }
      }
      if(gen===pollGen&&alive()) timer=setTimeout(listen,0);
    }catch(err){
      if(gen!==pollGen) return;
      ready=false;
      if(err?.status===404){
        scheduleRejoin();
      }else if(alive()&&err.status!==401&&!rejoinTimer){
        waitingBackoff=true;
        timer=setTimeout(()=>{waitingBackoff=false;listen();},3000);
      }
    }finally{
      ctrl.signal.removeEventListener('abort',onParentAbort);
    }
  }
  function onWake(){
    if(ready && alive()) publish().catch(()=>{});
    if(waitingBackoff && !supersededBackoff){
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
    ctrl.abort();pollCtrl?.abort();unsubscribe();clearTimeout(heartbeatTimer);clearTimeout(timer);clearTimeout(rejoinTimer);clearTimeout(update);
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

export function useConnect({screen,device,authed,guest=false,backendDown,showQueue,receiverKind:receiverKindProp,audioRef,nativeReceiver:nativeReceiverProp,quality='medium', ...controls}) {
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
  const identify=useCallback(id=>{receiverIdRef.current=id;setReceiverId(id);},[]);
  const [nativeBridgeActive,setNativeBridgeActive]=useState(()=>typeof window!=='undefined'&&window.__velocityNativeConnect===true);
  const nativeSupported=usesNativeConnect() && (receiverKind==='tv'||receiverKind==='car');
  const nativeActive=nativeReceiverProp===true || (nativeReceiverProp!==false && (nativeBridgeActive||nativeSupported||(typeof window!=='undefined'&&window.__velocityNativeConnect===true)));
  const nativeConfiguredRef=useRef(false);
  const [enabled,setEnabled]=useState(()=>{try{return localStorage.getItem('velocity.receiver')!=='off';}catch{return true;}});
  const session=useRef(null);
  const sequence=useRef(0);
  const locked=useRef(false);
  const pendingCmd=useRef(null);
  const selectedRef=useRef(null);
  useEffect(()=>{
    const ctrl=new AbortController();
    session.current=ctrl;
    if(pendingCmd.current){pendingCmd.current.resolve(false);pendingCmd.current=null;}
    setOpen(false);setDevices([]);select(null);setBusy(false);setError('');locked.current=false;
    receiverIdRef.current='';setReceiverId('');
    return ()=>{
      if(pendingCmd.current){pendingCmd.current.resolve(false);pendingCmd.current=null;}
      ctrl.abort();
    };
  },[token,receiverKind]);
  useEffect(()=>{
    if(!nativeActive) return;
    const targetAudio=audioRef?.current;
    if(!targetAudio?.addEventListener) return;
    const onConnectId=e=>{
      identify(e.detail?.id||'');
      if(typeof e.detail?.active==='boolean') setNativeBridgeActive(e.detail.active);
    };
    const onConnectCommand=e=>{
      const {command,receipt}=e.detail||{};
      if(!command||!receipt) return;
      const before=player.getState();
      const resume=before.playing || before.getMachineState().intent==='play';
      let accepted=false;
      try {accepted=applyCommand(command,local.current);} catch { /* reject invalid playback */ }
      targetAudio.command?.('connect-ack',{receipt,accepted,state:commandState(command,resume)});
    };
    targetAudio.addEventListener('connectid',onConnectId);
    targetAudio.addEventListener('connectcommand',onConnectCommand);
    return ()=>{
      targetAudio.removeEventListener('connectid',onConnectId);
      targetAudio.removeEventListener('connectcommand',onConnectCommand);
    };
  },[nativeActive,audioRef,identify]);
  useEffect(()=>{
    if(!nativeActive) return;
    const targetAudio=audioRef?.current;
    const shouldRun=!!token && !guest && enabled && !manual && (receiverKind==='tv'||receiverKind==='car');
    if(shouldRun){
      nativeConfiguredRef.current=true;
      targetAudio?.command?.('connect-config',{
        enabled:true,token,key:persistentKey(),kind:receiverKind,name:receiverName,quality,
      });
    }else if(nativeConfiguredRef.current){
      nativeConfiguredRef.current=false;
      targetAudio?.command?.('connect-stop');
      identify('');
    }
  },[nativeActive,audioRef,token,guest,enabled,manual,receiverKind,receiverName,quality,identify]);
  useEffect(()=>{
    if(nativeActive || !online || !receiverKind || guest || !enabled) return;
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
  },[nativeActive,receiverKind,receiverName,token,enabled,online,guest,identify]);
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
        const result=await request({action:'list',target},ctrl.signal,CONNECT_TIMEOUTS.list);
        if(ctrl.signal.aborted || version!==sequence.current) return;
        listErrorCount=0;
        setDevices(result.devices.filter(d=>d.id!==receiverIdRef.current));
        if(target){
          const probe=selectedRef.current?.id===target?selectedRef.current:{id:target};
          const {match,rebound}=findRebindCandidate(probe,result.devices,receiverIdRef.current);
          if(match){
            missCount=0;
            const nextDev=displayDevice(match);
            if(rebound) selectedRef.current=nextDev;
            select(nextDev);
            setError('');
          }else{
            missCount+=1;
            setError(missCount===1?'Reconectando pantalla…':'Pantalla desconectada');
          }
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

  const executeOne=useCallback(async (device,command,ctrl)=>{
    sequence.current++;
    let activeDevice=device;
    let targetId=device.id;
    let rebound=false;
    try{
      const {state,timeline:items}=await request({action:'command',target:targetId,command},ctrl.signal,CONNECT_TIMEOUTS.command);
      if(ctrl.signal.aborted || token!==getToken()) return false;
      sequence.current++;
      if(items) setTimeline(items.map(normalizeTrack));
      const nextDev=displayDevice(activeDevice,state);
      selectedRef.current=nextDev;
      select(nextDev);setError('');
      if(state.needsGesture)local.current.showToast('Pulsa OK en la pantalla para activar el sonido');
      return state;
    }catch(err){
      if(ctrl.signal.aborted || token!==getToken()) return false;
      if(command.type==='queue' && (err?.status===409 || pendingCmd.current)) return false;
      let finalErr=err;
      if(err?.status===404){
        try{
          const listed=await request({action:'list',target:targetId},ctrl.signal,CONNECT_TIMEOUTS.list);
          if(ctrl.signal.aborted || token!==getToken()) return false;
          const probe=selectedRef.current?.id===targetId?selectedRef.current:activeDevice;
          const candidate=findRebindCandidate(probe,listed?.devices||[],receiverIdRef.current);
          if(candidate.rebound && candidate.match && candidate.match.id!==targetId){
            rebound=true;
            activeDevice=candidate.match;
            targetId=candidate.match.id;
            const reboundDev=displayDevice(activeDevice);
            selectedRef.current=reboundDev;
            select(reboundDev);setError('');
            const retryRes=await request({action:'command',target:targetId,command},ctrl.signal,CONNECT_TIMEOUTS.command);
            if(ctrl.signal.aborted || token!==getToken()) return false;
            sequence.current++;
            if(retryRes.timeline) setTimeline(retryRes.timeline.map(normalizeTrack));
            const nextDev=displayDevice(activeDevice,retryRes.state);
            selectedRef.current=nextDev;
            select(nextDev);setError('');
            if(retryRes.state?.needsGesture)local.current.showToast('Pulsa OK en la pantalla para activar el sonido');
            return retryRes.state;
          }
        }catch(retryErr){
          if(ctrl.signal.aborted || token!==getToken()) return false;
          finalErr=retryErr;
        }
      }
      const msg=(err?.status===404 || finalErr?.status===404 || rebound)?'Pantalla desconectada':'La pantalla no confirmó la orden';
      setError(msg);local.current.showToast(msg);
      return false;
    }
  },[token]);

  const send=useCallback((device,command)=>{
    const ctrl=session.current;
    if(!device||!online||ctrl?.signal.aborted) return Promise.resolve(false);
    const isQueue=command?.type==='queue';
    if(locked.current){
      if(isQueue) return Promise.resolve(false);
      return new Promise(resolve=>{
        if(pendingCmd.current) pendingCmd.current.resolve(false);
        pendingCmd.current={
          device,command,resolve,
          previousSelectedId:selectedRef.current?.id||null,
          boundToSelected:selectedRef.current?.id===device.id,
        };
      });
    }
    locked.current=true;setBusy(true);
    return new Promise(resolveFirst=>{
      (async ()=>{
        let nextJob={device,command,resolve:resolveFirst,previousSelectedId:null,boundToSelected:false};
        try{
          while(nextJob){
            const jobDevice=nextJob.boundToSelected && selectedRef.current?.id && selectedRef.current.id!==nextJob.previousSelectedId
              ? selectedRef.current : nextJob.device;
            const res=await executeOne(jobDevice,nextJob.command,ctrl);
            nextJob.resolve(res);
            if(ctrl.signal.aborted || token!==getToken()){
              if(pendingCmd.current){pendingCmd.current.resolve(false);pendingCmd.current=null;}
              break;
            }
            nextJob=pendingCmd.current;
            pendingCmd.current=null;
          }
        }finally{
          if(!ctrl.signal.aborted){locked.current=false;setBusy(false);}
        }
      })();
    });
  },[online,token,executeOne]);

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
