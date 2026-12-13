import React from 'react';
import { useConnectionStore } from '../store/connectionStore.js';
import { checkConnection } from '../hooks/useConnection.js';

const labels = { manual:'Modo offline', network:'Sin conexión a internet', backend:'Servidor no disponible' };
const button = { background:'var(--surf-2)', color:'var(--txt-0)', border:'1px solid var(--line)',
  padding:'9px 13px', borderRadius:24, cursor:'pointer', fontWeight:700, fontSize:12 };

export function ConnectionSettings({ T }) {
  const { manualOffline, setManualOffline, offlineReason, bannerDismissed, dismissBanner } = useConnectionStore();
  return <section aria-label="Conexión" style={{padding:18, marginBottom:16, background:'var(--surf-0)', borderRadius:20}}>
    <div style={{display:'flex', alignItems:'center', gap:12, justifyContent:'space-between'}}>
      <div><strong>Conexión</strong>
        <div role="status" style={{marginTop:5,color:'var(--txt-2)',fontSize:12}}>{labels[offlineReason] || 'Modo online'}</div>
      </div>
      <button className="press" role="switch" aria-label="Modo offline" aria-checked={manualOffline}
        style={{...button, color:manualOffline ? T.accent : 'var(--txt-0)'}}
        onClick={() => setManualOffline(!manualOffline)}>{manualOffline ? 'Pasar a online' : 'Modo offline'}</button>
    </div>
    {bannerDismissed && <button style={{...button, marginTop:12}} onClick={() => dismissBanner(false)}>Mostrar aviso offline</button>}
  </section>;
}
export function OfflineBanner() {
  const { offlineReason, manualOffline, bannerDismissed, setManualOffline, dismissBanner } = useConnectionStore();
  if (!offlineReason || bannerDismissed) return null;
  return <aside className="fade-up" aria-label="Estado de conexión" style={{position:'fixed', top:'env(safe-area-inset-top, 0px)',
    left:0,right:0,zIndex:125,display:'flex',alignItems:'center',gap:8,padding:12,background:'var(--surf-0)',boxShadow:'0 4px 16px #0006'}}>
    <div style={{flex:1,fontSize:12,color:'var(--txt-0)'}}><strong>{labels[offlineReason]}</strong>
      <div style={{color:'var(--txt-2)'}}>Busca en tu biblioteca y escucha tus descargas.</div></div>
    <button style={button} onClick={() => manualOffline ? setManualOffline(false) : checkConnection()}>
      {manualOffline ? 'Pasar a online' : 'Reintentar'}
    </button>
    <button style={{...button,fontSize:18}} aria-label="Ocultar aviso offline" onClick={() => dismissBanner()}>×</button>
  </aside>;
}
