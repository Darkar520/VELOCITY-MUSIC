import { normalizeText } from '../lib/normalize.js';
import { withAbortableTimeout } from '../lib/concurrency.js';

const terminal = {
  YT_PREMIUM_REQUIRED:'Esta fuente requiere YouTube Music Premium.',
  YT_AUTH_REQUIRED:'YouTube requiere iniciar sesión para esta fuente.',
  YT_VIDEO_UNAVAILABLE:'YouTube indica que este vídeo no está disponible.',
  YT_GEO_RESTRICTED:'Esta fuente no está disponible en la región del servidor.',
};

export function sourceRestriction(code) {
  return Object.hasOwn(terminal,code)
    ? Object.assign(new Error(terminal[code]),{code,retryable:false}) : null;
}

const comparable = value => normalizeText(value).replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const presentation = /(?:\s*[\[(]\s*|\s+[-–—|]?\s*)(?:(?:official|oficial)\s+)?(?:lyrics?(?:\s+video)?|letra(?:\s*\/\s*lyrics)?|audio|sub\s+español|music\s+video|video|visualizer|hd|4k|mv)(?:\s+(?:oficial|official))?\s*[\])]?$/i;
const lyric = /\b(?:lyrics?|letra|audio|sub español)\b/i;
const versions = /\b(?:remix|mash\s?up|cover|live|en vivo|acoustic|acustic[oa]|slowed|reverb|sped\s?up|nightcore|instrumental|karaoke|8\s?d|parody|parodia|reaction|reaccion|tutorial|piano|guitar|bass boosted|loop|1 hour|shorts?|edit|tribute)\b/g;

export function cleanTitle(title, artist) {
  if (!title) return title;
  let t = title.trim();
  if (artist && t.toLowerCase().startsWith(artist.toLowerCase()+' - ')) t = t.slice(artist.length+3);
  // Strip presentation only at the end. "(Lyrics) (Remix)" must retain Remix.
  while (presentation.test(t)) {
    const next = t.replace(presentation,'').trim();
    if (!next || next === t) break;
    t = next;
  }
  return t || title;
}

function artists(text) {
  // comparable already trims every credit. Match the delimiter itself once.
  return String(text || '').replace(/-\s*topic$/i,'')
    .split(/[,;&/]|\b(?:and|x|feat|ft|featuring|with)\b\.?/i)
    .map(comparable).filter(Boolean);
}

export function compatibleDuration(expected, measured) {
  return !(expected > 0 && measured > 0) ||
    (measured >= Math.max(expected*0.60,expected-30) && measured <= Math.min(expected*1.35,Number(expected)+45));
}

export function selectAlternateVideoCandidates({artist,title,videoId,durationSeconds,candidates=[]} = {}) {
  const wanted = comparable(cleanTitle(title,artist));
  const credits = artists(artist);
  if (!wanted || !credits.length || !Array.isArray(candidates)) return [];
  const allowed = new Set(comparable(title).match(versions));
  const ranked = [];
  for (const raw of candidates) {
    const id = String(raw?.id ?? raw?.videoId ?? '').trim();
    if (!id || id === videoId || !/^[\w-]+$/.test(id)) continue;
    const original = String(raw.title ?? raw.name ?? '').trim();
    if ((comparable(original).match(versions) || []).some(v=>!allowed.has(v))) continue;
    let name = cleanTitle(original);
    let by = String(raw.artist || raw.uploader || raw.channel || '').trim();
    const split = /^(.+?)\s+[-–—]\s+(.+)$/.exec(name);
    if (split && comparable(name) !== wanted) {
      if (comparable(split[2]) === wanted) [,by,name] = split;
      else if (comparable(split[1]) === wanted) [,name,by] = split;
      else continue;
    }
    if (comparable(name) !== wanted) continue;
    const actual = artists(by);
    if (!actual.includes(credits[0]) || actual.some(a=>!credits.includes(a))) continue;
    const seconds = Number(raw.durationSeconds ?? raw.duration);
    if (!compatibleDuration(durationSeconds,seconds)) continue;
    const delta = durationSeconds > 0 && seconds > 0 ? Math.abs(seconds-durationSeconds) : Infinity;
    const full = credits.every(c=>actual.includes(c));
    const audio = lyric.test(original);
    if (!full && !(actual.length === 1 && audio && delta <= 8)) continue;
    ranked.push({id,title:name,artist:by,full,audio,delta,near:delta<=3});
  }
  ranked.sort((a,b)=>b.full-a.full || b.near-a.near || b.audio-a.audio || a.delta-b.delta);
  const seen = new Set();
  return ranked.filter(({id})=>!seen.has(id) && seen.add(id)).map(({id,title,artist})=>({id,title,artist}));
}

// Queries and alternate extraction share the original request's clock. Stop
// at the first verified representation and never retry a restricted ID.
export async function findPublicAudio(args, {searchVideos, resolve, signal, deadline, observe}) {
  const {artist,title,videoId} = args;
  if (!artist || !title || !videoId || !searchVideos) return null;
  const base = artist+' '+title;
  const batches = [
    [searchVideos,[base,title+' '+artist]],
    [searchVideos,[base+' lyrics',base+' audio',base+' letra']],
  ];
  // Music omits independent uploads. A final public video search uses
  // the same deadline and the exact same acceptance and range checks.
  if (searchVideos.publicVideos) batches.push([searchVideos.publicVideos,[base,artists(artist)[0]+' '+title+' lyrics']]);
  const seen = new Set([videoId]);
  let searched = false;
  for (const [search,queries] of batches) {
    if (signal?.aborted || Date.now() >= deadline) break;
    const timeoutMs = Math.min(2000,deadline-Date.now());
    const results = await Promise.all(queries.map(query => withAbortableTimeout(
      s=>search(query,8,{signal:s,timeoutMs}),timeoutMs,null,signal)));
    if (results.some(Array.isArray)) searched = true;
    const candidates = selectAlternateVideoCandidates({...args,candidates:results.filter(Array.isArray).flat()});
    observe?.({tier:'public-search',queries:queries.length,results:results.flat().filter(Boolean).length,
      candidates:candidates.map(c=>c.id)});
    for (const {id} of candidates) {
      if (seen.has(id)) continue;
      if (signal?.aborted || Date.now() >= deadline || seen.size > 4) break;
      seen.add(id);
      const url = await withAbortableTimeout(s=>resolve(id,s),deadline-Date.now(),null,signal);
      if (url) return url;
    }
  }
  if (!searched && !signal?.aborted && deadline > Date.now()) {
    throw Object.assign(new Error('No se pudo consultar el catálogo público.'),{code:'YT_PUBLIC_SEARCH_FAILED',retryable:true});
  }
  return null;
}
