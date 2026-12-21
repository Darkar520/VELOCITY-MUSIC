import {FeedHeading} from './FeedHeading.jsx';
import {FeedSlot} from './FeedSlot.jsx';
import React,{useEffect,useMemo,useRef,useState} from 'react';
import {CoverImg} from '../components.jsx';
import {Icon} from '../Icons.jsx';
import './homeDiscovery.css';
import {DiscoverySongs} from './DiscoverySongs.jsx';
import {useFeedLoop} from '../hooks/useFeedLoop.js';
import {preferenceKey} from '../feed/tasteProfile.js';
import {PersonalizedShelves} from './PersonalizedShelves.jsx';
import {homeLayout,homeRanking} from '../feed/homeLayout.js';
import {bestCoverFor,trackById} from '../catalog.js';
import {settlePendingShelves} from '../feed/personalizedShelves.js';
import {isFeaturedMix} from '../feed/feedCache.js';
import {homeProgram} from '../feed/homeStations.js';
import {MIX_MIN} from '../feed/seededMix.js';
import './homeStudio.css';

const defaults = homeLayout();
const noHistory = [];
const mixArtwork = tracks => {
  const track = tracks.find(t => t.cover) || tracks[0];
  return bestCoverFor(track?.id, track?.cover);
};

const artistLine=(tracks,count=3)=>[...new Set(tracks.map(t=>t.artist).filter(Boolean))].slice(0,count).join(' · ');
function PlaylistRow({section,mixes,start,goMix}) {
  const rail=useRef(null);
  const radio=section.kind==='radio';
  return <section className={`discovery-section ${radio?'station-row':''}`}>
    <FeedHeading title={section.section} rail={rail} count={mixes.length}/>
    <div ref={rail} className="discovery-mixes" role="region" tabIndex={0} aria-label={section.section}>
      {mixes.map((mix,i)=><article className="discovery-mix" data-feed-item={mix.playlistId||mix.label} key={mix.label+i}>
        <div className="discovery-mix-art">
          <button data-feed-primary="" onClick={()=>goMix(mix)} aria-label={`Abrir ${mix.label}`}><CoverImg src={mixArtwork(mix.tracks)} alt="" size={384} radius={0}/>
            {radio&&<span className="station-title">{mix.seed?.artist||mix.label.replace(/^Radio de /,'')}</span>}
          </button>
          <span className="discovery-count"><Icon.List sz={13}/>{mix.tracks.length}</span>
          <button className="discovery-mix-play" aria-label={`Reproducir mix ${mix.label}`} onClick={()=>start(mix)}><Icon.Play sz={17}/></button>
        </div>
        <button className="discovery-mix-title" aria-label={mix.label} onClick={()=>goMix(mix)}>{radio&&mix.seed?mix.seed.title:mix.label}</button>
        <p>{artistLine(mix.tracks)}</p>
      </article>)}
    </div>
  </section>;
}

