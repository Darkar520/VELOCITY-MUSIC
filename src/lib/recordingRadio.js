import { normalizeText } from './normalize.js';
import { excludeSoundCloud, requestedRadioLength } from './radioCohesion.js';

const artistKey = t => normalizeText(t.artist);
const titleKey = t => normalizeText(t.title).replace(/\s*[(\[].*$/, '').trim() || normalizeText(t.title);
const usable = t => t?.id && t.title && t.artist && !/^unknown$/i.test(t.artist) && !/^unknown$/i.test(t.title);

export function radioRows(rows, seedId) {
  const ids = new Set([seedId]), titles = new Set();
  return excludeSoundCloud(rows).filter(t => {
    if (!usable(t) || ids.has(t.id) || titles.has(titleKey(t))) return false;
    ids.add(t.id);
    titles.add(titleKey(t));
    return true;
  });
}

// A related recording is a stronger link than a matching word, a guest
// credit or a shared genre. Use independent first-hop artists for confirmation.
export function radioAnchors(direct) {
  const used = new Set();
  return direct.slice(0, 10).filter(t => {
    const artist = artistKey(t);
    if (used.has(artist)) return false;
    used.add(artist);
    return true;
  }).slice(0, 3);
}

export function orderRecordingRadio(seedId, direct, batches, limit) {
  const first = radioRows(direct, seedId);
  const linkedArtists = new Set(first.map(artistKey));
  const votes = new Map();
  const peerArtists = new Set();
  for (const rows of batches) {
    for (const [index, song] of radioRows(rows, seedId).entries()) {
      peerArtists.add(artistKey(song));
      const vote = votes.get(song.id) || { song, count:0, rank:index };
      vote.count++;
      vote.rank = Math.min(vote.rank, index);
      votes.set(song.id, vote);
    }
  }
  // Prefer the original neighborhood when there is sufficient overlap.
  // With little evidence (rare track or timeouts), trust the original order.
  const confirmed = first.filter(t => peerArtists.has(artistKey(t)) || votes.has(t.id));
  const confident = confirmed.length >= 8 && batches.filter(rows => rows?.length).length >= 2;
  const ranked = first.map((song, i) => {
    const supported = peerArtists.has(artistKey(song)) || votes.has(song.id);
    const penalty = confident && !supported && i > 0 ? first.length : 0;
    return {song, rank:i === 0 ? -Infinity : i + penalty - 2 * (votes.get(song.id)?.count || 0)};
  }).sort((a,b) => a.rank - b.rank).map(x => x.song);
  const tail = [...votes.values()]
    .filter(v => v.count >= 2 || linkedArtists.has(artistKey(v.song)))
    .sort((a,b) => b.count - a.count || a.rank - b.rank)
    .map(v => v.song);
  return radioRows([...ranked, ...tail], seedId).slice(0, requestedRadioLength(limit));
}
