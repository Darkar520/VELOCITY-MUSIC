import React, { useEffect, useRef, useState } from 'react';
import { ANDROID_APK, ANDROID_VERSION } from '../../../shared/androidRelease.js';
import { installPlatform, offerKey } from '../installPlatform.js';
import './install.css';

function AppleSteps() {
  return <ol className="vm-install-steps">
    <li>Abre <strong>velocitymusic.uk</strong> en Safari y toca <strong>Compartir</strong>.</li>
    <li>Elige <strong>Añadir a pantalla de inicio</strong>.</li>
    <li>Activa <strong>Abrir como app web</strong> si aparece y pulsa <strong>Añadir</strong>.</li>
  </ol>;
}

function ApkLink({ onClick }) {
  return <a className="vm-install-link" href={ANDROID_APK} download onClick={onClick}>
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3v12m-5-5 5 5 5-5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>
    </svg> Descargar APK para Android
  </a>;
}

export function InstallOptions({ standalone, installApp, canInstall }) {
  const platform = installPlatform();
  if (platform === 'native' || (standalone && platform !== 'android')) return null;
  if (platform === 'ios') return <AppleSteps />;
  return <div className="vm-install-options">
    <ApkLink />
    <small>Velocity Music {ANDROID_VERSION} · Android 8 o posterior</small>
    {!standalone && (canInstall
      ? <button className="vm-install-alt" onClick={installApp}>Instalar la versión web</button>
      : <small>Para instalar la versión web, elige «Instalar app» o «Agregar a pantalla de inicio» en el menú del navegador.</small>)}
  </div>;
}

export function InstallOffer({ account, standalone, offline }) {
  const platform = installPlatform();
  const key = offerKey(account, platform, standalone);
  if (!key || offline) return null;
  return <OfferDialog key={key} storageKey={key} apple={platform === 'ios'} />;
}

function OfferDialog({ storageKey, apple }) {
  const dialog = useRef(null);
  const [open, setOpen] = useState(() => {
    try { return !localStorage.getItem(storageKey); } catch { return false; }
  });
  useEffect(() => {
    const el = dialog.current;
    if (!el || !open) return;
    el.showModal?.();
    return () => el.close?.();
  }, [open]);
  const dismiss = () => {
    try { localStorage.setItem(storageKey, 'seen'); } catch { /* session only */ }
    setOpen(false);
  };
  if (!open) return null;
  return <dialog ref={dialog} className="vm-install-sheet" aria-labelledby="vm-install-title" onCancel={dismiss}>
    <img src="/icon-192.png" alt="" width="66" height="66" />
    <div className="vm-install-label">VELOCITY MUSIC</div>
    <h2 id="vm-install-title">{apple ? 'Tu música, a un toque' : 'Lleva Velocity contigo'}</h2>
    {apple ? <AppleSteps /> : <>
      <p>Controla tu música desde las notificaciones de Android mientras usas otras apps.</p>
      <p className="vm-install-note">Inicia sesión en la app para ver tu biblioteca. Las descargas de este navegador se guardan por separado.</p>
      <ApkLink onClick={dismiss} />
    </>}
    <button className="vm-install-alt" onClick={dismiss}>Seguir en la web</button>
    <small>También disponible en Perfil · Aplicación</small>
  </dialog>;
}
