/**
 * Inicio: preferences first, bounded work, progressive publication.
 * Download availability is not a listening preference.
 */
import {useEffect,useMemo,useState} from 'react';
import {api,getToken} from '../api.js';
import {cacheIdentity} from '../favoriteOutbox.js';
import {dedupeByTitle,capPerArtist} from '../helpers.js';
import {SEED_ROWS} from '../constants.js';
import {trackById,normalizeTrack,cacheTrack} from '../catalog.js';
import {loadFeedCache,saveFeedCache} from '../feed/feedCache.js';
import {readFeedMixCycle} from '../feed/feedCycle.js';
import {preferenceKey,starterQueries,genreArtists,artistIdentity} from '../feed/tasteProfile.js';
import {prepareMix,balancedMix,canFillMix,contextualPool,deepRecommendationRowsAsync,MIX_TARGET} from '../feed/deepMixes.js';
import {offlineMixes,favArtistMixes,recentSliceMixes} from '../feed/mixBuilders.js';
import {useLibraryStore} from '../store/libraryStore.js';
import {usePlayerStore} from '../store/playerStore.js';
import {librarySections as localSections} from '../feed/homeStations.js';
import {fullSelection,uniqueSongs} from '../feed/seededMix.js';

async function pool(items,limit,fn){
  let cursor=0;
  await Promise.all(Array.from({length:Math.min(items.length,limit)},async()=>{
    while(cursor<items.length){const item=items[cursor++];try{await fn(item);}catch{/* isolate a failed collection */}}
  }));
}
function localRows(store,downloadIds) {
  const rows=[];
  function append(section,mixes) {
    const usable=mixes.filter(m=>m?.tracks?.length);
    if(usable.length)rows.push({section,mixes:usable});
  }
  append('Escuchado recientemente',recentSliceMixes(store.recent));
  append('De tus Me gusta',favArtistMixes(store.favs));
  append('Tus playlists',[...store.playlists,...store.savedPlaylists].slice(0,8).map(p=>({
    label:p.name||'Tu playlist',tracks:(p.trackIds||[]).map(trackById).filter(Boolean).slice(0,200),
  })));
  if(downloadIds)append('Listas para offline',offlineMixes([...downloadIds]));
  return rows;
}

