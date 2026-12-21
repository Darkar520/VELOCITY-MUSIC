import {useEffect, useMemo, useRef, useState} from 'react';
import {api} from '../api.js';
import {cacheTrack, normalizeTrack, trackById} from '../catalog.js';
import {preferenceKey, artistIdentity} from '../feed/tasteProfile.js';
import {recentQueries} from '../feed/personalizedShelves.js';
import {rememberedSearchSeed,selectSearchSeed,MIX_MIN} from '../feed/seededMix.js';
import {fillStation,stationSeeds} from '../feed/homeStations.js';
import {recommendationCache} from '../feed/recommendationCache.js';
import {isManualOffline} from '../store/connectionStore.js';

const responses = recommendationCache(64);
const none = [];
export function useHomeStations({account,mode,active,preserveVisit=false,enabled,offline,rows,recent,favs,prefs,searches}) {
  const [turn,rotate] = useState(0);
  const [day,setDay]=useState(()=>Math.floor(Date.now()/86400000));
  const [visit,revisit] = useState(0);
  const [result,set] = useState(null);
  const profile = JSON.stringify([account,mode,preferenceKey(prefs),recentQueries(searches),turn,visit,day]);
  const context = useMemo(()=>({
    history:recent.map(trackById).filter(Boolean), favorites:favs.map(trackById).filter(Boolean),
  // Keep the current cards still while playing a song or editing a heart.
  }),[profile,!!recent.length,!!favs.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const pool = useRef([]);
  pool.current=useMemo(()=>rows.flatMap(r=>r.mixes.flatMap(m=>m.tracks||[])),[rows]);
  const first=pool.current[0];
  const needsSeed=!context.history.length&&!context.favorites.length&&!recentQueries(searches).length;
  const fallback=needsSeed && !preferenceKeyAvailable(prefs) ? first?.id : null;
  useEffect(()=>{
    let left=false;
    const today=()=>{if(document.visibilityState==='visible')setDay(Math.floor(Date.now()/86400000));};
    document.addEventListener('visibilitychange',today);
    const unsubscribe=active?.subscribe?.(visible=>{
      // Returning from a mix on TV must preserve the row that owns remote focus.
      if(visible && left){today();if(!preserveVisit)revisit(n=>n+1);}
      left=!visible;
    });
    return ()=>{unsubscribe?.();document.removeEventListener('visibilitychange',today);};
  },[active,preserveVisit]);
  useEffect(()=>{
    if(!enabled || offline || isManualOffline() || navigator.onLine===false)return;
    if(document.visibilityState==='hidden'){
      const visible=()=>{if(document.visibilityState==='visible')revisit(n=>n+1);};
      document.addEventListener('visibilitychange',visible);
      return ()=>document.removeEventListener('visibilitychange',visible);
    }
    const controller=new AbortController();
    const {signal}=controller;
    const pending=new Map();
    const key=profile;
    const timer=setTimeout(()=>{
      controller.abort();
      set(prev=>prev?.key===key?{...prev,loading:false}:prev);
    },32000);
    const request=(type,id)=>{
      if(signal.aborted || isManualOffline() || !id || document.visibilityState==='hidden')return Promise.resolve([]);
      const k=JSON.stringify([account,type,id]);
      const cached=responses.get(k);
      if(cached)return Promise.resolve(cached);
      if(!pending.has(k))pending.set(k,(async()=>{
        const single=new AbortController();
        const abort=()=>single.abort();
        signal.addEventListener('abort',abort,{once:true});
        const timeout=setTimeout(abort,8500);
        try{
          const raw=type==='radio'?await api.radio(id,100,single.signal):
            type==='artist'?(await api.artist(id,single.signal))?.topSongs:await api[type](id,single.signal);
          if(signal.aborted || single.signal.aborted)return [];
          const list=(raw||[]).filter(t=>t?.id&&t.title&&t.artist).map(normalizeTrack);
          if(list.length)responses.put(k,list);
          return list;
        }catch{return [];}
        finally{clearTimeout(timeout);signal.removeEventListener('abort',abort);}
      })());
      return pending.get(k);
    };
    const known=new Set([...recent,...favs]);
    const run=async()=>{
      const seeds=stationSeeds({...context,mode,turn:turn+(day%7),prefs,searches:[]});
      if(mode!=='familiar') {
        const query=recentQueries(searches)[0];
        if(query)seeds.unshift({query,reason:'Por tu búsqueda'});
      }
      if(!seeds.length && fallback)seeds.push({seed:first,reason:'De tus estilos'});
      const completed=[];
      let cursor=0;
      const worker=async()=>{
        while(cursor<seeds.length && !signal.aborted && completed.length<4){
          const index=cursor++;
          const item=seeds[index];
          let seed=item.seed;
          if(item.query)seed=rememberedSearchSeed(item.query,account)||
            selectSearchSeed(item.query,await request('search',item.query),{prefs});
          if(item.name)seed=(await request('search',item.name)).find(t=>artistIdentity(t.artist)===artistIdentity(item.name));
          if(!seed||signal.aborted)continue;
          const tracks=await fillStation({seed,prefs,pool:pool.current,request,signal,mode,known,turn});
          if(signal.aborted || tracks.length!==MIX_MIN || completed.some(s=>s.seed.id===seed.id))continue;
          tracks.forEach(cacheTrack);
          completed.push({index,seed,label:'Radio de '+seed.artist,reason:item.reason,tracks});
          // An artist-only profile often has no genre roster. Use direct
          // neighbours of the first seed, never a chain of unrelated hops.
          if(completed.length===1 && mode!=='familiar' && seeds.length<5){
            const seen=new Set(seeds.map(s=>artistIdentity(s.name||s.seed?.artist)));
            seen.add(artistIdentity(seed.artist));
            for(const neighbour of tracks){
              const artist=artistIdentity(neighbour.artist);
              if(seen.has(artist))continue;
              seen.add(artist);
              seeds.push({seed:neighbour,reason:'Cerca de '+seed.artist});
              if(seeds.length>=5)break;
            }
          }
          set({key,loading:true,stations:[...completed].sort((a,b)=>a.index-b.index)});
        }
      };
      await Promise.all([worker(),worker()]);
    };
    set(prev=>({key,loading:true,stations:prev?.key===key?prev.stations:none}));
    run().catch(()=>{}).finally(()=>{
      clearTimeout(timer);
      if(!signal.aborted)set(prev=>prev?.key===key?{...prev,loading:false}:prev);
    });
    return ()=>{controller.abort();clearTimeout(timer);};
  },[profile,context,enabled,offline,fallback]); // eslint-disable-line react-hooks/exhaustive-deps
  return {...context,turn,profile,refresh:()=>rotate(t=>t+1),
    stations:enabled&&!offline&&result?.key===profile?result.stations:none,
    loading:enabled&&!offline&&!!result?.loading};
}

function preferenceKeyAvailable(prefs) {
  return !!(prefs?.artists?.length || prefs?.genres?.length || Array.isArray(prefs)&&prefs.length);
}
