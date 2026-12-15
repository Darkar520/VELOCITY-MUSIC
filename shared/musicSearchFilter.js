// Pure, language-independent musical search filter and chip normalizer.
// Shared between backend (/api/search/ytm, /more, /suggestions) and frontend
// (defensive normalization) so non-musical entities (videos, episodes, podcasts,
// user profiles) can never leak into Velocity Music's search experience.

export const MUSIC_ENTITY_TYPES = new Set(['artist', 'song', 'album', 'playlist']);
export const EXCLUDED_ENTITY_TYPES = new Set(['video', 'episode', 'podcast', 'profile']);
export const CANONICAL_CHIP_ORDER = ['artists', 'songs', 'albums', 'playlists'];

export const CANONICAL_CHIP_LABELS = Object.freeze({
  artists: 'Artistas',
  songs: 'Canciones',
  albums: 'Álbumes',
  playlists: 'Listas',
});

const PLAYLIST_VARIANT_LABELS = Object.freeze({
  community: 'Comunidad',
  featured: 'Destacadas',
  all: 'Listas',
});

const PROTO_FILTER_FIELDS = Object.freeze({
  1: 'songs',
  2: 'videos',
  3: 'albums',
  4: 'artists',
  5: 'playlists',
  7: 'featured_playlists',
  8: 'community_playlists',
  9: 'episodes',
  10: 'podcasts',
  11: 'profiles',
});

const EXCLUDED_CHIP_KINDS = new Set(['videos', 'episodes', 'podcasts', 'profiles']);

