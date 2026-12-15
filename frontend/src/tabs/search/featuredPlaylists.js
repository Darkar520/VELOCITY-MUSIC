import {useEffect, useMemo, useState} from 'react';
import {classifyChipParams} from '../../../../shared/musicSearchFilter.js';
import {api} from '../../api.js';

export const FEATURED_TITLE = 'Listas de reproducción destacadas';

// Preserve the upstream tokens for pagination, but expose only the editorial filter.
export function visibleChips(chips) {
  return chips.flatMap(chip => {
    if (chip.kind !== 'playlists') return [chip];
    const featured = chip.variants?.find(v => v.variant === 'featured') ||
      (chip.variant === 'featured' || classifyChipParams(chip.params) === 'featured_playlists' ? chip : null);
    return featured && (featured.params || featured.selected)
      ? [{kind:'playlists',label:'Listas',params:featured.params || '',selected:Boolean(featured.selected)}]
      : [];
  });
}

const words = text => String(text || '').normalize('NFD').replace(/\p{M}/gu,'')
  .toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

function editorial(item) {
  // Mixed shelves can include user playlists even when their titles match exactly.
  return /^RDCLAK/.test(item.playlistId) ||
    (!item.artist && item.subtitle?.split(/[•·]/).some(part => part.trim() === 'YouTube Music'));
}

export function useFeaturedPlaylists(items, query, preview, recordingId) {
  const queryTerms = useMemo(() => words(query), [query]);
  const queryKey = queryTerms.join(' ');
  const [cache, setCache] = useState(() => ({queryKey: '', map: new Map()}));
  const activeMap = cache.queryKey === queryKey ? cache.map : null;

  const plan = useMemo(() => {
    const matches = text => {
      const tokens = new Set(words(text));
      return queryTerms.length > 0 && queryTerms.every(term => tokens.has(term));
    };
    const previewIds = new Set((preview || []).map(p => p?.playlistId).filter(Boolean));
    const checkedCount = activeMap ? activeMap.size : 0;
    const direct = [], check = [];
    for (const item of items) {
      if (item.type !== 'playlist' || !item.playlistId || !editorial(item)) continue;
      if (previewIds.has(item.playlistId) || matches(item.title)) {
        direct.push(item);
      } else if (activeMap?.has(item.playlistId)) {
        if (activeMap.get(item.playlistId)) direct.push(item);
      } else if (checkedCount + check.length < 3) {
        check.push(item);
      }
    }
    return {direct, check};
  }, [items, queryTerms, preview, activeMap]);

  const checkKey = plan.check.map(item => item.playlistId).join(',');

  useEffect(() => {
    if (!checkKey) return;
    const ids = checkKey.split(',');
    const terms = queryKey ? queryKey.split(' ') : [];
    const matches = text => {
      const tokens = new Set(words(text));
      return terms.length > 0 && terms.every(term => tokens.has(term));
    };
    const controller = new AbortController();
    const {signal} = controller;
    // Never block the primary results or scan the whole catalog for one query.
    Promise.allSettled(ids.map(async playlistId => {
      const {tracks} = await api.ytmPlaylist(playlistId, signal);
      // A corrected query may differ from the exact recording returned by Music.
      return (tracks || []).some(t => (recordingId && t.id === recordingId) ||
        matches([t.artist, t.title].join(' ')));
    })).then(results => {
      if (signal.aborted) return;
      setCache(prev => {
        const nextMap = prev.queryKey === queryKey ? new Map(prev.map) : new Map();
        ids.forEach((playlistId, i) => {
          nextMap.set(playlistId, results[i].value === true);
        });
        return {queryKey, map: nextMap};
      });
    });
    return () => controller.abort();
  }, [queryKey, checkKey, recordingId]);

  return {
    playlists: plan.direct,
    pending: plan.check.length > 0,
  };
}
