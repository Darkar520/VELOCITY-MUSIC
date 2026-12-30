/**
 * usePlayerStoreBindings — App lee/escribe el playerStore como fuente de verdad.
 *
 * Antes: useState local + useEffect mirror → doble estado y carátulas/UI desfasadas.
 * Ahora: selectores Zustand + setters con soporte de updater function (como useState).
 *
 * La política de audio (audioMachine) vive en playerStore.dispatchPolicy;
 * usePlaybackController orquesta play/toggle/next/seek. Aquí solo el estado
 * React-facing (track, playing, time, queue, …).
 */
import { useCallback, useEffect, useRef } from 'react';
import { usePlayerStore } from '../store/playerStore.js';
import { loadPlayerState, trackById, bestCoverFor, subscribeTrack, cacheTrack } from '../catalog.js';

function makeSetter(key) {
  return (value) => {
    usePlayerStore.setState((s) => ({
      [key]: typeof value === 'function' ? value(s[key]) : value,
    }));
  };
}

/** Hidrata el store una sola vez desde localStorage (al cargar la app). */
export function hydratePlayerStoreOnce() {
  if (typeof window === 'undefined') return;
  if (window.__velocityPlayerHydrated) return;
  window.__velocityPlayerHydrated = true;

  const s = loadPlayerState();
  if (!s?.track) return;
  cacheTrack(s.track);
  const cached = trackById(s.track.id);
  let track = s.track;
  if (cached?.cover && !track.cover) track = { ...track, cover: cached.cover };
  else {
    const best = bestCoverFor(track.id, track.cover || '');
    if (best) track = { ...track, cover: best };
  }
  // A persisted remote URL is metadata, not a source decision. Mounting it
  // now bypasses IndexedDB on the first USER_PLAY after a cold online start.
  const queue = Array.isArray(s.queue) && s.queue.length ? s.queue : (track.id ? [track.id] : []);
  const manualQueue = Array.isArray(s.manualQueue)
    ? s.manualQueue.filter((id) => typeof id === 'string' && id && id !== track.id && queue.includes(id))
    : [];
  const linearQueue = Array.isArray(s.linearQueue) ? s.linearQueue : null;
  const shuffleHistory = Array.isArray(s.shuffleHistory) ? s.shuffleHistory.slice(-200) : [];

  usePlayerStore.setState({
    track,
    playing: false,
    time: s.t || 0,
    station: s.station?.version === 1 && Array.isArray(s.station.seeds) && s.station.seeds.length &&
      Array.isArray(s.station.removed) && Array.isArray(s.station.skipped) ? s.station : null,
    shuffle: s.shuffle === true,
    repeat: s.repeat === true,
    duration: s.duration || track.durationSeconds || 0,
    queue,
    manualQueue,
    linearQueue,
    shuffleHistory,
    playSrc: null,
    loadingAudio: false,
  });
}

/**
 * Hook principal: estado del player + setters compatibles con el código de App.
 */