const LABEL_FALLBACK_MAP = new Map([
  // Excluded (es / en)
  ['videos', 'videos'],
  ['video', 'videos'],
  ['episodios', 'episodes'],
  ['episodio', 'episodes'],
  ['episodes', 'episodes'],
  ['episode', 'episodes'],
  ['podcasts', 'podcasts'],
  ['podcast', 'podcasts'],
  ['perfiles', 'profiles'],
  ['perfil', 'profiles'],
  ['profiles', 'profiles'],
  ['profile', 'profiles'],
  // Musical (es / en)
  ['artistas', 'artists'],
  ['artista', 'artists'],
  ['artists', 'artists'],
  ['artist', 'artists'],
  ['canciones', 'songs'],
  ['cancion', 'songs'],
  ['songs', 'songs'],
  ['song', 'songs'],
  ['albumes', 'albums'],
  ['album', 'albums'],
  ['albums', 'albums'],
  ['discos', 'albums'],
  ['listas', 'playlists'],
  ['lista', 'playlists'],
  ['listas de reproduccion', 'playlists'],
  ['playlists', 'playlists'],
  ['playlist', 'playlists'],
  ['listas de reproduccion destacadas', 'featured_playlists'],
  ['listas destacadas', 'featured_playlists'],
  ['featured playlists', 'featured_playlists'],
  ['destacadas', 'featured_playlists'],
  ['listas de la comunidad', 'community_playlists'],
  ['community playlists', 'community_playlists'],
  ['comunidad', 'community_playlists'],
]);

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeBase64Bytes(token) {
  if (typeof token !== 'string' || !token) return null;
  let raw = token.trim();
  try { raw = decodeURIComponent(raw); } catch { /* keep raw */ }
  const normalized = raw.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + '='.repeat(4 - pad);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(padded)) return null;
  try {
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function readVarint(bytes, start) {
  let value = 0;
  let shift = 0;
  let pos = start;
  while (pos < bytes.length && shift <= 28) {
    const byte = bytes[pos++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: value >>> 0, next: pos };
    shift += 7;
  }
  return null;
}

function skipWireValue(bytes, pos, wireType) {
  if (wireType === 0) {
    let cursor = pos;
    let count = 0;
    while (cursor < bytes.length && count < 10) {
      const byte = bytes[cursor++];
      count += 1;
      if ((byte & 0x80) === 0) return cursor;
    }
    return null;
  }
  if (wireType === 1) return pos + 8 <= bytes.length ? pos + 8 : null;
  if (wireType === 2) {
    const len = readVarint(bytes, pos);
    if (!len) return null;
    const end = len.next + len.value;
    return end <= bytes.length ? end : null;
  }
  if (wireType === 5) return pos + 4 <= bytes.length ? pos + 4 : null;
  return null;
}

function findLengthDelimitedField(bytes, targetField) {
  let pos = 0;
  while (pos < bytes.length) {
    const tag = readVarint(bytes, pos);
    if (!tag) return null;
    const field = tag.value >>> 3;
    const wireType = tag.value & 7;
    if (field === targetField && wireType === 2) {
      const len = readVarint(bytes, tag.next);
      if (!len) return null;
      const end = len.next + len.value;
      if (end > bytes.length) return null;
      return bytes.subarray(len.next, end);
    }
    const next = skipWireValue(bytes, tag.next, wireType);
    if (next == null) return null;
    pos = next;
  }
  return null;
}

/**
 * Classifies an Innertube search `params` token structurally by decoding its
 * protobuf filter message (field 2 → field 17). Language-independent.
 * Returns raw kind ('artists'|'songs'|'albums'|'playlists'|'featured_playlists'|
 * 'community_playlists'|'videos'|'episodes'|'podcasts'|'profiles') or null.
 */
export function classifyChipParams(params) {
  const bytes = decodeBase64Bytes(params);
  if (bytes) {
    const outer = findLengthDelimitedField(bytes, 2);
    const filter = outer && findLengthDelimitedField(outer, 17);
    if (filter) {
      let pos = 0;
      while (pos < filter.length) {
        const tag = readVarint(filter, pos);
        if (!tag) break;
        const field = tag.value >>> 3;
        const wireType = tag.value & 7;
        if (wireType === 0) {
          const val = readVarint(filter, tag.next);
          if (!val) break;
          if (val.value === 1 && PROTO_FILTER_FIELDS[field]) {
            return PROTO_FILTER_FIELDS[field];
          }
          pos = val.next;
        } else {
          const next = skipWireValue(filter, tag.next, wireType);
          if (next == null) break;
          pos = next;
        }
      }
    }
  }
  const simple = normalizeText(params);
  if (LABEL_FALLBACK_MAP.has(simple)) return LABEL_FALLBACK_MAP.get(simple);
  return null;
}

/**
 * Classifies a chip structurally by `params` first, with normalized es/en label
 * fallback for synthetic/selected chips without protobuf params.
 * Returns raw kind or null if unrecognized.
 */
export function classifyRawChip(chip) {
  if (!chip || typeof chip !== 'object') return null;
  const byParams = classifyChipParams(chip.params);
  if (byParams) return byParams;
  if (chip.kind && (CANONICAL_CHIP_ORDER.includes(chip.kind) || EXCLUDED_CHIP_KINDS.has(chip.kind))) {
    return chip.kind;
  }
  const label = normalizeText(chip.label);
  return LABEL_FALLBACK_MAP.get(label) || null;
}

/**
 * Classifies a chip into one of the 4 canonical musical categories
 * ('artists' | 'songs' | 'albums' | 'playlists') or null if excluded/unknown.
 */
export function classifyMusicChip(chip) {
  const raw = classifyRawChip(chip);
  if (!raw || EXCLUDED_CHIP_KINDS.has(raw)) return null;
  if (raw === 'featured_playlists' || raw === 'community_playlists') return 'playlists';
  return CANONICAL_CHIP_ORDER.includes(raw) ? raw : null;
}

export function isMusicEntity(item) {
  return Boolean(item && typeof item === 'object' && MUSIC_ENTITY_TYPES.has(item.type));
}

export function isMusicSuggestion(item) {
  if (!item || typeof item !== 'object') return false;
  return item.type === 'query' || item.type === 'history' || MUSIC_ENTITY_TYPES.has(item.type);
}

/**
 * Filters out non-musical chips (Videos, Episodes, Podcasts, Profiles), unifies
 * community + featured playlists into a single concise 'Listas' chip (preserving
 * variants for optional secondary switching inside the Listas view), and sorts
 * deterministically: Artistas → Canciones → Álbumes → Listas.
 */
export function normalizeMusicChips(rawChips = []) {
  if (!Array.isArray(rawChips) || !rawChips.length) return [];
  const buckets = {
    artists: null,
    songs: null,
    albums: null,
    playlists: [],
  };

  for (const chip of rawChips) {
    if (!chip || typeof chip !== 'object') continue;
    const raw = classifyRawChip(chip);
    if (!raw || EXCLUDED_CHIP_KINDS.has(raw)) continue;

    if (raw === 'featured_playlists' || raw === 'community_playlists' || raw === 'playlists') {
      // Preserve pre-normalized variants if chip was already passed through normalizeMusicChips.
      if (Array.isArray(chip.variants) && chip.variants.length) {
        for (const variant of chip.variants) {
          if (!variant || typeof variant !== 'object') continue;
          const vKind = variant.variant === 'featured' || variant.variant === 'community' ? variant.variant : 'all';
          if (!buckets.playlists.some(entry => entry.variant === vKind && entry.params === (variant.params || ''))) {
            buckets.playlists.push({
              variant: vKind,
              label: PLAYLIST_VARIANT_LABELS[vKind],
              params: variant.params || '',
              selected: Boolean(variant.selected),
            });
          }
        }
        continue;
      }
      const variant = raw === 'featured_playlists' || chip.variant === 'featured'
        ? 'featured'
        : raw === 'community_playlists' || chip.variant === 'community'
          ? 'community'
          : 'all';
      if (!buckets.playlists.some(entry => entry.variant === variant)) {
        buckets.playlists.push({
          variant,
          label: PLAYLIST_VARIANT_LABELS[variant],
          params: chip.params || '',
          selected: Boolean(chip.selected),
        });
      }
      continue;
    }

    if (!buckets[raw]) {
      buckets[raw] = {
        kind: raw,
        label: CANONICAL_CHIP_LABELS[raw],
        params: chip.params || '',
        selected: Boolean(chip.selected),
      };
    } else if (chip.selected) {
      buckets[raw] = {
        ...buckets[raw],
        params: chip.params || buckets[raw].params,
        selected: true,
      };
    }
  }

  const normalized = [];
  for (const kind of CANONICAL_CHIP_ORDER) {
    if (kind !== 'playlists') {
      if (buckets[kind]) normalized.push(buckets[kind]);
      continue;
    }
    const entries = buckets.playlists;
    if (!entries.length) continue;
    // Order variants cleanly: community first (more query-specific), then featured (editorial).
    const variantRank = { community: 0, featured: 1, all: 2 };
    entries.sort((a, b) => (variantRank[a.variant] ?? 9) - (variantRank[b.variant] ?? 9));
    const selectedEntry = entries.find(e => e.selected);
    const primary = selectedEntry || entries[0];
    const chip = {
      kind: 'playlists',
      label: CANONICAL_CHIP_LABELS.playlists,
      params: primary.params,
      selected: Boolean(selectedEntry),
    };
    if (entries.length > 1) chip.variants = entries;
    else if (primary.variant !== 'all') chip.variant = primary.variant;
    normalized.push(chip);
  }
  return normalized;
}

export function filterMusicSuggestions(items = []) {
  if (!Array.isArray(items)) return [];
  return items.filter(isMusicSuggestion);
}

/**
 * Filters a parsed YTM search / continuation page to contain strictly musical
 * chips and musical blocks ('artist', 'song', 'album', 'playlist').
 * If a TopResult card (`type === 'top'`) has a non-musical entity (e.g. a music
 * video or podcast episode), the non-musical hero is stripped (with its raw
 * title recorded in `droppedTopTitle` only when needed for smart promotion in
 * the UI) while preserving any valid musical sub-items.
 */
export function filterMusicSearchResult(page) {
  if (!page || typeof page !== 'object') {
    return { chips: [], blocks: [], correction: null, continuation: null };
  }
  const chips = normalizeMusicChips(page.chips || []);
  const blocks = [];
  let droppedTopTitle = null;

  for (const block of Array.isArray(page.blocks) ? page.blocks : []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'top') {
      const items = (Array.isArray(block.items) ? block.items : []).filter(isMusicEntity);
      if (isMusicEntity(block.entity)) {
        blocks.push({ ...block, items });
      } else {
        if (block.entity?.title && !droppedTopTitle) droppedTopTitle = block.entity.title;
        blocks.push(...items);
      }
      continue;
    }
    if (block.type === 'shelf') {
      const shelfKind = classifyChipParams(block.params);
      if (shelfKind && EXCLUDED_CHIP_KINDS.has(shelfKind)) continue;
      if (typeof block.browseId === 'string' && block.browseId.startsWith('MPSP')) continue;
      const items = (Array.isArray(block.items) ? block.items : []).filter(isMusicEntity);
      if (items.length) blocks.push({ ...block, items });
      continue;
    }
    if (isMusicEntity(block)) blocks.push(block);
  }

  return {
    ...page,
    chips,
    blocks,
    ...(droppedTopTitle ? { droppedTopTitle } : {}),
  };
}