export function useHomeFeed({authed,downloaded,recentSearches=[],onboardPrefs,offline=false}){
  const account=cacheIdentity(localStorage.getItem('velocity.email')||'',getToken());
  const nonce=useLibraryStore(s=>s.feedNonce);
  const storedDownloads=usePlayerStore(s=>s.downloaded);
  const downloads=downloaded||storedDownloads;
  const hasExplicitTaste=starterQueries(onboardPrefs).length>0;
  const baseProfile=account+':home5:'+preferenceKey(onboardPrefs);
  const [rotation,setRotation]=useState(()=>({profile:baseProfile,...readFeedMixCycle(baseProfile)}));
  const mixCycle=rotation.profile===baseProfile?rotation.cycle:readFeedMixCycle(baseProfile).cycle;
  useEffect(()=>{
    const current=readFeedMixCycle(baseProfile);
    if(rotation.profile!==baseProfile||rotation.cycle!==current.cycle)setRotation({profile:baseProfile,...current});
    const timer=setTimeout(()=>setRotation({profile:baseProfile,...readFeedMixCycle(baseProfile)}),Math.max(1,current.nextAt-Date.now()+25));
    return()=>clearTimeout(timer);
  },[baseProfile,mixCycle]);
  const signature=useMemo(()=>offline ? JSON.stringify([...downloads]) : '',[downloads,offline]);
  useEffect(()=>{
    if(!authed)return;
    const store=useLibraryStore.getState();
    const profile=baseProfile+':cycle:'+mixCycle;
    const cached=loadFeedCache(profile,8*3600000);
    const prior=cached || loadFeedCache(profile);
    const savedExtra=(prior||[]).filter(s=>/^Más por descubrir \d+$/.test(s.section));
    const remote=(prior||[]).filter(s=>!localSections.has(s.section));
    const localOnly=offline||navigator.onLine===false;
    let local=localRows(store,localOnly?downloads:null);
    let cancelled=false, published=false, timer;
    const requests=new Map(),controllers=new Set(),rows=[];
    const alive=()=>!cancelled;
    const prefs=Array.isArray(onboardPrefs)?onboardPrefs:onboardPrefs?.genres||[];
    const artists=onboardPrefs?.artists||[];
    const allowed=new Set([...genreArtists(prefs).map(a=>a._key),...artists.map(a=>artistIdentity(a.name))]);
    const publish=(final=false)=>{
      if(!alive() || (!final && remote.length))return;
      clearTimeout(timer);
      timer=undefined;
      const visible=rows.filter(s=>s.mixes.length).map(s=>({...s,mixes:s.mixes.map(m=>({...m,tracks:[...m.tracks]}))}));
      if(!visible.length && !final)return;
      store.setHomeRows([...local,...(visible.length?visible:remote)]);
      published=true;
      if(final)store.setHomeLoading(false);
    };
    const add=(section,mix)=>{
      if(!alive()||!mix?.tracks?.length)return;
      const tracks=dedupeByTitle(mix.tracks).filter(t=>t?.id&&t.title).slice(0,200);
      if(!tracks.length)return;
      tracks.forEach(cacheTrack);
      let row=rows.find(s=>s.section===section);
      if(!row){row={section,mixes:[]};rows.push(row);}
      const existing=row.mixes.find(m=>m.label===mix.label);
      if(existing)existing.tracks=dedupeByTitle([...existing.tracks,...tracks]).slice(0,200);
      else row.mixes.push({...mix,tracks,pending:!['Tus playlists','Escuchado recientemente','De tus Me gusta','Listas para offline'].includes(section)});
      // Publish a complete collection as soon as one style is ready.
      // Pending fragments remain artwork previews only.
      const entry=existing||row.mixes[row.mixes.length - 1];
      if(entry.pending && entry.tracks.length>=MIX_TARGET && uniqueSongs(entry.tracks).length>=MIX_TARGET){
        entry.pending=false;
      }
      if(!published)publish();
      else if(!timer)timer=setTimeout(()=>publish(),450);
    };
    const request=(key,fn)=>{
      if(requests.has(key))return requests.get(key);
      const controller=new AbortController();controllers.add(controller);
      const timer=setTimeout(()=>controller.abort(),10000);
      const work=Promise.resolve().then(()=>alive()?fn(controller.signal):[]).catch(()=>[]).finally(()=>{
        clearTimeout(timer);controllers.delete(controller);
      });
      requests.set(key,work);return work;
    };
    const search=q=>request('search:'+q,signal=>api.search(q,signal));
    const knownArtist=(track,name)=>{
      const key=artistIdentity(track.artist);
      return key===artistIdentity(name) || String(track.artist||'').split(/,| feat\.? | featuring | & /i).some(a=>artistIdentity(a)===artistIdentity(name));
    };
    if(!localOnly)for(const row of remote)for(const mix of row.mixes)mix.tracks.forEach(cacheTrack);
    store.setHomeRows(localOnly ? local : [...local,...remote]);
    store.setHomeLoading(!localOnly && !local.length && !remote.length);

    // Local edits publish their own rows. They never restart the remote pool.
    let refreshTimer;
    const unsubscribe=useLibraryStore.subscribe((next,prev)=>{
      if(next.playlists===prev.playlists && next.savedPlaylists===prev.savedPlaylists &&
         ((hasExplicitTaste && !localOnly) || (next.favs===prev.favs && next.recent===prev.recent)))return;
      clearTimeout(refreshTimer);
      refreshTimer=setTimeout(()=>{
        const current=useLibraryStore.getState();
        local=localRows(current,localOnly?downloads:null);
        store.setHomeRows([...local,...current.homeRows.filter(row=>!localSections.has(row.section))]);
        if(local.length)store.setHomeLoading(false);
      },450);
    });
    const cleanup=()=>{
      cancelled=true;
      clearTimeout(timer);
      clearTimeout(refreshTimer);
      unsubscribe();
      controllers.forEach(c=>c.abort());
    };
    if(localOnly || (cached && remote.some(r=>r.mixes.some(m=>m.tracks.length>=MIX_TARGET)) && !nonce))return cleanup;
    const safety=setTimeout(()=>{if(alive())store.setHomeLoading(false);},30000);
    (async()=>{
      try{
        if(localOnly)return;
        let queries=starterQueries(onboardPrefs);
        const hasHistory=store.recent.length||store.favs.length||store.playlists.some(p=>p.trackIds?.length);
        if(!queries.length&&hasHistory){
          const names=[...new Set([...store.recent,...store.favs].map(trackById).filter(Boolean).map(t=>t.artist))].slice(0,6);
          queries=names.map(name=>({label:name,q:name,kind:'artist'}));
        }
        if(!queries.length&&onboardPrefs!==null){
          queries=SEED_ROWS.slice(0,4).map(g=>({label:g.label,q:g.q,kind:'genre'}));
        }
        await pool(queries,3,async query=>{
          if(!alive())return;
          let tracks=(await search(query.q)).map(normalizeTrack);
          const name=query.artist || (query.kind==='artist'?query.q:null);
          if(name)tracks=tracks.filter(t=>knownArtist(t,name));
          tracks=capPerArtist(dedupeByTitle(tracks),query.kind==='genre'?20:60);
          const section=query.kind==='artist'?'Tus artistas, desde el primer día':'El sonido que elegiste';
          add(section,{label:query.label,tracks,reason:query.kind==='artist'?'Artista que elegiste':'Por tus géneros'});
        });
        // A genre needs many recording artists; three seed searches can only
        // produce a long playlist made of repeated blocks from those artists.
        const genreGroups=prefs.map(g=>genreArtists([g]).slice(0,10).map(a=>({...a,label:g.label})));
        const genreSeeds=[];
        for(let i=0;i<10;i++)for(const group of genreGroups)if(group[i])genreSeeds.push(group[i]);
        const extraSeeds=genreSeeds.filter(a=>!queries.some(q=>artistIdentity(q.q)===a._key)).slice(0,40);
        await pool(extraSeeds,4,async a=>{
          if(!alive())return;
          const tracks=capPerArtist(dedupeByTitle((await search(a.name)).map(normalizeTrack).filter(t=>knownArtist(t,a.name))),10);
          if(tracks.length)add('El sonido que elegiste',{label:a.label,tracks,reason:'Por tus géneros'});
        });
        // Separate discovery within the selected genres; do not derive tastes
        // from unrelated files that happen to be downloaded on the device.
        const discoveries=genreArtists(prefs).filter(a=>!queries.some(q=>artistIdentity(q.q)===a._key));
        const usedGenres=new Set(),chosen=[];
        for(const a of discoveries){if(!usedGenres.has(a.genre)){usedGenres.add(a.genre);chosen.push(a);}}
        await pool(chosen.slice(0,6),3,async a=>{
          if(!alive())return;
          const tracks=(await search(a.name)).map(normalizeTrack).filter(t=>knownArtist(t,a.name));
          add('Sigue descubriendo',{label:a.name,tracks,reason:'Más de '+a.genre});
        });
        // A few radio continuations from genuine listening history only.
        const seeds=[...new Set([...store.recent,...store.favs])].map(trackById).filter(Boolean).slice(0,3);
        await pool(seeds,2,async seed=>{
          if(!alive())return;
          const raw=await request('radio:'+seed.id,signal=>api.radio(seed.id,50,signal));
          const tracks=capPerArtist(dedupeByTitle(raw.map(normalizeTrack)),4).filter(t=>!allowed.size||allowed.has(artistIdentity(t.artist)));
          if(tracks.length>=3)add('A partir de lo que escuchas',{label:'Como '+seed.artist,tracks});
        });
        if(alive()){
          const catalog=dedupeByTitle(rows.filter(s=>!['Tus playlists','Escuchado recientemente','De tus Me gusta'].includes(s.section)).flatMap(s=>s.mixes).flatMap(m=>m.tracks));
          const familiarTracks=[...store.recent.slice(0,10),...store.favs.slice(0,10)].map(trackById).filter(Boolean);
          // A retry or reconnect may refresh the catalog, but it must not rotate
          // the user's featured selection before the persisted three-day cycle.
          const expanded=await deepRecommendationRowsAsync(catalog,onboardPrefs,mixCycle,{familiarTracks},()=>!alive());
          if(!alive()||!expanded)return;
          // Keep coherent artist and genre collections when the stricter
          // ten-artist rule for a balanced mix cannot be satisfied.
          const complete=rows.map(r=>({...r,mixes:r.mixes.map(m=>({
            ...m,pending:false,tracks:fullSelection(m.tracks),
          })).filter(m=>m.tracks.length===MIX_TARGET)})).filter(r=>r.mixes.length);
          for(const row of complete){
            const target=expanded.find(r=>r.section===row.section);
            if(!target)expanded.push(row);
            else for(const mix of row.mixes)if(!target.mixes.some(m=>m.label===mix.label))target.mixes.push(mix);
          }
          rows.splice(0,rows.length,...expanded,...savedExtra);
          publish(true);
        }
      }finally{
        clearTimeout(safety);
        if(alive()){
          clearTimeout(timer);
          store.setHomeLoading(false);
          if(rows.some(s=>s.mixes.some(m=>!m.pending)) && rows.some(s=>!savedExtra.includes(s)))saveFeedCache([...local,...rows],profile);
        }
      }
    })();
    return ()=>{clearTimeout(safety);cleanup();};
  },[authed,signature,baseProfile,mixCycle,nonce,offline]); // signature covers semantic values, not transient object identity
  useEffect(()=>{
    const refresh=()=>useLibraryStore.getState().setFeedNonce(useLibraryStore.getState().feedNonce+1);
    window.addEventListener('online',refresh);return()=>window.removeEventListener('online',refresh);
  },[]);
  useEffect(()=>{
    if(!authed||offline)return;
    const genres=Array.isArray(onboardPrefs)?onboardPrefs:onboardPrefs?.genres||[];
    const initialNames=new Set(starterQueries(onboardPrefs).map(q=>artistIdentity(q.q)));
    const later=genres.flatMap(g=>genreArtists([g]).slice(10).filter(a=>!initialNames.has(a._key)).map(a=>({...a,genre:g.label})));
    const savedPages=useLibraryStore.getState().homeRows.reduce((max,row)=>{
      const match=/^Más por descubrir (\d+)$/.exec(row.section);
      return match?Math.max(max,Number(match[1])):max;
    },0);
    let cursor=Math.min(later.length,savedPages*12),page=savedPages,busy=false,disposed=false;
    const controllers=new Set();
    const loadMore=async(event)=>{
      if(busy||disposed)return;
      busy=true;
      let added=false;
      const batch=later.slice(cursor,cursor+12);cursor+=batch.length;
      const fresh=[];
      await pool(batch,4,async artist=>{
        const controller=new AbortController();controllers.add(controller);
        const timeout=setTimeout(()=>controller.abort(),10000);
        try{
          const result=await api.search(artist.name,controller.signal);
          const key=artistIdentity(artist.name);
          const tracks=dedupeByTitle(result.map(normalizeTrack).filter(t=>artistIdentity(t.artist)===key)).slice(0,10);
          fresh.push(...tracks);
        }catch{/* partial catalog failure */}finally{clearTimeout(timeout);controllers.delete(controller);}
      });
      const current=useLibraryStore.getState().homeRows;
      const source=current.filter(r=>r.section==='El sonido que elegiste');
      const onScreen=Array.isArray(event?.detail?.tracks)?event.detail.tracks.slice(0,250):[];
      const radioPool=dedupeByTitle([...onScreen,...(source.length?source:current).flatMap(r=>r.mixes).flatMap(m=>m.tracks)]);
      const radios=[];
      if(!disposed&&fresh.length<80&&radioPool.length){
        const seeds=Array.from({length:4},(_,i)=>radioPool[(page*17+i*Math.max(1,Math.floor(radioPool.length/4)))%radioPool.length]);
        await pool(seeds,2,async seed=>{
          const controller=new AbortController();controllers.add(controller);
          const timeout=setTimeout(()=>controller.abort(),12000);
          try{
            const hits=(await api.radio(seed.id,100,controller.signal)).map(normalizeTrack).filter(t=>t?.id&&t.title);
            fresh.push(...hits);
            radios.push({seed,hits});
          }
          catch{/* a failed radio source does not erase search results */}
          finally{clearTimeout(timeout);controllers.delete(controller);}
        });
      }
      page++;
      if(!disposed&&fresh.length){
        const existing=new Set([...onScreen,...current.flatMap(r=>r.mixes).flatMap(m=>m.tracks)].map(t=>t.id));
        const novel=dedupeByTitle(fresh).filter(t=>!existing.has(t.id));
        const catalog=dedupeByTitle([...novel,...current.flatMap(r=>r.mixes).flatMap(m=>m.tracks)]);
        const names=[...new Set([...novel,...catalog].map(t=>t.artist))].slice(0,48);
        const novelIds=new Set(novel.map(t=>t.id));
        const mixes=[];
        for(const [i,name] of names.entries()){
          await new Promise(resolve=>setTimeout(resolve,0));
          if(disposed)break;
          if(mixes.length===10)break;
          const qualified=prepareMix(contextualPool(catalog,name,onboardPrefs));
          if(!canFillMix(qualified))continue;
          for(let attempt=0;attempt<20;attempt++){
            await new Promise(resolve=>setTimeout(resolve,0));
            if(disposed)break;
            const tracks=balancedMix(qualified,name,i+cursor+attempt);
            if(tracks.length===MIX_TARGET&&tracks.filter(t=>novelIds.has(t.id)).length>=5){
              mixes.push({label:'Descubre '+name,tracks});break;
            }
          }
        }
        for(const {seed,hits} of radios){
          const related=new Set([seed,...hits].map(t=>artistIdentity(t.artist)));
          const tracks=fullSelection([...hits,...radioPool.filter(t=>related.has(artistIdentity(t.artist)))],seed);
          if(tracks.length===MIX_TARGET && tracks.filter(t=>novelIds.has(t.id)).length>=5 &&
            !mixes.some(m=>m.label==='Radio de '+seed.artist))mixes.push({label:'Radio de '+seed.artist,tracks});
        }
        if(!disposed&&mixes.length){
          mixes.flatMap(m=>m.tracks).forEach(cacheTrack);
          const sectionNo=current.filter(r=>/^Más por descubrir \d+$/.test(r.section)).length+1;
          const next=[...useLibraryStore.getState().homeRows,{section:'Más por descubrir '+sectionNo,mixes}];
          useLibraryStore.getState().setHomeRows(next);
          if(current.length<8)saveFeedCache(next,baseProfile+':cycle:'+mixCycle);
          added=true;
        }
      }
      busy=false;
      if(!disposed)window.dispatchEvent(new CustomEvent('velocity:feed-more-result',{detail:{added}}));
    };
    window.addEventListener('velocity:feed-more',loadMore);
    return()=>{disposed=true;controllers.forEach(c=>c.abort());window.removeEventListener('velocity:feed-more',loadMore);};
  },[authed,account,preferenceKey(onboardPrefs),offline,mixCycle,nonce]);
}
export default useHomeFeed;
