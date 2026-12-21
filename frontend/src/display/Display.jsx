import React, { useEffect, useMemo, useState } from 'react';
import { Icon } from '../Icons.jsx';
import { CoverImg } from '../components.jsx';
import { trackById } from '../catalog.js';
import { useLibraryStore } from '../store/libraryStore.js';
import { usePlayerStore } from '../store/playerStore.js';
import { useConnectionStore } from '../store/connectionStore.js';
import { selectScreen, useRemote } from './screen.js';
import { openUpdates, installedVersion } from '../androidUpdates.js';
import { APP_VERSION } from '../../../shared/version.js';
import { ANDROID_APK } from '../../../shared/androidRelease.js';
import './display.css';
import {Avatar} from '../avatars.jsx';
import {ParkedButton} from './ScreenShell.jsx';
import {hex2rgba} from '../helpers.js';

const tabs = {home:['Inicio',Icon.Home],library:['Biblioteca',Icon.Lib],
  queue:['Cola',Icon.Queue],options:['Perfil',Icon.User]};
const fmt=t=>Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0');
const byId=ids=>ids.map(trackById).filter(Boolean);
const group=(label,ids,kind='playlist')=>({label,ids,kind,tracks:byId(ids)});
const artwork=t=>t?.cover || t?.artworkUrl || '';

function Brand() {
  return <span aria-hidden="true" className="vm-mark"><Icon.Play sz="68%" c="#041015"/></span>;
}

export function ScreenPicker() {
  const [choice,setChoice]=useState(()=>{
    try{return localStorage.getItem('velocity.screen')||'auto';}catch{return 'auto';}
  });
  return <div className="vm-picker">{[['tv','Televisor'],['car','Automóvil'],['standard','Móvil'],['auto','Automática']].map(([value,label])=>
    <button key={value} aria-pressed={choice===value} onClick={()=>{setChoice(value);selectScreen(value);}}>{label}</button>)}</div>;
}

function Install({install,mode}) {
  if(installedVersion()) return null;
  return <div className="vm-get">
    {install && <button onClick={()=>install()}>Instalar app web</button>}
    {/Android|AFT\w+/i.test(navigator.userAgent) && <a href={ANDROID_APK} download>Descargar APK</a>}
    <small>velocitymusic.uk/{mode==='tv'?'tv':'auto'}</small>
  </div>;
}

export function ScreenLogin({mode,children,install}) {
  useRemote(true);
  return <div data-screen={mode} className="vm-login">
    <Install install={install} mode={mode}/>{children}
  </div>;
}

function Progress({dur,seek,car}) {
  const time=usePlayerStore(s=>s.time);
  const end=Math.max(0,Number(dur)||0);
  const pos=Math.min(end,Math.max(0,time||0));
  return <div className="vm-progress"><span>{fmt(pos)}</span>
    {car ? <progress value={pos} max={end||1}/> :
      <input aria-label="Posición" type="range" min="0" max={end||1} step="5" value={pos} disabled={!end}
        onChange={e=>seek(Number(e.target.value))}/>}
    <span>{fmt(end)}</span></div>;
}

function Player({player:p,car,first}) {
  const needsGesture=usePlayerStore(s=>s.getMachineState().pendingGestureResume);
  const t=p.track;
  const cover=artwork(t || first);
  return <section className="vm-deck" aria-label="Reproductor">
    <div className="vm-sleeve">{cover ? <CoverImg src={cover} size={car?320:720} eager onArtworkReady={t?p.onArtworkReady:undefined} style={{width:'100%',height:'100%'}}/> :
      <Brand/>}</div>
    <div className="vm-credit" aria-live="polite">
      <strong>{t?.title || 'Velocity Music'}</strong><span>{needsGesture?'Pulsa OK para activar el sonido':p.loadingAudio?'Cargando…':t?.artist || 'Elige una canción'}</span>
    </div>
    <Progress dur={p.dur} seek={p.seek} car={car}/>
    <div className="vm-transport">
      {!car&&<button disabled={!t} aria-label="Aleatorio" aria-pressed={!!p.shuffle} onClick={()=>p.setShuffle(!p.shuffle)}><Icon.Shuf sz={22}/></button>}
      <button disabled={!t} aria-label="Anterior" onClick={()=>p.prev()}><Icon.Prev sz={26}/></button>
      <button disabled={!t} aria-label={p.playing?'Pausar':'Reproducir'} onClick={()=>p.togglePlay()} className="vm-play">
        {p.playing?<Icon.Pause sz={30}/>:<Icon.Play sz={30}/>}</button>
      <button disabled={!t} aria-label="Siguiente" onClick={()=>p.next()}><Icon.Next sz={26}/></button>
      {!car&&<button disabled={!t} aria-label="Repetir" aria-pressed={!!p.repeat} onClick={()=>p.setRepeat(!p.repeat)}><Icon.Rep sz={22}/></button>}
      <button disabled={!t} aria-label="Me gusta" aria-pressed={p.faved} onClick={()=>p.toggleFav(t.id)}><Icon.Heart sz={23} c={p.faved?'#8df6cc':'currentColor'}/></button>
    </div>
  </section>;
}

