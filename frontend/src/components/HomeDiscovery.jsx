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

const defaults = homeLayout();
const noHistory = [];
const mixArtwork = tracks => {
  const track = tracks.find(t => t.cover) || tracks[0];
  return bestCoverFor(track?.id, track?.cover);
};

const artistLine=(tracks,count=3)=>[...new Set(tracks.map(t=>t.artist).filter(Boolean))].slice(0,count).join(' · ');
function PlaylistRow({section,mixes,start,goMix}) {
  const rail=useRef(null);
  return <section className="discovery-section">
    <FeedHeading title={section.section} rail={rail} count={mixes.length}/>
    <div ref={rail} className="discovery-mixes" role="region" tabIndex={0} aria-label={section.section}>
      {mixes.map((mix,i)=><article className="discovery-mix" key={mix.label+i}>
        <div className="discovery-mix-art">
          <button onClick={()=>goMix(mix)} aria-label={`Abrir ${mix.label}`}><CoverImg src={mixArtwork(mix.tracks)} alt="" size={384} radius={0}/></button>
          <span className="discovery-count"><Icon.List sz={13}/>{mix.tracks.length}</span>
          <button className="discovery-mix-play" aria-label={`Reproducir mix ${mix.label}`} onClick={()=>start(mix)}><Icon.Play sz={17}/></button>
        </div>
        <button className="discovery-mix-title" onClick={()=>goMix(mix)}>{mix.label}</button>
        <p>{artistLine(mix.tracks)}</p>
      </article>)}
    </div>
  </section>;
}

