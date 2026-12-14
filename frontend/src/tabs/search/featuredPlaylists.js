import {useEffect, useMemo, useState} from 'react';
import {classifyChipParams} from '../../../../shared/musicSearchFilter.js';
import {api} from '../../api.js';

export const FEATURED_TITLE = 'Listas de reproducción destacadas';

// Preserve the upstream tokens for pagination, but expose only the editorial filter.
export function visibleChips(chips) {
  return chips.flatMap(chip => {
    if (chip.kind !== 'playlists') return [chip];
    const featured = chip.variants?.find(v => v.variant === 'featured') ||
      (classifyChipParams(chip.params) === 'featured_playlists' ? chip : null);
    return featured?.params
      ? [{kind:'playlists',label:'Listas',params:featured.params,selected:featured.selected}]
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

export function useFeaturedPlaylists(items, query, preview) {
  const plan = useMemo(() => {
    const terms = words(query);
    const matches = text => {
      const tokens = new Set(words(text));
      return terms.length > 0 && terms.every(term => tokens.has(term));
    };
    const direct = [], check = [];
    for (const item of items) {
      if (item.type !== 'playlist' || !item.playlistId || !editorial(item)) continue;
      if (preview?.includes(item) || matches(item.title)) direct.push(item);
      else if (check.length < 3) check.push(item);
    }
    return {direct, check, matches};
  }, [items, query, preview]);
  const [verified, setVerified] = useState(null);
  useEffect(() => {
    if (!plan.check.length) return;
    const controller = new AbortController();
    const {signal} = controller;
    // Never block the primary results or scan the whole catalog for one query.
    Promise.allSettled(plan.check.map(async item => {
      const {tracks} = await api.ytmPlaylist(item.playlistId, signal);
      return tracks.some(t => plan.matches([t.artist,t.title].join(' ')));
    })).then(results => {
      if (signal.aborted) return;
      const matches = plan.check.filter((_,i) => results[i].value === true);
      setVerified({plan, matches});
    });
    return () => controller.abort();
  }, [plan]);
  const ready = verified?.plan === plan;
  return {
    playlists:ready ? [...plan.direct,...verified.matches] : plan.direct,
    pending:!ready && plan.check.length > 0,
  };
}
