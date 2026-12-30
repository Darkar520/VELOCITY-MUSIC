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

  return (id) => {
    const t = ctx.lookup(id) || null;
    if (!t) return { id, artistKey: '', tokens: new Set(), baseTitle: '', genres: new Set(), album: '', durationSeconds: 0, radioScore: NaN, recencyPenalty: 0, livePenalty: 0.4 };
    const { primary, tokens } = parseArtists(t.artist);
    const artistKey = primary ? artistIdentity(primary) : '';
    const genres = new Set();
    if (t.genre) genres.add(String(t.genre).toLowerCase());
    let artistGenresList = genresFor(t.artist);
    if (!artistGenresList.length) artistGenresList = genresFor(primary);
    for (const g of artistGenresList) genres.add(g);

    let recencyPenalty = 0;
    const pos = ctx.recentIds.indexOf(id);
    if (pos >= 0 && pos < 20) recencyPenalty += -3.5 * (1 - pos / 20);
    const stats = ctx.playStats[id] || {};
    if (Number.isFinite(stats.last)) {
      const age = ctx.now - stats.last;
      if (age >= 0) {
        if (age < 30 * 60_000) recencyPenalty += -6.0;
        else if (age < 4 * 3600_000) recencyPenalty += -3.0;
        else if (age < 24 * 3600_000) recencyPenalty += -1.2;
      }
    }
    recencyPenalty += -Math.min(2.0, Math.log1p(Math.max(0, stats.count || 0)) * 0.45);

    return {
      id,
      artistKey,
      tokens,
      baseTitle: titleKey(t.title),
      genres,
      album: String(t.album || ''),
      durationSeconds: Number.isFinite(t.durationSeconds) ? t.durationSeconds : 0,
      radioScore: Number.isFinite(t.radioScore) ? t.radioScore : NaN,
      recencyPenalty,
      livePenalty: isLiveOrRemix(t.title) ? -0.8 : 0.4,
    };
  };
}

function scoreCandidate(c, anchor, origin, history, distinctArtists) {
  let score = c.recencyPenalty + c.livePenalty;
  if (anchor) {
    if (c.genres.size && anchor.genres.size) {
      for (const g of c.genres) if (anchor.genres.has(g)) { score += 3.0; break; }
    }
    if (c.artistKey && anchor.artistKey && c.album && anchor.album && c.album !== 'Sencillo' && anchor.album !== 'Sencillo' && c.album === anchor.album) {
      score += 0.5;
    }
    if (Number.isFinite(c.radioScore)) score += 2.0 * Math.max(0, Math.min(1, c.radioScore / 100));
    if (c.durationSeconds > 45 && anchor.durationSeconds > 45 && Math.abs(c.durationSeconds - anchor.durationSeconds) <= 90) score += 0.3;
    // Collaborator in common, without being the same primary artist.
    if (c.artistKey !== anchor.artistKey) {
      let collab = false;
      for (const tok of c.tokens) if (tok === anchor.artistKey || anchor.tokens.has(tok)) { collab = true; break; }
      if (!collab) for (const tok of anchor.tokens) if (tok === c.artistKey || c.tokens.has(tok)) { collab = true; break; }
      if (collab) score += 1.8;
    }
  }
  if (origin) {
    if (c.genres.size && origin.genres.size) {
      for (const g of c.genres) if (origin.genres.has(g)) { score += 1.5; break; }
    }
  }
  // Anti-redundancy against the played history (last entry = gap 1).
  const W = Math.min(4, Math.max(1, distinctArtists - 1));
  if (c.artistKey && history.length) {
    const last = history[history.length - 1];
    if (last.artistKey && last.artistKey === c.artistKey) {
      score += -100;
    } else {
      const limit = Math.min(W, history.length);
      for (let i = 0; i < limit; i++) {
        const gap = i + 1;
        if (gap < 2) continue;
        const h = history[history.length - 1 - i];
        if (h.artistKey && h.artistKey === c.artistKey) { score += -12 / gap; break; }
      }
    }
  }
  if (c.baseTitle) {
    const limit = Math.min(15, history.length);
    for (let i = history.length - limit; i < history.length; i++) {
      if (history[i].baseTitle && history[i].baseTitle === c.baseTitle) { score += -50; break; }
    }
  }
  return score;
}

function pickFromWindow(window, ctx, anchor, origin, history, distinctArtists) {
  const scored = window.map(info => ({ info, score: scoreCandidate(info, anchor, origin, history, distinctArtists) }));
  scored.sort((a, b) => b.score - a.score);
  const K = Math.min(scored.length, Math.max(4, Math.min(10, Math.ceil(scored.length * 0.22))));
  const top = scored.slice(0, K);
  const maxScore = top[0].score;
  const weights = top.map(({ score }) => Math.exp((score - maxScore) / SOFTMAX_T));
  const total = weights.reduce((sum, w) => sum + w, 0);
  if (!(total > 0) || !Number.isFinite(total)) return top[0].info;
  const r = ctx.rng() * total;
  let acc = 0;
  for (let i = 0; i < top.length; i++) {
    acc += weights[i];
    if (r < acc) return top[i].info;
  }
  return top[top.length - 1].info;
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

  const runPhase = (ids) => {
    const remaining = [...ids];
    while (remaining.length) {
      const windowIds = remaining.slice(0, WINDOW);
      const window = windowIds.map(id => infoById.get(id));
      const picked = pickFromWindow(window, c, anchor, originInfo, history, distinctArtists);
      const idx = remaining.indexOf(picked.id);
      if (idx >= 0) remaining.splice(idx, 1);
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
  runPhase(shuffledUnplayed);
  runPhase(recycled);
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
