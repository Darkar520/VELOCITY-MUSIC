import React, {createContext, useContext, useEffect, useRef, useState} from 'react';
import { Icon } from '../Icons.jsx';
import { usePlayerStore } from '../store/playerStore.js';
import './connect.css';
import {ApproveTv,clearPendingTv,pendingTv} from './TvLogin.jsx';
import {isCarAudioLabel} from '../display/screen.js';

export const ConnectContext=createContext(null);
const KIND_LABEL={tv:'Televisor',car:'Automóvil',desktop:'Computadora',tablet:'Tablet',mobile:'Teléfono',device:'Dispositivo'};
const KIND_BADGE={tv:'Televisor',car:'Automóvil',desktop:'PC',tablet:'Tablet',mobile:'Teléfono',device:'Dispositivo'};
const label=d=>{
  const code=d.id.slice(0,4).toUpperCase();
  return d.name && d.name!==KIND_LABEL[d.kind] ? `${d.name} · ${code}` : `${KIND_LABEL[d.kind]||'Dispositivo'} · ${code}`;
};

const statusOf=remote=>{
  if(!remote.selected) return {color:'var(--vm-accent)',state:'',text:'Este dispositivo',status:'local'};
  const base=label(remote.selected);
  const err=String(remote.error||'');
  if(/reconectando/i.test(err)) return {color:'#fbbf24',state:'Reconectando…',text:`${base} · Reconectando…`,status:'reconnecting'};
  if(err) return {color:'#fb7185',state:'Desconectado',text:`${base} · Desconectado`,status:'disconnected'};
  return {color:'#87ecc7',state:'Conectado',text:`${base} · Conectado`,status:'connected'};
};

export function ConnectButton({compact=false}) {
  const remote=useContext(ConnectContext);
  if(!remote) return null;
  const info=statusOf(remote);
  return <button type="button" className={'vc-trigger'+(compact?' vc-compact':'')} data-connect-status={info.status}
    aria-label={info.text+' · Elegir dónde escuchar'}
    aria-haspopup="dialog" onClick={()=>remote.setOpen(true)}>
    <Icon.Speaker c={info.color} sz={compact?20:16}/>
    {!compact&&<span>{info.text}</span>}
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
      <Icon.Headph/><span>{o.label||'Salida de audio'}{isCarAudioLabel(o.label)&&<small>Automóvil</small>}</span>{o.deviceId===sinkId&&<Icon.Check/>}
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
        <Icon.Speaker/><span>Este dispositivo<small>{r.selected?.state?.track?(r.error?'Recuperar última posición en pausa':'Traer canción y cola aquí'):'Reproducir aquí'}</small></span>
        {!r.selected&&<Icon.Check/>}
      </button>
      {!guest && (r.canReceive || r.receiver) && <button className="vc-option" type="button" aria-pressed={r.enabled} onClick={r.toggleReceiver}>
        Permitir control desde mi cuenta · {r.enabled ? (r.code || 'Activado') : 'Desactivado'}
      </button>}
      <h3>Dispositivos de tu cuenta</h3>
      {r.devices.map(d=><button key={d.id} type="button" className="vc-option" aria-pressed={r.selected?.id===d.id}
        disabled={r.busy} onClick={()=>r.choose(d)}>
        <Icon.Speaker/><span>{label(d)}<small>{KIND_BADGE[d.kind]||'Dispositivo'}</small><small>{d.state?.track?.title||'Disponible'}</small></span>
        {r.selected?.id===d.id&&<Icon.Check/>}
      </button>)}
      {r.selected?.state?.needsGesture&&<p>Pulsa OK en la pantalla para activar el sonido.</p>}
      {r.error&&<p role="status">{r.error}</p>}
      {!r.devices.length&&<p>{guest?'Inicia sesión con la misma cuenta en ambas pantallas. Los perfiles de invitado son independientes.':
        'Abre Velocity con esta cuenta en tu televisor, automóvil u otro dispositivo.'}</p>}
      <small>velocitymusic.uk/tv · velocitymusic.uk/auto</small>
      <button type="button" className="vc-link" onClick={()=>{close();showPair('');}}>Vincular TV o auto</button>
      {r.selected?<button className="vc-link" type="button" disabled={r.busy} onClick={r.detach}>Dejar sonando en la pantalla y conservar aquí en pausa</button>:
        <LocalOutputs close={close}/>}
    </div>}
  </dialog></>;
}
