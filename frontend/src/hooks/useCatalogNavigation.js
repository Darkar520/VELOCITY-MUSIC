import {useCallback, useEffect, useRef} from 'react';
import { encodeLocal } from '../storage.js';
/**
 * useCatalogNavigation — navegación del catálogo (artista, álbum, mezcla,
 * wrapped), hidratación de metadatos, AI DJ y compartir.
 *
 * Extraído de App.jsx sin cambio de comportamiento. Todas las funciones
 * conservan su firma y su cadena de fallbacks tal cual, porque son el resultado
 * de bugs reales ya corregidos:
 *
 *  - goArtist: filtra en cliente por artista coincidente (el backend a veces
 *    devuelve recomendaciones ajenas) y cae a búsqueda si no hay artistId.
 *  - goAlbum: en vista de álbum se FUERZA la portada del álbum sobre la
 *    artworkUrl de cada pista (YTM devuelve miniaturas de vídeo). Cadena de
 *    respaldo API → catálogo local → búsqueda → offline, para no acabar con
 *    "0 canciones" cuando la API responde vacío/502.
 *  - goToPlayingPlaylist: sólo navega si el origen sigue existiendo, y oculta
 *    el reproductor expandido para llegar limpio a la lista.
 */
import { api } from '../api.js';
import * as offline from '../offline.js';
import { useLibraryStore } from '../store/libraryStore.js';
import { dedupeArtistTracks } from '../searchRanking.js';
import {buildSeedMix, MIX_MIN, rememberedSearchSeed, selectSearchSeed} from '../feed/seededMix.js';
import {isEffectivelyOffline} from '../store/connectionStore.js';
import {starterQueries, artistIdentity} from '../feed/tasteProfile.js';
import { rankDjSeeds, orderDjStation, readyStation } from '../feed/aiDj.js';
import { cacheTrack, trackById, allCached, saveMeta, normalizeTrack } from '../catalog.js';

// El enlace compartido debe salir del mismo origen que sirve la aplicación.
// Evita dominios antiguos/inexistentes y mantiene funcionando los previews.
export function buildTrackShareUrl(id, origin = (typeof window !== 'undefined' ? window.location.origin : 'https://velocitymusic.uk')) {
  const trackId = String(id ?? '').trim();
  if (!trackId) return '';
  try {
    return new URL(`/track/${encodeURIComponent(trackId)}`, origin).toString();
  } catch {
    return '';
  }
}

