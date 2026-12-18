import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { androidCode } from '../../../shared/androidUpdates.js';
import { installedVersion, subscribeTransfer, getTransfer, updateCommand, fetchVersions, openUpdates } from '../androidUpdates.js';
import './AndroidUpdates.css';

const read = key => { try { return localStorage.getItem('velocity.apk.' + key); } catch { return null; } };
const save = (key, value) => { try { localStorage.setItem('velocity.apk.' + key, value); } catch { /* optional */ } };
const sizeLabel = size => new Intl.NumberFormat('es-CR', { maximumFractionDigits: 1 }).format(
  size >= 1000000 ? size / 1000000 : size / 1000) + (size >= 1000000 ? ' MB' : ' kB');

export function AndroidUpdates({ playing }) {
  const installed = installedVersion();
  if (!androidCode(installed)) return null;
  return <NativeUpdates playing={playing} installed={installed} />;
}

function NativeUpdates({ installed, playing }) {
  const dialog = useRef(null);
  const transfer = useSyncExternalStore(subscribeTransfer, getTransfer);
  const [history, setHistory] = useState([]);
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [wifi, setWifi] = useState(() => read('wifi') !== 'false');
  const legacy = androidCode(installed) < androidCode('3.46.0');
  const { state, version, percent } = transfer;
  const downloading = state === 'downloading' || state === 'waiting';
  const ready = ['ready', 'permission', 'blocked', 'playing'].includes(state);
  const active = downloading || ready;
  const release = active ? history.find(r => r.version === version) : history[0];
  const available = active || androidCode(release?.version) > androidCode(installed);
  const target = active ? version : release?.version;
  const waiting = state === 'waiting';
  const installedTitle = 'Versión instalada · ' + installed;

  useEffect(() => {
    let controller, timeout, last = 0;
    const check = async manual => {
      if (!manual && (document.hidden || (last && Date.now() - last < 60000))) return;
      last = Date.now();
      if (manual) setOpen(true);
      controller?.abort();
      clearTimeout(timeout);
      const request = new AbortController();
      controller = request;
      timeout = setTimeout(() => request.abort(), 10000);
      setChecking(true);
      setError('');
      try {
        const items = await fetchVersions(request.signal);
        if (request !== controller) return;
        setHistory(items);
        const next = items[0].version;
        if (androidCode(next) > androidCode(installed) && !(Number(read('later.' + next)) > Date.now())) setOpen(true);
      } catch {
        if (request === controller) {
          last = 0;
          setError('No pudimos consultar la última versión. Revisa la conexión.');
        }
      } finally {
        if (request === controller) { clearTimeout(timeout); setChecking(false); }
      }
    };
    const auto = () => check(false);
    const manual = () => check(true);
    auto();
    window.addEventListener('velocity:check-updates', manual);
    document.addEventListener('visibilitychange', auto);
    window.addEventListener('online', auto);
    return () => {
      controller?.abort();
      controller = null;
      clearTimeout(timeout);
      window.removeEventListener('velocity:check-updates', manual);
      document.removeEventListener('visibilitychange', auto);
      window.removeEventListener('online', auto);
    };
  }, [installed]);

  useEffect(() => {
    if (!open) return;
    const el = dialog.current;
    el.showModal?.();
    return () => el.close?.();
  }, [open]);

  const dismiss = () => {
    if (available) save('later.' + target, Date.now() + 86400000);
    setOpen(false);
  };
  const command = op => {
    if (!updateCommand(op, release, wifi)) setError('El instalador aún no está disponible. Vuelve a abrir Velocity.');
    else setError('');
  };

  if (!open) return null;
  return <dialog ref={dialog} className="vm-updates" aria-labelledby="vm-update-title" onCancel={dismiss}>
    <div className="vm-updates-brand">
      <img src="/icon-192.png" width="42" height="42" alt="" />
      <div><strong>Velocity Music</strong><small>{installedTitle}</small></div>
      <button type="button" aria-label="Cerrar" onClick={dismiss}>×</button>
    </div>
    <h2 id="vm-update-title">{available ? (ready ? 'Lista para instalar' : 'Nueva versión') :
      checking ? 'Buscando actualizaciones…' : error ? 'Actualizaciones' : 'Estás al día'}</h2>
    {available && <>
      <div className="vm-updates-version">Velocity {target}{release && <span>{sizeLabel(release.size)}</span>}</div>
      {release && <ul>{release.notes.map(note => <li key={note}>{note}</li>)}</ul>}
    </>}
    {history.length > (available && release === history[0] ? 1 : 0) && <details>
      <summary>Historial de versiones</summary>
      {history.slice(available && release === history[0] ? 1 : 0).map(item =>
        <div key={item.version}><strong>{item.version}</strong>
          <ul>{item.notes.map(note => <li key={note}>{note}</li>)}</ul>
        </div>)}
    </details>}
    {error && <p role="alert">{error}</p>}
    {available && legacy && <>
      <p>Esta vez, abre el APK desde las descargas del navegador y elige «Actualizar». Conserva la app instalada. Las próximas versiones se descargarán desde Velocity.</p>
      <a className="vm-updates-action" href={'https://velocity-music.pages.dev/downloads/Velocity-Music-' + target + '.apk'}>Actualizar ahora</a>
    </>}
    {available && !legacy && <>
      {downloading && <div role="status">
        <progress value={percent} max="100" />
        <p>{waiting ? transfer.wifi ? 'En espera de Wi-Fi o de la red' : 'Esperando conexión' :
          percent === 0 ? 'Android está preparando la descarga' : 'Descargando'} · {percent} %</p>
        <small>Puedes seguir escuchando. Vuelve a Perfil → Actualizaciones para instalar.</small>
      </div>}
      {ready && <>
        <p role="status">{playing ? 'Pausa la música para instalar sin interrumpir la reproducción.' :
          state === 'blocked' ? 'Android no pudo abrir el instalador. Revisa el permiso de instalación de Velocity.' :
          state === 'playing' ? 'Espera a que termine la reproducción y vuelve a intentarlo.' :
          'Firma y archivo verificados. Si Android solicita permiso, autoriza a Velocity y vuelve a pulsar Instalar.'}</p>
        <button className="vm-updates-action" disabled={playing} onClick={() => command('install')}>Instalar actualización</button>
      </>}
      {active ? <button className="vm-updates-link" onClick={() => command('cancel')}>{ready ? 'Eliminar APK descargado' : 'Cancelar descarga'}</button> : <>
        {state === 'invalid' && <p role="alert">El archivo no pasó la verificación. Se eliminó por seguridad.</p>}
        {state === 'error' && <p role="alert">Falló la descarga. Revisa la conexión y el espacio disponible.</p>}
        {state === 'connecting' && <p role="status">Conectando con el instalador de Android…</p>}
        <button className="vm-updates-action" disabled={checking || state === 'connecting'}
          onClick={() => command('download')}>Actualizar ahora</button>
      </>}
    </>}
    {!legacy && !active && <label>Descargar solo con Wi-Fi<input type="checkbox" role="switch" checked={wifi}
      onChange={e => { save('wifi', e.target.checked); setWifi(e.target.checked); }} /></label>}
    {error && <button className="vm-updates-link" onClick={openUpdates}>Reintentar</button>}
    <button className="vm-updates-later" onClick={dismiss}>{downloading ? 'Continuar en segundo plano' : available ? 'Recordarme más tarde' : 'Cerrar'}</button>
  </dialog>;
}