export const HomeDiscovery = React.memo(function HomeDiscovery({active=true,rows,prefs,personalShelves=[],layout=defaults,recent=noHistory,account='',searchSection=null,shelfKey='',play,goMix,onMenu,onToggleFav,favs=[],loading,retry,onEditPrefs,offline=false}) {
  const {firstRef,repeatRef}=useFeedLoop(rows.length,active);
  const songSnapshot=useRef(null);
  const shelfSnapshot=useRef(null);
  const moreRef=useRef(null);
  const observedCount=useRef(-1);
  const rowCountRef=useRef(rows.length);
  const armedRef=useRef(true);
  const [moreStatus,setMoreStatus]=useState('idle');
  const {mode,order,hidden}=layout;
  const showPlaylists=!hidden.includes('playlists');
  const pending=rows.some(row=>row.mixes?.some(m=>m.pending));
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
        setMoreStatus('loading');
        window.dispatchEvent(new Event('velocity:feed-more'));
      }
    },{rootMargin:'300px'});
    const toggle=visible=>visible ? observer.observe(node) : observer.disconnect();
    const unsubscribe=active.subscribe?.(toggle);
    if (!unsubscribe) toggle(true);
    return()=>{unsubscribe?.();observer.disconnect();};
  },[rows.length,loading,pending,offline,active,showPlaylists]);
  const readyRows=rows.map(row=>({...row,mixes:(row.mixes||[])
    .filter(m=>!m.pending&&(!isFeaturedMix(row,m)||m.tracks?.length===50))
    .map(m=>isFeaturedMix(row,m)?{...m,featured:true}:m)})).filter(row=>row.mixes.length);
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
  const profile=JSON.stringify([account,preferenceKey(prefs),mode]);
  // A heart or play must not move the selected card under the user's finger.
  // Refresh affinity on explicit mode/taste changes and a new feed cycle.
  const cycle=spotlight?.tracks[0].id;
  const ranking=useMemo(()=>homeRanking(mode,recent,favs,
    mode==='balanced'?[]:[...new Set([...recent,...favs])].map(trackById).filter(Boolean),prefs?.artists || []),
    [profile,cycle]); // eslint-disable-line react-hooks/exhaustive-deps
  const featured=ranking.featured(spotlight);
  const shelfProfile=profile+shelfKey;
  const tailShelves=shelfSnapshot.current?.profile===shelfProfile?settlePendingShelves(shelfSnapshot.current.shelves,personalShelves):personalShelves;
  const lockShelves=()=>{shelfSnapshot.current={profile:shelfProfile,shelves:tailShelves};};
  const songs=songSnapshot.current?.profile===profile?songSnapshot.current.tracks:ranking.songs(candidates);
  const lockSongs=()=>{songSnapshot.current={profile,tracks:songs};lockShelves();};
  const playSong=(...args)=>{lockSongs();play(...args);};
  const toggleSongFav=id=>{lockSongs();onToggleFav?.(id);};
  const songMenu=id=>{lockSongs();onMenu?.(id);};
  const uniqueArt=[...new Map((featured?.tracks||[]).filter(t=>t.cover).map(t=>[t.cover,t])).values()].slice(0,3);
  const heroArt=uniqueArt.length?uniqueArt:[featured?.tracks[0]].filter(Boolean);
  // Show real artwork from the first search while the remaining searches
  // build the 50-song selection. A preview is never a clickable partial mix.
  const preview=[];
  if(loading&&!offline&&!featured){
    for(const row of rows) for(const mix of row.mixes||[]){
      if(!mix.pending||preview.length===4)continue;
      for(const t of mix.tracks||[]){
        if(t.cover&&!preview.includes(t.cover))preview.push(t.cover);
        if(preview.length===4)break;
      }
    }
  }

  const start=m=>play(m.tracks[0],m.tracks.map(t=>t.id),{mixLabel:m.label});
  const sections = {
    search: searchSection,
    featured: featured ? <section className="discovery-hero" aria-label="Selección destacada">
      <div className="discovery-hero-copy">
        <span className="discovery-eyebrow">TU MIX · {featured.tracks.length} CANCIONES</span>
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
      <h2 style={{color:'#f4f7f5'}}>{loading?'Afinando tu selección…':offline?'Tu frecuencia volverá al conectar.':'Tu música empieza contigo.'}</h2>
      <p>{loading?'Estamos preparando tu mix de 50 canciones.':offline?'Puedes seguir escuchando tus descargas.':'No pudimos completar tu mix. Tus preferencias están guardadas.'}</p>
      {onEditPrefs&&<button onClick={onEditPrefs}>Ajustar gustos</button>}
      {loading?<div className="discovery-skeleton" aria-label="Cargando recomendaciones"
        style={{display:'grid',gridTemplateColumns:'repeat(4,minmax(0,1fr))',alignItems:'center',gap:6,padding:8}}>
        {preview.map((src,i)=><CoverImg key={i} src={src} alt="" size={192} radius={10} eager priority="auto" style={{width:'100%',aspectRatio:1}}/>)}
      </div>:<button onClick={retry}>Volver a intentar</button>}
    </section>,
    personal: tailShelves.length>0 && <FeedSlot estimate={360}>
      <PersonalizedShelves shelves={tailShelves} play={playSong} goMix={goMix} onInteract={lockShelves}/>
    </FeedSlot>,
    songs: songs.length>0 && <FeedSlot estimate={340}>
      <DiscoverySongs key={mode} tracks={songs} play={playSong} onMenu={songMenu} onToggleFav={toggleSongFav} favs={favs}
        eyebrow={mode==='discover'?'PARA DESCUBRIR':mode==='familiar'?'EN ROTACIÓN':'PARA TI'}/>
    </FeedSlot>,
    playlists: readyRows.map(section=>{
      const mixes=ranking.mixes(section.mixes.filter(m=>!m.featured && m.tracks?.length));
      if(!mixes.length)return null;
      return <FeedSlot key={section.section} estimate={300}><PlaylistRow key={mode} section={section} mixes={mixes} start={start} goMix={goMix}/></FeedSlot>;
    }).filter(Boolean),
  };
  const visible=order.filter(id=>!hidden.includes(id)&&(id==='playlists'?sections[id].length:sections[id]));
  return <div className="discovery">
    <div className="discovery-cycle" ref={firstRef}>
      {visible.map(id=><React.Fragment key={id}>{sections[id]}</React.Fragment>)}
      {!visible.length&&<p className="home-notice" role="status">{loading?'Preparando tus recomendaciones…':'Todavía no hay música en las secciones elegidas. Prueba otra búsqueda o personaliza Inicio.'}</p>}
      <div ref={moreRef} className="discovery-more" aria-hidden="true"/>
      {showPlaylists&&!offline&&moreStatus==='loading'&&<p className="discovery-more-status" role="status">Buscando más música…</p>}
      {showPlaylists&&!offline&&moreStatus==='empty'&&<div className="discovery-more-status"><p>Por ahora no encontramos más selecciones nuevas.</p><button onClick={()=>{setMoreStatus('loading');window.dispatchEvent(new Event('velocity:feed-more'));}}>Intentar de nuevo</button></div>}
    </div>
    <div ref={repeatRef} aria-hidden="true" style={{height:1}}/>
  </div>;
});
