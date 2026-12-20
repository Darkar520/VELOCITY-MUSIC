import { normalizeText } from './normalize.js';
import { RADIO_CONFIG, requestedRadioLength, scoreCandidate } from './radioCohesion.js';
import { officialSong, validArtist } from './officialMusic.js';

const titleKey = t => normalizeText(t.title.replace(/\s*[(\[].*$/, '')) || normalizeText(t.title);
const compare = (a,b) => b.score - a.score || a.song.id.localeCompare(b.song.id,'en');

// Freeze membership before loading secondary stations. An anchor can vote for
// a recording but cannot add its own artists to the original graph.
export function radioNeighborhood(seed, similar, related) {
  const members = new Map();
  function add(artist, relevance) {
    const id = artist.artistId;
    if (!validArtist(id) || !artist.name || (members.get(id)?.relevance || 0) >= relevance) return;
    members.set(id,{...artist,relevance,isSeed:id === seed.artistId});
  }
  for (const a of seed.artists) add(a,a.artistId === seed.artistId ? 1 : 0.9);
  for (const a of similar) add(a,0.8);
  for (const a of related.artists) add(a,0.8);
  for (const t of related.tracks.filter(officialSong)) for (const a of t.artists) add(a,0.55);
  return {seed,members,related:related.tracks};
}

function affinity(graph,song) {
  if (!officialSong(song) || song.source === 'soundcloud' || song.id === graph.seed.id ||
      titleKey(song) === titleKey(graph.seed)) return null;
  const matches = song.artists.map(a=>graph.members.get(a.artistId)).filter(Boolean);
  // A guest of a neighbor is not evidence for an unrelated lead artist.
  if (!graph.members.has(song.artistId) && !matches.some(m=>m.relevance >= 0.9)) return null;
  const best = matches.sort((a,b)=>b.relevance-a.relevance)[0];
  if (!best) return null;
  return scoreCandidate({neighbors:[best]}, {...song,artist:best.name}) + Math.min(2,matches.length-1)*12;
}

export function radioAnchors(graph, direct) {
  const recommended = new Set(graph.related.map(t=>t.id));
  const ranked = [];
  for (const song of direct) {
    const base = affinity(graph,song);
    if (base == null || !graph.members.has(song.artistId)) continue;
    if (graph.members.get(song.artistId).relevance < 0.8 && !recommended.has(song.id)) continue;
    ranked.push({song,score:base + (recommended.has(song.id) ? 45 : 0)});
  }
  const anchors = new Map();
  for (const {song} of ranked.sort(compare)) {
    if (!anchors.has(song.artistId)) anchors.set(song.artistId,song);
    if (anchors.size === 3) break;
  }
  return [...anchors.values()];
}

export function orderRecordingRadio(graph, direct, batches, limit, tuned = []) {
  const votes = new Map();
  [direct,graph.related,tuned,...batches].forEach((rows,source)=>{
    for (const song of rows) {
      const base = affinity(graph,song);
      if (base == null) continue;
      const item = votes.get(song.id) || {song,base,sources:new Set()};
      if (item.song.artistId !== song.artistId) continue;
      item.sources.add(source);
      votes.set(song.id,item);
    }
  });
  const pool = [];
  for (const {song,base,sources} of votes.values()) {
    const primary = sources.has(0);
    if (!primary && !sources.has(1) && !sources.has(2) && sources.size < 2 &&
        !song.artists.some(a=>graph.members.get(a.artistId)?.relevance >= 0.8)) continue;
    const score = base + (primary ? 48 : 0) + (sources.has(1) ? 32 : 0) +
      (sources.has(2) ? 95 : 0) + 35*(sources.size-1);
    pool.push({song,score});
  }
  pool.sort(compare);
  const counts = new Map(), titles = new Set(), out = [];
  let last = graph.seed.artistId;
  const cap = requestedRadioLength(limit);
  while (pool.length && out.length < cap) {
    const i = pool.findIndex(({song}) => song.artistId !== last &&
      (counts.get(song.artistId) || 0) < RADIO_CONFIG.MAX_PER_ARTIST && !titles.has(titleKey(song)));
    if (i < 0) break;
    const [{song,score}] = pool.splice(i,1);
    last = song.artistId;
    counts.set(last,(counts.get(last)||0)+1);
    titles.add(titleKey(song));
    out.push({...song,radioScore:score});
  }
  return out;
}
