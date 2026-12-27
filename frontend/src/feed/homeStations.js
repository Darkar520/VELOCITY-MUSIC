import {artistGenres, artistIdentity, genreArtists} from './tasteProfile.js';
import {MIX_MIN, fullSelection, spaceArtists, uniqueSongs, titleKey} from './seededMix.js';
import {prepareMix} from './deepMixes.js';

export const librarySections = new Set(['Tus playlists','De tus Me gusta','Escuchado recientemente','Listas para offline']);
const clean = tracks => uniqueSongs(prepareMix(tracks).unique);
const rotate = (items,n) => items.length ? [...items.slice(n%items.length),...items.slice(0,n%items.length)] : [];
const identity = t => artistIdentity(t.artist);
const recording = t => identity(t)+'|'+titleKey(t.title);

// Only the seed's own neighbours and its verified style are eligible.
// A related artist search cannot expand the boundary to another genre.
export async function fillStation({seed, prefs, pool, request, signal, known, mode, turn=0}) {
  const artist = identity(seed);
  const roster = genreArtists(artistGenres(seed.artist,prefs));
  const allowed = new Set([artist,...roster.map(a=>a._key)]);
  const direct = await request('radio',seed.id);
  if (signal.aborted) return [];
  const related = new Map();
  const add = tracks => {
    for (const track of clean(tracks)) {
      const key = identity(track);
      if (key && key !== artist) related.set(key,track.artist);
    }
  };
  add(direct);
  const source = [seed,...direct];
  const eligible = t => allowed.has(identity(t)) || related.has(identity(t));
  const select = () => {
    const options = clean([...source,...pool.filter(eligible)]);
    if (options.length < MIX_MIN) return [];
    const seen = t => known.has(t.id);
    const preferred = mode==='discover' ? options.filter(t=>!seen(t) && t.id!==seed.id)
      : mode==='familiar' ? options.filter(seen) : [];
    const ranked = [...rotate(preferred,turn*5),...rotate(options,turn*7)];
    if(mode==='discover' && preferred.length>=MIX_MIN) return fullSelection(ranked);
    if(mode==='familiar' && preferred.length>=MIX_MIN) return fullSelection(preferred);
    return fullSelection(ranked,seed);
  };
  let tracks = select();
  if (!tracks.length && !signal.aborted) {
    const following = await request('upNext',seed.id);
    add(following);
    source.push(...following);
    tracks = select();
  }
  if (!tracks.length && seed.artistId && !signal.aborted) {
    source.push(...(await request('artist',seed.artistId)).filter(t=>identity(t)===artist));
    tracks = select();
  }
  // Search at most two artists at a time. The caller shares work across stations.
  const names = new Map([[artist,seed.artist],...related,...roster.map(a=>[a._key,a.name])]);
  const candidates = [...names].slice(0,10);
  for(let i=0;!tracks.length && !signal.aborted && i<candidates.length;i+=2){
    const hits = await Promise.all(candidates.slice(i,i+2).map(async ([key,name]) =>
      (await request('search',name)).filter(t=>identity(t)===key)));
    source.push(...hits.flat());
    tracks = select();
  }
  return tracks;
}

export function stationSeeds({history, favorites, prefs, searches, mode, turn}) {
  const choices = [];
  const artists = new Set();
  const add = (track,reason) => {
    if (!track?.id || !track.title || !track.artist || artists.has(identity(track))) return;
    artists.add(identity(track));
    choices.push({seed:track,reason});
  };
  if(mode!=='familiar') searches.forEach(t=>add(t,'Por tu búsqueda'));
  const ordered = mode==='familiar' ? [...favorites,...history] : [...history,...favorites];
  for (const t of ordered) add(t,mode==='familiar'?'De tu biblioteca':'Porque escuchaste');
  const genres = Array.isArray(prefs)?prefs:prefs?.genres || [];
  const names = [...(prefs?.artists||[]),...genreArtists(genres)];
  const suggestions = names.filter(a=>a.name && !artists.has(artistIdentity(a.name)))
    .map(a=>({name:a.name,reason:a.genre||'De tus artistas'}));
  if(mode==='discover'){
    const fresh = rotate(suggestions,turn+Math.floor(suggestions.length/2));
    return [...fresh.slice(0,4),...rotate(choices,turn+1),...fresh.slice(4)].slice(0,5);
  }
  const eligible=mode==='familiar' && choices.length ? suggestions.filter(s=>s.reason==='De tus artistas') : suggestions;
  const chosen=eligible.filter(s=>s.reason==='De tus artistas');
  const byStyle=eligible.filter(s=>s.reason!=='De tus artistas');
  return [...rotate(choices,turn),...rotate(chosen,turn),...rotate(byStyle,turn)].slice(0,5);
}

