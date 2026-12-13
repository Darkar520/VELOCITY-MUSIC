import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import { normalizeTrack, trackById } from '../../catalog.js';
import { useConnectionStore } from '../../store/connectionStore.js';
import { useLibraryStore } from '../../store/libraryStore.js';

export function usePlaylistDetails(view) {
  const id = view.type === 'ytm-playlist' ? view.playlistId : null;
  const offline = useConnectionStore(s => s.effectiveOffline);
  const saved = useLibraryStore(s => s.savedPlaylists.find(p=>p.playlistId === id));
  const [state,setState] = useState(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!id || view.tracks || offline) return;
    const controller = new AbortController();
    setState(null);
    api.ytmPlaylist(id,controller.signal).then(data => {
      if (!controller.signal.aborted) setState({id,tracks:data.tracks.map(normalizeTrack)});
    }).catch(() => {
      if (!controller.signal.aborted) setState({id,error:'No se pudo abrir esta lista.'});
    });
    return () => controller.abort();
  }, [id,attempt,offline,view.tracks]);
  const retry = () => setAttempt(n=>n+1);
  if (view.tracks) return {tracks:view.tracks};
  if (offline || (state?.error && state.id === id && saved)) {
    return saved ? {tracks:saved.trackIds.map(trackById).filter(Boolean)}
      : {error:'Esta lista todavía no se ha guardado en el dispositivo.',retry};
  }
  return state?.id === id ? {...state,retry} : {loading:true};
}
