import React, {createContext, useContext, useEffect, useRef, useState} from 'react';
import { Icon } from '../Icons.jsx';
import { CoverImg } from '../components.jsx';
import { usePlayerStore } from '../store/playerStore.js';
import './connect.css';
import {ApproveTv,clearPendingTv,pendingTv} from './TvLogin.jsx';

export const ConnectContext=createContext(null);
const name=d=>d.kind==='tv'?'Televisor':'Automóvil';
const label=d=>name(d)+' · '+d.id.slice(0,4).toUpperCase();
const clock=n=>Math.floor(n/60)+':'+String(Math.floor(n%60)).padStart(2,'0');

export function ConnectButton({compact=false}) {
  const remote=useContext(ConnectContext);
  if(!remote) return null;
  return <button type="button" className={'vc-trigger'+(compact?' vc-compact':'')} aria-label="Este dispositivo · Elegir dónde escuchar"
    aria-haspopup="dialog" onClick={()=>remote.setOpen(true)}>
    <Icon.Speaker c={remote.selected?'#87ecc7':'var(--vm-accent)'} sz={compact?20:16}/>
    {!compact&&<span>{remote.selected?label(remote.selected):'Este dispositivo'}</span>}
  </button>;
}

function LocalOutputs({close}) {
  const outputs=usePlayerStore(s=>s.outputs);
  const sinkId=usePlayerStore(s=>s.sinkId);
  const setOutput=usePlayerStore(s=>s.setSinkId);
  const [asking,ask]=useState(false);
  const [notice,show]=useState('');
  const list=outputs.filter(o=>o.deviceId);
  const anonymous=list.some(o=>!o.label||/^(Altavoz del dispositivo|Salida de audio)/.test(o.label));
  async function identify(){
    ask(true);
    try{
      const stream=await navigator.mediaDevices.getUserMedia({audio:true});
      stream.getTracks().forEach(t=>t.stop());
      navigator.mediaDevices.dispatchEvent?.(new Event('devicechange'));
    }catch{show('Puedes seguir usando los nombres genéricos.');}
    finally{ask(false);}
  }
  return <div className="vc-local">
    <h3>Audio local</h3>
    {list.map(o=><button className="vc-option" type="button" key={o.deviceId} onClick={()=>{setOutput(o.deviceId);close();}}>
      <Icon.Headph/><span>{o.label||'Salida de audio'}</span>{o.deviceId===sinkId&&<Icon.Check/>}
    </button>)}
    {!list.length&&<small>Usa los ajustes de Bluetooth del dispositivo para elegir tus auriculares o altavoces.</small>}
    {anonymous&&navigator.mediaDevices?.getUserMedia&&<button type="button" className="vc-link" disabled={asking} onClick={identify}>
      Mostrar nombres de audio local · requiere permiso de micrófono</button>}
    {notice&&<small>{notice}</small>}
  </div>;
}

export function DevicePanel({remote:r,guest}) {
  const [pair,showPair]=useState(pendingTv);
  const ref=useRef(null);
  useEffect(()=>{
    const dialog=ref.current;
    if(r.open){if(!dialog.open) dialog.showModal?.();}
    else if(dialog.open) dialog.close();
  },[r.open]);
  const close=()=>r.setOpen(false);
  return <>{pair!=null&&<ApproveTv initial={pair} guest={guest} close={()=>{clearPendingTv();showPair(null);}}/>}
  <dialog ref={ref} className="vc-modal" aria-label="Dispositivos disponibles" onCancel={close}
    onClick={e=>{if(e.target===ref.current)close();}}>
    {r.open&&<div>
      <header><h2>¿Dónde quieres escuchar?</h2><button type="button" aria-label="Cerrar" onClick={close}><Icon.X/></button></header>
      <button type="button" className="vc-option" aria-pressed={!r.selected} disabled={r.busy} onClick={()=>r.choose(null)}>
        <Icon.Speaker/><span>Este dispositivo<small>{r.selected?.state?.playing?'Traer la música aquí':'Reproducir aquí'}</small></span>
        {!r.selected&&<Icon.Check/>}
      </button>
      {r.receiver?<button className="vc-option" type="button" aria-pressed={r.enabled} onClick={r.toggleReceiver}>
        Control desde mi cuenta · {r.enabled?r.code||'Activado':'Desactivado'}
      </button>:<><h3>Pantallas de tu cuenta</h3>
      {r.devices.map(d=><button key={d.id} type="button" className="vc-option" aria-pressed={r.selected?.id===d.id}
        disabled={r.busy} onClick={()=>r.choose(d)}>
        <Icon.Speaker/><span>{label(d)}<small>{d.state.track?.title||'Disponible'}</small></span>
        {r.selected?.id===d.id&&<Icon.Check/>}
      </button>)}
      {r.error&&<p role="status">{r.error}</p>}
      {!r.devices.length&&<p>{guest?'Inicia sesión con la misma cuenta en ambas pantallas. Los perfiles de invitado son independientes.':
        'Abre Velocity con esta cuenta en el televisor o el automóvil y deja la aplicación visible.'}</p>}
      <small>velocitymusic.uk/tv · velocitymusic.uk/auto</small>
      <button type="button" className="vc-link" onClick={()=>{close();showPair('');}}>Vincular TV</button></>}
      {r.selected?<button className="vc-link" type="button" disabled={r.busy} onClick={r.detach}>Dejar de controlar sin detener la música</button>:
        <LocalOutputs close={close}/>}
    </div>}
  </dialog></>;
}

