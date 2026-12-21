import {useEffect,useState} from 'react';
import { api } from '../api.js';
import * as offline from '../offline.js';
import {parseLRC,plainFromSyncedLines,lyricsOverlapRatio} from '../helpers.js';
import {translateRecord} from '../lyricsTranslation.js';

export function useTrackLyrics(track,open,lyricsCache,inLibrary=false,translate=true) {
  const cachedLyrics = lyricsCache.get(track.id);
  const [translationState, setTranslationState] = useState(() =>
    cachedLyrics?.translations.get(cachedLyrics.language) ?? { status:'idle' });
  const [lyricState, setLyricState] = useState(() => cachedLyrics?.lyrics ?? { status:'idle', synced:[], plain:[] });
  // Cargar letra SIEMPRE que el player esté abierto (no solo al tab Letra).
  // Un solo flujo ordenado: offline → sync (correcta) → plain. Sin carreras.
  useEffect(() => {
    if (!open || !track?.id) return;
    let cancel = false;
    const trackId = track.id;
    const hit = lyricsCache.get(trackId);
    if (hit) {
      lyricsCache.delete(trackId);
      lyricsCache.set(trackId,hit);
      setLyricState(hit.lyrics);
      return;
    }
    setLyricState({ status: 'loading', synced: [], plain: [] });

    const base = {
      artist: track.artist || '',
      title: track.title || '',
      album: track.album,
      duration: track.durationSeconds,
      id: track.id,
    };

    const toPlainLines = (text) =>
      String(text || '')
        .split(/\r?\n/)
        .filter((l, i, a) => l || (i > 0 && i < a.length - 1));

    const commit = (d) => {
      if (cancel || !d) return;
      const synced = parseLRC(d.synced);
      const fromSync = synced.length ? plainFromSyncedLines(synced) : '';
      const plainText = d.plain || fromSync || '';
      const plain = toPlainLines(plainText);
      if (!synced.length && plain.filter((l) => l.trim()).length < 2) {
        setLyricState({ status: 'none', synced: [], plain: [] });
        return;
      }
      const lyrics = {
        status: 'ok',
        synced,
        plain: plain.length ? plain : toPlainLines(fromSync),
        source: d.source || 'api',
      };
      lyricsCache.delete(trackId);
      lyricsCache.set(trackId,{lyrics,translations:new Map()});
      if (lyricsCache.size>5) lyricsCache.delete(lyricsCache.keys().next().value);
      setLyricState(lyrics);
      // Guardar letras para offline siempre que estén disponibles
      if (synced.length || plain.length) {
        offline.saveLyrics(trackId, {
          synced: d.synced || null,
          plain: plainText || plain.join('\n'),
          source: d.source,
        }).catch(() => {});
      }
    };

    (async () => {
      try {
        const cached = await offline.getLyrics(trackId).catch(() => null);
        if (cancel) return;
        if (cached && (cached.synced || cached.plain)) {
          commit({
            synced: cached.synced,
            plain: cached.plain,
            source: cached.source || 'offline',
          });
          if (cached.synced && parseLRC(cached.synced).length >= 4) return;
        }

        let d = await api.lyrics({ ...base, sync: true }).catch(() => null);
        if (cancel) return;
        if (d?.synced && parseLRC(d.synced).length) {
          if (cached?.plain && String(cached.plain).trim().length > 40) {
            const sp = plainFromSyncedLines(parseLRC(d.synced));
            if (lyricsOverlapRatio(cached.plain, sp || d.plain || '') < 0.3) {
              commit({ synced: null, plain: cached.plain, source: cached.source || 'offline' });
              return;
            }
          }
          commit(d);
          return;
        }

        d = d?.plain ? d : await api.lyrics(base).catch(() => null);
        if (cancel) return;
        if (d && (d.synced || d.plain)) {
          commit(d);
          return;
        }
        if (!cancel && !cached?.synced && !cached?.plain) setLyricState({ status: 'none', synced: [], plain: [] });
      } catch {
        if (!cancel) setLyricState({ status: 'none', synced: [], plain: [] });
      }
    })();

    return () => { cancel = true; };
  }, [open, track?.id, track?.artist, track?.title, inLibrary]);

  const translationKey = JSON.stringify((lyricState.synced.length ? lyricState.synced.map(line => line.text) : lyricState.plain));
  useEffect(() => {
    if (!translate || !open || lyricState.status !== 'ok' || !track?.id) return;
    const entry = lyricsCache.get(track.id);
    if (entry?.lyrics !== lyricState) return;
    const saved = entry.translations.get(entry.language);
    if (saved?.sourceText === translationKey) {
      setTranslationState(saved);
      return;
    }
    setTranslationState({ status: 'idle' });
    let cancelled = false;
    const controller = new AbortController();
    (async () => {
      const existing = await offline.getLyrics(track.id).catch(() => null);
      // Use the displayed text as the authority, including when sync data improved.
      const record = { plain: lyricState.plain.join('\n'), synced: lyricState.synced.map(line => `[${Math.floor(line.t / 60)}:${(line.t % 60).toFixed(3)}]${line.text}`).join('\n'), translation: existing?.translation };
      if (cancelled) return;
      setTranslationState({ status: 'loading' });
      try {
        const translation = await translateRecord(record, api, controller.signal);
        if (cancelled) return;
        // The translation service chooses the target from the source text.
        if (translation.status==='ready' && !translation.upgradePending) {
          entry.language=translation.targetLanguage;
          entry.translations.set(entry.language,translation);
        }
        setTranslationState(translation);
        await offline.saveLyrics(track.id, { translation });
      } catch {
        if (!cancelled) setTranslationState({ status: 'unavailable' });
      }
    })();
    return () => { cancelled = true; controller.abort(); };
  }, [open, track?.id, lyricState, translationKey, lyricsCache, translate]);

  const translationStatus = translationState.status === 'ready'
    ? `Traducción automática · ${translationState.targetLanguage === 'es' ? 'Español' : 'English'}`
    : translationState.status === 'loading' || translationState.status === 'idle' ? 'Preparando traducción…'
      : translationState.status === 'unsupported' ? 'Traducción disponible para letras en inglés y español.'
        : 'Traducción temporalmente no disponible.';
  return {lyricState,translationState,translationStatus};
}
