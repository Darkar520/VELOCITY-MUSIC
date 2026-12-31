import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { cacheTrack, normalizeTrack, trackById, saveMeta } from '../catalog.js';
import { usePlayerStore as store } from '../store/playerStore.js';
import { useLibraryStore } from '../store/libraryStore.js';
import { isManualOffline, isEffectivelyOffline } from '../store/connectionStore.js';
import { installedVersion } from '../androidUpdates.js';
import { androidCode } from '../../../shared/androidUpdates.js';
import { readSnapshot } from '../playerSnapshot.js';
import { orderSmartShuffleTail } from '../audio/smartShuffle.js';

export function newStation(account, seed, ids, opts = {}) {
  const collection = !opts.radio && ids.length > 1;
  const origin = collection ? ids : [seed];
  const counts = new Map();
  for (const id of origin) {
    const artist = trackById(id)?.artistId;
    if (artist) counts.set(artist,(counts.get(artist)||0)+1);
  }
  const kind=opts.from?.kind;
  const recent=useLibraryStore.getState().recent?.find(id=>origin.includes(id));
  const seeds = [!collection ? seed : kind==='album' ? ids[0] : kind==='liked' ? recent || ids[0] : seed];
  const artists = new Set([trackById(seeds[0])?.artistId]);
  if (collection) {
    for (const [artist] of [...counts].sort((a,b)=>b[1]-a[1])) {
      if (artists.has(artist)) continue;
      seeds.push(origin.find(id=>trackById(id)?.artistId===artist));
      artists.add(artist);
      if (seeds.length===3) break;
    }
  }
  return {version:1,station:globalThis.crypto?.randomUUID?.() || Date.now()+'-'+Math.random().toString(36).slice(2),
    account,seeds,collection,kind,mode:opts.radioMode || 'all',revision:0,removed:[],skipped:[]};
}

export function editStation(id, kind) {
  const {station:s} = store.getState();
  if (!s) return;
  const removed = new Set(s.removed);
  if (kind==='remove') removed.add(id);
  if (kind==='add') removed.delete(id);
  const skipped = kind==='skip' ? [...s.skipped,id].slice(-50) : s.skipped;
  store.setState({station:{...s,revision:s.revision+1,removed:[...removed],skipped}});
}

// Move a playable choice forward, leaving unavailable manual entries next in line.
export function localStep(s, queue, current, downloads) {
  const i=queue.indexOf(current);
  if (i<0 || !downloads?.size) return null;
  const future=queue.slice(i+1);
  const next=future.find(id=>downloads.has(id) && trackById(id));
  const artists=new Set(s.seeds.map(id=>trackById(id)?.artistId).filter(Boolean));
  const past=queue.slice(0,i);
  const id=next || [...downloads].find(id=>!queue.includes(id) && !s.removed.includes(id)
    && artists.has(trackById(id)?.artistId)) ||
    past.find(id=>id!==current && downloads.has(id) && !s.removed.includes(id) && trackById(id));
  if (!id) return null;
  if (next) future.splice(future.indexOf(next),1);
  return {id,queue:[...past.filter(previous=>previous!==id),current,id,...future]};
}

function adopt(data, account, cold) {
  const state = store.getState();
  const s = data.station;
  if (!s || s.account!==account || s.version!==1 || !Array.isArray(data.items) ||
      !data.items.some(item=>item.id===data.currentId)) return;
  if (cold && (state.playing || state.getMachineState().intent==='play' || readSnapshot()?.ts >= data.ts)) return;
  if (!cold && state.station && (state.station.station!==s.station || state.station.revision>s.revision ||
      (state.station.revision===s.revision && (state.station.nativePage||0)>(s.nativePage||0)))) return;
  if (!cold && state.queue.length>500 && state.queue.length>data.items.length &&
      state.queue.indexOf(data.currentId)<state.queue.length-5) return;
  const queue = data.items.map(({id,title,artist,artwork,durationMs,album,artistId})=>{
    cacheTrack({...trackById(id),id,title,artist,album,artistId:artistId || trackById(id)?.artistId,
      cover:artwork || trackById(id)?.cover,durationSeconds:durationMs/1000});
    return id;
  });
  const patch = {queue,station:s};
  const curIdx = queue.indexOf(data.currentId);
  const afterIds = new Set(queue.slice(curIdx + 1));
  patch.manualQueue = (state.manualQueue || []).filter((id) => afterIds.has(id));
  patch.shuffleHistory = state.shuffleHistory?.includes(data.currentId)
    ? state.shuffleHistory.slice(-200)
    : [...(state.shuffleHistory || []), data.currentId].slice(-200);
  if (cold) {
    const track = trackById(data.currentId);
    Object.assign(patch,{track,time:data.positionMs/1000,duration:track.durationSeconds,playing:false});
  }
  store.setState(patch);
  if (cold) state.hydrate({trackId:data.currentId,position:patch.time,urlFresh:false});
  saveMeta();
}