function Slider({label,value,max,commit,step=1}) {
  const [draft,set]=useState(null);
  const dragging=useRef(false);
  const finish=e=>{
    if(dragging.current) commit(Number(e.currentTarget.value));
    dragging.current=false;set(null);
  };
  return <input aria-label={label} type="range" min={0} max={max} step={step} value={draft??Math.min(value,max)}
    onPointerDown={e=>{dragging.current=true;e.currentTarget.setPointerCapture?.(e.pointerId);}}
    onPointerUp={finish} onPointerCancel={()=>{dragging.current=false;set(null);}}
    onChange={e=>{const v=Number(e.target.value);if(dragging.current)set(v);else commit(v);}}/>;
}

export function RemoteBar({remote:r}) {
  const [expanded,expand]=useState(false);
  const s=r.selected.state;
  const blocked=r.busy||!!r.error;
  const status=r.error || (s.needsGesture?'Pulsa reproducir en la pantalla':s.loading?'Cargando…':s.track?.artist);
  return <section className="vc-bar" aria-label="Mando a distancia">
    <div className="vc-strip">
      <button type="button" className="vc-info" title="Volumen, posición y cola" onClick={()=>expand(!expanded)} aria-expanded={expanded}>
        {s.track?.cover&&<CoverImg src={s.track.cover} size={160} style={{width:44,height:44}}/>}
        <span><small>{label(r.selected)} {status?' · '+status:''}</small><b>{s.track?.title||'Elige una canción'}</b></span>
      </button>
      <button type="button" aria-label="Cambiar dispositivo" onClick={()=>r.setOpen(true)}><Icon.Speaker sz={20}/></button>
      {!!s.track&&<>
        <button type="button" aria-label="Anterior en pantalla" disabled={blocked} onClick={()=>r.command('previous')}><Icon.Prev/></button>
        <button type="button" aria-label={s.playing?'Pausar en pantalla':'Reanudar en pantalla'} disabled={blocked} onClick={()=>r.command(s.playing?'pause':'resume')}>
          {s.playing?<Icon.Pause/>:<Icon.Play/>}</button>
        <button type="button" aria-label="Siguiente en pantalla" disabled={blocked} onClick={()=>r.command('next')}><Icon.Next/></button>
      </>}
    </div>
    {expanded&&<div className="vc-detail">
      {r.error?<p>{r.error}</p>:<>
        {s.duration>0&&<label>{clock(s.time)}<Slider label="Posición en pantalla" value={s.time} max={s.duration} commit={v=>r.command('seek',v)}/>{clock(s.duration)}</label>}
        <label>Volumen<Slider label="Volumen en pantalla" value={s.volume} max={1} step={0.01} commit={v=>r.command('volume',v)}/>{Math.round(s.volume*100)}%</label>
        {!!s.queue?.length&&<><h3>A continuación</h3>{s.queue.map((t,i)=><div key={t.id+i}>{t.title} · {t.artist}</div>)}</>}
      </>}
      <button type="button" className="vc-link" onClick={()=>r.setOpen(true)}>Elegir dispositivo</button>
    </div>}
  </section>;
}
