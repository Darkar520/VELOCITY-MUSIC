import { useConnectionStore } from './store/connectionStore.js';
import { progressLabel, subscribeProgress } from './downloadProgress.js';
// ═══════════════════════════════════════════════════════════════
// Componentes presentacionales reutilizables.
// ═══════════════════════════════════════════════════════════════
import React, { useState, useRef, useEffect, useId } from 'react';
import { Icon } from './Icons.jsx';
import { hex2rgba, grad, hiResCover } from './helpers.js';
import { FALLBACK_COVER } from './constants.js';
import { bestCoverFor } from './catalog.js';

// Ecualizador visual (barras animadas).
export function EQViz({ color, color2, playing, bars = 10, h = 24, gap = 2.5 }) {
  const delays  = [0, .15, .07, .22, .04, .19, .11, .26, .08, .17, .03, .21, .09, .24];
  const heights = [.5, .8, .4, 1, .6, .9, .45, .7, .55, .85, .5, .95, .6, .75];
  const durs    = [.5, .62, .48, .7, .55, .66, .5, .6, .52, .68, .58, .64, .5, .6];
  return (
    <div style={{ display:'flex', alignItems:'flex-end', gap, height:h, flexShrink:0 }}>
      {heights.slice(0, bars).map((frac, i) => (
        <div key={i} className={playing ? 'eq-bar' : ''} style={{
          width: 3, borderRadius: 99, background: color2 ? `linear-gradient(${color}, ${color2})` : color,
          height: playing ? `${frac*100}%` : '12%', animationDelay: `${delays[i%delays.length]}s`,
          animationDuration: `${durs[i%durs.length]}s`, boxShadow: playing ? `0 0 6px ${color}aa` : 'none',
          transition: 'height .3s ease, box-shadow .3s ease',
        }} />
      ))}
    </div>
  );
}

// Spinner basado en border (no SVG stroke): la rotación es una animación de
// `transform` que el navegador compone en la GPU, así que sigue girando fluida
// aunque el hilo principal esté ocupado (ráfaga de peticiones al cargar una
// pista). Memoizado para no re-renderizar en cada timeupdate del reproductor.
export const Spinner = React.memo(function Spinner({ c, sz = 22 }) {
  const bw = Math.max(2, Math.round(sz / 8));
  return (
    <span
      className="loader-ring"
      aria-hidden="true"
      style={{ width: sz, height: sz, borderWidth: bw, borderTopColor: c, borderRightColor: c }}
    />
  );
});

// Anillo de progreso de descarga (estilo Spotify).
export function ProgressRing({ pct = 0, active = false, done = false, T, size = 22 }) {
  const r = (size - 4) / 2, c = 2 * Math.PI * r, off = c * (1 - Math.max(0, Math.min(100, pct)) / 100);
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ flexShrink: 0 }}>
      <circle cx={size/2} cy={size/2} r={r} fill="none" stroke="var(--surf-2)" strokeWidth="2.4" />
      {!done && <circle cx={size/2} cy={size/2} r={r} fill="none" stroke={T.accent} strokeWidth="2.4" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={off} transform={`rotate(-90 ${size/2} ${size/2})`} style={{ transition: 'stroke-dashoffset .3s ease' }} />}
      {done
        ? <path d={`M${size*0.3} ${size*0.52} L${size*0.44} ${size*0.66} L${size*0.72} ${size*0.36}`} fill="none" stroke={T.accent} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        : active
          ? <circle cx={size/2} cy={size/2} r="2" fill={T.accent} />
          : <path d={`M${size/2} ${size*0.32} V${size*0.6} M${size*0.38} ${size*0.5} L${size/2} ${size*0.62} L${size*0.62} ${size*0.5}`} fill="none" stroke={T.accent} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>
  );
}

// Botón "descargar todo" con anillo de progreso real.
export function DownloadAllButton({ ids, downloaded, downloading, onClick, T, label = 'Descargar' }) {
  const total = ids.length;
  const done = ids.filter(id => downloaded.has(id)).length;
  const active = ids.some(id => downloading.has(id));
  const detail = React.useSyncExternalStore(subscribeProgress,
    () => active ? progressLabel(ids, downloaded) : '', () => '');
  const allDone = total > 0 && done === total;
  const pct = total ? (done / total) * 100 : 0;
  return (
    <button onClick={onClick} className="btn-tap" style={{ display:'flex', alignItems:'center', gap:8, background:'var(--surf-1)', border:'1px solid var(--line)', borderRadius:99, padding:'9px 16px', cursor:'pointer', color: allDone ? T.accent : 'var(--txt-1)', fontSize:12, fontWeight:700 }}>
      <ProgressRing pct={pct} active={active} done={allDone} T={T} size={20} />
      {allDone ? 'Descargado' : active ? (
        <span>Descargando {done}/{total}
          {detail && <span style={{display:'block',fontSize:11,marginTop:2}}>{detail}</span>}
        </span>
      ) : label}
    </button>
  );
}

