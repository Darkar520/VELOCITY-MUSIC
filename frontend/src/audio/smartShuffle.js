import { titleKey } from '../feed/seededMix.js';
import { artistGenres, artistIdentity } from '../feed/tasteProfile.js';
import { isLiveOrRemix } from '../radioNext.js';

const WINDOW = 150;
const SOFTMAX_T = 1.6;

function normCtx(ctx = {}) {
  const c = ctx || {};
  return {
    lookup: typeof c.lookup === 'function' ? c.lookup : () => null,
    shuffleHistory: Array.isArray(c.shuffleHistory) ? c.shuffleHistory : [],
    recentIds: Array.isArray(c.recentIds) ? c.recentIds : [],
    playStats: c.playStats && typeof c.playStats === 'object' ? c.playStats : {},
    stationSeeds: Array.isArray(c.stationSeeds) ? c.stationSeeds : [],
    prefs: c.prefs ?? null,
    now: Number.isFinite(c.now) ? c.now : Date.now(),
    rng: typeof c.rng === 'function' ? c.rng : Math.random,
  };
}

// Primary artist is the segment before feat./ft./, / & / " x ".
function parseArtists(artist) {
  const raw = String(artist || '');
  if (!raw.trim()) return { primary: '', tokens: new Set() };
  const parts = raw.split(/\s*,\s*|\s*&\s*|\s*\(\s*(?:feat|ft)\b\.?\s*|\s+(?:feat|ft)\b\.?\s+|\s+(?:x|and)\s+/i)
    .map(s => s.replace(/^\(|\)$/g, '').trim()).filter(Boolean);
  const primary = parts[0] || '';
  const tokens = new Set();
  for (let i = 1; i < parts.length; i++) {
    const id = artistIdentity(parts[i]);
    if (id) tokens.add(id);
  }
  return { primary, tokens };
}

function makePrecomputer(ctx) {
  const recentRank = new Map();
  const recentLimit = Math.min(20, ctx.recentIds.length);
  for (let i = 0; i < recentLimit; i++) {
    if (!recentRank.has(ctx.recentIds[i])) recentRank.set(ctx.recentIds[i], i);
  }
  const artistCache = new Map();
  const genreCache = new Map();
  const genresFor = (primary) => {
    const key = artistIdentity(primary);
    if (!key) return [];
    if (genreCache.has(key)) return genreCache.get(key);
    let result = [];
    try {
      result = artistGenres(primary, ctx.prefs).map(g => String(g?.label || g).toLowerCase()).filter(Boolean);
    } catch { result = []; }
    genreCache.set(key, result);
    return result;
  };
  const emptyInfo = (id) => ({
    id, artistKey: '', tokens: new Set(), tokensList: [], baseTitle: '',
    genres: new Set(), genresList: [], album: '', durationSeconds: 0, radioScore: NaN, baseScore: 0.4,
  });

  return (id) => {
    const t = ctx.lookup(id) || null;
    if (!t) return emptyInfo(id);
    const rawArtist = String(t.artist || '');
    let artistMeta = artistCache.get(rawArtist);
    if (!artistMeta) {
      const { primary, tokens } = parseArtists(rawArtist);
      const artistKey = primary ? artistIdentity(primary) : '';
      let artistGenresList = genresFor(rawArtist);
      if (!artistGenresList.length) artistGenresList = genresFor(primary);
      artistMeta = { artistKey, tokens, tokensList: [...tokens], artistGenresList };
      artistCache.set(rawArtist, artistMeta);
    }
    const { artistKey, tokens, tokensList, artistGenresList } = artistMeta;
    const genres = new Set(artistGenresList);
    if (t.genre) genres.add(String(t.genre).toLowerCase());
    const genresList = [...genres];

    let recencyPenalty = 0;
    const pos = recentRank.get(id);
    if (pos !== undefined) recencyPenalty += -3.5 * (1 - pos / 20);
    const stats = ctx.playStats[id] || {};
    if (Number.isFinite(stats.last)) {
      const age = ctx.now - stats.last;
      if (age >= 0) {
        if (age < 30 * 60_000) recencyPenalty += -6.0;
        else if (age < 4 * 3600_000) recencyPenalty += -3.0;
        else if (age < 24 * 3600_000) recencyPenalty += -1.2;
      }
    }
    if (stats.count > 0) recencyPenalty += -Math.min(2.0, Math.log1p(stats.count) * 0.45);

    const livePenalty = isLiveOrRemix(t.title) ? -0.8 : 0.4;
    return {
      id,
      artistKey,
      tokens,
      tokensList,
      baseTitle: titleKey(t.title),
      genres,
      genresList,
      album: String(t.album || ''),
      durationSeconds: Number.isFinite(t.durationSeconds) ? t.durationSeconds : 0,
      radioScore: Number.isFinite(t.radioScore) ? t.radioScore : NaN,
      baseScore: recencyPenalty + livePenalty,
    };
  };
}

function scoreCandidate(c, anchor, origin, artistPenalties, recentTitles) {
  let score = c.baseScore;
  const gList = c.genresList;
  if (anchor) {
    if (gList.length && anchor.genres.size) {
      for (let i = 0; i < gList.length; i++) {
        if (anchor.genres.has(gList[i])) { score += 3.0; break; }
      }
    }
    if (c.artistKey && anchor.artistKey && c.album && anchor.album && c.album !== 'Sencillo' && anchor.album !== 'Sencillo' && c.album === anchor.album) {
      score += 0.5;
    }
    if (Number.isFinite(c.radioScore)) score += 2.0 * Math.max(0, Math.min(1, c.radioScore / 100));
    if (c.durationSeconds > 45 && anchor.durationSeconds > 45 && Math.abs(c.durationSeconds - anchor.durationSeconds) <= 90) score += 0.3;
    // Collaborator in common, without being the same primary artist.
    if (c.artistKey !== anchor.artistKey && (c.tokensList.length || anchor.tokensList.length)) {
      let collab = false;
      for (let i = 0; i < c.tokensList.length; i++) {
        const tok = c.tokensList[i];
        if (tok === anchor.artistKey || anchor.tokens.has(tok)) { collab = true; break; }
      }
      if (!collab) {
        for (let i = 0; i < anchor.tokensList.length; i++) {
          const tok = anchor.tokensList[i];
          if (tok === c.artistKey || c.tokens.has(tok)) { collab = true; break; }
        }
      }
      if (collab) score += 1.8;
    }
  }
  if (origin && gList.length && origin.genres.size) {
    for (let i = 0; i < gList.length; i++) {
      if (origin.genres.has(gList[i])) { score += 1.5; break; }
    }
  }
  if (c.artistKey && artistPenalties.size) {
    const p = artistPenalties.get(c.artistKey);
    if (p !== undefined) score += p;
  }
  if (c.baseTitle && recentTitles.has(c.baseTitle)) score += -50;
  return score;
}

function pickFromWindow(remaining, limit, ctx, anchor, origin, history, distinctArtists) {
  const K = Math.min(limit, Math.max(4, Math.min(10, Math.ceil(limit * 0.22))));
  // Precompute anti-redundancy lookups once per step instead of per candidate.
  const artistPenalties = new Map();
  if (history.length) {
    const W = Math.min(4, Math.max(1, distinctArtists - 1));
    const lastKey = history[history.length - 1].artistKey;
    if (lastKey) artistPenalties.set(lastKey, -100);
    const gapLimit = Math.min(W, history.length);
    for (let i = 1; i < gapLimit; i++) {
      const key = history[history.length - 1 - i].artistKey;
      if (key && !artistPenalties.has(key)) artistPenalties.set(key, -12 / (i + 1));
    }
  }
  const recentTitles = new Set();
  const titleStart = Math.max(0, history.length - 15);
  for (let i = titleStart; i < history.length; i++) {
    if (history[i].baseTitle) recentTitles.add(history[i].baseTitle);
  }

  const top = [];
  for (let i = 0; i < limit; i++) {
    const info = remaining[i];
    const score = scoreCandidate(info, anchor, origin, artistPenalties, recentTitles);
    if (top.length === K && score <= top[K - 1].score) continue;
    let j = top.length;
    while (j > 0 && score > top[j - 1].score) j--;
    if (j < K) {
      top.splice(j, 0, { idx: i, info, score });
      if (top.length > K) top.pop();
    }
  }
  const maxScore = top[0].score;
  let total = 0;
  const weights = new Array(top.length);
  for (let i = 0; i < top.length; i++) {
    const w = Math.exp((top[i].score - maxScore) / SOFTMAX_T);
    weights[i] = w;
    total += w;
  }
  if (!(total > 0) || !Number.isFinite(total)) return top[0];
  const r = ctx.rng() * total;
  let acc = 0;
  for (let i = 0; i < top.length; i++) {
    acc += weights[i];
    if (r < acc) return top[i];
  }
  return top[top.length - 1];
}

export function buildSmartShuffleOrder(poolIds, currentId, ctx = {}) {
  if (!Array.isArray(poolIds) || !poolIds.length) return [];
  const c = normCtx(ctx);
  const seen = new Set();
  const candidates = [];
  for (const id of poolIds) {
    if (typeof id !== 'string' || !id || id === currentId || seen.has(id)) continue;
    seen.add(id);
    candidates.push(id);
  }
  if (!candidates.length) return [];

  const precompute = makePrecomputer(c);
  const infoById = new Map(candidates.map(id => [id, precompute(id)]));
  const currentInfo = currentId ? precompute(currentId) : null;
  const hasCurrentTrack = Boolean(currentId && c.lookup(currentId));
  const originId = c.stationSeeds[0] || null;
  const originInfo = originId ? precompute(originId) : (hasCurrentTrack ? currentInfo : null);

  const distinctArtists = new Set(candidates.map(id => infoById.get(id).artistKey).filter(Boolean)).size;

  const playedSet = new Set(c.shuffleHistory);
  const unplayed = candidates.filter(id => !playedSet.has(id));
  const historyIndex = new Map();
  c.shuffleHistory.forEach((id, i) => { if (!historyIndex.has(id)) historyIndex.set(id, i); });
  const recycled = candidates.filter(id => playedSet.has(id))
    .sort((a, b) => (historyIndex.get(a) ?? 0) - (historyIndex.get(b) ?? 0));

  const result = [];
  const history = hasCurrentTrack ? [currentInfo] : [];
  let anchor = hasCurrentTrack ? currentInfo : null;

  const runPhase = (ids, preserveOrder) => {
    const remaining = ids.map(id => infoById.get(id));
    while (remaining.length) {
      const limit = Math.min(WINDOW, remaining.length);
      const { idx, info: picked } = pickFromWindow(remaining, limit, c, anchor, originInfo, history, distinctArtists);
      if (!preserveOrder) {
        remaining[idx] = remaining[remaining.length - 1];
        remaining.pop();
      } else {
        remaining.splice(idx, 1);
      }
      result.push(picked.id);
      history.push(picked);
      anchor = picked;
    }
  };

  const shuffledUnplayed = [...unplayed];
  for (let i = shuffledUnplayed.length - 1; i > 0; i--) {
    const j = Math.floor(c.rng() * (i + 1));
    [shuffledUnplayed[i], shuffledUnplayed[j]] = [shuffledUnplayed[j], shuffledUnplayed[i]];
  }
  runPhase(shuffledUnplayed, false);
  runPhase(recycled, true);
  return result;
}

export function orderSmartShuffleTail(existingIds, newIds, ctx = {}) {
  if (!Array.isArray(newIds) || !newIds.length) return [];
  const existing = Array.isArray(existingIds) ? existingIds : [];
  const existingSet = new Set(existing);
  const seen = new Set();
  const filtered = [];
  for (const id of newIds) {
    if (typeof id !== 'string' || !id || existingSet.has(id) || seen.has(id)) continue;
    seen.add(id);
    filtered.push(id);
  }
  if (!filtered.length) return [];
  const lastId = existing.length ? existing[existing.length - 1] : null;
  const effectiveCtx = { ...(ctx || {}), shuffleHistory: [...((ctx?.shuffleHistory) || []), ...existing] };
  return buildSmartShuffleOrder(filtered, lastId, effectiveCtx);
}

export function buildNextShuffleCycle(allIds, lastPlayedId, ctx = {}) {
  if (!Array.isArray(allIds)) return [];
  const unique = [];
  const seen = new Set();
  for (const id of allIds) {
    if (typeof id !== 'string' || !id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const N = unique.length;
  if (N <= 1) return [];
  const c = normCtx(ctx);
  const K = Math.min(3, N - 1);
  const forbidden = new Set();
  if (lastPlayedId) forbidden.add(lastPlayedId);
  for (const id of c.shuffleHistory.slice(-K)) forbidden.add(id);
  const safeIds = unique.filter(id => id !== lastPlayedId && !forbidden.has(id));
  const riskyIds = unique.filter(id => id !== lastPlayedId && forbidden.has(id));
  const safeOrder = buildSmartShuffleOrder(safeIds, lastPlayedId, { ...c, shuffleHistory: [] });
  const riskyAnchor = safeOrder.length ? safeOrder[safeOrder.length - 1] : lastPlayedId;
  const riskyOrder = buildSmartShuffleOrder(riskyIds, riskyAnchor, { ...c, shuffleHistory: [] });
  const order = [...safeOrder, ...riskyOrder];
  if (lastPlayedId && seen.has(lastPlayedId)) order.push(lastPlayedId);
  return order;
}