export function homeProgram({rows, stations=[], history, favorites, mode, turn=0, prefs}) {
  const local = rows.filter(row=>librarySections.has(row.section));
  const remote = rows.filter(row=>!librarySections.has(row.section));
  const saved = local.filter(row=>row.section==='Tus playlists');
  const library = clean([...favorites,...history,...local.flatMap(r=>r.mixes.flatMap(m=>m.tracks))]);
  const known = new Set(library.map(t=>t.id));
  const artists = new Set([...library.map(identity),...(prefs?.artists||[]).map(a=>artistIdentity(a.name))]);
  const mixes = remote.flatMap(r=>r.mixes).filter(m=>m.tracks.length>=MIX_MIN);
  const originals = mixes.filter(m=>m.featured);
  const stock = clean([...stations,...mixes].flatMap(m=>m.tracks));
  const knownSongs=new Set(library.map(recording));
  const suggestions = stock.filter(t=>!known.has(t.id)&&!knownSongs.has(recording(t)));
  const familiar = clean([...library,...stock.filter(t=>artists.has(identity(t)))]);
  const other = suggestions.filter(t=>!artists.has(identity(t)));
  const main = [...originals,...mixes].find(m=>clean(m.tracks).length>=MIX_MIN);
  const featured = main && {...main,tracks:fullSelection(clean(main.tracks))};
  const labels=new Set(), sets=[];
  const remember=mix=>{
    labels.add(artistIdentity(mix.label));
    sets.push(new Set(mix.tracks.map(recording)));
  };
  const add = (items,label,reason,tracks,seed) => {
    if(labels.has(artistIdentity(label)))return;
    const eligible=clean(tracks);
    const songs = fullSelection(eligible,seed && eligible[0]?.id===seed.id ? seed : null);
    if(songs.length!==MIX_MIN)return;
    const keys=songs.map(recording);
    if(sets.some(ids=>keys.filter(key=>ids.has(key)).length>=40))return;
    const item={label,reason,tracks:songs,seed};
    remember(item);
    items.push(item);
  };
  const picks = [];
  if(mode==='familiar') {
    add(picks,'En rotación','De tu biblioteca',rotate(library,turn*7));
    add(picks,'Tus favoritos','De tus Me gusta',favorites);
    add(picks,'Volver a escuchar','De tu historial',history);
    add(picks,'Tus artistas de siempre','De artistas que conoces',rotate(familiar,turn*7));
  } else if(mode==='discover') {
    add(picks,'Por descubrir','Otros artistas de tu estilo',rotate(other,turn*11));
    add(picks,'Fuera de tu rotación','Más allá de tu historial',rotate(suggestions,turn*9));
  } else if(featured && !turn) remember(featured);
  const radios=[];
  for(const station of stations) add(radios,station.label,station.reason,station.tracks,station.seed);
  const hero = picks.shift() || (mode==='balanced' && !turn && featured) || radios.shift() || featured;
  const groups = [];
  const group = (section,items,kind) => {if(items.length)groups.push({section,mixes:items,kind});};
  group(mode==='discover'?'Nuevos caminos':'Vuelve a escucharlas',picks,'collection');
  group(mode==='discover'?'Radios para explorar':mode==='familiar'?'Radios de tus artistas':'Radios para ti',radios,'radio');
  if(mode==='familiar') groups.push(...saved);
  const byArtist = new Map();
  for(const t of library){
    const key=identity(t);
    if(!byArtist.has(key))byArtist.set(key,[]);
    byArtist.get(key).push(t);
  }
  if(mode==='familiar'){
    const named=[];
    for(const [key,tracks] of [...byArtist].sort((a,b)=>b[1].length-a[1].length).slice(0,6)){
      const artistsOfStyle=new Set(genreArtists(artistGenres(tracks[0].artist,prefs)).map(a=>a._key));
      add(named,'Con '+tracks[0].artist,'En tu biblioteca',[...tracks,...stock.filter(t=>identity(t)===key),
        ...library.filter(t=>artistsOfStyle.has(identity(t)))]);
    }
    group('Los artistas que guardas',named,'collection');
  }
  for(const row of remote) {
    const nextPage=/^Más por descubrir /.test(row.section);
    if(mode==='balanced' && row.section==='Sigue descubriendo')continue;
    if(mode==='discover' && !nextPage && row.section==='Tus artistas y nuevas conexiones')continue;
    if(mode==='familiar' && !nextPage && row.section==='Sigue descubriendo')continue;
    const items = [];
    for(const mix of row.mixes){
      if(mix===hero || mix.featured)continue;
      const tracks = mix.tracks;
      if(mode==='familiar' && !tracks.some(t=>artists.has(identity(t))))continue;
      if(mode==='familiar' && mix.label.startsWith('Con ') && !artists.has(artistIdentity(mix.label.slice(4))))continue;
      if(mode==='discover'){
        const fresh=tracks.filter(t=>!known.has(t.id)&&!knownSongs.has(recording(t)));
        if(fresh.length<25)continue;
        add(items,mix.label,mix.reason,[...fresh,...tracks]);
      }else add(items,mix.label,mix.reason,tracks);
    }
    const sectionParts = row.section.split(' ');
    group(nextPage?'Más por descubrir · '+sectionParts[sectionParts.length - 1]:row.section,items,'collection');
  }
  if(mode==='balanced')groups.push(...saved);
  const songs = mode==='discover'? [...other,...suggestions] : mode==='familiar'?familiar:[...suggestions,...library];
  return {hero,groups,songs:spaceArtists(rotate(clean(songs),turn*5).slice(0,72))};
}
