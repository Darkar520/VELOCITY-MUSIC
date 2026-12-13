import { useEffect } from 'react';
import { useConnectionStore } from '../store/connectionStore.js';
import { api } from '../api.js';
import { trackById } from '../catalog.js';

const QUALITY_MAP = { high:'high', medium:'medium', low:'low', HQ:'high', Standard:'medium', FLAC:'low' };

// The controller owns the next local blob and deduplicates the signed URL.
// A second speculative request is worthwhile only on confirmed Wi-Fi.
export function useTrackPrebuffer({ track, queue, quality, downloaded, mode = 'current', playbackMode = 'auto', prefetchNext }) {
  const offline = useConnectionStore(s => s.effectiveOffline);
  const id = track?.id;
  useEffect(() => {
    const ids = queue.length ? queue : id ? [id] : [];
    const i = ids.indexOf(id);
    const q = QUALITY_MAP[quality] || 'high';
    prefetchNext(id, ids, q);
    if (offline || mode !== 'current' || ids.length < 3 || i < 0) return;
    const next = ids[(i + 2) % ids.length];
    const t = trackById(next);
    if (!t || next === id || next === ids[(i + 1) % ids.length] || downloaded.has(next)) return;
    let request;
    const connection = navigator.connection;
    const refresh = () => {
      request?.abort();
      if (document.hidden || connection?.type !== 'wifi' || connection.saveData) return;
      request = new AbortController();
      api.warmStreamUrl({ artist:t.artist, title:t.title, id:next, quality:q,
        stream:t.source === 'soundcloud' ? t.stream : undefined },
      { playbackMode, purpose:'prefetch', signal:request.signal });
    };
    refresh();
    connection?.addEventListener?.('change', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      request?.abort();
      connection?.removeEventListener?.('change', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [id, queue, quality, downloaded, mode, playbackMode, prefetchNext, offline]);
}