export function usePlayerStoreBindings() {
  // Hidratar antes del primer paint de suscriptores (idempotente).
  const hydrated = useRef(false);
  if (!hydrated.current) {
    hydratePlayerStoreOnce();
    hydrated.current = true;
  }

  const track = usePlayerStore((s) => s.track);
  const playing = usePlayerStore((s) => s.playing);
  // El reloj de reproducción (timeupdate ~4 Hz) NO se suscribe aquí: hacerlo
  // re-renderizaba App y todo su árbol ~4 veces/seg. Quien pinta progreso
  // (PlayerBar, MiniPlayerBar, ExpandedPlayer) se suscribe por selector; el
  // resto lee usePlayerStore.getState().time en el momento. `time` se conserva
  // en la API pública como lectura puntual (NO reactiva).
  const time = usePlayerStore.getState().time;
  const dur = usePlayerStore((s) => s.duration);
  const vol = usePlayerStore((s) => s.volume);
  const expanded = usePlayerStore((s) => s.expanded);
  const shuffle = usePlayerStore((s) => s.shuffle);
  const repeat = usePlayerStore((s) => s.repeat);
  const queue = usePlayerStore((s) => s.queue);
  const manualQueue = usePlayerStore((s) => s.manualQueue);
  const loadingAudio = usePlayerStore((s) => s.loadingAudio);
  const playSrc = usePlayerStore((s) => s.playSrc);
  const mediaInterrupted = usePlayerStore((s) => s.mediaInterrupted);
  const outputs = usePlayerStore((s) => s.outputs);
  const sinkId = usePlayerStore((s) => s.sinkId);
  const downloaded = usePlayerStore((s) => s.downloaded);

  const setTrack = useCallback(makeSetter('track'), []);
  const setPlaying = useCallback(makeSetter('playing'), []);
  const setTime = useCallback(makeSetter('time'), []);
  const setDur = useCallback((v) => {
    usePlayerStore.setState((s) => ({
      duration: typeof v === 'function' ? v(s.duration) : v,
    }));
  }, []);
  const setVol = useCallback((v) => {
    usePlayerStore.setState((s) => ({
      volume: typeof v === 'function' ? v(s.volume) : v,
    }));
  }, []);
  const setExpanded = useCallback(makeSetter('expanded'), []);
  const setShuffle = useCallback((v) => usePlayerStore.getState().setShuffle(v), []);
  const setRepeat = useCallback(makeSetter('repeat'), []);
  const setQueue = useCallback(makeSetter('queue'), []);
  const setLoadingAudio = useCallback(makeSetter('loadingAudio'), []);
  const setPlaySrc = useCallback(makeSetter('playSrc'), []);
  const setMediaInterrupted = useCallback(makeSetter('mediaInterrupted'), []);
  const setOutputs = useCallback(makeSetter('outputs'), []);
  const setSinkId = useCallback(makeSetter('sinkId'), []);
  const setDownloaded = useCallback(makeSetter('downloaded'), []);
  const setDownloading = useCallback(makeSetter('downloading'), []);

  // Mantener carátula enriquecida cuando el catálogo gana cover offline.
  useEffect(() => {
    if (!track?.id) return;
    const best = bestCoverFor(track.id, track.cover || track.artworkUrl || '');
    if (best && best !== track.cover) {
      setTrack((prev) => (prev && prev.id === track.id ? { ...prev, cover: best } : prev));
    }
  }, [track?.id, track?.cover, setTrack]);

  // An IDB repair or worker completion can enrich the current song without
  // changing its id. Update metadata only; never replace the mounted audio URL.
  useEffect(() => {
    if (!track?.id) return;
    const update = (meta) => setTrack(prev => {
      if (prev?.id !== meta.id) return prev;
      const patch = {};
      for (const key of ['title', 'artist', 'album', 'artistId', 'albumId', 'genre', 'durationSeconds', 'cover']) {
        if (meta[key] && meta[key] !== prev[key]) patch[key] = meta[key];
      }
      return Object.keys(patch).length ? { ...prev, ...patch } : prev;
    });
    const off = subscribeTrack(track.id, update);
    const meta = trackById(track.id);
    if (meta) update(meta);
    return off;
  }, [track?.id, setTrack]);

  return {
    track, setTrack,
    playing, setPlaying,
    time, setTime,
    dur, setDur,
    vol, setVol,
    expanded, setExpanded,
    shuffle, setShuffle,
    repeat, setRepeat,
    queue, setQueue,
    manualQueue,
    loadingAudio, setLoadingAudio,
    playSrc, setPlaySrc,
    mediaInterrupted, setMediaInterrupted,
    outputs, setOutputs,
    sinkId, setSinkId,
    downloaded, setDownloaded,
    setDownloading,
  };
}

export default usePlayerStoreBindings;
