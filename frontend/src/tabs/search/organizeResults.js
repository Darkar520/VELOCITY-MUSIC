import {
  classifyChipParams,
  filterMusicSearchResult,
  isMusicEntity,
} from '../../../../shared/musicSearchFilter.js';

const ALL_SONGS_LIMIT = 8;

const TYPE_LABELS = Object.freeze({
  artist: 'Artista',
  song: 'Canción',
  album: 'Álbum',
  playlist: 'Lista',
});

const STRIP_LEADING_KIND = Object.freeze({
  artist: /^(artista|artist)$/i,
  song: /^(canci[oó]n|song)$/i,
  album: /^([aá]lbum|album)$/i,
  playlist: /^(lista de reproducci[oó]n|lista|playlist)$/i,
});

function norm(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function parseHexRgb(hex) {
  if (typeof hex !== 'string') return null;
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return null;
}

function relativeLuminance([r, g, b]) {
  const linear = (channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

/**
 * Picks high-contrast ink ('#04060a' or '#ffffff') against an accent color
 * using WCAG 2.1 relative luminance so active chips and primary CTAs meet AA
 * across every Velocity theme (emerald, neonBlue, neonPurple, mono, crimson...).
 */
export function accentInk(hex) {
  const rgb = parseHexRgb(hex);
  if (!rgb) return '#04060a';
  const lum = relativeLuminance(rgb);
  const darkContrast = (lum + 0.05) / (0.0029 + 0.05);
  const lightContrast = (1.0 + 0.05) / (lum + 0.05);
  return darkContrast >= lightContrast ? '#04060a' : '#ffffff';
}

export function artistInitials(name) {
  const words = String(name || '')
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .trim()
    .split(/[\s-]+/)
    .filter(Boolean);
  if (!words.length) return '';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

export function entityTypeLabel(type) {
  return TYPE_LABELS[type] || '';
}

export function cleanEntitySubtitle(item, { stripKind = true } = {}) {
  if (!item || typeof item !== 'object') return '';
  const rawParts = String(item.subtitle || '')
    .split(/[•·]/)
    .map(part => part.replace(/\u00a0/g, ' ').trim())
    .filter(Boolean);
  if (!rawParts.length) {
    return item.artist || TYPE_LABELS[item.type] || '';
  }
  const matcher = stripKind ? STRIP_LEADING_KIND[item.type] : null;
  const cleaned = matcher && rawParts.length > 1 && matcher.test(rawParts[0])
    ? rawParts.slice(1)
    : rawParts;
  return cleaned.join(' · ');
}

function itemKey(item) {
  if (!item) return '';
  if (item.type === 'artist') return `artist:${item.artistId || norm(item.title)}`;
  if (item.type === 'song') return `song:${item.id || norm(item.title)}`;
  if (item.type === 'album') return `album:${item.albumId || norm(item.title)}`;
  if (item.type === 'playlist') return `playlist:${item.playlistId || norm(item.title)}`;
  return `${item.type}:${norm(item.title)}`;
}

function pushUnique(list, seen, item) {
  const key = itemKey(item);
  if (!key || seen.has(key)) return;
  seen.add(key);
  list.push(item);
}

function dominantType(items) {
  const counts = { artist: 0, song: 0, album: 0, playlist: 0 };
  for (const item of items) {
    if (counts[item?.type] != null) counts[item.type] += 1;
  }
  let best = null;
  let max = 0;
  for (const [type, count] of Object.entries(counts)) {
    if (count > max) {
      max = count;
      best = type;
    }
  }
  return best;
}

export function resolveActiveFilterKind(params, chips = [], blocks = []) {
  if (!params) return 'all';
  const matched = chips.find(
    c => c.params === params || c.variants?.some(v => v.params === params),
  );
  if (matched?.kind) return matched.kind;

  const byParam = classifyChipParams(params);
  if (byParam === 'featured_playlists' || byParam === 'community_playlists') return 'playlists';
  if (['artists', 'songs', 'albums', 'playlists'].includes(byParam)) return byParam;

  const selected = chips.find(c => c.selected);
  if (selected?.kind) return selected.kind;

  const flat = flattenMusicalBlocks(blocks);
  if (flat.length) {
    const types = new Set(flat.map(i => i.type));
    if (types.size === 1) {
      const only = [...types][0];
      if (only === 'artist') return 'artists';
      if (only === 'song') return 'songs';
      if (only === 'album') return 'albums';
      if (only === 'playlist') return 'playlists';
    }
  }
  return 'mixed';
}

export function flattenMusicalBlocks(blocks = []) {
  const out = [];
  const seen = new Set();
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'top') {
      if (isMusicEntity(block.entity)) pushUnique(out, seen, block.entity);
      for (const item of block.items || []) {
        if (isMusicEntity(item)) pushUnique(out, seen, item);
      }
      continue;
    }
    if (block.type === 'shelf') {
      for (const item of block.items || []) {
        if (isMusicEntity(item)) pushUnique(out, seen, item);
      }
      continue;
    }
    if (isMusicEntity(block)) pushUnique(out, seen, block);
  }
  return out;
}

/**
 * Organizes the 'Todo' view into a deterministic, musical-only hierarchy:
 *   1. TopResult (valid musical entity or promoted exact song match)
 *   2. Artistas (always before Canciones, Álbumes and Listas; deduplicated vs Hero)
 *   3. Canciones (deduplicated vs Hero & Hero sub-items)
 *   4. Álbumes
 *   5. Listas
 */
export function organizeAllView(rawData, { expanded = false } = {}) {
  const data = filterMusicSearchResult(rawData);
  const chips = data.chips || [];
  let top = null;
  const artists = [];
  const songs = [];
  const albums = [];
  const playlists = [];
  const seen = new Set();

  const sectionLinks = {
    artists: null,
    songs: null,
    albums: null,
    playlists: null,
  };

  for (const chip of chips) {
    if (chip.kind && chip.params && !sectionLinks[chip.kind]) {
      sectionLinks[chip.kind] = { params: chip.params, browseId: null, title: chip.label };
    }
  }

  const bucketFor = (type) => (
    type === 'artist' ? artists
      : type === 'song' ? songs
      : type === 'album' ? albums
      : type === 'playlist' ? playlists
      : null
  );

  for (const block of data.blocks) {
    if (block.type === 'top') {
      if (!top && isMusicEntity(block.entity) && block.entity.type !== 'playlist') {
        const subItems = [];
        const subSeen = new Set([itemKey(block.entity)]);
        for (const sub of block.items || []) {
          if (sub.type === 'playlist') pushUnique(playlists, seen, sub);
          else if (isMusicEntity(sub)) pushUnique(subItems, subSeen, sub);
        }
        top = { ...block, items: subItems };
      } else {
        if (isMusicEntity(block.entity)) {
          const target = bucketFor(block.entity.type);
          if (target) pushUnique(target, seen, block.entity);
        }
        for (const sub of block.items || []) {
          if (isMusicEntity(sub)) {
            const target = bucketFor(sub.type);
            if (target) pushUnique(target, seen, sub);
          }
        }
      }
      continue;
    }
    if (block.type === 'shelf') {
      const items = (block.items || []).filter(isMusicEntity);
      if (!items.length) continue;
      const dom = dominantType(items);
      const sectionKey = dom === 'artist' ? 'artists'
        : dom === 'song' ? 'songs'
        : dom === 'album' ? 'albums'
        : dom === 'playlist' ? 'playlists' : null;
      if (sectionKey && (block.params || block.browseId) && !sectionLinks[sectionKey]) {
        sectionLinks[sectionKey] = {
          params: block.params || '',
          browseId: block.browseId || '',
          title: block.title || '',
        };
      }
      for (const item of items) {
        const target = bucketFor(item.type);
        if (target) pushUnique(target, seen, item);
      }
      continue;
    }
    if (isMusicEntity(block)) {
      const target = bucketFor(block.type);
      if (target) pushUnique(target, seen, block);
    }
  }

  // If YTM returned a non-musical TopResult (e.g. official music video for a
  // song query like "Kanye west out of my mind"), promote the exact official
  // song match into a clean musical Hero card when additional songs remain for
  // the Canciones list below.
  if (!top && data.droppedTopTitle && songs.length >= 2) {
    const wanted = norm(data.droppedTopTitle);
    const matchIndex = songs.findIndex(s => {
      const candidate = norm(s.title);
      return candidate === wanted || (wanted.length >= 4 && candidate.includes(wanted));
    });
    if (matchIndex >= 0) {
      const [promoted] = songs.splice(matchIndex, 1);
      top = { type: 'top', entity: promoted, items: [], promoted: true };
    }
  }

  // Deduplicate Hero entity and Hero sub-items against the categorized sections.
  const heroKeys = new Set();
  if (top) {
    heroKeys.add(itemKey(top.entity));
    for (const sub of top.items || []) heroKeys.add(itemKey(sub));
  }
  const dedup = list => list.filter(item => !heroKeys.has(itemKey(item)));
  const cleanArtists = dedup(artists);
  const cleanSongs = dedup(songs);
  const cleanAlbums = dedup(albums);
  const cleanPlaylists = dedup(playlists);

  const visibleSongs = !expanded && cleanSongs.length > ALL_SONGS_LIMIT && sectionLinks.songs?.params
    ? cleanSongs.slice(0, ALL_SONGS_LIMIT)
    : cleanSongs;

  const isEmpty = !top && !cleanArtists.length && !visibleSongs.length && !cleanAlbums.length && !cleanPlaylists.length;

  return {
    top,
    artists: cleanArtists,
    songs: visibleSongs,
    totalSongs: cleanSongs.length,
    albums: cleanAlbums,
    playlists: cleanPlaylists,
    sectionLinks,
    isEmpty,
  };
}
