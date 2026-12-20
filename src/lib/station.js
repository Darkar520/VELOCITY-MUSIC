import { createHash } from 'node:crypto';

const key = t => t.title.toLowerCase().replace(/\s*[([][^]*$/, '').trim();
const official = t => t?.id && t.title && t.artist && t.artistId &&
  t.musicVideoType === 'MUSIC_VIDEO_TYPE_ATV' && Number.isFinite(t.radioScore);

// Keep manual order outside the selector. The queue tail is protected even
// when a small station must reuse a previously played recording.
export async function stationPage({ seeds, mode, pending = [], history = [], removed = [], skipped = [] }, radio) {
  const blocked = new Set([...seeds, ...pending, ...removed]);
  const recent = new Map(history.map((id,i) => [id,i]));
  const pool = new Map();
  const add = rows => {
    for (const t of rows) if (official(t) && !pool.has(t.id)) pool.set(t.id,t);
  };
  // An unavailable album cut must not invalidate the other collection anchors.
  const results = await Promise.allSettled([...new Set(seeds)].map(async id => radio(id,100,mode)));
  const pages = results.filter(r => r.status === 'fulfilled' && Array.isArray(r.value)).map(r => r.value);
  if (!pages.length) throw new Error('No station provider available');
  for (let i=0; i<100; i++) for (const page of pages) if (page[i]) add([page[i]]);
  const available = t => !blocked.has(t.id) && !recent.has(t.id);
  if (mode === 'all' && [...pool.values()].filter(available).length < 5 && pool.size) {
    const roots = [...pool.values()];
    const artists = new Set(roots.map(t => t.artistId));
    const anchor = roots[Math.floor(history.length / 5) % roots.length];
    // Never recursively follow the last recommendation's neighborhood.
    const extra = await Promise.resolve().then(()=>radio(anchor.id,100,mode)).catch(() => []);
    add(extra.filter(t => artists.has(t.artistId)));
  }
  const tail = [...history.slice(-10), ...pending].map(id=>pool.get(id)).filter(Boolean);
  const titles = new Set(tail.map(key));
  const skip = new Set(skipped);
  const candidates = [...pool.values()].filter(t=>!blocked.has(t.id));
  candidates.sort((a,b) => Number(skip.has(a.id)) - Number(skip.has(b.id))
    || (recent.get(a.id) ?? -1) - (recent.get(b.id) ?? -1));
  const tracks = [];
  let last = tail.at(-1)?.artistId;
  while (tracks.length < 12) {
    const options = candidates.filter(t=>!titles.has(key(t)));
    if (!options.length) break;
    const unseen = options.filter(available);
    const eligible = unseen.length ? unseen : options;
    const preferred = eligible.filter(t=>!skip.has(t.id));
    const group = preferred.length ? preferred : eligible;
    const alternate = group.filter(t=>t.artistId !== last);
    const choice = alternate.length ? alternate : group;
    const t = choice.find(t=>tail.slice(-10).filter(x=>x.artistId===t.artistId).length < 5) || choice[0];
    titles.add(key(t));
    tracks.push(t);
    tail.push(t);
    last = t.artistId;
  }
  // With fewer than eleven recordings, relax only the history window.
  if (!tracks.length && candidates.length) {
    const future = new Set(pending.map(id=>pool.get(id)).filter(Boolean).map(key));
    const oldest = candidates.find(t=>t.id!==history.at(-1) && !future.has(key(t)));
    if (oldest) tracks.push(oldest);
  }
  const batch = createHash('sha256').update(JSON.stringify([history.slice(-10),pending,tracks.map(t=>t.id)])).digest('hex').slice(0,24);
  return {batch,tracks,exhausted:!tracks.length};
}
