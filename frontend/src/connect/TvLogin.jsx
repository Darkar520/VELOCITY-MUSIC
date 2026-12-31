import React,{useEffect,useRef,useState} from 'react';
import {QRCodeSVG} from 'qrcode.react';
import {api,getToken,setToken} from '../api.js';
import {selectScreen} from '../display/screen.js';
import './tvLogin.css';

const storageKey='velocity.pendingTv';
const clean=value=>value.toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g,'').slice(0,8);
const spaced=code=>code.slice(0,4)+' '+code.slice(4);
export function pendingTv(){
  if(/^\/vincular\/?$/.test(location.pathname)) return clean(location.hash.slice(1));
  try{
    const item=JSON.parse(sessionStorage.getItem(storageKey));
    return item?.until>Date.now()?item.code:null;
  }catch{return null;}
}

// Keep only the public code through the existing web Google redirect.
export function rememberTv(){
  const code=pendingTv();
  if(code!=null) {
    try {sessionStorage.setItem(storageKey,JSON.stringify({code,until:Date.now()+300000}));}catch{/* manual entry */}
  }
}
export function clearPendingTv(){
  try{sessionStorage.removeItem(storageKey);}catch{/* private mode */}
  if(/^\/vincular\/?$/.test(location.pathname)) history.replaceState(null,'','/');
}

const SCREEN_LABELS = {
  tv: { badge:'TV', dialog:'Vincular televisor', confirm:'Entrar en esta TV' },
  car: { badge:'AUTO', dialog:'Vincular automóvil', confirm:'Entrar en este auto' },
  device: { badge:'PANTALLA', dialog:'Vincular pantalla', confirm:'Entrar en esta pantalla' },
};

export function TvLogin({onAuthed,close,mode='tv'}){
  const labels = SCREEN_LABELS[mode] || SCREEN_LABELS.tv;
  const modeRef=useRef(mode);
  useEffect(()=>{modeRef.current=mode;},[mode]);
  const [attempt,retry]=useState(0);
  const current=useRef(null);
  const [code,setCode]=useState('');
  const [hint,setHint]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    const ctrl=new AbortController();
    let timer,proof,done=false;
    const expired=()=>setError('El código venció. Solicita uno nuevo.');
    function fail(err){
      if(ctrl.signal.aborted)return;
      if(err.status===410)expired();
      else setError('No se pudo conectar. Revisa Internet e inténtalo de nuevo.');
    }
    async function poll(){
      try{
        const status=await api.tvLogin('status',proof,ctrl.signal);
        if(ctrl.signal.aborted)return;
        if(status.approved) setHint(status.hint);
        else timer=setTimeout(poll,2200);
      }catch(e){fail(e);}
    }
    async function start(){
      try{
        const {code,secret}=await api.tvLogin('start',{},ctrl.signal);
        if(ctrl.signal.aborted)return;
        proof={code,secret};
        setCode(code);
        timer=setTimeout(poll,2000);
      }catch(e){fail(e);}
    }
    current.current=async()=>{
      setBusy(true);
      try{
        const data=await api.tvLogin('finish',{...proof,confirm:true},ctrl.signal);
        if(ctrl.signal.aborted || getToken())return;
        if(!data.token || !data.email)throw new Error();
        setToken(data.token);
        if (modeRef.current === 'car') selectScreen('car');
        done=true;
        onAuthed.current(data.email,data.displayName||'');
      }catch(e){fail(e);setBusy(false);}
    };
    timer=setTimeout(start,0);
    return ()=>{
      clearTimeout(timer);ctrl.abort();
      if(proof && !done)api.tvLogin('cancel',proof).catch(()=>{});
    };
  },[attempt,onAuthed]);
  return <main className="tv-link" role="dialog" aria-modal="true" aria-label={labels.dialog}>
    <div className="tv-card">
      <small>VELOCITY MUSIC · {labels.badge}</small>
      {error?<><p role="alert">{error}</p><button onClick={()=>{setError('');setCode('');setHint('');retry(n=>n+1);}}>Nuevo código</button></>:
        hint?<><h1>¿Es tu cuenta?</h1><strong>{hint}</strong>
          <p>Confirma solo si tú autorizaste esta cuenta en tu celular.</p>
          <button autoFocus disabled={busy} onClick={()=>current.current()}>{busy?'Conectando…':labels.confirm}</button></>:
        <><h1>Inicia sesión con tu celular</h1>
          {code?<div className="tv-code">
            <QRCodeSVG value={'https://velocitymusic.uk/vincular#'+code} size={180} marginSize={4} title="Abrir Velocity en el celular"/>
            <div><p>Escanea el QR y continúa con Google. También puedes abrir <b>velocitymusic.uk/vincular</b> o elegir <b>Este dispositivo → Vincular TV o auto</b> en la app.</p>
              <strong>{spaced(code)}</strong><p>Válido durante 5 minutos</p></div>
          </div>:<p role="status">Generando código…</p>}</>}
      <button aria-label="Cerrar" className="tv-back" onClick={close}>Cancelar</button>
    </div>
  </main>;
}

export function ApproveTv({initial,close,guest}){
  const ref=useRef(null);
  const [code,change]=useState(initial||'');
  const [busy,setBusy]=useState(false);
  const [approved,finish]=useState(false);
  const [error,setError]=useState('');
  const [email,setEmail]=useState('');
  const token=useRef(getToken());
  useEffect(()=>{
    const dialog=ref.current;
    dialog.showModal?.();
    let active=true;
    api.me().then(user=>{
      if(active && !user.guest && token.current===getToken()) setEmail(user.email);
    }).catch(()=>{if(active)setError('No se pudo verificar tu cuenta.');});
    return ()=>{active=false;dialog.close?.();};
  },[]);
  async function approve(){
    if(!email || token.current!==getToken() || busy || code.length!==8)return;
    setBusy(true);setError('');
    try{
      await api.tvLogin('approve',{code,confirm:true});
      finish(true);
    }catch(e){setError(e.status===410?'Código incorrecto, vencido o ya utilizado.':'No se pudo vincular la pantalla. Revisa tu conexión.');}
    finally{setBusy(false);}
  }
  return <dialog ref={ref} className="tv-card tv-approve" aria-label="Vincular TV o auto" onCancel={close}>
    <small>VELOCITY MUSIC · VINCULAR</small>
    {approved?<><h2>Confirma en la otra pantalla</h2><p>Selecciona el botón de confirmación en tu televisor o automóvil. Luego podrás elegirlo desde Este dispositivo.</p></>:
      guest?<p>Estás como invitado. Inicia sesión con tu cuenta personal y vuelve a escanear el QR.</p>:
      <><h2>Vincular TV o auto</h2><label>Código que aparece en tu televisor o automóvil
        <input aria-label="Código de vinculación" value={code} onChange={e=>change(clean(e.target.value))} placeholder="XXXXXXXX" autoComplete="off" autoCapitalize="characters"/></label>
        <p>Esta pantalla tendrá acceso a tu cuenta de Velocity <b>{email}</b>. Autoriza solo si ves el mismo código en tu propia pantalla.</p>
        {error&&<p role="alert">{error}</p>}
        <button disabled={busy || !email || code.length!==8} onClick={approve}>{busy?'Vinculando…':'Autorizar pantalla'}</button></>}
    <button className="tv-back" onClick={close}>{approved?'Listo':'Cancelar'}</button>
  </dialog>;
}
