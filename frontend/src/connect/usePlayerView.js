import {useEffect,useRef,useState} from 'react';

// Remote samples belong to the visible player, never to the local audio engine.
export function useScreenTime(sample,fallback){
  const [,tick]=useState(0);
  const running=sample?.playing && !sample.loading;
  useEffect(()=>{
    if(!running)return;
    const timer=setInterval(()=>tick(n=>n+1),300);
    return ()=>clearInterval(timer);
  },[running]);
  if(!sample)return fallback;
  const elapsed=running?Math.max(0,Math.min(15,(Date.now()-sample.sampledAt)/1000)):0;
  return Math.min(sample.duration||Infinity,sample.time+elapsed);
}

export function usePlayerView(remote,local){
  const screen=remote.selected;
  const state=screen?.state;
  const [draft,setDraft]=useState({});
  const timer=useRef({});
  const latest=useRef(remote);
  latest.current=remote;
  useEffect(()=>{
    const timers=timer.current;
    setDraft({});
    return ()=>Object.values(timers).forEach(clearTimeout);
  },[screen?.id,state?.track?.id]);

  if(!screen)return local;
  const command=(type,value)=>remote.command(type,typeof value==='function'?value(state[type]):value);
  // Keep dragging responsive and send the final value, even during an earlier acknowledgement.
  function adjust(type,value){
    setDraft(d=>({...d,[type]:value}));
    clearTimeout(timer.current[type]);
    async function commit(){
      const r=latest.current;
      if(r.selected?.id!==screen.id||r.selected.state.track?.id!==state.track?.id)return;
      if(r.busy){timer.current[type]=setTimeout(commit,90);return;}
      const pending=timer.current[type];
      await r.command(type,value);
      if(timer.current[type]===pending)setDraft(d=>({...d,[type]:undefined}));
    }
    timer.current[type]=setTimeout(commit,140);
  }
  const sample={...state,playing:state.playing&&!remote.error,time:draft.seek??state.time};
  if(draft.seek!=null)sample.sampledAt=Date.now();
  return {
    track:state.track,playing:sample.playing,loadingAudio:state.loading&&!remote.error,
    shuffle:state.shuffle,repeat:state.repeat,dur:state.duration||state.track?.durationSeconds||0,
    sample,vol:draft.volume??state.volume,nextCover:state.queue[0]?.cover,prevCover:null,
    togglePlay:()=>command(state.playing?'pause':'resume'),
    next:()=>command('next'),prev:()=>command('previous'),
    setShuffle:v=>command('shuffle',v),setRepeat:v=>command('repeat',v),
    seek:v=>adjust('seek',v),setVol:v=>adjust('volume',v),
  };
}
