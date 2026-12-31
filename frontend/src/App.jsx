import {useConnect} from './connect/useConnect.js';
import {ConnectContext, DevicePanel} from './connect/ConnectPanel.jsx';
import {usePlayerView} from './connect/usePlayerView.js';
import {useEventHandlers} from './hooks/useEventHandlers.js';
import {screenFor, deviceDescriptorFor, useScreen, usePlayerRemote} from './display/screen.js';
import {ScreenShell} from './display/ScreenShell.jsx';
import {Display, ScreenLogin} from './display/Display.jsx';
import {TabHost} from './tabs/TabHost.jsx';
import {useTabPress} from './tabs/useTabPress.js';
import { useConnection } from './hooks/useConnection.js';
import { useArtworkTheme } from './hooks/useArtworkTheme.js';
import { OfflineBanner } from './components/Connection.jsx';
import { watchPlayer, flushPlayer } from './playerSnapshot.js';
import { saveLocal, capStats, stripLocalImageUrl } from './storage.js';
import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { api, isAuthed, setOnUnauthorized, getToken } from './api.js';
import {cacheIdentity} from './favoriteOutbox.js';
import {useSearchHistory} from './hooks/useSearchHistory.js';
import * as offline from './offline.js';

import { CSS, THEMES, BASE_VARS } from './constants.js';
import { hex2rgba, grad, tintedVars, accentInk } from './helpers.js';
import { mergeRadioTail, withinStation } from './radioNext.js';
import { isEffectivelyOffline } from './store/connectionStore.js';
import { cacheTrack, trackById, loadPlayerState, normalizeTrack, bestCoverFor } from './catalog.js';
import {
  shouldPreExtendQueue,
} from './audioContinuity.js';
import { canUseOfflineAudio, DEFAULT_PLAYBACK_QUALITY } from './audio/playbackFormat.js';
import { syncAudioElement } from './audio/syncAudioElement.js';
import { usePersisted, useViewport } from './hooks.js';
import { useLibrarySync } from './hooks/useLibrarySync.js';
import { useHomeFeed } from './hooks/useHomeFeed.js';
import { useOnboardPreferences } from './hooks/useOnboardPreferences.js';
import { useLibraryActions } from './hooks/useLibraryActions.js';
import { useDownloads } from './hooks/useDownloads.js';
import { usePlayerStoreBindings } from './hooks/usePlayerStoreBindings.js';
import { useLibraryStoreBindings } from './hooks/useLibraryStoreBindings.js';
import { usePlaybackController } from './hooks/usePlaybackController.js';
import { useAppUpdate } from './hooks/useAppUpdate.js';
import { useMediaSession } from './hooks/useMediaSession.js';
import { InstallOffer } from './components/InstallOffer.jsx';
import { AndroidUpdates } from './components/AndroidUpdates.jsx';
import { AudioEndpoint } from './audio/AudioEndpoint.jsx';
import { useAudioErrorRecovery } from './hooks/useAudioErrorRecovery.js';
import { useAudioElement } from './hooks/useAudioElement.js';
import { useAudioResumeGuard } from './hooks/useAudioResumeGuard.js';
import { useCatalogNavigation } from './hooks/useCatalogNavigation.js';
import { useSharedRoute } from './hooks/useSharedRoute.js';
import { usePlaylistImport } from './hooks/usePlaylistImport.js';
import { useAudioOutput } from './hooks/useAudioOutput.js';
import { useTrackPrebuffer } from './hooks/useTrackPrebuffer.js';
import { useLibraryStore } from './store/libraryStore.js';
import { usePlayerStore } from './store/playerStore.js';
import { Icon } from './Icons.jsx';
import { AuthScreen } from './screens/AuthScreen.jsx';
import { HomeTab } from './tabs/HomeTab.jsx';
import { SearchTab } from './tabs/SearchTab.jsx';
import { LibraryTab } from './tabs/LibraryTab.jsx';
import { ProfileTab } from './tabs/ProfileTab.jsx';
import { DetailView } from './tabs/DetailView.jsx';
import { WrappedView } from './tabs/WrappedView.jsx';
import { Sidebar } from './layout/Sidebar.jsx';
import { MiniPlayerBar } from './player/MiniPlayerBar.jsx';
import { ExpandedPlayer } from './player/ExpandedPlayer.jsx';
import { PlayerBar } from './player/PlayerBar.jsx';
import { QueuePanel } from './player/QueuePanel.jsx';
import { AddToPlaylistModal } from './modals/AddToPlaylistModal.jsx';
import { ImportPlaylistModal } from './modals/ImportPlaylistModal.jsx';
import { ImportBanner } from './modals/ImportBanner.jsx';
import { ImportResultModal } from './modals/ImportResultModal.jsx';
import { TrackMenu } from './modals/TrackMenu.jsx';
import { Toast } from './modals/Toast.jsx';


// ── Error Boundary global: evita que un crash de React quede en pantalla negra.
// Si el componente lanza un error no capturado, muestra un botón de recarga
// en lugar de un div vacío negro. Imprescindible para el login de Google y
// cambios de estado bruscos (logout, etc.).
class AppErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(e) { return { error: e }; }
  componentDidCatch(e, info) {
    console.error('[Velocity] Error capturado:', e);
    console.error('[Velocity] Stack:', e?.stack);
    console.error('[Velocity] Component stack:', info?.componentStack);
    try {
      saveLocal('velocity.lastError', {
        msg: e?.message || String(e),
        stack: e?.stack,
        componentStack: info?.componentStack,
        ts: Date.now(),
      });
    } catch {}
  }
  render() {
    if (!this.state.error) return this.props.children;
    const msg = this.state.error?.message || String(this.state.error);
    return (
      <div style={{ minHeight:'100dvh', background:'#04060a', display:'flex', alignItems:'center', justifyContent:'center', fontFamily:'Inter,sans-serif', padding:24 }}>
        <div style={{ maxWidth:360, textAlign:'center' }}>
          <div style={{ fontSize:16, fontWeight:800, color:'#e8eaed', marginBottom:8 }}>Algo salió mal</div>
          <div style={{ fontSize:12, color:'#9aa0a6', marginBottom:18, wordBreak:'break-word' }}>{msg}</div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ background:'#10d9a0', color:'#04060a', border:'none', borderRadius:12, padding:'12px 22px', fontWeight:800, fontSize:13, cursor:'pointer' }}
          >
            Reintentar
          </button>
        </div>
      </div>
    );
  }
}
export { AppErrorBoundary };

// Navegación: constante de módulo. Como array inline se recreaba en cada render
// de App e invalidaba el memo de Sidebar en cada cambio de estado.
const SCREEN_PREFS = [];
const NAV_ITEMS = [
  { id:'home', label:'Inicio', I: Icon.Home }, { id:'search', label:'Buscar', I: Icon.Search },
  { id:'library', label:'Biblioteca', I: Icon.Lib }, { id:'profile', label:'Perfil', I: Icon.User },
];

