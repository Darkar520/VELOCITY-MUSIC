import { useEffect, useState } from 'react';
import { api } from '../../api.js';
import { normalizeTrack } from '../../catalog.js';
import { mergeRadioTail } from '../../radioNext.js';
import { selectSearchSeed, uniqueSongs } from '../../feed/seededMix.js';
import { isEffectivelyOffline } from '../../store/connectionStore.js';
import { CoverImg } from '../../components.jsx';
import { Icon } from '../../Icons.jsx';

const key = value => String(value || '').normalize('NFD').replace(/\p{M}/gu,'').trim().toLowerCase();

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
    if (!seedId || hits.length || isEffectivelyOffline()) return;
    const controller = new AbortController();
    const {signal} = controller;
    async function generate() {
      if (artist) return (await api.artist(seedId,signal)).topSongs;
      const direct = await api.upNext(seedId,signal).catch(()=>[]);
      if (signal.aborted || isEffectivelyOffline()) return [];
      return direct.length ? direct : api.radio(seedId,40,signal);
    }
    generate().catch(()=>[]).then(rows=>{
      if (signal.aborted || isEffectivelyOffline()) return;
      const tracks = (rows || []).filter(t=>t?.id && t.artist && t.title).slice(0,40).map(normalizeTrack);
      setResult({identity,tracks});
    });
    return () => controller.abort();
  }, [identity, seedId, artist, hits.length, attempt]);

  if (!seedId) return null;
  const local = artist ? [...(top.items || []), ...songs].filter(t=>t.id &&
    (t.artistId ? t.artistId === item.artistId : key(t.artist) === key(item.title))) : [];
  const related = hits.length ? hits : ready ? result.tracks : [];
  const tracks = artist ? uniqueSongs([...related,...local]).slice(0,30)
    : [seed,...mergeRadioTail([seed],related).slice(0,29)];
  if (tracks.length < 2) {
    if (!ready) return <small className="vm-mix-status" role="status">Preparando tu lista…</small>;
    return <button type="button" className="vm-action-link vm-mix-status" onClick={()=>{
      setResult(null); retry(n=>n+1);
    }}>Reintentar crear lista</button>;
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
