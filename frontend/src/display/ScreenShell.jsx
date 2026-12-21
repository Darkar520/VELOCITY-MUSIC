import React, {useState} from 'react';
import {Icon} from '../Icons.jsx';
import {CoverImg} from '../components.jsx';
import {useRemote} from './screen.js';
import {usePlayerStore} from '../store/playerStore.js';
import {ProgressBar} from '../player/ProgressBar.jsx';
import './screenShell.css';

// The content, dialogs and expanded player belong to App on every device.
export function ScreenShell({mode,nav,tab,navigate,back,player:p,expand,queue,receiver,drive,children,layer}) {
  const t=p.track;
  const activate=usePlayerStore(s=>s.getMachineState().pendingGestureResume);
  useRemote(true,back,t?{
    MediaPlayPause:p.togglePlay, MediaTrackNext:p.next, MediaTrackPrevious:p.prev,
    MediaPlay:()=>{if(!p.playing)p.togglePlay();}, MediaPause:()=>{if(p.playing)p.togglePlay();}
  }:{},layer||tab);
  return <div className="vm-full" data-screen={mode}>
    <header>
      <div className="vm-brand"><span className="vm-mark"><Icon.Play sz="62%" c="#041015"/></span>
        <b>Velocity</b>{receiver.code&&<small>{receiver.code}</small>}
      </div>
      <nav aria-label="Secciones">
        {nav.map(({id,label,I})=><button key={id} aria-label={label} aria-current={id===tab?'page':undefined}
          onClick={()=>navigate(id)}><I sz={21}/><span>{label}</span></button>)}
      </nav>
      {mode==='car'&&<button className="vm-drive" onClick={drive}>Conducción</button>}
    </header>
    <main aria-label="Aplicación">{children}</main>
    {t&&<section className="vm-dock" aria-label="Reproductor">
      <button className="vm-now" aria-label={'Abrir reproductor · '+t.title} onClick={expand}>
        <CoverImg src={t.cover||t.artworkUrl} size={160} radius={11} onArtworkReady={p.onArtworkReady} style={{height:'100%',aspectRatio:'1'}}/>
        <span><strong>{t.title}</strong><small>{activate?'Pulsa reproducir para activar el sonido':t.artist}</small></span>
      </button>
      <button aria-label="Anterior" onClick={p.prev}><Icon.Prev sz={22}/></button>
      <button className="vm-toggle" aria-label={p.playing?'Pausar':'Reproducir'} onClick={p.togglePlay}>
        {p.playing?<Icon.Pause sz={23}/>:<Icon.Play sz={23}/>}
      </button>
      <button aria-label="Siguiente" onClick={p.next}><Icon.Next sz={22}/></button>
      <div className="vm-position"><ProgressBar T={p.T} dur={p.dur} seek={p.seek}/></div>
      <button aria-label="Cola de reproducción" onClick={queue}><Icon.Queue sz={23}/></button>
    </section>}
  </div>;
}

export function ParkedButton({onPark}){
  const [confirm,setConfirm]=useState(false);
  return confirm?<dialog className="vm-park" aria-label="Vehículo estacionado" ref={el=>{if(el&&!el.open)el.showModal();}} onCancel={()=>setConfirm(false)}>
    <p>Usa la vista completa solo con el vehículo estacionado.</p>
    <button aria-label="Cerrar" onClick={()=>setConfirm(false)}>Cancelar</button>
    <button onClick={()=>{setConfirm(false);onPark();}}>Estoy estacionado</button>
  </dialog>:<button onClick={()=>setConfirm(true)} aria-label="Vista completa"><Icon.Lib sz={21}/>Vista completa</button>;
}