export default function App() {
  useEffect(() => {
    if (document.getElementById('ms-global')) return;
    const el = document.createElement('style'); el.id = 'ms-global'; el.textContent = CSS;
    document.head.appendChild(el);
  }, []);

  const [authed, setAuthed] = useState(isAuthed());
  const [email, setEmail] = useState(() => localStorage.getItem('velocity.email') || '');
  const [isGuest, setIsGuest] = useState(() => localStorage.getItem('velocity.guest') === 'true');
  const [displayName, setDisplayName] = useState(() => localStorage.getItem('velocity.name') || '');
  const [avatar, setAvatar] = useState(() => localStorage.getItem('velocity.avatar') || '');
  const backendDown = useConnection(authed);

  // Sincronizar el perfil (nombre + avatar) desde el backend al abrir sesión.
  useEffect(() => { if (!authed) return; api.me().then(p => { if (p) { const guest = p.guest === true; setIsGuest(guest); localStorage.setItem('velocity.guest', String(guest)); setDisplayName(p.displayName || ''); localStorage.setItem('velocity.name', p.displayName || ''); setAvatar(p.avatar || ''); localStorage.setItem('velocity.avatar', stripLocalImageUrl(p.avatar || '')); if (guest) { setEmail(''); localStorage.removeItem('velocity.email'); } else if (p.email) { setEmail(p.email); localStorage.setItem('velocity.email', p.email); } } }).catch(() => {}); }, [authed]);
  const saveProfileName = async (newName) => {
    const p = await api.updateProfile({ displayName: newName });
    setDisplayName(p.displayName || '');
    localStorage.setItem('velocity.name', p.displayName || '');
    return p;
  };
  const saveAvatar = async (id) => {
    setAvatar(id); localStorage.setItem('velocity.avatar', stripLocalImageUrl(id)); // optimista
    try { const p = await api.updateProfile({ avatar: id }); setAvatar(p.avatar || ''); localStorage.setItem('velocity.avatar', stripLocalImageUrl(p.avatar || '')); } catch {}
  };

  // reproducción — fuente de verdad: playerStore (sin useState mirror)
  const [tab, setTab] = useState('home');
  const screen = useScreen();
  const [parked,setParked] = useState(false);
  useEffect(()=>setParked(false),[screen]);
  const fullScreen = screen==='car' && parked;
  const tv = screen==='tv';
  const {
    track, setTrack,
    playing, setPlaying,
    setTime,
    dur, setDur,
    vol, setVol,
    expanded, setExpanded,
    shuffle, setShuffle,
    repeat, setRepeat,
    queue, setQueue,
    loadingAudio, setLoadingAudio,
    playSrc, setPlaySrc,
    mediaInterrupted, setMediaInterrupted,
    outputs, setOutputs,
    sinkId, setSinkId,
    downloaded, setDownloaded,
  } = usePlayerStoreBindings();
  const objUrlRef = useRef(null);
  // Espejo de session (A12); la fuente de verdad es audioMachine.
  const sessionResumeRef = useRef(null);
  const radioRef = useRef(false);        // ¿sesión de radio (autollenado de relacionadas)?
  const radioSeedRef = useRef(null);      // id de la pista semilla de la radio actual
  // Sesión de mezcla: al terminar una mezcla, saltar a otra mezcla relacionada.
  const mixSessionRef = useRef({ label: null, used: new Set() });
  const pendingRef = useRef(null);
  if (!pendingRef.current) { pendingRef.current = new Set(); try { JSON.parse(localStorage.getItem('velocity.pendingDl') || '[]').forEach(x => pendingRef.current.add(x)); } catch {} }
  // ¿Ya se leyó IndexedDB para saber qué está descargado? El auto-reanudado de
  // pendientes no debe correr antes: lo haría con `downloaded` vacío.
  const downloadsHydratedRef = useRef(false);
  const playStatsRef = useRef(null);
  if (!playStatsRef.current) { try { playStatsRef.current = JSON.parse(localStorage.getItem('velocity.playStats') || '{}') || {}; } catch { playStatsRef.current = {}; } }
  const recordPlayStat = (t) => { if (!t || !t.id) return; try { const s = playStatsRef.current; const e = s[t.id] || {}; s[t.id] = { count: (e.count || 0) + 1, last: Date.now(), title: t.title || e.title || '', artist: t.artist || e.artist || '', cover: stripLocalImageUrl(t.cover) || e.cover || '', durationSeconds: t.durationSeconds || t.duration || e.durationSeconds || 0 }; playStatsRef.current = capStats(s); saveLocal('velocity.playStats', playStatsRef.current); } catch {} };
  const savePending = useCallback(() => { try { saveLocal('velocity.pendingDl', [...pendingRef.current]); } catch {} }, []);

  // preferencias persistentes
  const [themeKey, setThemeKey] = usePersisted('velocity.theme', 'emerald');
  const [customPalettes, setCustomPalettes] = usePersisted('velocity.palettes', [
    { id:'p1', name:'Neón Vice', accent:'#ff10f0', accent2:'#00fff7' },
    { id:'p2', name:'Aurora',    accent:'#8b5cf6', accent2:'#ec4899' },
  ]);
  const [activeCustomId, setActiveCustomId] = usePersisted('velocity.paletteId', 'p1');
  const [quality, setQuality] = usePersisted('velocity.quality', DEFAULT_PLAYBACK_QUALITY);
  const [prebufferMode, setPrebufferMode] = usePersisted('velocity.prebufferMode', 'current');
  const [playbackMode, setPlaybackMode] = usePersisted('velocity.playbackMode', 'auto');
  const [glow, setGlow] = usePersisted('velocity.glow', 70);
  const [eq, setEq] = usePersisted('velocity.eq', 'waves');
  const [lyricOffset, setLyricOffset] = usePersisted('velocity.lyricOffset', 0);
  const {recentSearches, addSearch, removeSearch} = useSearchHistory(authed ? cacheIdentity(email || '', getToken()) : '');
  const [savedSettings, setSettings] = usePersisted('velocity.settings', { autoplay:true, normalize:false });
  const settings = useMemo(() => ({ autoplay:true, normalize:false, ...savedSettings }), [savedSettings]);
  // Preferencias de onboarding: artistas/géneros elegidos al inicio para
  // arrancar con un feed 100% personalizado desde el día 1.
  const [onboardPrefs, setOnboardPrefs] = useOnboardPreferences(email, authed);

  // Biblioteca — fuente de verdad: libraryStore (sin mirrors useState)
  const {
    favs,
    playlists, setPlaylists,
    recent, setRecent,
    savedAlbums,
    savedPlaylists,
    setCatVer,
  } = useLibraryStoreBindings();

  // Hook de sincronización con backend (reemplaza los 3 useEffect de biblio)
  useLibrarySync({ authed, email, offline: backendDown });

  // UI transitoria
  const [openPlaylist, setOpenPlaylist] = useState(null);
  useEffect(() => {
    const remap = ({detail}) => setOpenPlaylist(id => id === detail.localId ? detail.remoteId : id);
    const warn = () => showToast('Almacenamiento lleno. Algunos cambios siguen solo en memoria.');
    window.addEventListener('velocity:playlist-id', remap);
    window.addEventListener('velocity:storage-error', warn);
    return () => {
      window.removeEventListener('velocity:playlist-id', remap);
      window.removeEventListener('velocity:storage-error', warn);
    };
  }, []);
  // Origen de la pista que se está reproduciendo, para el botón "Ir a la playlist"
  // del menú de 3 puntitos. Formatos:
  //   { kind:'liked' }                                    → Me gusta
  //   { kind:'user-playlist', id: <uuid> }                → playlist del usuario
  //   { kind:'saved-playlist', id: <pid> }                → playlist guardada
  //   { kind:'mix', label, tracks }                       → mix del feed
  //   { kind:'album', albumId, name, artist, cover }      → álbum
  //   { kind:'artist', artistId, name }                   → artista (top songs)
  //   null                                                 → reproducido desde search/radio
  const [playingFrom, setPlayingFrom] = useState(null);
  const [addTarget, setAddTarget] = useState(null);
  const [menuTarget, setMenuTarget] = useState(null);
  const [view, setView] = useState(null);
  const [detailData, setDetailData] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [toast, setToast] = useState('');
  const [showQueue, setShowQueue] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [selection, setSelection] = useState(() => new Set());
  const toastTimer = useRef(null);
  const showToast = useCallback((m) => { setToast(m); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(''), 2400); }, []);

  // ── Importación de playlists (URL de YouTube / lista en texto) ──
  const {
    showImport, setShowImport,
    importJob, setImportJob,
    startImport, startImportText, openImportedPlaylist,
  } = usePlaylistImport({ showToast, setPlaylists, setOpenPlaylist, setTab });



  // ── Actualización de versión (SW + sondeo de bundle) e instalación PWA ──
  const {
    updateReady, setUpdateReady, applyUpdate,
    installEvt, installApp, isIOS, isStandalone,
  } = useAppUpdate({ beforeUpdate: () => flushPlayer(usePlayerStore, audioRef.current) });

  const audioRef = useRef(null);
  useEffect(() => watchPlayer(usePlayerStore, audioRef), []);
  // Slots de audio ocultos que usa el modo de precarga elegido por el usuario.
  // Reintento por pista ante error de reproducción (URL de audio expirada, etc.).
  const playErrorRef = useRef({ id: null, n: 0 });
  const audioRecoveryRef = useRef(null);
  const consecutiveFailsRef = useRef(0);
  const sustainedPlayRef = useRef(false);
  const playingRef = useRef(false);
  // Debe existir antes del effectCtx de la machine (pause self).
  const selfPauseRef = useRef(false);
  const fadeRafRef = useRef(null);
  const fadeSafetyRef = useRef(null);
  const pendingFadeRef = useRef(false);
  // Refs de cola/pista al día (next/prev/onEnded/Media Session sin closures stale).
  const queueRef = useRef(queue);
  const trackRef = useRef(track);
  const settingsRef = useRef(settings);
  useEffect(() => { queueRef.current = queue; }, [queue]);
  useEffect(() => { trackRef.current = track; }, [track]);
  useEffect(() => { settingsRef.current = settings; }, [settings]);
  // Espejos de machine (focus/yield) — leen la machine unificada del playerStore.
  const systemPausedRef = useRef(false);
  const interruptPositionRef = useRef(null);
  const interruptTrackIdRef = useRef(null);
  const reacquireInFlight = useRef(false);
  const lastTimeRef = useRef(0);
  const stuckCheckRef = useRef(null);
  // Detección de pipeline muerto en background (A14): último currentTime visto
  // y cuándo avanzó por última vez. Nunca dispara play() — solo diagnostica.
  const bgLastCtRef = useRef(0);
  const bgLastProgressRef = useRef(Date.now());

  const nextTrackActionRef = useRef(() => {});
  const prevTrackActionRef = useRef(() => {});
  const audioHydratedRef = useRef(false);

  // ── Media Session (metadatos, controles del OS, posición) ──
  // Se declara antes del controlador para poder entregarle setMediaSessionState;
  // las acciones del OS leen el controlador desde mediaCtlRef al ejecutarse.
  const mediaCtlRef = useRef({});
  const { setMediaSessionState } = useMediaSession({
    track, playing, dur, vol,
    mediaInterrupted, interruptPositionRef,
    audioRef, ctlRef: mediaCtlRef,
    nextTrackActionRef, prevTrackActionRef,
  });

  // ── Playback controller: play/toggle/next/seek + dispatch unificado al store ──
  const {
    play, togglePlay, next, prev, seek, retrySource, advanceUnavailable,
    dispatchAudio, getMachine,
    restoreInterruptPosition, applySessionResume,
    fadeInAudio, effectCtxRef, nextCover, prevCover,
    addToQueue, reorderQueue, removeFromQueue, removeFromQueueToast, prefetchNext, temporaryDownloadRef,
    reconcileNative,
  } = usePlaybackController({
    account: authed ? cacheIdentity(email || '', getToken()) : '',
    audioRef, selfPauseRef, playingRef, fadeRafRef, fadeSafetyRef, pendingFadeRef,
    objUrlRef, queueRef, trackRef, radioRef, radioSeedRef, mixSessionRef,
    nextTrackActionRef, prevTrackActionRef, sessionResumeRef,
    systemPausedRef, interruptPositionRef, interruptTrackIdRef,
    quality, playbackMode, prebufferMode, backendDown, downloaded, track, playing, vol, queue, shuffle,
    autoplay: settings.autoplay, repeat,
    setTrack, setPlaying, setTime, setPlaySrc, setLoadingAudio, setMediaInterrupted,
    setQueue, setRecent, setPlayingFrom, showToast, recordPlayStat, setMediaSessionState,
    playErrorRef, consecutiveFailsRef, audioRecoveryRef,
  });
  // Publicar el controlador para las acciones de Media Session (ver arriba).
  mediaCtlRef.current = { getMachine, dispatchAudio, seek };
  const detectedScreen = screen || screenFor(navigator.userAgent, 'auto');
  const localDevice = useMemo(() => deviceDescriptorFor(navigator.userAgent, detectedScreen), [detectedScreen]);
  const remote = useConnect({screen: detectedScreen, device: localDevice, guest: isGuest, authed, backendDown, audioRef, quality, play, togglePlay, next, prev, seek, setVol, setShuffle, setRepeat, showQueue, removeFromQueue, removeFromQueueToast, reorderQueue, addToQueue, showToast});
  const visiblePlayer = usePlayerView(remote,{track,playing,loadingAudio,vol,dur,shuffle,repeat,setShuffle,setRepeat,togglePlay,next,prev,seek,setVol,nextCover,prevCover});
  const shownTrack = visiblePlayer.track;
  // Web Audio para normalizar volumen (compresor de rango dinámico). Opt-in.
  // ── AudioContext eliminado: era incompatible con background playback en móvil ──
  // createMediaElementSource secuestra el <audio> permanentemente y el AudioContext
  // se suspende en background, deteniendo la música. Ver comentario en normalize.
  // `T` se pasa como prop a casi todos los componentes. Si se reconstruye en
  // cada render de App, ningún hijo puede memoizarse (la prop siempre cambia de
  // identidad). Memoizado, `React.memo` en los hijos sí surte efecto.
  const activePalette = useMemo(
    () => customPalettes.find(p => p.id === activeCustomId) || customPalettes[0] || { name:'Personalizado', accent:'#8b5cf6', accent2:'#ec4899' },
    [customPalettes, activeCustomId],
  );
  const baseTheme = useMemo(() => (themeKey === 'custom'
    ? { name: activePalette.name || 'Personalizado', accent: activePalette.accent, accent2: activePalette.accent2, vars: activePalette.bg ? tintedVars(activePalette.bg) : undefined }
    : (THEMES[themeKey] || THEMES.emerald)), [themeKey, activePalette]);
  const { T, playerTheme, onArtworkReady, mode } = useArtworkTheme(shownTrack, baseTheme, settings.artworkMode);
  const addPalette = () => { const id = 'p' + Date.now(); setCustomPalettes(ps => [...ps, { id, name:'Nueva paleta', accent:'#39ff14', accent2:'#00ffa3' }]); setActiveCustomId(id); setThemeKey('custom'); };
  const updatePalette = (patch) => setCustomPalettes(ps => ps.map(p => p.id === activeCustomId ? { ...p, ...patch } : p));
  const deletePalette = () => { const next = customPalettes.filter(p => p.id !== activeCustomId); const arr = next.length ? next : [{ id:'p' + Date.now(), name:'Mi paleta', accent:'#8b5cf6', accent2:'#ec4899' }]; setCustomPalettes(arr); setActiveCustomId(arr[0].id); };

  // Aplica la paleta del skin (o la base) a las variables CSS del :root.
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    const vars = { ...BASE_VARS, ...(T.vars || {}) };
    for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
    // Color de la barra de estado del navegador/PWA acorde al fondo del tema.
    const tc = document.querySelector('meta[name="theme-color"]');
    if (tc) tc.setAttribute('content', vars['--bg-0']);
  }, [T]);
  const { w: vw } = useViewport();
  const wide = vw >= 900;

  // Cargar descargas offline + manejar expiración de sesión (401 → re-login)
  useEffect(() => {
    setOnUnauthorized(() => {
      // Un 401 invalida la SESIÓN, nunca los datos locales. Resetear aquí la
      // biblioteca grababa en piedra un vaciado transitorio: bastaba un 401
      // espurio (túnel caído, CDN devolviendo 401) para que el efecto de
      // persistencia de useLibrarySync escribiera el store vacío sobre una
      // caché buena. El aislamiento de cuenta sigue garantizado: al pasar
      // authed=false, useLibrarySync hace reset del store EN MEMORIA y la
      // caché por cuenta queda intacta para el siguiente login.
      setAuthed(false);
      showToast('Tu sesión expiró. Inicia sesión de nuevo.');
    });
    useLibraryStore.getState().homeRows.forEach(sec => (sec.mixes || []).forEach(m => (m.tracks || []).forEach(cacheTrack))); // hidratar caché del feed guardado
    (async () => {
      try {
        // Almacenamiento persistente ANTES de cualquier lectura: evita que el
        // navegador desaloje las descargas por presión de disco.
        offline.ensurePersistentStorage();
        // ORDEN CRÍTICO: `downloaded` se hidrata PRIMERO con listIds(), que solo
        // lee claves (getAllKeys) y es instantáneo. Antes se hacía al final,
        // después de pruneInvalid() + listMetas() — dos lecturas que
        // deserializan TODOS los blobs (cientos de MB con una biblioteca
        // grande). Durante esos segundos `downloaded` estaba vacío, así que las
        // pistas ya descargadas se pintaban como no descargadas y el
        // auto-reanudado de pendientes las volvía a descargar.
        const ids = await offline.listIds();
        setDownloaded(new Set(ids));
        downloadsHydratedRef.current = true;
        const metas = await offline.listMetas();
        metas.forEach(cacheTrack);
        setTrack(prev => {
          if (!prev || !prev.id) return prev;
          const c = trackById(prev.id);
          if (!c || !c.cover) return prev;
          const prevData = /^(data:|\/offline-artwork\/)/.test(prev.cover);
          const catData = /^(data:|\/offline-artwork\/)/.test(c.cover);
          if (catData && !prevData) return { ...prev, cover: c.cover };
          if (!prev.cover && c.cover) return { ...prev, cover: c.cover };
          return prev;
        });
        // Si la última pista restaurada está descargada, reproducir desde el blob offline.
        try {
          const s = loadPlayerState();
          if (s && s.track && s.track.id && ids.includes(s.track.id)) {
            const epoch = effectCtxRef.current._audioEpoch;
            const b = await offline.getBlob(s.track.id);
            if (b && canUseOfflineAudio(b) && getMachine().trackId === s.track.id
              && getMachine().intent === 'pause' && effectCtxRef.current._audioEpoch === epoch
              && !audioRef.current?.getAttribute('src')) {
              const u = URL.createObjectURL(b); objUrlRef.current = u;
              dispatchAudio({ type: 'STREAM_READY', trackId: s.track.id, url: u });
            }
          }
        } catch {}
        // Limpieza de registros corruptos (sin blob o de tamaño 0). Va al FINAL
        // y no bloquea nada: es mantenimiento, no un requisito para pintar la
        // biblioteca. Si borra algo, se refleja en `downloaded`.
        offline.schedulePrune?.(bad => {
          if (bad.length) setDownloaded(prev => {
            const next = new Set(prev);
            bad.forEach(id => next.delete(id));
            return next;
          });
        });
        // Recover from local image variants even without a network connection.
        try {
          const filled = await offline.scheduleCoverBackfill({ coverFor: bestCoverFor });
          if (filled && filled.length) {
            filled.forEach(m => cacheTrack({ ...(trackById(m.id) || m), cover: m.cover }));
            setTrack(prev => {
              if (!prev || !prev.id) return prev;
              const m = filled.find(x => x && x.id === prev.id);
              if (m && m.cover) return { ...prev, cover: m.cover };
              return prev;
            });
          }
        } catch {}
      } catch {}
      finally { downloadsHydratedRef.current = true; }
    })();
  }, []);

  // ── Carga inicial tras autenticación ──
  // NOTA: La hidratación y fetch de biblioteca los maneja useLibrarySync (hook).
  // Antes había un useEffect duplicado acá que competía con el hook, generando
  // race conditions. Se eliminó en el refactor de libraryStore.
  // Feed starts from explicit preferences while the library hydrates separately.

  // La reproducción entre dispositivos no interviene en el reproductor local.
  // El backend conserva now-playing para compatibilidad con otros clientes.

  // ── Re-persistir la caché al modificar biblioteca: lo maneja useLibrarySync ──
  // (antes había un useEffect acá que llamaba persistLibCache — eliminado por duplicación)

  // ── Feed personalizado: extraído a useHomeFeed (reduce ~190 líneas) ──
  useHomeFeed({ authed, downloaded, recentSearches, onboardPrefs: screen && onboardPrefs == null ? SCREEN_PREFS : onboardPrefs, offline: backendDown });

  // Hydrate machine una vez (A12/A13) — App reabre en pause sin auto-play.
  useEffect(() => {
    if (audioHydratedRef.current) return;
    audioHydratedRef.current = true;
    const s = loadPlayerState();
    if (!s?.track?.id) return;
    dispatchAudio({
      type: 'HYDRATE',
      trackId: s.track.id,
      position: s.t || 0,
      // Source availability must be resolved local-first, even if the saved
      // remote signature has not expired. The chosen source is mounted later.
      urlFresh: false,
    });
  }, []);

  // ── Sincronizar elemento audio vía selectPlaySync(machine) ──
  useEffect(() => {
    syncAudioElement({ audioRef, effectCtxRef, getMachine,
      getPlayerState: usePlayerStore.getState, selfPauseRef, setLoadingAudio,
      vol, fadeRafRef, fadeSafetyRef, applySessionResume, restoreInterruptPosition });
  }, [playing, track, playSrc, vol, mediaInterrupted]);

  // ── Estrategia de continuidad en background (A14, anti-zombie) ──
  // Lo que SÍ funciona en Chrome 125+ sin mentir al usuario:
  //  1. Media Session activa y HONESTA: 'playing' solo mientras el elemento
  //     realmente suena; handlers play/pause/next/prev siempre vivos. Es lo
  //     que mantiene la pestaña exenta de throttling agresivo.
  //  2. NO pausar el elemento al ocultarse (DOC_HIDDEN no toca el <audio>).
  //  3. Permitir reposo de pantalla; Screen Wake Lock no mantiene audio oculto.
  //  4. Si Chrome corta el pipeline igualmente: DETECTAR (isAudioPipelineDead
  //     en el stuckCheck de abajo) → PIPELINE_DEAD → yield honesto con ancla,
  //     y reanudar en DOC_VISIBLE. Jamás play() oculto tras yield (A7) ni
  //     reportar 'playing' cuando no hay salida (zombie A14).
  //  NO usar: AudioContext/MediaElementSource (secuestra el <audio> y mata
  //  background en móvil), bucles de play() ocultos, ni keepalives sintéticos.

  // ── Volumen y dispositivos de salida: useAudioOutput ──
  useAudioOutput({ audioRef, playing, vol, settings, sinkId, setOutputs, trackId: track?.id });

  // Sincronizar playingRef con la intención.
  useEffect(() => { playingRef.current = getMachine().intent === 'play'; }, [playing]);

  // ── Reanudación tras interrupción / zombie silencioso: useAudioResumeGuard ──
  useAudioResumeGuard({
    audioRef, authed,
    playingRef, selfPauseRef, systemPausedRef,
    reacquireInFlight, lastTimeRef, stuckCheckRef,
    bgLastCtRef, bgLastProgressRef,
    vol, getMachine, dispatchAudio,
    playErrorRef, onStallTimeout: (failure) => audioRecoveryRef.current?.(failure),
  });

  useTrackPrebuffer({
    track, queue, quality, downloaded, mode: prebufferMode, playbackMode, prefetchNext,
  });

  // ── Continuidad en segundo plano: extender la cola ANTES de que acabe ──
  // Última O penúltima pista → anexar relacionadas YA (en primer plano),
  // para que onEnded/next() sea síncrono con pantalla bloqueada.
  const autoExtendRef = useRef(null);
  const continuationRef = useRef({ key: null, ids: [] });
  useEffect(() => {
    // The radio controller owns its queue. A second continuation here raced
    // the original seed and could append a different station after one track.
    if (!track || !settings.autoplay || backendDown || isEffectivelyOffline() || repeat ||
        radioRef.current || audioRef.current?.stationActive || temporaryDownloadRef.current?.queue === queue) {
      autoExtendRef.current = null;
      continuationRef.current = {key:null,ids:[]};
      return;
    }
    const ids = queue.length ? queue : [track.id];
    const i = ids.indexOf(track.id);
    if (!shouldPreExtendQueue(i, ids.length)) return;
    // Clave por pista+longitud para re-extender si la cola creció y volvemos al final.
    const key = `${track.id}:${ids.length}`;
    if (autoExtendRef.current === key) return;
    autoExtendRef.current = key;
    continuationRef.current = { key, ids: [] };
    (async () => {
      try {
        const addIds = await buildContinuation(track, ids);
        if (!addIds.length || isEffectivelyOffline() || radioRef.current || audioRef.current?.stationActive || autoExtendRef.current !== key ||
            usePlayerStore.getState().track?.id !== track.id || usePlayerStore.getState().queue !== queue) return;
        continuationRef.current = { key, ids: addIds };
        setQueue(q => {
          const base = q && q.length ? q : [track.id];
          const merged = [...base];
          addIds.forEach(id => { if (!merged.includes(id)) merged.push(id); });
          return merged;
        });
      } catch {}
    })();
  }, [track?.id, queue, settings.autoplay, backendDown, repeat]);

  // Salir del modo selección al navegar.
  useEffect(() => { if (selecting) { setSelecting(false); setSelection(new Set()); } /* eslint-disable-next-line */ }, [tab, view]);

  // play/toggle/next/seek/queue viven en usePlaybackController (playerStore.dispatchPolicy).

  // ── Descargas offline: extraídas a useDownloads ──
  const { download, downloadMany, removeDownload, clearDownloads, getDownloads, dismissDownload } = useDownloads({ quality, showToast, pendingRef, savePending, authed, downloadsHydratedRef, audioRef });


  // Los mixes conservan su primera pista como referencia al terminar.
  const buildContinuation = async (currentTrack, ids) => {
    const seed = trackById(mixSessionRef.current?.seedId) || currentTrack;
    const existing = ids.map(trackById).filter(Boolean);
    const additions = rows => mergeRadioTail(existing, rows.filter(t => t?.id && !ids.includes(t.id)))
      .slice(0, 40).map(t => normalizeTrack(t).id);
    try {
      const direct = await api.radio(seed.id, 100);
      const more = additions(direct);
      if (more.length) return more;
      if (seed.id !== currentTrack.id && !isEffectivelyOffline()) {
        const related = await api.upNext(currentTrack.id);
        const tail = additions(withinStation(related, [seed,...direct.slice(0,40)]));
        if (tail.length) return tail;
      }
    } catch {}
    if (isEffectivelyOffline() || !seed.artist) return [];
    try {
      return additions(withinStation(await api.search(seed.artist), [seed]));
    } catch { return []; }
  };
  // ── Fin de pista: repeat / autoplay / continuación ya precargada ──
  // Este handler debe ser síncrono: con la pantalla bloqueada no puede esperar
  // radio/búsqueda de red. La continuación se prepara por autoExtend mientras
  // la app está activa. Si no llega a tiempo se recorre la cola disponible.
  const onEnded = () => {
    const current = usePlayerStore.getState();
    const currentTrack = current.track || trackRef.current;
    const currentQueue = current.queue;
    const currentSettings = settingsRef.current;
    if (audioRef.current?.stationActive && audioRef.current?.native && !repeat && currentSettings.autoplay) return;

    if (repeat && audioRef.current) {
      audioRef.current.volume = vol;
      dispatchAudio({ type: 'USER_SEEK', position: 0 });
      dispatchAudio({ type: 'USER_PLAY' });
      return;
    }
    if (!currentSettings.autoplay) {
      api.updateNowPlaying({ trackId: '', title: '', artist: '', cover: '', position: 0, duration: 0, playing: false, deviceName: '', quality: '' });
      setPlaying(false); return;
    }

    const ids = currentQueue.length ? currentQueue : (currentTrack ? [currentTrack.id] : []);
    const i = ids.indexOf(currentTrack?.id);
    const audio = audioRef.current;
    if (audio?.waitForStation && (audio.stationActive || isEffectivelyOffline())) {
      if (isEffectivelyOffline() || backendDown || navigator.onLine === false) {
        if (!next({automatic:true})) audio.waitForStation(()=>next({automatic:true}));
        return;
      }
      if (i===ids.length-1) {
        audio.waitForStation(()=>next({automatic:true}));
        return;
      }
    }

    // Hay siguiente en la cola → reproducir.
    if (i !== -1 && (i < ids.length - 1 || backendDown || navigator.onLine === false)) {
      next({ automatic: true });
      return;
    }

    // Solo usar una continuación que ya terminó de resolverse mientras estaba
    // en foreground. Nunca bloquear onEnded con llamadas de red.
    const prepared = continuationRef.current;
    const continuationKey = `${currentTrack?.id || ''}:${ids.length}`;
    const addIds = prepared.key === continuationKey ? prepared.ids : [];
    const nxt = trackById(addIds[0]);
    if (nxt) { play(nxt, [...ids, ...addIds], { keepMix:true, automatic:true, trail:[currentTrack.id] }); return; }

    // Sin radio (o sin red), volver al principio sin perder la cola.
    if (i >= 0) { next({ automatic: true }); return; }
    api.updateNowPlaying({ trackId: '', title: '', artist: '', cover: '', position: 0, duration: 0, playing: false, deviceName: '', quality: '' });
    setPlaying(false);
  };
  // ── Handlers del <audio> físico: extraídos a useAudioElement ──
  // El adapter al DOM sigue siendo runAudioEffects (setPolicyEffectCtx); este
  // hook sólo agrupa los callbacks que estaban inline en el JSX. Debe invocarse
  // ANTES del return condicional de AuthScreen (Rules of Hooks).
  const audioHandlers = useAudioElement({
    audioRef, effectCtxRef,
    systemPausedRef, selfPauseRef, playingRef, pendingFadeRef, trackRef,
    playErrorRef, consecutiveFailsRef, sustainedPlayRef, bgLastProgressRef,
    mediaInterrupted, loadingAudio, playing, vol, quality,
    setTime, setDur, setTrack, setLoadingAudio, setPlaying,
    getMachine, dispatchAudio, applySessionResume, restoreInterruptPosition,
    fadeInAudio, setMediaSessionState,
    onTrackEnded: onEnded,
  });

  // Un reintento con fuente fresca para errores y congelaciones; si persiste,
  // detener la carga y mostrar la causa observable.
  const { handleAudioError } = useAudioErrorRecovery({
    audioRef, effectCtxRef, selfPauseRef, playingRef, trackRef,
    playErrorRef, consecutiveFailsRef,
    track, queue, quality, getPlayerState: usePlayerStore.getState,
    getMachine, dispatchAudio, setTrack, setLoadingAudio, setPlaying,
    showToast, next, retrySource, advanceUnavailable, allowOfflineAdvance: settings.autoplay && !repeat,
    onTrackEnded: onEnded,
  });
  audioRecoveryRef.current = handleAudioError;

  // ── Acciones de biblioteca (fav, playlist, albums, mixes): extraídas a useLibraryActions ──
  const {
    toggleFav, createPlaylist, addToPlaylist, removeFromPlaylist, deletePlaylist,
    saveAlbum, unsaveAlbum,
    savePlaylist, unsavePlaylist,
  } = useLibraryActions({ authed, email, showToast });

  // ── Navegación del catálogo (artista/álbum/mezcla), AI DJ, compartir ──
  // Extraído a useCatalogNavigation (mismas firmas y cadenas de fallback).
  const {
    goMix, goWrapped, startAiDj, hydrateTracks,
    goArtist, goToPlayingPlaylist, goAlbum, goPlaylist, shareTrack,
  } = useCatalogNavigation({
    setExpanded, setView, setOpenPlaylist, setTab,
    setDetailData, setDetailLoading, setCatVer,
    showToast, play:remote.play,
    recent, favs, onboardPrefs, recentSearches, account:authed?cacheIdentity(email || '',getToken()):'',
    currentId:shownTrack?.id, targetId:remote.selected?.id, backendDown,
    playingFrom, playlists, savedPlaylists,
  });

  // Resolver enlaces compartidos después de autenticar. Esto conserva el
  // home como entrada normal y solo intercepta /track/:id y /album/:id.
  useSharedRoute({ authed, goAlbum, setExpanded, setView, setDetailData, setDetailLoading });

  const onLogout = () => {
    audioRef.current?.command?.('connect-stop');
    audioRef.current?.command?.('station-signout');
    api.sessionEnd(); // fire-and-forget: cerrar sesión en PG antes de limpiar token
    api.logout();
    useLibraryStore.getState().reset();
    localStorage.removeItem('velocity.email');
    localStorage.removeItem('velocity.guest');
    localStorage.removeItem('velocity.name');
    localStorage.removeItem('velocity.avatar');
    localStorage.removeItem('velocity.home');
    // Recargar la página evita renders intermedios con estado inconsistente.
    window.location.reload();
  };
  const handleAuthed = (em, name, guest = false) => {
    setIsGuest(guest); localStorage.setItem('velocity.guest', String(guest));
    if (guest) { setEmail(''); localStorage.removeItem('velocity.email'); }
    else if (em) { setEmail(em); localStorage.setItem('velocity.email', em); }
    if (name != null) { setDisplayName(name); localStorage.setItem('velocity.name', name); }
    // Registrar inicio de sesión en PG para trazabilidad de tiempo de sesión activa.
    api.sessionStart();
    // Limpiar cualquier estado de la sesión anterior antes de hidratar la nueva.
    useLibraryStore.getState().reset();
    // Forzar regeneración del feed al hacer login (borra el feed del usuario anterior).
    useLibraryStore.getState().setHomeRows([]);
    useLibraryStore.getState().bumpFeedNonce();
    setAuthed(true);
  };
  const deleteAccount = async () => { try { await api.deleteAccount(); } catch {} onLogout(); };

  // ── Selección múltiple ──
  const toggleSelect = useCallback((id) => setSelection(s => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; }), []);
  const startSelection = useCallback((id) => { setSelecting(true); setSelection(new Set(id ? [id] : [])); }, []);
  const clearSelection = useCallback(() => { setSelecting(false); setSelection(new Set()); }, []);

  // El % de progreso lo calculan los componentes que lo pintan (PlayerBar,
  // MiniPlayerBar, ExpandedPlayer) suscritos al store por selector; App no.


  // Estado de UI actual para el manejador global del botón "retroceder".
  const uiStateRef = useRef({});
  uiStateRef.current = { expanded, showQueue, view, openPlaylist, menuTarget, addTarget, hasTrack: !!shownTrack };

  // ── Interceptar el botón/gesto "retroceder" del sistema (Android/iOS) ──
  // Sin esto, retroceder descarga la app (PWA) y DETIENE la música. Con esto,
  // retroceder cierra el overlay abierto (menú, cola, reproductor, vista) y, si
  // no hay nada que cerrar pero hay música, mantiene la app viva (no sale).
  useEffect(() => {
    window.history.pushState({ vg: 1 }, '');
    const onPop = () => {
      if (window.velocityDisplayBack) {
        if (window.velocityDisplayBack()) window.history.pushState({ vg: 1 }, '');
        return;
      }
      const s = uiStateRef.current;
      let handled = true;
      if (s.menuTarget != null) setMenuTarget(null);
      else if (s.addTarget != null) setAddTarget(null);
      else if (s.showQueue) setShowQueue(false);
      else if (s.expanded) setExpanded(false);
      else if (s.view) setView(null);
      else if (s.openPlaylist) setOpenPlaylist(null);
      else handled = false;
      // Reponer el "guardia" si cerramos algo o si hay música sonando (no salir).
      if (handled || s.hasTrack) window.history.pushState({ vg: 1 }, '');
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  // Letra: se MUESTRA en cualquier pista (ExpandedPlayer online).
  // Offline (IDB) solo biblioteca — backfill al reproducir si ya está en Me gusta /
  // playlist / mezcla. El pack principal se dispara al AÑADIR (useLibraryActions).
  const trackInLibrary = useMemo(()=>Boolean(shownTrack && (
    favs.includes(shownTrack.id)
    || playlists.some((p) => (p.trackIds || []).includes(shownTrack.id))
    || (savedPlaylists || []).some((p) => (p.trackIds || []).includes(shownTrack.id))
    || (savedAlbums || []).some((a) => (a.trackIds || []).includes(shownTrack.id))
  )), [shownTrack?.id,favs,playlists,savedPlaylists,savedAlbums]);
  useEffect(() => {
    if (!authed || !shownTrack?.id || !trackInLibrary) return;
    let cancel = false;
    import('./offlineLibrary.js').then(({ ensureLyricsOffline }) => {
      if (!cancel) ensureLyricsOffline(shownTrack);
    }).catch(() => {});
    return () => { cancel = true; };
  }, [authed, shownTrack?.id, trackInLibrary, shownTrack]);

  const events = useEventHandlers({
    play:remote.play, goMix, startAiDj, setOnboardPrefs, addSearch, removeSearch, goArtist, goAlbum,
    goPlaylist, addToQueue:remote.add, removeFromQueueToast:remote.remove, downloadMany, hydrateTracks, createPlaylist,
    removeFromPlaylist, deletePlaylist, savePlaylist, unsavePlaylist, onLogout, installApp, goWrapped,
    addPalette, updatePalette, deletePalette, saveProfileName, deleteAccount, saveAvatar,
    removeDownload, clearDownloads, getDownloads, download, dismissDownload,
    togglePlay:visiblePlayer.togglePlay, next:visiblePlayer.next, prev:visiblePlayer.prev,
    seek:visiblePlayer.seek,
    expand:()=>setExpanded(true), close:()=>setExpanded(false), queue:()=>setShowQueue(true),
  });

  const navigation = useTabPress(tab, authed && screen!=='car' && !wide && !view && !expanded && !selecting, id => {
    setTab(id);
    setExpanded(false);
    setView(null);
    if (id==='library' && tab==='library') setOpenPlaylist(null);
  });

  const layer=showQueue?'queue':menuTarget?'menu':addTarget?'add':expanded?'player':view?'detail':openPlaylist?'playlist':'';
  const back=()=>{
    if(menuTarget)setMenuTarget(null);
    else if(addTarget)setAddTarget(null);
    else if(showQueue)setShowQueue(false);
    else if(showImport)setShowImport(false);
    else if(selecting)clearSelection();
    else if(expanded)setExpanded(false);
    else if(view)setView(null);
    else if(openPlaylist)setOpenPlaylist(null);
    else if(tab!=='home')setTab('home');
    else if(parked)setParked(false);
    else return false;
    return true;
  };
  usePlayerRemote(authed && tv,back,visiblePlayer,layer||tab);

  if (!authed) {
    const loginMode = screen || screenFor(navigator.userAgent,'auto');
    const login = <AuthScreen onAuthed={handleAuthed} T={T} tv={loginMode==='tv'} car={loginMode==='car'} />;
    return loginMode ? <ScreenLogin mode={loginMode} install={installEvt && events.installApp}>{login}</ScreenLogin> : login;
  }

  // NAV es constante: vive en el módulo (ver NAV_ITEMS) para no crear un array
  // nuevo en cada render, que rompería el memo de Sidebar.
  const NAV = NAV_ITEMS;

  const playerProps = { ...visiblePlayer, togglePlay:events.togglePlay, next:events.next, prev:events.prev, seek:events.seek,
    faved:shownTrack ? favs.includes(shownTrack.id) : false, toggleFav, T, onArtworkReady };

  const Content = <ConnectContext.Provider value={remote}>
    <TabHost tab={navigation.shown} hidden={!!view} libraryView={openPlaylist}>{{
      home: <HomeTab preserveVisit={tv || fullScreen} T={T} play={events.play} track={shownTrack} playing={visiblePlayer.playing} onMenu={setMenuTarget} onToggleFav={toggleFav} goMix={events.goMix} displayName={displayName} avatar={avatar} email={email} setTab={setTab} startAiDj={events.startAiDj} onboardPrefs={screen && onboardPrefs == null ? SCREEN_PREFS : onboardPrefs} setOnboardPrefs={events.setOnboardPrefs} recentSearches={recentSearches} backendDown={backendDown} />,
      search: <SearchTab T={T} play={events.play} addToTarget={setAddTarget} onMenu={setMenuTarget} onToggleFav={toggleFav} recentSearches={recentSearches} addSearch={events.addSearch} removeSearch={events.removeSearch} goArtist={events.goArtist} goAlbum={events.goAlbum} goPlaylist={events.goPlaylist} goMix={events.goMix} selecting={selecting} selection={selection} toggleSelect={toggleSelect} startSelection={startSelection} addToQueue={events.addToQueue} removeFromQueue={events.removeFromQueueToast} backendDown={backendDown} setTab={setTab} />,
      library: <LibraryTab T={T} play={events.play} openPlaylist={openPlaylist} setOpenPlaylist={setOpenPlaylist} addToTarget={setAddTarget} onMenu={setMenuTarget} onToggleFav={toggleFav} downloadMany={events.downloadMany} goAlbum={events.goAlbum} goMix={events.goMix} selecting={selecting} selection={selection} toggleSelect={toggleSelect} startSelection={startSelection} addToQueue={events.addToQueue} removeFromQueue={events.removeFromQueueToast} setShowImport={setShowImport} hydrateTracks={events.hydrateTracks} createPlaylist={events.createPlaylist} removeFromPlaylist={events.removeFromPlaylist} deletePlaylist={events.deletePlaylist} savePlaylist={events.savePlaylist} unsavePlaylist={events.unsavePlaylist} />,
      profile: <ProfileTab T={T} themeKey={themeKey} setThemeKey={setThemeKey} quality={quality} setQuality={setQuality} prebufferMode={prebufferMode} setPrebufferMode={setPrebufferMode} playbackMode={playbackMode} setPlaybackMode={setPlaybackMode} glow={glow} setGlow={setGlow} eq={eq} setEq={setEq} settings={settings} setSettings={setSettings} setOpenPlaylist={setOpenPlaylist} setTab={setTab} email={email} isGuest={isGuest} onLogout={events.onLogout} installApp={events.installApp} canInstall={!!installEvt} isIOS={isIOS} isStandalone={isStandalone} goWrapped={events.goWrapped} customPalettes={customPalettes} activeCustomId={activeCustomId} setActiveCustomId={setActiveCustomId} activePalette={activePalette} addPalette={events.addPalette} updatePalette={events.updatePalette} deletePalette={events.deletePalette} displayName={displayName} saveProfileName={events.saveProfileName} deleteAccount={events.deleteAccount} avatar={avatar} saveAvatar={events.saveAvatar} removeDownload={events.removeDownload} clearDownloads={events.clearDownloads} getDownloads={events.getDownloads} retryDownload={events.download} dismissDownload={events.dismissDownload} />,
    }}</TabHost>
    {view && (view.type === 'wrapped' ? <WrappedView T={T} setView={setView} play={events.play} playStats={playStatsRef.current} /> : <DetailView view={view} T={T} play={events.play} addToTarget={setAddTarget} onMenu={setMenuTarget} onToggleFav={toggleFav} goArtist={goArtist} goAlbum={goAlbum} setView={setView} detailLoading={detailLoading} detailData={detailData} downloadMany={downloadMany} saveAlbum={saveAlbum} unsaveAlbum={unsaveAlbum} savePlaylist={savePlaylist} unsavePlaylist={unsavePlaylist} selecting={selecting} selection={selection} toggleSelect={toggleSelect} startSelection={startSelection} addToQueue={events.addToQueue} removeFromQueue={events.removeFromQueueToast} />)}
  </ConnectContext.Provider>;

  const intensity = Math.max(0, Math.min(1, Number(glow) / 100 || 0));
  const shellStyle = {
    '--vm-accent':T.accent, '--vm-accent-ink':accentInk(T.accent),
    '--vm-glass':hex2rgba(T.vars?.['--bg-1'] || BASE_VARS['--bg-1'], .84),
    '--vm-halo':hex2rgba(T.accent, .16 * intensity),
    boxSizing:'border-box', paddingTop:'var(--offline-banner-height, 0px)',
    position:'relative', height:'100dvh', width:'100%', overflow:'hidden',
    background:`radial-gradient(100% 64% at 24% -8%, ${hex2rgba(T.ambient || T.accent, .22 * intensity)}, transparent 85%),
      radial-gradient(78% 56% at 96% 8%, ${hex2rgba(T.accent2, .09 * intensity)}, transparent 88%), var(--bg-0)`,
    display:'flex', flexDirection:'column', fontFamily:'Inter,-apple-system,sans-serif',
  };
  const audioEl = (
    <>
    {!screen && <InstallOffer account={cacheIdentity(email || '', getToken())} standalone={isStandalone} offline={backendDown} />}
    <AndroidUpdates playing={playing} />
    <AudioEndpoint audioRef={audioRef}
      onNativeState={reconcileNative}
      onTimeUpdate={audioHandlers.onTimeUpdate}
      onLoadedMetadata={audioHandlers.onLoadedMetadata}
      onDurationChange={audioHandlers.onDurationChange}
      onCanPlay={audioHandlers.onCanPlay}
      onPlay={audioHandlers.onPlay}
      onPlaying={audioHandlers.onPlaying}
      onStalled={audioHandlers.onStalled}
      onWaiting={audioHandlers.onWaiting}
      onPause={audioHandlers.onPause}
      onError={handleAudioError}
      onEnded={audioHandlers.onEnded}
    />
    </>
  );

  const expandedPlayer = (
    <ConnectContext.Provider value={remote}>
    <ExpandedPlayer open={expanded} onClose={events.close} {...playerProps} T={playerTheme} audioRef={audioRef}
      glow={glow} quality={quality} compact={!wide || fullScreen} desktop={wide && !fullScreen} displayMode={fullScreen?screen:null} onAdd={setAddTarget} onMenu={setMenuTarget}
      onQueue={events.queue} outputs={outputs} sinkId={sinkId} setOutput={setSinkId}
      lyricOffset={lyricOffset} setLyricOffset={setLyricOffset} inLibrary={trackInLibrary} />
    </ConnectContext.Provider>
  );
  const addModal = <AddToPlaylistModal trackId={addTarget} onClose={() => { setAddTarget(null); if (selecting) clearSelection(); }} playlists={playlists} createPlaylist={createPlaylist} addToPlaylist={addToPlaylist} removeFromPlaylist={removeFromPlaylist} T={T} />;
  const trackMenu = <TrackMenu backendDown={backendDown} play={events.play} trackId={menuTarget} onClose={() => setMenuTarget(null)} T={T} addToTarget={setAddTarget} onToggleFav={toggleFav} goArtist={goArtist} goAlbum={goAlbum} shareTrack={shareTrack} addToQueue={events.addToQueue} download={download} removeDownload={removeDownload} playingFrom={playingFrom} goToPlayingPlaylist={goToPlayingPlaylist} />;
  const queuePanel = <QueuePanel open={showQueue} onClose={() => setShowQueue(false)} autoplay={settings.autoplay} play={events.play} T={T} screen={remote.selected?.state} timeline={remote.timeline} jump={remote.selected?remote.jump:null}
    reorder={remote.selected?remote.move:reorderQueue} remove={remote.selected?remote.remove:removeFromQueue} />;
  const selectionBar = selecting ? (
    <div className="fade-up glass" style={{ position:'fixed', left:'50%', transform:'translateX(-50%)', bottom:'calc(env(safe-area-inset-bottom, 16px) + 92px)', zIndex:100, display:'flex', alignItems:'center', gap:12, background:'var(--surf-1)', border:`1px solid ${hex2rgba(T.accent,.4)}`, borderRadius:99, padding:'8px 10px 8px 16px', boxShadow:'0 12px 34px #000a' }}>
      <span style={{ fontSize:12.5, fontWeight:700, color:'var(--txt-0)' }}>{selection.size} seleccionada(s)</span>
      <button disabled={!selection.size} onClick={() => selection.size && setAddTarget([...selection])} className="btn-tap" style={{ background:grad(T), border:'none', borderRadius:99, padding:'8px 16px', cursor:'pointer', color:'#04060a', fontSize:12, fontWeight:800, opacity: selection.size?1:.5 }}>Añadir a playlist</button>
      <button aria-label="Cancelar" onClick={clearSelection} className="press" style={{ background:'var(--surf-2)', border:'none', borderRadius:'50%', width:32, height:32, display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer' }}><Icon.X c="var(--txt-1)" sz={16} /></button>
    </div>
  ) : null;

  const offlineBanner = <OfflineBanner covered={expanded && !!shownTrack} />;

  // Aviso visible de nueva versión: aparece en la parte superior con mayor visibilidad.
  const updateBanner = updateReady ? (
    <div className="fade-up" style={{ position:'relative', flexShrink:0, zIndex:130, display:'flex', alignItems:'center', gap:10, background:`linear-gradient(135deg, ${hex2rgba(T.accent,.97)}, ${hex2rgba(T.accent2,.97)})`, padding:'calc(11px + env(safe-area-inset-top, 0px)) 16px 11px', boxShadow:'0 6px 24px #000a', backdropFilter:'blur(12px)', WebkitBackdropFilter:'blur(12px)' }}>
      <div style={{ flex:1, minWidth:0 }}>
        <div style={{ fontSize:12.5, fontWeight:900, color:'#04060a' }}>Nueva versión disponible</div>
        <div style={{ fontSize:10, color:'#04060acc', marginTop:1 }}>Toca para actualizar ahora</div>
      </div>
      <button onClick={applyUpdate} className="btn-tap" style={{ flexShrink:0, background:'#04060a', border:'none', borderRadius:99, padding:'8px 18px', cursor:'pointer', color:T.accent, fontSize:12, fontWeight:900, boxShadow:'0 4px 12px #0004' }}>Actualizar</button>
      <button aria-label="Después" onClick={() => setUpdateReady(false)} className="press" style={{ flexShrink:0, background:'#04060a22', border:'none', borderRadius:'50%', width:28, height:28, display:'flex', alignItems:'center', justifyContent:'center', cursor:'pointer' }}><Icon.X c="#04060a" sz={14} /></button>
    </div>
  ) : null;
  const importModal = showImport ? <ImportPlaylistModal onClose={() => setShowImport(false)} onImport={startImport} onImportText={startImportText} T={T} /> : null;
  const importBanner = <ImportBanner job={importJob} T={T} />;
  const importResultModal = importJob && !importJob.busy ? <ImportResultModal job={importJob} onClose={() => setImportJob(null)} onGoToPlaylist={openImportedPlaylist} T={T} /> : null;

  if (fullScreen) return (
    <div className="velocity-shell" data-color-mode={mode} style={shellStyle}>
      {audioEl}{updateBanner}
      <ScreenShell mode={screen} nav={NAV} tab={tab} receiver={remote} player={{...playerProps,T:playerTheme}}
        layer={layer}
        navigate={id=>{setView(null);setOpenPlaylist(null);setTab(id);}}
        back={back}
        expand={events.expand} queue={events.queue} drive={()=>setParked(false)}>
        {Content}
      </ScreenShell>
      <DevicePanel remote={remote} guest={isGuest}/>
      {expandedPlayer}{addModal}{trackMenu}{queuePanel}{selectionBar}{offlineBanner}{importModal}{importBanner}{importResultModal}
      <Toast msg={toast} T={T} />
    </div>
  );

  if (screen==='car') return (
    <div className="velocity-shell" data-color-mode={mode} style={shellStyle}>
      {audioEl}{updateBanner}
      <Display key={screen} onPark={()=>{setExpanded(false);setParked(true);}} receiver={remote} mode={screen} player={playerProps} play={events.play} hydrateTracks={events.hydrateTracks}
        profile={{email,displayName,isGuest,avatar}} theme={playerTheme} settings={settings} setSettings={setSettings}
        logout={events.onLogout} backendDown={backendDown} autoplay={settings.autoplay} install={installEvt && events.installApp}/>
      <Toast msg={toast} T={T} />
    </div>
  );

  // ───────────── DESKTOP ─────────────
  if (wide) {
    return (
      <div className="velocity-shell" data-screen={tv?'tv':undefined} data-color-mode={mode} style={shellStyle}>
        {audioEl}{updateBanner}
        <div style={{ flex:1, display:'flex', overflow:'hidden', minWidth:0, minHeight:0, position:'relative', zIndex:1 }}>
          <Sidebar tab={tab} setTab={setTab} nav={NAV} T={T} playlists={playlists} setOpenPlaylist={setOpenPlaylist} setView={setView} />
          <main role="main" aria-label="Aplicación" style={{ flex:1, minWidth:0, overflowY:'auto', overflowX:'hidden' }}>
            <div style={{ maxWidth:view?1080:undefined, height:'100%', width:'100%', minWidth:0, margin:'0 auto', paddingInline:view?'var(--pad-page)':0, '--panel-inline':'calc(var(--pad-page) + max(0px, (100% - 1080px) / 2))', '--panel-spacing':'clamp(16px, 2vw + 8px, 30px) clamp(24px, 3vw + 8px, 40px)', paddingBlock:view?'var(--panel-spacing)':0 }}>{Content}</div>
          </main>
        </div>
        <DevicePanel remote={remote} guest={isGuest}/>
        <PlayerBar {...playerProps} onExpand={events.expand} onMenu={setMenuTarget} onQueue={events.queue} />
        {expandedPlayer}{addModal}{trackMenu}{queuePanel}{selectionBar}{offlineBanner}{importModal}{importBanner}{importResultModal}
        <Toast msg={toast} T={T} />
      </div>
    );
  }

  // ───────────── MÓVIL ─────────────
  return (
    <div className="velocity-shell" data-screen={tv?'tv':undefined} data-color-mode={mode} style={shellStyle}>
      {audioEl}{updateBanner}
      <div style={{ flex:1, display:'flex', flexDirection:'column', overflow:'hidden', minWidth:0, minHeight:0, paddingTop:'calc(env(safe-area-inset-top, 12px) + 8px)', position:'relative', zIndex:1 }}>
        <main role="main" aria-label="Aplicación" style={{ flex:1, minHeight:0, overflowY:'auto', overflowX:'hidden', padding:view?'4px var(--pad-page) 0':'4px 0 0', '--panel-inline':'var(--pad-page)', width:'100%', minWidth:0, boxSizing:'border-box' }}>{Content}</main>

        <DevicePanel remote={remote} guest={isGuest}/>
        {shownTrack && (
          <div style={{ flexShrink:0, padding:'8px var(--pad-page) 6px' }}>
            <MiniPlayerBar {...playerProps} setExpanded={setExpanded} setMenuTarget={setMenuTarget} />
          </div>
        )}

        <nav aria-label="Secciones" className="glass" style={{ flexShrink:0, display:'flex', justifyContent:'space-around', padding:'10px 0 calc(env(safe-area-inset-bottom, 14px) + 14px)', borderTop:'1px solid var(--line-soft)', background:'var(--vm-glass)', userSelect:'none' }}>
          {NAV.map(({ id, label, I }) => {
            const act = navigation.shown === id;
            return (
              <button key={id} aria-label={label} aria-current={act?'page':undefined} {...navigation.button(id)} className="press" style={{ touchAction:'manipulation', background:'none', border:'none', cursor:'pointer', display:'flex', flexDirection:'column', alignItems:'center', gap:5, padding:'4px clamp(8px, 2vw, 14px)', flex:1, minWidth:0, position:'relative' }}>
                {act && <div style={{ position:'absolute', top:-10, width:5, height:5, borderRadius:'50%', background:T.accent, boxShadow:`0 0 8px ${T.accent}` }} />}
                <I c={act ? T.accent : 'var(--txt-3)'} sz={22} />
                <span style={{ fontSize:10, fontWeight:700, color: act ? T.accent : 'var(--txt-3)', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis', maxWidth:'100%' }}>{label}</span>
              </button>
            );
          })}
        </nav>
      </div>
      {expandedPlayer}{addModal}{trackMenu}{queuePanel}{selectionBar}{offlineBanner}{importModal}{importBanner}{importResultModal}
      <Toast msg={toast} T={T} />
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// DEVICE CHIP — salida de audio (auriculares / parlante)
