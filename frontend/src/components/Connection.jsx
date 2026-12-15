import React from 'react';
import { SettingCard, ToggleRow } from '../components.jsx';
import { hex2rgba } from '../helpers.js';
import { Icon } from '../Icons.jsx';
import { useConnectionStore } from '../store/connectionStore.js';
import { checkConnection } from '../hooks/useConnection.js';

const labels = {
  manual: 'Modo offline',
  network: 'Sin conexión a internet',
  backend: 'Servidor no disponible',
};
const descriptions = {
  online: 'Modo online · Actívalo para usar solo tu biblioteca y descargas',
  manual: 'Activo · Solo se reproducen tus descargas y biblioteca local',
  network: 'Sin conexión a internet · Usando biblioteca local y descargas',
  backend: 'Servidor no disponible · Usando biblioteca local y descargas',
};
const button = { background:'var(--surf-2)', color:'var(--txt-0)', border:'1px solid var(--line)',
  padding:'9px 13px', borderRadius:24, cursor:'pointer', fontWeight:700, fontSize:12 };

const STATUS_COLORS = {
  online: '#10d9a0',
  manual: '#fbbf24',
  outage: '#fb7185',
};

const normalizeHex = (color, fallback) => {
  if (typeof color !== 'string') return fallback;
  const s = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s;
  if (/^#[0-9a-fA-F]{8}$/.test(s)) return s.slice(0, 7);
  if (/^#[0-9a-fA-F]{3}$/.test(s)) return '#' + s.slice(1).split('').map((c) => c + c).join('');
  return fallback;
};

export function ConnectionSettings({ T }) {
  const manualOffline = useConnectionStore(s=>s.manualOffline);
  const setManualOffline = useConnectionStore(s=>s.setManualOffline);
  const offlineReason = useConnectionStore(s=>s.offlineReason);
  const bannerDismissed = useConnectionStore(s=>s.bannerDismissed);
  const dismissBanner = useConnectionStore(s=>s.dismissBanner);
  const safeT = T && typeof T === 'object' ? T : {};
  const accent = normalizeHex(safeT.accent, STATUS_COLORS.online);
  const theme = { ...safeT, accent, accent2: normalizeHex(safeT.accent2, accent) };
  const isOffline = Boolean(offlineReason);
  const badgeColor = !isOffline
    ? STATUS_COLORS.online
    : offlineReason === 'manual' ? STATUS_COLORS.manual : STATUS_COLORS.outage;
  const badgeLabel = isOffline ? 'Offline' : 'Online';
  const statusTitle = isOffline ? (labels[offlineReason] || 'Modo offline') : 'Modo online';
  const statusAria = isOffline ? `${badgeLabel}: ${statusTitle}` : badgeLabel;
  const desc = isOffline ? (descriptions[offlineReason] || descriptions.manual) : descriptions.online;

  const statusBadge = (
    <span
      role="status"
      aria-label={statusAria}
      title={statusTitle}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        flexShrink: 0,
        fontFamily: 'Inter, -apple-system, sans-serif',
        fontSize: 10,
        fontWeight: 800,
        letterSpacing: 0.8,
        textTransform: 'uppercase',
        padding: '3px 9px',
        borderRadius: 99,
        background: hex2rgba(badgeColor, 0.14),
        border: `1px solid ${hex2rgba(badgeColor, 0.32)}`,
        color: badgeColor,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: badgeColor,
          boxShadow: `0 0 8px ${badgeColor}`,
        }}
      />
      {badgeLabel}
    </span>
  );

  return (
    <section aria-label="Conexión">
      <SettingCard title="Conexión" badge={statusBadge}>
        <ToggleRow
          label="Modo offline"
          desc={desc}
          descLive="polite"
          on={manualOffline}
          onToggle={() => setManualOffline(!manualOffline)}
          T={theme}
        />
        {isOffline && bannerDismissed && (
          <button
            type="button"
            className="btn-tap"
            onClick={() => dismissBanner(false)}
            style={{
              width: '100%',
              marginTop: 10,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 9,
              background: 'var(--surf-1)',
              border: '1px solid var(--line)',
              borderRadius: 14,
              padding: '12px 14px',
              cursor: 'pointer',
              color: 'var(--txt-0)',
              fontSize: 13,
              fontWeight: 800,
            }}
          >
            <Icon.WifiOff c={badgeColor} sz={16} /> Mostrar aviso offline
          </button>
        )}
      </SettingCard>
    </section>
  );
}
export function OfflineBanner({ covered = false }) {
  const offlineReason = useConnectionStore(s=>s.offlineReason);
  const manualOffline = useConnectionStore(s=>s.manualOffline);
  const bannerDismissed = useConnectionStore(s=>s.bannerDismissed);
  const setManualOffline = useConnectionStore(s=>s.setManualOffline);
  const dismissBanner = useConnectionStore(s=>s.dismissBanner);
  const banner = React.useRef(null);
  React.useLayoutEffect(() => {
    const node = banner.current;
    if (!node) return;
    const style = document.documentElement.style;
    const measure = () => style.setProperty('--offline-banner-height', node.offsetHeight + 'px');
    measure();
    const observer = typeof ResizeObserver !== 'undefined' && new ResizeObserver(measure);
    if (observer) observer.observe(node);
    return () => {
      if (observer) observer.disconnect();
      style.removeProperty('--offline-banner-height');
    };
  }, [offlineReason, bannerDismissed]);
  if (!offlineReason || bannerDismissed) return null;
  // Keep the measured space when the player opens, without covering its controls.
  return <aside ref={banner} className="fade-up" aria-label="Estado de conexión" style={{position:'fixed', top:'env(safe-area-inset-top, 0px)',
    visibility:covered ? 'hidden' : 'visible', left:0,right:0,zIndex:80,display:'flex',alignItems:'center',gap:8,padding:12,background:'var(--surf-0)',boxShadow:'0 4px 16px #0006'}}>
    <div style={{flex:1,fontSize:12,color:'var(--txt-0)'}}><strong>{labels[offlineReason]}</strong>
      <div style={{color:'var(--txt-2)'}}>Busca en tu biblioteca y escucha tus descargas.</div></div>
    <button style={button} onClick={() => manualOffline ? setManualOffline(false) : checkConnection()}>
      {manualOffline ? 'Pasar a online' : 'Reintentar'}
    </button>
    <button style={{...button,fontSize:18}} aria-label="Ocultar aviso offline" onClick={() => dismissBanner()}>×</button>
  </aside>;
}