// Las carátulas fuera de pantalla se cargan al acercarse al viewport.
// El destacado puede pedir eager y prioridad alta explícitamente. La prioridad
// baja por defecto evita que listas largas compitan con el stream de audio.
export const CoverImg = React.memo(function CoverImg(props) {
  const manual = useConnectionStore(s => s.manualOffline);
  return <CoverResource key={`${props.src}:${props.size}:${manual}`} {...props} manual={manual} />;
});

function CoverResource({ src, alt = '', radius = 12, className = '', style, size = 512, eager = false, priority = 'low', fallback = null, manual, onArtworkReady }) {
  const [step, setStep] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const retries = useRef(0);
  const [cached, setCached] = useState(null);
  const imageReady = React.useCallback(node => {
    setLoaded(true);
    if (onArtworkReady && node.getAttribute('src') !== FALLBACK_COVER) onArtworkReady(node);
  }, [onArtworkReady]);
  const priorityRef = React.useCallback(node => {
    if (!node) return;
    node.fetchPriority = priority;
    if (node.complete && node.naturalWidth > 0) imageReady(node);
  }, [priority, imageReady]);
  const local = src?.startsWith?.('/offline-artwork/');
  const needsBlob = local && (!navigator.serviceWorker?.controller || step === 1);
  const remote = !local && !/^(data:|blob:)/.test(src);
  useEffect(() => {
    if (!src) return;
    let disposed = false, url;
    if (needsBlob) {
      import('./offline.js').then(db => db.loadArtworkUrl(src)).then(value => {
        if (!disposed && value) setCached(value);
      }).catch(() => {});
    } else if (manual && remote) {
      globalThis.VelocityOfflineArtwork?.cached?.(hiResCover(src, size)).then(r => r?.blob()).then(blob => {
        if (disposed || !blob) return;
        url = URL.createObjectURL(blob);
        setCached(url);
      }).catch(() => {});
    }
    return () => { disposed = true; if (url) URL.revokeObjectURL(url); };
  }, [manual, src, size, needsBlob, remote]);
  const useCustomFallback = Boolean(fallback);
  const failedOrEmpty = step >= 2 || !src || ((needsBlob || (manual && remote)) && !cached);
  const real = step >= 2 || !src ? FALLBACK_COVER
    : needsBlob || (manual && remote) ? cached || FALLBACK_COVER
    : step === 1 || local ? src : hiResCover(src, size);
  useEffect(() => {
    if (manual || step < 2 || !src || !remote) return;
    const recover = () => {
      if (navigator.onLine === false || document.visibilityState === 'hidden') return;
      retries.current += 1;
      setStep(0);
      setAttempt(value => value + 1);
    };
    const online = () => { retries.current = 0; recover(); };
    // Mobile tabs may resume without an `online` event. Failed covers retry on
    // return; persistent failures back off to one attempt per minute. Native
    // lazy loading still keeps offscreen images from competing with audio.
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', recover);
    const delay = Math.min(60000, 1500 * 4 ** Math.min(retries.current, 3));
    const timer = navigator.onLine !== false && document.visibilityState !== 'hidden'
      ? setTimeout(recover, delay) : null;
    return () => {
      if (timer !== null) clearTimeout(timer);
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [step, src, size, manual, remote]);
  return (
    <div style={{ position:'relative', overflow:'hidden', borderRadius:radius, background:'var(--surf-2)', flexShrink:0, ...style }}>
      {useCustomFallback && (failedOrEmpty || !loaded) && (
        <div data-cover-fallback={failedOrEmpty ? 'active' : 'underlay'} style={{ position:'absolute', inset:0, display:'flex', alignItems:'center', justifyContent:'center' }}>
          {fallback}
        </div>
      )}
      {(!useCustomFallback || !failedOrEmpty) && (
        <img key={attempt} src={real} alt={alt} loading={eager ? 'eager' : 'lazy'} decoding="async" ref={priorityRef} className={className}
          onLoad={event => imageReady(event.currentTarget)}
          onError={() => { setLoaded(false); setStep(step === 0 && !needsBlob && (local || hiResCover(src, size) !== src) ? 1 : 2); }}
          referrerPolicy="no-referrer"
          style={{ position: useCustomFallback ? 'relative' : undefined, width:'100%', height:'100%', objectFit:'cover', display:'block', opacity: loaded || real === FALLBACK_COVER ? 1 : 0, transition:'opacity .25s ease' }} />
      )}
    </div>
  );
}

export const SectionHeader = ({ label, accent, action }) => (
  <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', marginBottom:13, marginTop:4 }}>
    <div style={{ display:'flex', alignItems:'center', gap:9 }}>
      <div style={{ width:3, height:13, borderRadius:9, background:accent, boxShadow:`0 0 8px ${accent}` }} />
      <div style={{ fontSize:10.5, fontWeight:900, letterSpacing:2.5, color:'var(--txt-1)', textTransform:'uppercase' }}>{label}</div>
    </div>
    {action}
  </div>
);

export const TrackRow = React.memo(function TrackRow({ track, active, playing, T, onClick, onFav, faved, onAdd, onRemove, onMenu, downloaded, downloading, selecting, selected, onSelect, onSwipeQueue, onSwipeRemove }) {
  const [dragX, setDragX] = useState(0);
  const dragXRef = useRef(0);
  const sx = useRef(0), sy = useRef(0), swiping = useRef(false), moved = useRef(false);
  const canSwipe = (!!onSwipeQueue || !!onSwipeRemove) && !selecting;
  const onTouchStart = (e) => { if (!canSwipe) return; sx.current = e.touches[0].clientX; sy.current = e.touches[0].clientY; dragXRef.current = 0; setDragX(0); swiping.current = false; moved.current = false; };
  const onTouchMove = (e) => {
    if (!canSwipe) return;
    const dx = e.touches[0].clientX - sx.current, dy = e.touches[0].clientY - sy.current;
    if (!swiping.current && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.4) swiping.current = true;
    if (swiping.current) { moved.current = true; const clamped = Math.max(onSwipeRemove ? -100 : 0, Math.min(onSwipeQueue ? 100 : 0, dx)); dragXRef.current = clamped; setDragX(clamped); }
  };
  const onTouchEnd = () => {
    if (!canSwipe) return;
    if (swiping.current && dragXRef.current > 64 && onSwipeQueue) onSwipeQueue(track.id);
    else if (swiping.current && dragXRef.current < -64 && onSwipeRemove) onSwipeRemove(track.id);
    dragXRef.current = 0; setDragX(0); swiping.current = false;
  };
  const onTouchCancel = () => { if (!canSwipe) return; dragXRef.current = 0; setDragX(0); swiping.current = false; moved.current = false; };
  const handleClick = selecting ? () => onSelect(track.id) : (e) => { if (moved.current) { moved.current = false; return; } onClick && onClick(e); };
  return (
    <div style={{ position:'relative', borderRadius:16, overflow:'hidden' }}>
      {canSwipe && dragX !== 0 && (
        <div style={{ position:'absolute', inset:0, display:'flex', alignItems:'center', justifyContent: dragX > 0 ? 'flex-start' : 'flex-end', padding:'0 22px', background: dragX > 0 ? hex2rgba(T.accent, .16) : hex2rgba('#fb7185', .16), borderRadius:16 }}>
          {dragX > 0
            ? <span style={{ display:'flex', alignItems:'center', gap:6, color:T.accent, fontSize:11, fontWeight:800 }}><Icon.Queue c={T.accent} sz={16} /> A la cola</span>
            : <span style={{ display:'flex', alignItems:'center', gap:6, color:'#fb7185', fontSize:11, fontWeight:800 }}><Icon.Trash c="#fb7185" sz={16} /> Quitar</span>}
        </div>
      )}
      <div data-remote-action="" onClick={handleClick} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel} className="card-hover" style={{
        display:'flex', alignItems:'center', gap:13, padding:'10px 12px', borderRadius:16, cursor:'pointer',
        transform: dragX ? `translateX(${dragX}px)` : 'none', transition: dragX ? 'none' : 'transform .2s ease',
        background: (selected) ? hex2rgba(T.accent,.14) : active ? `linear-gradient(135deg, ${hex2rgba(T.accent,.14)}, ${hex2rgba(T.accent2,.05)})` : 'var(--bg-0)',
        border: `1px solid ${(active||selected) ? hex2rgba(T.accent,.32) : 'transparent'}`,
        boxShadow: active ? `0 6px 20px ${hex2rgba(T.accent,.16)}` : 'none',
      }}>
      {selecting && (
        <div style={{ width:22, height:22, borderRadius:'50%', border:`2px solid ${selected ? T.accent : 'var(--txt-3)'}`, background: selected ? T.accent : 'transparent', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
          {selected && <Icon.Check c="#04060a" sz={13} />}
        </div>
      )}
      <div style={{ position:'relative', flexShrink:0 }}>
        <CoverImg src={bestCoverFor(track.id,track.cover)} alt="" radius={12} size={192} eager={false} style={{ width:'var(--thumb)', height:'var(--thumb)' }} />
        {active && playing && (
          <div className="glass" style={{ position:'absolute', inset:0, background:'#00000066', borderRadius:12, display:'flex', alignItems:'center', justifyContent:'center' }}>
            <EQViz color={T.accent} color2={T.accent2} playing={playing} bars={5} h={18} gap={2} />
          </div>
        )}
      </div>
      <div style={{ flex:1, minWidth:0 }}>
        <div style={{ fontSize:'var(--fs-title)', fontWeight:700, color: active ? T.accent : 'var(--txt-0)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{track.title}</div>
        <div style={{ fontSize:'var(--fs-xs)', color:'var(--txt-2)', marginTop:3, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{track.artist}{track.genre?` · ${track.genre}`:''}</div>
      </div>
      {!selecting && downloading ? <span style={{ display:'flex', flexShrink:0 }}><Spinner c={T.accent} sz={15} /></span>
        : !selecting && downloaded ? <span title="Disponible sin conexión" style={{ display:'flex', flexShrink:0 }}><Icon.Down c={T.accent} sz={15} /></span> : null}
      {!selecting && onAdd && <button aria-label="Añadir a playlist" onClick={e => { e.stopPropagation(); onAdd(track.id); }} className="press" style={{ background:'none', border:'none', cursor:'pointer', padding:4, flexShrink:0 }}><Icon.Plus c="var(--txt-2)" sz={18} /></button>}
      {!selecting && onFav && <button aria-label={faved?'Quitar de Me gusta':'Añadir a Me gusta'} onClick={e => { e.stopPropagation(); onFav(track.id); }} className="press" style={{ background:'none', border:'none', cursor:'pointer', padding:4, flexShrink:0 }}><Icon.Heart c={faved ? T.accent : '#3a4150'} filled={faved} sz={19} /></button>}
      {!selecting && onRemove && <button aria-label="Quitar" onClick={e => { e.stopPropagation(); onRemove(track.id); }} className="press" style={{ background:'none', border:'none', cursor:'pointer', padding:4, flexShrink:0 }}><Icon.Trash c="var(--txt-2)" sz={17} /></button>}
      {!selecting && onMenu && <button aria-label="Más opciones" onClick={e => { e.stopPropagation(); onMenu(track.id); }} className="press" style={{ background:'none', border:'none', cursor:'pointer', padding:4, flexShrink:0 }}><Icon.Dots c="var(--txt-2)" sz={18} /></button>}
      </div>
    </div>
  );
});

export const MediaCard = React.memo(function MediaCard({ cover, title, subtitle, T, onClick, onPlay, onFav, onMenu, faved }) {
  return (
    <div className="card-hover media-card" style={{ flexShrink:0, width:'var(--card-w)' }}>
      <div data-remote-action="" onClick={onClick} style={{ position:'relative', width:'100%', aspectRatio:'1', borderRadius:18, marginBottom:9, cursor:'pointer', boxShadow:'0 8px 22px #0007' }}>
        <CoverImg src={cover} alt={title} radius={18} size={384} style={{ width:'100%', height:'100%' }} />
        <div style={{ position:'absolute', inset:0, borderRadius:18, background:'linear-gradient(180deg, transparent 45%, #000b)', pointerEvents:'none' }} />
        <div className="media-actions" style={{ position:'absolute', inset:0, borderRadius:18 }}>
          {(onFav || onMenu) && (
            <div style={{ position:'absolute', top:8, right:8, display:'flex', gap:6 }}>
              {onFav && <button aria-label="Me gusta" onClick={e => { e.stopPropagation(); onFav(); }} className="press glass" style={{ width:28, height:28, borderRadius:'50%', background:'#0b0f16cc', border:'1px solid var(--line)', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer' }}><Icon.Heart c={faved ? T.accent : '#fff'} filled={faved} sz={15} /></button>}
              {onMenu && <button aria-label="Más" onClick={e => { e.stopPropagation(); onMenu(); }} className="press glass" style={{ width:28, height:28, borderRadius:'50%', background:'#0b0f16cc', border:'1px solid var(--line)', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer' }}><Icon.Dots c="#fff" sz={15} /></button>}
            </div>
          )}
          {onPlay && <button aria-label="Reproducir" onClick={e => { e.stopPropagation(); onPlay(); }} className="btn-tap" style={{ position:'absolute', bottom:8, right:8, width:36, height:36, borderRadius:'50%', background:grad(T), border:'none', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', boxShadow:`0 4px 14px ${hex2rgba(T.accent,.6)}` }}><Icon.Play c="#04060a" sz={18} /></button>}
        </div>
      </div>
      <div onClick={onClick} style={{ fontSize:'var(--fs-card)', fontWeight:700, color:'var(--txt-0)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis', cursor:'pointer' }}>{title}</div>
      <div style={{ fontSize:'var(--fs-xs)', color:'var(--txt-2)', marginTop:2, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{subtitle}</div>
    </div>
  );
});

// Tarjeta de mezcla/playlist (collage de carátulas).
export const MixCard = React.memo(function MixCard({ mix, T, onPlay, onOpen }) {
  const tracks = mix.tracks || [];
  const label = String(mix.label || mix.title || 'Mezcla').replace(/^Mezcla · /, '');
  let covers = [...new Set(tracks.map(t => t.cover).filter(c => c && c !== FALLBACK_COVER))].slice(0, 4);
  if (!covers.length) covers = [FALLBACK_COVER];
  while (covers.length < 4) covers.push(covers[covers.length - 1]);
  const artists = [...new Set(tracks.map(t => t.artist).filter(Boolean))].slice(0, 3).join(' · ');
  return (
    <div className="card-hover media-card" style={{ flexShrink:0, width:'var(--mix-w)' }}>
      <div data-remote-action="" onClick={onOpen} style={{ position:'relative', width:'100%', aspectRatio:'1', borderRadius:16, overflow:'hidden', marginBottom:9, cursor:'pointer', boxShadow:'0 8px 22px #0007' }}>
        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gridTemplateRows:'1fr 1fr', width:'100%', height:'100%', gap:1 }}>
          {covers.map((c, i) => <CoverImg key={i} src={c} alt="" radius={0} size={128} style={{ width:'100%', height:'100%' }} />)}
        </div>
        <div style={{ position:'absolute', inset:0, background:'linear-gradient(180deg, transparent 40%, #000c)', pointerEvents:'none' }} />
        <div style={{ position:'absolute', top:8, left:10, fontSize:8.5, fontWeight:900, letterSpacing:1.5, color:'#fff', textTransform:'uppercase', opacity:.9, textShadow:'0 1px 3px #000' }}>Mezcla</div>
        <button aria-label="Reproducir mezcla" onClick={e => { e.stopPropagation(); onPlay(); }} className="btn-tap" style={{ position:'absolute', bottom:8, right:8, width:38, height:38, borderRadius:'50%', background:grad(T), border:'none', display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer', boxShadow:`0 4px 14px ${hex2rgba(T.accent,.6)}` }}><Icon.Play c="#04060a" sz={18} /></button>
      </div>
      <div onClick={onOpen} style={{ fontSize:'var(--fs-card)', fontWeight:800, color:'var(--txt-0)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis', cursor:'pointer' }}>{label}</div>
      <div style={{ fontSize:'var(--fs-xs)', color:'var(--txt-2)', marginTop:2, whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis' }}>{artists || `${tracks.length} canciones`}</div>
    </div>
  );
});

export function RangeSlider({ value, min, max, onChange, accent, step=1, ariaLabel }) {
  const pct = ((value - min) / (max - min)) * 100;
  return (
    <div style={{ position:'relative', height:14, display:'flex', alignItems:'center' }}>
      <div style={{ position:'absolute', left:0, right:0, height:4, background:'var(--surf-2)', borderRadius:99 }} />
      <div style={{ position:'absolute', left:0, top:'50%', transform:'translateY(-50%)', height:4, width:`${pct}%`, background:accent, borderRadius:99, boxShadow:`0 0 8px ${accent}` }} />
      <input type="range" min={min} max={max} step={step} value={value} aria-label={ariaLabel} onChange={e => onChange(+e.target.value)} style={{ position:'absolute', inset:0, width:'100%', height:'100%', margin:0 }} />
    </div>
  );
}

export function SettingCard({ title, children, badge, accent }) {
  return (
    <div style={{ background:'var(--surf-0)', border:'1px solid var(--line-soft)', borderRadius:18, padding:17, marginBottom:11, boxShadow:'0 4px 14px #0003' }}>
      <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', gap:8, marginBottom:13 }}>
        <div style={{ fontSize:10, fontWeight:900, letterSpacing:2, color:'var(--txt-1)', textTransform:'uppercase' }}>{title}</div>
        {badge && (React.isValidElement(badge)
          ? badge
          : <span style={{ fontSize:12, fontWeight:800, fontVariantNumeric:'tabular-nums', color:accent }}>{badge}</span>)}
      </div>
      {children}
    </div>
  );
}

export function ToggleRow({ label, desc, on, onToggle, T, descLive }) {
  const descId = useId();
  return (
    <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:12, padding:'7px 0' }}>
      <div style={{ minWidth:0 }}>
        <div style={{ fontSize:12.5, fontWeight:700, color:'var(--txt-0)' }}>{label}</div>
        {desc && <div id={descId} aria-live={descLive} style={{ fontSize:10, color:'var(--txt-2)', marginTop:2 }}>{desc}</div>}
      </div>
      <button type="button" aria-label={label} aria-describedby={desc ? descId : undefined} role="switch" aria-checked={on} onClick={onToggle} className="press" style={{ width:46, height:26, borderRadius:99, flexShrink:0, cursor:'pointer', position:'relative', background: on ? grad(T) : 'var(--surf-2)', border:'none', boxShadow: on ? `0 0 12px ${hex2rgba(T.accent,.5)}` : 'none', transition:'background .25s' }}>
        <div style={{ position:'absolute', top:3, left: on ? 23 : 3, width:20, height:20, borderRadius:'50%', background:'#fff', transition:'left .25s cubic-bezier(.22,1,.36,1)', boxShadow:'0 2px 5px #0007' }} />
      </button>
    </div>
  );
}

// Campo de selección de color con input nativo + valor hex editable.
export function ColorField({ label, value, onChange, hint }) {
  const [text, setText] = useState(value || '#000000');
  // Sincronizar texto si el valor externo cambia (ej. al cambiar paleta activa).
  useEffect(() => { setText(value || '#000000'); }, [value]);
  const commit = (v) => { if (/^#[0-9a-fA-F]{6}$/.test(v)) onChange(v); };
  return (
    <div>
      <div style={{ fontSize:10.5, fontWeight:800, color:'var(--txt-2)', textTransform:'uppercase', letterSpacing:1, marginBottom:6 }}>{label}</div>
      <div style={{ display:'flex', alignItems:'center', gap:10 }}>
        <div style={{ position:'relative', flexShrink:0 }}>
          <div style={{ width:40, height:40, borderRadius:11, background:(/^#[0-9a-fA-F]{6}$/.test(text) ? text : value), border:'1px solid var(--line)', boxShadow:`0 2px 10px ${hex2rgba(/^#[0-9a-fA-F]{6}$/.test(text)?text:value,.5)}` }} />
          <input type="color" value={/^#[0-9a-fA-F]{6}$/.test(text)?text:value} onChange={e => { setText(e.target.value); onChange(e.target.value); }} style={{ position:'absolute', inset:0, opacity:0, cursor:'pointer', width:'100%', height:'100%' }} aria-label={label} />
        </div>
        <input type="text" value={text} maxLength={7}
          onChange={e => { const v = e.target.value; setText(v); commit(v); }}
          onBlur={e => { const v = e.target.value; if (!/^#[0-9a-fA-F]{6}$/.test(v)) setText(value||'#000000'); }}
          style={{ flex:1, background:'var(--surf-1)', border:'1px solid var(--line)', borderRadius:11, padding:'9px 12px', fontSize:13, color:'var(--txt-0)', fontFamily:'monospace', outline:'none', letterSpacing:1 }} />
      </div>
      {hint && <div style={{ fontSize:10, color:'var(--txt-2)', marginTop:6, lineHeight:1.5 }}>{hint}</div>}
    </div>
  );
}