export const HomeDiscovery = React.memo(function HomeDiscovery({active=true,rows,prefs,stations,personalShelves=[],layout=defaults,recent=noHistory,account='',searchSection=null,shelfKey='',play,goMix,onMenu,onToggleFav,favs=[],loading,retry,onEditPrefs,offline=false}) {
  const {firstRef,repeatRef}=useFeedLoop(rows.length,active);
  const songSnapshot=useRef(null);
  const shelfSnapshot=useRef(null);
  const moreRef=useRef(null);
  const observedCount=useRef(-1);
  const rowCountRef=useRef(rows.length);
  const radioTracks=useRef([]);
  radioTracks.current=stations?.stations.flatMap(m=>m.tracks)||[];
  const more=()=>{
    setMoreStatus('loading');
    window.dispatchEvent(new CustomEvent('velocity:feed-more',{detail:{tracks:radioTracks.current}}));
  };
  const armedRef=useRef(true);
  const [moreStatus,setMoreStatus]=useState('idle');
  const {mode,order,hidden}=layout;
  const showPlaylists=!hidden.includes('playlists');
  const pending=rows.some(row=>row.mixes?.some(m=>m.pending));
  useEffect(()=>{
    setMoreStatus('idle');
    observedCount.current=-1;
    armedRef.current=true;
  },[mode,account,stations?.profile]);
  rowCountRef.current=rows.length;
  useEffect(()=>{
    const onResult=e=>setMoreStatus(e.detail?.added?'idle':'empty');
    window.addEventListener('velocity:feed-more-result',onResult);
    return()=>window.removeEventListener('velocity:feed-more-result',onResult);
  },[]);
  useEffect(()=>{
    const node=moreRef.current;
    if(!active||!showPlaylists||!node||!rows.some(row=>row.mixes?.some(m=>!m.pending&&m.tracks?.length))||loading||pending||offline||typeof IntersectionObserver==='undefined')return;
    const observer=new IntersectionObserver(entries=>{
      if(active.visible===false)return;
      if(entries.every(e=>!e.isIntersecting)){armedRef.current=true;return;}
      if(armedRef.current&&observedCount.current!==rowCountRef.current){
        armedRef.current=false;
        observedCount.current=rowCountRef.current;
        more();
      }
    },{rootMargin:'300px'});
    const toggle=visible=>visible ? observer.observe(node) : observer.disconnect();
    const unsubscribe=active.subscribe?.(toggle);
    if (!unsubscribe) toggle(true);
    return()=>{unsubscribe?.();observer.disconnect();};
  },[rows.length,loading,pending,offline,active,showPlaylists,mode,stations?.profile]);
  const readyRows=useMemo(()=>rows.map(row=>({...row,mixes:(row.mixes||[])
    .filter(m=>!m.pending&&(!isFeaturedMix(row,m)||m.tracks?.length===50))
    .map(m=>isFeaturedMix(row,m)?{...m,featured:true}:m)})).filter(row=>row.mixes.length),[rows]);
  const program=useMemo(()=>stations?homeProgram({rows:readyRows,mode,prefs,
    history:stations.history,favorites:stations.favorites,turn:stations.turn,stations:stations.stations}):null,
    [readyRows,mode,prefs,stations?.history,stations?.favorites,stations?.turn,stations?.stations]);
  const mixes=readyRows.flatMap(s=>s.mixes).filter(m=>m.tracks?.length);
  const preferred=(prefs?.artists||[]).map(a=>a.name.toLocaleLowerCase());
  const fullMixes=mixes.filter(m=>m.tracks.length===50);
  const spotlight=fullMixes.find(m=>m.featured)||fullMixes.find(m=>preferred.includes(m.label.toLocaleLowerCase()))||fullMixes[0]||null;
  const ordered=spotlight?[spotlight,...mixes.filter(m=>m!==spotlight)]:mixes;
  const candidates=[],seenSongs=new Set(),artistCounts=new Map();
  for(let i=0;i<60&&candidates.length<72;i++)for(const mix of ordered){
    const t=mix.tracks[i];if(!t||seenSongs.has(t.id)||(artistCounts.get(t.artist)||0)>=8)continue;
    candidates.push(t);seenSongs.add(t.id);artistCounts.set(t.artist,(artistCounts.get(t.artist)||0)+1);
    if(candidates.length===72)break;
  }
  const profile=JSON.stringify([account,preferenceKey(prefs),mode,stations?.profile]);
  // A heart or play must not move the selected card under the user's finger.
  // Refresh affinity on explicit mode/taste changes and a new feed cycle.
  const cycle=spotlight?.tracks[0].id;
  const ranking=useMemo(()=>homeRanking(mode,recent,favs,
    mode==='balanced'?[]:[...new Set([...recent,...favs])].map(trackById).filter(Boolean),prefs?.artists || []),
    [profile,cycle]); // eslint-disable-line react-hooks/exhaustive-deps
  const featured=program?program.hero:ranking.featured(spotlight);
  const shelfProfile=profile+shelfKey;
  const tailShelves=shelfSnapshot.current?.profile===shelfProfile?settlePendingShelves(shelfSnapshot.current.shelves,personalShelves):personalShelves;
  const lockShelves=()=>{shelfSnapshot.current={profile:shelfProfile,shelves:tailShelves};};
  const songs=songSnapshot.current?.profile===profile?songSnapshot.current.tracks:program?program.songs:ranking.songs(candidates);
  const lockSongs=()=>{songSnapshot.current={profile,tracks:songs};lockShelves();};
  const playSong=(...args)=>{lockSongs();play(...args);};
  const toggleSongFav=id=>{lockSongs();onToggleFav?.(id);};
  const songMenu=id=>{lockSongs();onMenu?.(id);};
  const uniqueArt=[...new Map((featured?.tracks||[]).filter(t=>t.cover).map(t=>[t.cover,t])).values()].slice(0,3);
  const heroArt=uniqueArt.length?uniqueArt:[featured?.tracks[0]].filter(Boolean);
  // Show real artwork from the first search while the remaining searches
  // build the 50-song selection. A preview is never a clickable partial mix.
  const preparing=loading||stations?.loading||pending;
  const preview=[];
  if(preparing&&!offline&&!featured){
    for(const row of rows) for(const mix of row.mixes||[]){
      if(!mix.pending||preview.length===4)continue;
      for(const t of mix.tracks||[]){
        if(t.cover&&!preview.includes(t.cover))preview.push(t.cover);
        if(preview.length===4)break;
      }
    }
  }

  const start=m=>play(m.tracks[0],m.tracks.map(t=>t.id),{mixLabel:m.label});
  const refresh=()=>{stations?.refresh();if(!featured)retry?.();};
  const radioRows=program?.groups.filter(r=>r.kind==='radio')||[];
  const shelves=program?tailShelves.map(s=>({...s,cards:s.cards.filter(c=>!c.error && !c.pending && c.tracks.length>=MIX_MIN)})).filter(s=>s.cards.length):tailShelves;
  const rails=(groups)=>groups.map(section=>{
    const mixes=ranking.mixes(section.mixes.filter(m=>!m.featured && m.tracks?.length &&
      (!program || section.section==='Tus playlists' || m.tracks.length>=MIX_MIN)));
    if(!mixes.length)return null;
    return <FeedSlot key={section.section} estimate={300}><PlaylistRow key={mode} section={section} mixes={mixes} start={start} goMix={goMix}/></FeedSlot>;
  }).filter(Boolean);
  const sections = {
    search: searchSection,
    featured: featured ? <section className="discovery-hero" aria-label="Selección destacada">
      {heroArt[0]?.cover&&<div className="edition-light" aria-hidden="true"><CoverImg src={heroArt[0].cover} alt="" size={192} radius={0}/></div>}
      <div className="discovery-hero-copy">
        <span className="discovery-eyebrow">{mode==='discover'?'DESCUBRIR':mode==='familiar'?'CONOCIDAS':'TU MIX'} · {featured.tracks.length} CANCIONES</span>
        <h2>{featured.label}</h2>
        <p>{artistLine(featured.tracks,4)}</p>
        <div className="discovery-hero-actions">
          <button className="discovery-play" aria-label="Reproducir selección" onClick={()=>start(featured)}><Icon.Play sz={16}/>Reproducir</button>
          <button className="discovery-link" onClick={()=>goMix(featured)}>Explorar mix</button>
        </div>
      </div>
      <button className="discovery-mosaic" onClick={()=>goMix(featured)} aria-label={`Explorar ${featured.label}`}>
        {heroArt.map((t,i)=><span key={t.id+i}>
          <CoverImg src={bestCoverFor(t.id,t.cover)} alt="" size={heroArt.length===1?768:384} eager priority={i?'auto':'high'} radius={0}/>
        </span>)}
      </button>
    </section> : searchSection && !prefs ? null : <section className="discovery-empty" aria-live="polite">
      <span className="discovery-eyebrow">TU SELECCIÓN PERSONAL</span>
      <h2 style={{color:'#f4f7f5'}}>{preparing?'Afinando tu selección…':offline?'Tu frecuencia volverá al conectar.':'Tu música empieza contigo.'}</h2>
      <p>{preparing?'Estamos preparando tu mix de 50 canciones.':offline?'Puedes seguir escuchando tus descargas.':'Elige artistas o busca una canción para crear tu próxima selección.'}</p>
      {onEditPrefs&&<button onClick={onEditPrefs}>Ajustar gustos</button>}
      {preparing?<div className="discovery-skeleton" aria-label="Cargando recomendaciones"
        style={{display:'grid',gridTemplateColumns:'repeat(4,minmax(0,1fr))',alignItems:'center',gap:6,padding:8}}>
        {preview.map((src,i)=><CoverImg key={i} src={src} alt="" size={192} radius={10} eager priority="auto" style={{width:'100%',aspectRatio:1}}/>)}
      </div>:<button onClick={refresh}>Volver a intentar</button>}
    </section>,
    personal: (shelves.length>0||radioRows.length>0) && <>
      {rails(radioRows)}
      {shelves.length>0&&<FeedSlot estimate={360}>
        <PersonalizedShelves shelves={shelves} play={playSong} goMix={goMix} onInteract={lockShelves}/>
      </FeedSlot>}
    </>,
    songs: songs.length>0 && <FeedSlot estimate={340}>
      <DiscoverySongs key={mode} tracks={songs} play={playSong} onMenu={songMenu} onToggleFav={toggleSongFav} favs={favs}
        title={mode==='discover'?'Nuevas para ti':mode==='familiar'?'Vuelve a darle play':'Tu próxima favorita'}
        eyebrow={mode==='discover'?'PARA DESCUBRIR':mode==='familiar'?'EN ROTACIÓN':'PARA TI'}/>
    </FeedSlot>,
    playlists: [
      ...rails(program?program.groups.filter(r=>r.kind!=='radio'):readyRows),
      ...(program&&mode==='balanced' ? [['Escuchado recientemente',stations.history],['Tus Me gusta',stations.favorites]]
        .filter(([,tracks])=>tracks.length).map(([label,tracks])=>
          <FeedSlot key={label} estimate={340}>
            <DiscoverySongs tracks={tracks.slice(0,24)} title={label} eyebrow="TU BIBLIOTECA"
              play={playSong} onMenu={songMenu} onToggleFav={toggleSongFav} favs={favs}/>
          </FeedSlot>):[]),
    ],
  };
  const custom=order.some((id,i)=>id!==defaults.order[i]);
  const sequence=!program||custom?order:mode==='familiar'?['featured','songs','playlists','personal','search']
    :mode==='discover'?['featured','personal','playlists','songs','search']:order;
  const visible=sequence.filter(id=>!hidden.includes(id)&&(id==='playlists'?sections[id].length:sections[id]));
  return <div className="discovery" data-mode={mode}>
    {stations&&<div className="home-edition">
      <span>{mode==='discover'?'Más allá de tu historial':mode==='familiar'?'Tu biblioteca y tus artistas':'Hecho para ti'}</span>
      <button type="button" onClick={refresh} aria-label="Renovar selecciones">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/></svg>Renovar
      </button>
    </div>}
    <div className="discovery-cycle" ref={firstRef}>
      {visible.map(id=><React.Fragment key={id}>{sections[id]}</React.Fragment>)}
      {!visible.length&&<p className="home-notice" role="status">{loading?'Preparando tus recomendaciones…':'Todavía no hay música en las secciones elegidas. Prueba otra búsqueda o personaliza Inicio.'}</p>}
      <div ref={moreRef} className="discovery-more" aria-hidden="true"/>
      {showPlaylists&&!offline&&moreStatus==='loading'&&<p className="discovery-more-status" role="status">Buscando más música…</p>}
      {showPlaylists&&!offline&&moreStatus!=='loading'&&<div className="discovery-more-status">
        <button onClick={more}>Explorar más música</button>
        {moreStatus==='empty'&&<button onClick={refresh}>Renovar Inicio</button>}
      </div>}
    </div>
    <div ref={repeatRef} aria-hidden="true" style={{height:1}}/>
  </div>;
});