export function useStation({account, audioRef, trackId, queue, playing, autoplay, repeat, backendDown, quality, radioRef, radioSeedRef}) {
  const s = store(state=>state.station);
  const [ticket,setTicket] = useState(null);
  const [retry,setRetry] = useState(0);
  const [waiting,setWaiting] = useState(null);
  const online = !backendDown && !isEffectivelyOffline() && navigator.onLine!==false;
  const active = !!(s && account && s.account===account && autoplay && !repeat);
  const grant = ticket?.id===s?.station && ticket?.account===account ? ticket?.grant : null;
  useEffect(()=>{
    if (!ticket) return;
    const timer=setTimeout(()=>setTicket(null),23*60*60*1000);
    return ()=>clearTimeout(timer);
  },[ticket]);
  const native = androidCode(installedVersion()) >= androidCode('3.49.0') && audioRef.current?.native;
  const pending = active && waiting && waiting.id===s.station && waiting.trackId===trackId;
  const running = playing || pending;
  // A natural end can precede a slow page or a network recovery. Only the
  // same paused-at-end machine state may consume the deferred transition.
  useEffect(()=>{
    const audio=audioRef.current;
    if (!audio || !active || native) return;
    audio.waitForStation = resume => setWaiting({id:s.station,trackId,resume,
      machine:store.getState().getMachineState()});
    return ()=>{ delete audio.waitForStation; };
  },[audioRef,active,native,s?.station,trackId]);
  useEffect(()=>{
    if (!waiting) return;
    const now=store.getState();
    if (!pending || playing || now.getMachineState()!==waiting.machine || waiting.machine.focus==='yielded') {
      setWaiting(null);
      return;
    }
    const i=queue.indexOf(trackId);
    if (online && i>=0 && i+1<queue.length && now.queue===queue) {
      setWaiting(null);
      waiting.resume();
    }
  },[waiting,pending,playing,queue,trackId,online]);
  useEffect(()=>{
    const audio=audioRef.current;
    if (!audio || !account) return;
    if (s && s.account!==account) {
      store.setState({station:null,queue:[],track:null,time:0});
      return;
    }
    const live=e=>adopt(e.detail,account,false);
    const saved=e=>{ if (!audio.nativeId) adopt(e.detail,account,true); };
    const restore=()=>audio.command?.(audio.nativeId ? 'sync' : 'station-restore',{account});
    audio.addEventListener('stationqueue',live);
    audio.addEventListener('stationsaved',saved);
    audio.addEventListener('ready',restore);
    if (native && !audio.opened) restore();
    return ()=>{
      audio.removeEventListener('stationqueue',live);
      audio.removeEventListener('stationsaved',saved);
      audio.removeEventListener('ready',restore);
    };
  },[account,audioRef,native,s?.account]);
  useEffect(()=>{
    const audio = audioRef.current;
    if (!audio) return;
    audio.stationActive = !!(active && grant);
    if (active && grant) {
      radioRef.current=true;
      radioSeedRef.current=s.seeds[0];
    }
    return ()=>{ audio.stationActive=false; };
  },[active,grant,s,audioRef,radioRef,radioSeedRef]);
  useEffect(()=>{
    if (!active || !online || !running || grant || !api.stationRequest) return;
    const ctrl = new AbortController();
    const {station,seeds,mode}=s;
    api.stationRequest({station,seeds,mode},ctrl.signal).then(({grant})=>{
      if (!ctrl.signal.aborted && grant) {
        setTicket({id:station,account,grant});
      }
    }).catch(()=>{ /* Old backend keeps the existing queue controller. */ });
    const timer=setTimeout(()=>setRetry(n=>n+1),60000);
    return ()=>{ctrl.abort();clearTimeout(timer);};
  },[active,online,running,s?.station,account,grant,retry]);
  useEffect(()=>{
    if (!active || !running || !online || !grant || native) return;
    const index = queue.indexOf(trackId);
    if (index<0 || queue.length-index>5) return;
    const ctrl = new AbortController();
    let timer;
    const again=()=>{ if (!ctrl.signal.aborted) timer=setTimeout(()=>setRetry(n=>n+1),pending ? 5000 : 30000); };
    const {station,removed,skipped}=s;
    const requestState = store.getState();
    const historySeen = new Set();
    const history = [...(requestState.shuffleHistory || []), ...queue.slice(Math.max(0,index-199),index+1)]
      .filter((id) => { if (historySeen.has(id)) return false; historySeen.add(id); return true; }).slice(-200);
    api.stationRequest({station,removed,skipped,quality,history,
      pending:queue.slice(index+1)},ctrl.signal,grant).then(page=>{
      const now = store.getState();
      if (ctrl.signal.aborted || now.station!==s || now.queue!==queue || page.station!==station || isManualOffline()) return;
      const tracks = page.tracks.filter(t=>!removed.includes(t.id) && t.id!==trackId && !queue.slice(index+1).includes(t.id));
      if (!tracks.length) { again(); return; }
      const ids=tracks.map(t=>normalizeTrack(t).id);
      const past=queue.slice(Math.max(0,index-199),index).filter(id=>!ids.includes(id));
      const ordered = now.shuffle === true
        ? orderSmartShuffleTail([...past, ...queue.slice(index)], ids, { lookup: trackById, shuffleHistory: now.shuffleHistory, stationSeeds: s.seeds })
        : ids;
      store.setState({queue:[...past,...queue.slice(index),...ordered]});
      saveMeta();
    }).catch(err=>{
      if (ctrl.signal.aborted) return;
      if (err.status===401) setTicket(null); else again();
    });
    return ()=>{ctrl.abort();clearTimeout(timer);};
  },[active,running,online,grant,native,queue,trackId,s,quality,retry]);
  return active && grant && native ? {station:s,grant,quality,manualOffline:isManualOffline()} : null;
}