function catalogIdentity(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function albumArtistMatches(actual, expected) {
  const expectedKey = catalogIdentity(expected);
  if (!expectedKey) return true;
  const actualText = String(actual || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (catalogIdentity(actualText) === expectedKey) return true;
  return actualText
    .split(/\s*(?:,|&|\bx\b|\bfeat(?:uring)?\.?\b)\s*/i)
    .map(catalogIdentity)
    .filter(Boolean)
    .includes(expectedKey);
}

/**
 * Acepta pistas de respaldo solo cuando existe evidencia de pertenencia al
 * álbum: albumId exacto, o nombre+artista exactos si todavía no hay ID.
 */
export function filterVerifiedAlbumTracks(tracks, { albumId, name, artist, trackIds } = {}) {
  const list = Array.isArray(tracks) ? tracks : [];
  if (albumId) {
    const verified = list.filter(track => track?.albumId === albumId);
    if (!Array.isArray(trackIds) || !trackIds.length) return verified;
    // Access order in the LRU and primary key order in IndexedDB are both
    // unrelated to album order. Only order previously verified members.
    const byId = new Map(verified.map(track => [track.id, track]));
    const saved = [...new Set(trackIds.filter(Boolean))];
    const ordered = saved.map(id => byId.get(id)).filter(Boolean);
    // Search may cache alternate videos with the same album ID and title.
    // A complete saved track list is authoritative. For a partial legacy
    // list retain other verified members after the known positions.
    if (saved.length && ordered.length === saved.length) return ordered;
    for (const id of saved) byId.delete(id);
    return [...ordered, ...byId.values()];
  }
  const nameKey = catalogIdentity(name);
  if (!nameKey) return [];
  return list.filter((track) => (
    catalogIdentity(track?.album) === nameKey
    && albumArtistMatches(track?.artist, artist)
  ));
}

export function findVerifiedAlbumCandidate(albums, { name, artist } = {}) {
  const nameKey = catalogIdentity(name);
  if (!nameKey) return null;
  return (Array.isArray(albums) ? albums : []).find((album) => (
    album?.albumId
    && catalogIdentity(album.name) === nameKey
    && albumArtistMatches(album.artist, artist)
  )) || null;
}

export function useCatalogNavigation({
  setExpanded, setView, setOpenPlaylist, setTab,
  setDetailData, setDetailLoading, setCatVer,
  showToast, play,
  recent, favs, onboardPrefs, recentSearches, account, currentId, targetId, backendDown,
  playingFrom, playlists, savedPlaylists,
}) {
  const goPlaylist = useCallback((item) => {
    if (!item?.playlistId) return;
    setExpanded(false);
    setView({type:'ytm-playlist',playlistId:item.playlistId,label:item.title || item.name,
      cover:item.cover,tracks:item.tracks});
  }, [setExpanded,setView]);

  const goMix = useCallback((mix) => {
    if (!mix || !mix.tracks) return;
    mix.tracks.forEach(cacheTrack);
    setExpanded(false);
    setView({ type:'mix', label: mix.label, tracks: mix.tracks,
      ...(mix.playlistId ? {playlistId:mix.playlistId,cover:mix.cover} : {}) });
  }, [setExpanded,setView]);

  const goWrapped = useCallback(() => { setExpanded(false); setOpenPlaylist(null); setView({ type:'wrapped' }); }, [setExpanded,setOpenPlaylist,setView]);

  const pendingRadio=useRef(null);
  useEffect(()=>()=>pendingRadio.current?.abort(),[account,currentId,targetId,backendDown]);
  const startAiDj = useCallback(async (stations) => {
    if(backendDown || isEffectivelyOffline()){
      showToast('Conéctate para iniciar Radio. Tus descargas siguen disponibles.');
      return;
    }
    let previous = [], stationKey;
    try {
      stationKey = 'velocity.dj.previous.' + encodeURIComponent(localStorage.getItem('velocity.email') || 'anonymous');
      const saved = JSON.parse(localStorage.getItem(stationKey) || '[]');
      if (Array.isArray(saved)) previous = saved.filter(id => typeof id === 'string').slice(0, 50);
    } catch { /* storage is optional */ }
    const tracks = [...new Set([...recent, ...favs])].map(trackById).filter(Boolean);
    const ranked = rankDjSeeds({ recent, favorites: favs, tracks, prefs: onboardPrefs, previous });
    const ready=readyStation(stations,ranked,previous);
    let seed = ready?.seed || ranked[0];
    let pool = ready?.tracks || [];
    pendingRadio.current?.abort();
    const controller = new AbortController();
    pendingRadio.current=controller;
    let timedOut=false;
    const timer = setTimeout(()=>{timedOut=true;controller.abort();},45000);
    try {
      if(!ready)showToast('Preparando tu radio…');
      if(!seed && recentSearches?.[0]){
        const q=recentSearches[0];
        seed=rememberedSearchSeed(q,account);
        if(!seed)seed=selectSearchSeed(q,await api.search(q,controller.signal).catch(()=>[]));
        if(seed)seed=normalizeTrack(seed);
      }
      if(!seed){
        const query=starterQueries(onboardPrefs)[0];
        if(query){const candidates=(await api.search(query.q,controller.signal)).map(normalizeTrack).filter(t=>artistIdentity(t.artist)===artistIdentity(query.artist||query.q));seed=selectSearchSeed(query.q,candidates,{prefs:onboardPrefs});}
      }
      if(seed && !ready){
        const normalize=raw=>(raw||[]).map(normalizeTrack);
        const result=await buildSeedMix(seed,{pool:ranked,prefs:onboardPrefs,signal:controller.signal,preserveRadioOrder:true,
          radio:(...args)=>api.radio(...args).then(normalize),
          artist:(...args)=>api.artist(...args).then(d=>({...d,topSongs:normalize(d.topSongs)})),
          search:(...args)=>api.search(...args).then(normalize)});
        pool=result.tracks;
      }
    } catch {} finally {
      clearTimeout(timer);
      if(pendingRadio.current===controller)pendingRadio.current=null;
    }
    if((controller.signal.aborted && !timedOut) || isEffectivelyOffline())return;
    if (!seed || pool.length!==MIX_MIN || timedOut) {
      showToast('No se reunieron 50 canciones relacionadas. Busca un artista o ajusta tus gustos.');
      return;
    }
    pool = orderDjStation(pool, { recent, favorites: favs, previous, prefs: onboardPrefs });
    if(pool[0].id===currentId)pool.push(pool.shift());
    cacheTrack(seed);
    pool.forEach(cacheTrack);
    play(pool[0], pool.map(t => t.id), {radio:true,radioSeed:seed.id,from:{kind:'mix',label:'Tu radio',tracks:pool}});
    try { if (stationKey) localStorage.setItem(stationKey, encodeLocal(pool.map(track => track.id))); } catch { /* optional */ }
  }, [showToast,recent,favs,onboardPrefs,play,recentSearches,account,currentId,backendDown]);

  // Recupera del backend los metadatos de pistas que no estén en caché local.
  const hydrateTracks = useCallback(async (ids) => {
    const missing = (ids || []).filter(id => id && !trackById(id));
    if (!missing.length) return;
    try {
      for (let i = 0; i < missing.length; i += 300) {
        const metas = await api.getTracks(missing.slice(i, i + 300));
        metas.forEach(normalizeTrack);
      }
      saveMeta(); setCatVer(v => v + 1);
    } catch {}
  }, [setCatVer]);

  const goArtist = useCallback((artistId, name) => {
    setExpanded(false); setView({ type:'artist', artistId, name });
    setDetailData(null); setDetailLoading(true);
    // Fallback de búsqueda: solo pistas cuyo artista coincida (evita basura genérica).
    const filterArtistTracks = (raw, artistName) => {
      const key = String(artistName || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const tracks = dedupeArtistTracks(raw.map(normalizeTrack));
      if (!key) return tracks;
      return tracks.filter((t) => {
        if (artistId && t.artistId) return t.artistId === artistId;
        const a = String(t.artist || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
        return a === key || a.split(/\s*(?:,| & | feat\. )\s*/).includes(key);
      });
    };
    const fallback = () => api.search(name)
      .then((raw) => setDetailData({ type:'artist', name, topSongs: filterArtistTracks(raw, name), albums: [] }))
      .catch(() => { setDetailData({ type:'artist', name, topSongs: [], albums: [], error: true }); });
    if (!artistId) { fallback().finally(() => setDetailLoading(false)); return; }
    api.artist(artistId)
      .then((d) => {
        const artistName = d.name || name;
        // Cinturón y tirantes: filtrar en cliente por si el backend devuelve algo ajeno.
        const songs = filterArtistTracks(d.topSongs || [],artistName);
        setDetailData({ type:'artist', name: artistName, thumbnail: d.thumbnail, topSongs: songs, albums: d.albums || [] });
      })
      .catch(fallback)
      .finally(() => setDetailLoading(false));
  }, [setExpanded,setView,setDetailData,setDetailLoading]);

  // Navegar al origen de la pista que se está reproduciendo. Soporta cualquier
  // tipo de origen (playlist, mix, álbum, artista). Al navegar, OCULTA el
  // reproductor expandido para que el usuario llegue limpio a la lista.
  const goToPlayingPlaylist = useCallback(() => {
    if (!playingFrom) return;
    setExpanded(false); // ocultar reproductor expandido
    switch (playingFrom.kind) {
      case 'liked':
        setTab('library'); setView(null); setOpenPlaylist('liked');
        return;
      case 'user-playlist': {
        const exists = playlists.some(p => p.id === playingFrom.id);
        if (!exists) return;
        setTab('library'); setView(null); setOpenPlaylist(playingFrom.id);
        return;
      }
      case 'saved-playlist': {
        const exists = savedPlaylists?.some(p => p.playlistId === playingFrom.id);
        if (!exists) return;
        setTab('library'); setView(null); setOpenPlaylist('saved:' + playingFrom.id);
        return;
      }
      case 'ytm-playlist':
        goPlaylist(playingFrom);
        return;
      case 'mix':
        // Re-abrir el mix con los tracks que ya tenemos en playingFrom
          setTab('home'); setView({ type:'mix', label: playingFrom.label, tracks: playingFrom.tracks,
            ...(playingFrom.playlistId ? {playlistId:playingFrom.playlistId,cover:playingFrom.cover} : {}) });
        return;
      case 'album':
        setView({ type:'album', albumId: playingFrom.albumId, name: playingFrom.name, artist: playingFrom.artist, cover: playingFrom.cover });
        return;
      case 'artist':
        setView({ type:'artist', artistId: playingFrom.artistId, name: playingFrom.name });
        // Trigger fetch de datos del artista
        goArtist(playingFrom.artistId, playingFrom.name);
        return;
    }
  }, [playingFrom,setExpanded,playlists,savedPlaylists,setTab,setView,setOpenPlaylist,goPlaylist,goArtist]);

  const goAlbum = useCallback((albumId, name, artist, songTitle, cover) => {
    setExpanded(false); setView({ type:'album', albumId, name, artist, cover });
    setDetailData(null); setDetailLoading(true);

    const applyTracks = (meta, tracks, { offline: isOff = false } = {}) => {
      const albumCover = meta.cover || cover || tracks.find((t) => t.cover)?.cover || '';
      const list = (tracks || []).map((t) => {
        // En vista de álbum: forzar SIEMPRE la portada del álbum, ignorando
        // artworkUrl propio del track (que YTM a veces es thumbnail de video).
        const n = normalizeTrack({ ...t, artworkUrl: albumCover, cover: albumCover });
        cacheTrack(n);
        return n;
      });
      if (!list.length) return false;
      setDetailData({
        type: 'album',
        albumId: meta.albumId || albumId,
        name: meta.name || name,
        artist: meta.artist || artist,
        artistId: meta.artistId,
        cover: albumCover,
        year: meta.year,
        tracks: list,
        offline: isOff || undefined,
      });
      return true;
    };

    const savedOrder = aid => useLibraryStore.getState().savedAlbums.find(album => album.albumId === aid)?.trackIds;
    const offlineFallback = async (aid, aName, aArtist, aCover) => {
      try {
        const metas = await offline.listMetas();
        const tracks = filterVerifiedAlbumTracks(metas, {
          albumId: aid,
          trackIds: savedOrder(aid),
          name: aName,
          artist: aArtist,
        }).map(normalizeTrack);
        if (!tracks.length) return false;
        return applyTracks({ name: aName, artist: aArtist, cover: aCover, albumId: aid }, tracks, { offline: true });
      } catch { return false; }
    };

    // Canciones ya en catálogo local (guardadas al ver el álbum antes).
    const catalogFallback = (aid, aName, aArtist) => {
      const tracks = filterVerifiedAlbumTracks(allCached(), {
        albumId: aid,
        trackIds: savedOrder(aid),
        name: aName,
        artist: aArtist,
      });
      if (!tracks.length) return false;
      return applyTracks({ albumId: aid, name: aName, artist: aArtist, cover }, tracks);
    };

    if (albumId && useLibraryStore.getState().savedAlbums.some(album => album.albumId === albumId)
      && catalogFallback(albumId, name, artist)) setDetailLoading(false);

    const searchFallback = async (aid, aName, aArtist) => {
      const q = `${aName || ''} ${aArtist || ''}`.trim();
      if (!q) return false;
      const r = await api.searchAll(q).catch(() => null);
      let songs = (r?.songs || []).map(normalizeTrack);
      let tracks = filterVerifiedAlbumTracks(songs, { albumId: aid, name: aName, artist: aArtist });
      if (!tracks.length) {
        const raw = await api.search(q).catch(() => []);
        songs = raw.map(normalizeTrack);
        tracks = filterVerifiedAlbumTracks(songs, { albumId: aid, name: aName, artist: aArtist });
      }
      if (!tracks.length) return false;
      const albId = aid || tracks.find((t) => t.albumId)?.albumId || null;
      return applyTracks({
        albumId: albId,
        name: aName,
        artist: aArtist,
        cover: cover || tracks[0]?.cover,
      }, tracks);
    };

    const loadAlbumApi = async (aid) => {
      const d = await api.album(aid);
      const albumCover = d.cover || cover || '';
      const tracks = (d.tracks || []).map((t) => normalizeTrack({
        ...t,
        // En vista álbum: forzar portada del álbum, no thumbnail de video
        artworkUrl: albumCover,
        cover: albumCover,
      }));
      if (!tracks.length) return false;
      return applyTracks({
        albumId: aid,
        name: d.name || name,
        artist: d.artist || artist,
        artistId: d.artistId,
        cover: albumCover,
        year: d.year,
      }, tracks);
    };

    (async () => {
      try {
        let aid = albumId;
        if (!aid) {
          const r = await api.searchAll(`${name} ${artist || ''}`.trim()).catch(() => null);
          const albumCandidate = findVerifiedAlbumCandidate(r?.albums, { name, artist });
          const songCandidate = filterVerifiedAlbumTracks(r?.songs, { name, artist })
            .find((track) => track?.albumId);
          aid = albumCandidate?.albumId || songCandidate?.albumId || null;
          if (!aid) {
            const raw = await api.search(`${songTitle || name} ${artist || ''}`.trim()).catch(() => []);
            aid = filterVerifiedAlbumTracks(raw, { name, artist })
              .find((track) => track?.albumId)?.albumId || null;
          }
        }
        let ok = false;
        if (aid) {
          try { ok = await loadAlbumApi(aid); } catch { ok = false; }
        }
        // API vacía/502 → catálogo → búsqueda → offline (antes: 0 canciones)
        if (!ok) ok = catalogFallback(aid || albumId, name, artist);
        if (!ok) ok = await searchFallback(aid || albumId, name, artist);
        if (!ok) ok = await offlineFallback(aid || albumId, name, artist, cover);
        if (!ok) setDetailData({ type: 'album', name, artist, cover, tracks: [], none: true });
      } catch {
        let ok = catalogFallback(albumId, name, artist);
        if (!ok) ok = await searchFallback(albumId, name, artist);
        if (!ok) ok = await offlineFallback(albumId, name, artist, cover);
        if (!ok) setDetailData({ type: 'album', name, artist, cover, tracks: [], none: true });
      } finally {
        setDetailLoading(false);
      }
    })();
  }, [setExpanded,setView,setDetailData,setDetailLoading]);

  const shareTrack = useCallback((t) => {
    const url = buildTrackShareUrl(t?.id);
    if (!url) { showToast('No se pudo compartir la canción'); return; }
    if (navigator.share) navigator.share({ title:t.title, text:`${t.title} — ${t.artist}`, url }).catch(()=>{});
    else if (navigator.clipboard) navigator.clipboard.writeText(url).then(() => showToast('Enlace copiado')).catch(() => showToast('No se pudo copiar'));
    else showToast(url);
  }, [showToast]);

  return { goPlaylist, goMix, goWrapped, startAiDj, hydrateTracks, goArtist, goToPlayingPlaylist, goAlbum, shareTrack };
}

export default useCatalogNavigation;
