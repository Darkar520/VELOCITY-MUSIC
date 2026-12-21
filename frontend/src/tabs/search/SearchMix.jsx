import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import { normalizeTrack } from '../../catalog.js';
import { buildArtistMix, buildSeedMix, MIX_MIN, selectSearchSeed } from '../../feed/seededMix.js';
import { isEffectivelyOffline } from '../../store/connectionStore.js';
import { CoverImg } from '../../components.jsx';
import { Icon } from '../../Icons.jsx';

export function SearchMix({query, top, hits, songs, goMix}) {
  const item = top.entity;
  const artist = item.type === 'artist';
  // An album may outrank its title track. Only use a matching recording.
  const seed = item.type === 'song' ? item : !artist && selectSearchSeed(query, [...(top.items || []), ...songs]);
  const seedId = artist ? item.artistId : seed?.id;
  const [result,setResult] = useState(null);
  const [attempt,retry] = useState(0);
  const identity = artist ? 'artist:' + seedId : 'song:' + seedId;
  const ready = result?.identity === identity;
  useEffect(() => {
    if (!seedId || isEffectivelyOffline()) return;
    const controller = new AbortController();
    const {signal} = controller;
    let disposed=false;
    async function generate() {
      if (artist) return buildArtistMix(item,[...hits,...(top.items || []),...songs],{
        artist:api.artist,album:api.album,signal,
      });
      const mix=await buildSeedMix(seed,{
        pool:songs,signal,radio:api.radio,artist:api.artist,search:(q,s)=>api.search(q,s),
      });
      return mix.tracks;
    }
    const timer=setTimeout(()=>controller.abort(),30000);
    generate().catch(()=>[]).then(rows=>{
      clearTimeout(timer);
      if (disposed || isEffectivelyOffline()) return;
      const tracks = signal.aborted ? [] : rows.map(normalizeTrack);
      setResult({identity,tracks});
    });
    return () => {disposed=true;clearTimeout(timer);controller.abort();};
  }, [identity, seedId, artist, item, top.items, hits, songs, seed, attempt]);

  if (!seedId) return null;
  const tracks = ready ? result.tracks : [];
  if (tracks.length < MIX_MIN) {
    if (!ready) return <small className="vm-mix-status" role="status">Preparando tu lista…</small>;
    return <button type="button" className="vm-action-link vm-mix-status" onClick={()=>{
      setResult(null); retry(n=>n+1);
    }}>No se reunieron {MIX_MIN} canciones {artist?'del artista':'relacionadas'}. Reintentar</button>;
  }
  const label = artist ? 'Esenciales de ' + item.title : 'Mix de ' + query;
  const cover = tracks[0].cover;
  const playlistId = 'mix:search:' + identity;
  const artists = [...new Set(tracks.map(t=>t.artist))].slice(0,3).join(', ');
  return <button type="button" className="vm-search-mix press" aria-label={'Abrir ' + label}
    onClick={()=>goMix({label,tracks,playlistId,cover})}>
    <span className="vm-mix-mosaic" aria-hidden="true">
      {tracks.length >= 4 ? tracks.slice(0,4).map(t=>
        <CoverImg key={t.id} src={t.cover} alt="" size={120} radius={0} style={{width:'100%',height:'100%'}}/>)
        : <CoverImg src={cover} alt="" size={160} radius={0} style={{width:'100%',height:'100%',gridArea:'1/1/3/3'}}/>}
    </span>
    <span className="vm-mix-meta">
      <strong>{label}</strong>
      <small>{tracks.length} canciones · {artist ? 'Selección del artista' : artists}</small>
    </span>
    <Icon.List c="var(--find-accent-text)" sz={20}/>
  </button>;
}
