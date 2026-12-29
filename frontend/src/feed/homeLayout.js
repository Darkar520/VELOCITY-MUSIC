import {artistIdentity} from './tasteProfile.js';

export const HOME_SECTIONS = {
  featured: 'Tu frecuencia',
  search: 'A continuación',
  personal: 'Mixes para ti',
  songs: 'Canciones recomendadas',
  playlists: 'Playlists y colecciones',
};
export const HOME_MODES = {balanced: 'Para ti', discover: 'Descubrir', familiar: 'Conocidas'};
const keys = Object.keys(HOME_SECTIONS);

export function homeLayout(raw) {
  const savedOrder = Array.isArray(raw?.order) ? raw.order : [];
  const order = [...new Set([...savedOrder.filter(k => keys.includes(k)), ...keys])];
  const hidden = keys.filter(k => Array.isArray(raw?.hidden) && raw.hidden.includes(k));
  const mode = typeof raw?.mode==='string' && Object.prototype.hasOwnProperty.call(HOME_MODES,raw.mode) ? raw.mode : 'balanced';
  return {order, hidden: hidden.length === keys.length ? [] : hidden, mode};
}

// Stable ties preserve the original recommendation order. Only the generated
// spotlight and song suggestions may change their internal track order.
export function homeRanking(mode, recent, favorites, knownTracks, artists) {
  const known = new Set([...recent,...favorites]);
  const affinity = new Set([...knownTracks.map(t=>t?.artist),...artists.map(a=>a.name)]
    .filter(Boolean).map(artistIdentity).filter(Boolean));
  function score(t) {
    if (known.has(t.id)) return 2;
    return affinity.has(artistIdentity(t.artist)) ? 1 : 0;
  }
  const direction = mode === 'discover' ? 1 : -1;
  const sort = (items, value) => mode === 'balanced' ? items : items
    .map(item=>({item,rank:value(item)}))
    .sort((a,b)=>direction*(a.rank-b.rank)).map(entry=>entry.item);
  return {
    featured(mix) {
      if(!mix || !mix.featured || mode==='balanced' || (!known.size && !affinity.size)) return mix;
      return {...mix, label:mode==='discover'?'Por descubrir':'En rotación',tracks:sort(mix.tracks,score)};
    },
    songs: tracks => sort(tracks, score),
    mixes: mixes => sort(mixes, m => {
      const sample = m.tracks.slice(0,10);
      return sample.reduce((sum,t)=>sum+score(t),0) / Math.max(1,sample.length);
    }),
  };
}