function pageSize() { return Math.max(2,Math.min(7,Math.floor((innerHeight-156)/68))); }

export function Display({mode,player,play,onPark,backendDown,logout,autoplay,install,hydrateTracks,receiver,
  profile={},theme,settings,setSettings}) {
  const car=mode==='car';
  const name=profile.isGuest?'Invitado':profile.displayName||profile.email?.split('@')[0]||'Mi cuenta';
  const color=theme?.accent||'#8df6cc';
  const [tab,setTab]=useState('home');
  const [album,setAlbum]=useState(null);
  const [page,setPage]=useState(0);
  const [size,setSize]=useState(pageSize);
  const [leaving,setLeaving]=useState(false);
  const [parentPage,setParentPage]=useState(0);
  const home=useLibraryStore(s=>s.homeRows);
  const loading=useLibraryStore(s=>s.homeLoading);
  const recent=useLibraryStore(s=>s.recent);
  const favs=useLibraryStore(s=>s.favs);
  const playlists=useLibraryStore(s=>s.playlists);
  const saved=useLibraryStore(s=>s.savedPlaylists);
  const albums=useLibraryStore(s=>s.savedAlbums);
  const version=useLibraryStore(s=>s.catVer);
  const downloads=usePlayerStore(s=>s.downloaded);
  const queue=usePlayerStore(s=>s.queue);
  const station=usePlayerStore(s=>s.station);
  const manual=useConnectionStore(s=>s.manualOffline);
  const offline=manual||backendDown;
  const collection=useMemo(()=>{
    if(tab!=='library'&&!offline) {
      const mixes=home.flatMap(r=>r.mixes||[]).filter(m=>m.tracks?.length);
      const suggestions=new Map();
      for(const mix of mixes){
        for(const t of mix.tracks){
          if(t?.id && !suggestions.has(t.id)) suggestions.set(t.id,{song:t});
          if(suggestions.size===10)break;
        }
        if(suggestions.size===10)break;
      }
      return [...mixes,...suggestions.values()];
    }
    const own=[group('Descargas',[...downloads]),group('Tus Me gusta',favs,'liked'),group('Recientes',recent),
      ...[...playlists,...saved,...albums].map(p=>group(p.name||p.label||p.title||'Mi lista',p.trackIds||[],p.albumId?'album':'playlist'))];
    return own.filter(m=>m.ids.length);
  },[home,recent,favs,playlists,saved,albums,downloads,version,tab,offline]);
  useEffect(()=>{
    if(!offline && album?.ids) hydrateTracks?.(album.ids);
  },[offline,album,hydrateTracks]);
  const isQueue=tab==='queue';
  const listing=!album && (tab==='home'||tab==='library');
  const items=listing?collection:isQueue?byId(queue):album?.ids?byId(album.ids):album?.tracks||[];
  const pages=Math.max(1,Math.ceil(items.length/size));
  const current=Math.min(page,pages-1);
  const shown=items.slice(current*size,(current+1)*size);
  const title=album?.label || (tab==='home'?(offline?'En este dispositivo':'Para ti'):tabs[tab][0]);
  const navigate=id=>{
    setAlbum(null); setLeaving(false); setTab(id);
    setPage(id==='queue'?Math.max(0,Math.floor(queue.indexOf(player.track?.id)/size)):0);
  };
  const back=()=>{
    if(leaving) setLeaving(false);
    else if(album) {setAlbum(null);setPage(parentPage);}
    else if(tab!=='home') navigate('home');
    else return false;
    return true;
  };
  const media=player.track ? {
    MediaPlayPause:player.togglePlay, MediaTrackNext:player.next, MediaTrackPrevious:player.prev,
    MediaPlay:()=>{if(!player.playing)player.togglePlay();}, MediaPause:()=>{if(player.playing)player.togglePlay();}
  } : {};
  useRemote(true,back,media,[tab,album?.label,current,leaving].join('/'));
  useEffect(()=>{
    const resize=()=>setSize(pageSize());
    window.addEventListener('resize',resize);
    return ()=>window.removeEventListener('resize',resize);
  },[]);
  function choose(item) {
    if(item.song){
      if(item.song.id===player.track?.id)player.togglePlay();
      else play(item.song,[item.song.id],{radio:true});
      return;
    }
    if(listing) { setParentPage(current);setPage(0);setAlbum(item);return; }
    if(item.id===player.track?.id) {player.togglePlay();return;}
    if(isQueue) play(item,queue,{keepMix:true});
    else if(album) play(item,items.map(t=>t.id),{from:{kind:album.kind||'playlist',label:album.label}});
    else play(item,[item.id]);
  }
  return <div data-screen={mode} className="vm-display" style={{'--vm-tint':hex2rgba(color,.24),'--vm-wash':hex2rgba(theme?.accent2||color,.14)}}>
    <header><div className="vm-brand"><Brand/><b>Velocity</b>{receiver?.code && <small>{receiver.code}</small>}</div>
      <nav aria-label="Secciones">{Object.entries(tabs).map(([id,[label,I]])=>
        <button key={id} aria-label={label} aria-current={tab===id?'page':undefined} onClick={()=>navigate(id)}>
          {id==='options'?<Avatar name={name} avatar={profile.avatar} T={theme||{accent:color,accent2:color}} size={28}/>:<I sz={21}/>}
          <span>{label}</span></button>)}{onPark&&<ParkedButton onPark={onPark}/>}</nav>
    </header>
    <main>
      <Player player={player} car={car} first={listing?items[0]?.tracks[0]:items[0]}/>
      <section className="vm-shelf">
          <div className="vm-heading">
            {album && <button aria-label="Volver" onClick={back}><Icon.ChevL sz={22}/></button>}
            <h1>{title}</h1>
            {isQueue && station && autoplay && !player.repeat && <small>∞ Radio continua</small>}
          </div>
        {tab==='options'?<div className="vm-options">
          <div className="vm-account">
            <Avatar name={name} avatar={profile.avatar} T={theme||{accent:color,accent2:color}} size={52}/>
            <div><b>{name}</b><span>{profile.isGuest?'Sesión de invitado':'Sesión iniciada'}</span></div>
          </div>
          {leaving?<div className="vm-confirm">
            <p>{profile.isGuest?'Se cerrará la sesión de invitado en esta pantalla.':'¿Cerrar la sesión de esta pantalla?'}</p>
            <button data-first onClick={back}>Cancelar</button>
            <button onClick={logout}>{profile.isGuest?'Continuar al inicio de sesión':'Confirmar salida'}</button>
          </div>:<>
          <button data-first onClick={()=>setLeaving(true)}>{profile.isGuest?'Iniciar sesión':'Cerrar sesión'}</button>
          {receiver && <button aria-pressed={receiver.enabled} onClick={receiver.toggleReceiver}>
            Control desde mi cuenta · {receiver.enabled?receiver.code||'Activado':'Desactivado'}
          </button>}
          {car && <span>Configura la pantalla con el vehículo estacionado.</span>}
          <h2>Modo de pantalla</h2>
          <ScreenPicker/>
          {document.fullscreenEnabled && <button onClick={()=>{(document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(()=>{});}}>Pantalla completa</button>}
          {setSettings&&<><h2>Reproducción</h2>
            {['autoplay','normalize'].map((key,i)=><button key={key} role="switch" aria-checked={!!settings[key]}
              onClick={()=>setSettings(prev=>({...prev,[key]:!prev[key]}))}>{i?'Normalizar volumen':'Reproducción automática'}
              <span>{settings[key]?'Sí':'No'}</span></button>)}
          </>}
          <h2>Velocity Music · {APP_VERSION}</h2>
          <Install install={install} mode={mode}/>
          {installedVersion() && <button onClick={()=>openUpdates()}>Actualizaciones</button>}
          </>}
        </div>:<>
          <div className="vm-list">
            {shown.map((item,i)=>{
              const mix=listing&&!item.song;
              const t=mix?item.tracks[0]:item.song||item;
              const count=mix ? (item.ids||item.tracks).length : 0;
              const active=!mix && player.track?.id===t.id;
              return <button className="vm-row" data-first={i===0?'':undefined}
                key={(item.song?.id||item.id||item.label)+'/'+i} aria-pressed={active} onClick={()=>choose(item)}>
                <div className="vm-thumb"><CoverImg src={artwork(t)} size={160} radius={8} style={{width:'100%',height:'100%'}}/></div>
                <div className="vm-info"><b>{mix?item.label:t.title}</b>
                  <span>{mix?[count===1?'1 canción':count+' canciones',...new Set(item.tracks.slice(0,3).map(x=>x.artist).filter(Boolean))].join(' · '):t.artist}</span></div>
                {mix?<Icon.List sz={20}/>:active&&player.playing?<Icon.Pause sz={20}/>:<Icon.Play sz={20}/>}
              </button>;
            })}
            {!shown.length && <div className="vm-empty">
              <p>{tab==='home'&&loading&&!offline?'Preparando tus selecciones…':isQueue?'Aún no hay canciones en la cola.':offline?'No hay pistas descargadas disponibles.':'Aquí aparecerá tu música.'}</p>
              <button data-first onClick={()=>navigate(tab==='home'?'library':'home')}>{tab==='home'?'Biblioteca':'Inicio'}</button>
            </div>}
          </div>
          {pages>1&&<div className="vm-pages">
            <button aria-label="Página anterior" disabled={!current} onClick={()=>setPage(current-1)}>‹</button>
            <span>{current+1} / {pages}</span>
            <button aria-label="Página siguiente" disabled={current===pages-1} onClick={()=>setPage(current+1)}>›</button>
          </div>}
        </>}
      </section>
    </main>
  </div>;
}
