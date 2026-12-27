import { encodeLocal } from '../storage.js';
import {genreArtists} from './tasteProfile.js';
import {prepareMix} from './deepMixes.js';

export const MIX_MIN = 50;
const textKey = value => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export const titleKey = value => textKey(String(value || '').replace(/\s*[([][^]*$/, '')) || textKey(value);
const artistIdentity = value => textKey(value).replace(/\s+/g, '');
export const uniqueSongs = tracks => {
  const ids = new Set(), titles = new Set();
  return (tracks || []).filter(t => {
    if (!t?.id || !t.title || !t.artist) return false;
    const key = titleKey(t.title);
    if (ids.has(t.id) || titles.has(key)) return false;
    ids.add(t.id); titles.add(key); return true;
  });
};

// Preserve the hit order. Only verified artist credits can extend it.
export async function buildArtistMix(item, initial, {artist,album,signal}) {
  const name=artistIdentity(item.title);
  const credited=t=>t?.artistId ? t.artistId===item.artistId : name && artistIdentity(t?.artist)===name;
  const select=rows=>uniqueSongs(prepareMix(rows.filter(credited)).unique).slice(0,MIX_MIN);
  let tracks=select(initial);
  if(tracks.length===MIX_MIN)return tracks;
  signal.throwIfAborted();
  const profile=await artist(item.artistId,signal);
  signal.throwIfAborted();
  if(profile.artistId && profile.artistId!==item.artistId)return [];
  tracks=select([...tracks,...(profile.topSongs||[])]);
  const ids=[...new Set((profile.albums||[]).map(a=>a.albumId).filter(Boolean))];
  // Only open album pages on a short catalog, two at a time.
  for(let i=0;tracks.length<MIX_MIN && i<ids.length && i<12;i+=2){
    const pages=await Promise.all(ids.slice(i,i+2).map(async id=>{
      try{
        const page=await album(id,signal);
        return page.albumId===id && credited(page) ? page.tracks||[] : [];
      }catch{return [];}
    }));
    signal.throwIfAborted();
    tracks=select([...tracks,...pages.flat()]);
  }
  return tracks.length===MIX_MIN?tracks:[];
}
export function genreContext(seed, prefs) {
  const genres = Array.isArray(prefs) ? prefs : prefs?.genres || [];
  return new Set(genres.filter(g => genreArtists([g]).some(a => a._key === artistIdentity(seed.artist)))
    .flatMap(g => genreArtists([g]).map(a => a._key)));
}
export function selectSearchSeed(query, results, {recentTracks = [], prefs, explicit} = {}) {
  if (explicit?.id && explicit.title && explicit.artist) return explicit;
  const q = titleKey(query), terms = q.split(' ').filter(Boolean);
  if (!terms.length) return null;
  const preferred = new Set((prefs?.artists || []).map(a => artistIdentity(a.name)));
  const ranked = (results || []).filter(t => t?.id && t.title && t.artist).map((t, index) => {
    const title = titleKey(t.title), artist = titleKey(t.artist);
    const text = `${title} ${artist}`;
    const coverage = terms.filter(term => text.split(' ').includes(term)).length / terms.length;
    const exactTitle = title === q;
    const artistQuery = artist === q;
    const remembered = recentTracks.some(r => titleKey(r.title) === title && artistIdentity(r.artist) === artistIdentity(t.artist));
    return {track:t, index, score:coverage*100 + (exactTitle?100:0) + (artistQuery?40:0) + (remembered?70:0) + (preferred.has(artistIdentity(t.artist))?30:0), eligible:coverage>=0.75};
  }).filter(t => t.eligible).sort((a,b) => b.score-a.score || a.index-b.index);
  return ranked[0]?.track || null;
}

// Keep each artist's ranking. Space scarce artists across the whole list,
// even when an overrepresented artist makes some repetitions unavoidable.
export function spaceArtists(tracks, keepFirst=false) {
  const artist = t => artistIdentity(t.artist);
  if(!tracks.some((t,i)=>i && artist(t)===artist(tracks[i-1])))return tracks;
  const out=keepFirst?[tracks[0]]:[];
  const groups=new Map();
  for(const track of tracks.slice(out.length)){
    const key=artist(track);
    if(!groups.has(key))groups.set(key,{key,items:[],used:0});
    groups.get(key).items.push(track);
  }
  const buckets=[...groups.values()];
  const remaining=g=>g.items.length-g.used;
  const due=g=>(g.used+.5)/g.items.length;
  while(out.length<tracks.length){
    const last=out.length?artist(out[out.length - 1]):null;
    const left=tracks.length-out.length;
    let choice,largest;
    for(const g of buckets){
      if(!remaining(g))continue;
      if(!largest||remaining(g)>remaining(largest))largest=g;
      if(g.key!==last&&(!choice||due(g)<due(choice)))choice=g;
    }
    // An odd remaining sequence with a strict majority must start with it.
    if(remaining(largest)>left/2 && largest.key!==last)choice=largest;
    if(!choice || (remaining(largest)>Math.ceil(left/2) && due(largest)<due(choice)))choice=largest;
    out.push(choice.items[choice.used++]);
  }
  return out;
}

// Round-robin is not a musical relationship. Callers must qualify the pool
// first, through the exact artist, selected genre roster or seed radio graph.
export function fullSelection(tracks, first = null) {
  const clean = uniqueSongs([...(first ? [first] : []), ...(tracks || [])]);
  if(clean.length<MIX_MIN)return [];
  if(clean.length===MIX_MIN)return spaceArtists(clean,!!first);
  const groups = new Map();
  for (const t of clean.filter(t => t.id !== first?.id)) {
    const key = artistIdentity(t.artist);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }
  // The seed already took this artist's first turn.
  if(first){
    const key=artistIdentity(first.artist);
    const group=groups.get(key);
    if(group){groups.delete(key);groups.set(key,group);}
  }
  const out = first ? [first] : [];
  while (out.length < MIX_MIN && [...groups.values()].some(g => g.length)) {
    for (const group of groups.values()) { if (group.length) out.push(group.shift()); if (out.length === MIX_MIN) break; }
  }
  return out.length === MIX_MIN ? spaceArtists(out,!!first) : [];
}

export function composeSeedMix(seed, {radioTracks = [], pool = [], prefs, preserveRadioOrder=false} = {}) {
  if (!seed?.id) return [];
  const key = artistIdentity(seed.artist), song = titleKey(seed.title);
  const related = new Set(radioTracks.map(t => artistIdentity(t.artist)));
  const genre = genreContext(seed, prefs);
  const eligible = t => t?.id && (t.id === seed.id || (titleKey(t.title) !== song && artistIdentity(t.artist) !== artistIdentity(seed.title)));
  const local = pool.filter(t => artistIdentity(t.artist) === key || related.has(artistIdentity(t.artist)) || genre.has(artistIdentity(t.artist)));
  const radio = prepareMix(radioTracks.filter(eligible)).unique;
  // Preserve actual radio ordering ahead of broader genre-based completion.
  const primary = uniqueSongs([seed, ...radio]);
  // The DJ uses the original radio rank as input to its own ordering.
  if (primary.length >= MIX_MIN) return preserveRadioOrder ? primary.slice(0,MIX_MIN) : fullSelection(primary,seed);
  return fullSelection(prepareMix([...radio, ...local.filter(eligible)]).unique, seed);
}

const adjacentPairs=tracks=>tracks.reduce((n,t,i)=>n+Number(i>0 && artistIdentity(t.artist)===artistIdentity(tracks[i-1].artist)),0);

export async function buildSeedMix(seed, {pool = [], prefs, radio, artist, search, signal, preserveRadioOrder=false}) {
  const check = () => { if (signal?.aborted) throw Object.assign(new Error('cancelled'), {name:'AbortError'}); };
  check();
  let radioTracks = [];
  try { radioTracks = await radio(seed.id, 100, signal); } catch (e) { check(); }
  check();
  let tracks = composeSeedMix(seed, {radioTracks, pool, prefs, preserveRadioOrder});
  // A complete mix can still contain a forced block (e.g. 26 of 50 by
  // one artist). Only spend another request if ordering alone cannot help.
  const complete=()=>tracks.length===MIX_MIN && (preserveRadioOrder || !adjacentPairs(tracks));
  if (complete()) return {seed, tracks};
  let own = [];
  try {
    if (!tracks.length && seed.artistId && artist) own = [...((await artist(seed.artistId, signal))?.topSongs || [])];
  } catch (e) { check(); }
  check();
  if (!tracks.length && own.length < MIX_MIN && search) {
    try { own.push(...await search(seed.artist, signal)); } catch (e) { check(); }
  }
  check();
  own = own.filter(t => artistIdentity(t.artist) === artistIdentity(seed.artist));
  if(own.length)tracks = composeSeedMix(seed, {radioTracks, pool:[...pool, ...own], prefs, preserveRadioOrder});
  if(complete())return {seed,tracks};
  // A sparse radio may request more recordings by its original artists.
  // Do not let those requests introduce unrelated artists at another hop.
  const allowed = new Set([seed, ...radioTracks].map(t=>artistIdentity(t?.artist)).filter(Boolean));
  const visited = new Set([artistIdentity(seed.artist)]);
  const neighbors = uniqueSongs(radioTracks).filter(t => {
    const key=artistIdentity(t.artist);
    if(visited.has(key)||key===artistIdentity(seed.title)||titleKey(t.title)===titleKey(seed.title))return false;
    visited.add(key);return true;
  }).slice(0,2);
  for (const neighbor of neighbors) {
    try {
      const extra = await radio(neighbor.id, 100, signal);
      radioTracks = [...radioTracks, ...extra.filter(t=>allowed.has(artistIdentity(t?.artist)))];
    } catch (e) { check(); }
    check();
    const candidate = composeSeedMix(seed, {radioTracks, pool:[...pool,...own], prefs, preserveRadioOrder});
    if(!tracks.length || (candidate.length && adjacentPairs(candidate)<adjacentPairs(tracks)))tracks=candidate;
    if (complete()) break;
  }
  return {seed, tracks};
}

export function rememberSearchSeed(query, track, account) {
  if (!query?.trim() || !track?.id) return;
  try {
    const key = 'velocity.searchSeeds.' + account;
    const saved = JSON.parse(localStorage.getItem(key) || '{}');
    const identity = titleKey(query);
    delete saved[identity];
    const entries = [...Object.entries(saved), [identity, {id:track.id,title:track.title,artist:track.artist,artistId:track.artistId,album:track.album,albumId:track.albumId,source:track.source,durationSeconds:track.durationSeconds,cover:track.cover}]].slice(-8);
    localStorage.setItem(key, encodeLocal(Object.fromEntries(entries)));
  } catch { /* search remains usable when storage is unavailable */ }
}
export function rememberedSearchSeed(query, account) {
  try { return JSON.parse(localStorage.getItem('velocity.searchSeeds.'+account) || '{}')[titleKey(query)] || null; }
  catch { return null; }
}
export function forgetSearchSeed(query, account) {
  try {
    const key = 'velocity.searchSeeds.' + account;
    const saved = JSON.parse(localStorage.getItem(key) || '{}');
    delete saved[titleKey(query)];
    localStorage.setItem(key, encodeLocal(saved));
  } catch { /* storage may be disabled */ }
}
