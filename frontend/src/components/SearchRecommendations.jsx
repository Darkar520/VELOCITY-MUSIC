import {recommendationCache} from '../feed/recommendationCache.js';
import React, {useEffect, useState} from 'react';
import {api} from '../api.js';
import {normalizeTrack} from '../catalog.js';
import {rememberedSearchSeed} from '../feed/seededMix.js';
import {recentQueries} from '../feed/personalizedShelves.js';
import {useConnectionStore} from '../store/connectionStore.js';
import {DiscoverySongs} from './DiscoverySongs.jsx';
import './searchRecommendations.css';

const recording = t => /^[\w-]{11}$/.test(t?.id || '') && t.title && t.artist;

async function seedFor(query, account, signal) {
  const choice = rememberedSearchSeed(query, account);
  if (recording(choice)) return choice;
  const {blocks} = await api.searchYtm(query, '', signal);
  const rows = blocks.flatMap(b => [b.entity, b, ...(b.items || [])]).filter(recording);
  return rows.find(t => t.type === 'song') || rows.find(t => t.type === 'video');
}

// Keep the provider order. Local mixes have their own section and must
// never be used to pad a short or unavailable Up Next response.
const cache = recommendationCache();
function UpNext({query, account, goMix, ...controls}) {
  const cacheKey = JSON.stringify([account,query,rememberedSearchSeed(query,account)?.id]);
  const [result, setResult] = useState(()=>cache.get(cacheKey));
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const cached = cache.get(cacheKey);
    if (cached && !retry) { setResult(cached); return; }
    const controller = new AbortController();
    const {signal} = controller;
    const timer = setTimeout(() => { controller.abort(); setResult({tracks:[]}); }, 15000);
    async function resolve() {
      const seed = await seedFor(query, account, signal);
      if (signal.aborted || !seed) return [];
      const rows = await api.upNext(seed.id, signal);
      if (signal.aborted) return [];
      const seen = new Set([seed.id]);
      return rows.filter(t => {
        if (!recording(t) || seen.has(t.id)) return false;
        seen.add(t.id);
        return true;
      }).map(normalizeTrack);
    }
    resolve().catch(() => []).then(tracks => {
      clearTimeout(timer);
      if (signal.aborted) return;
      if (tracks.length) cache.put(cacheKey,{tracks});
      setResult({tracks});
    });
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, account, retry, cacheKey]);
  if (!result) return <p role="status">Buscando recomendaciones de YouTube Music…</p>;
  const {tracks} = result;
  if (!tracks.length) return <p role="status">No hay recomendaciones para «{query}» en este momento.{' '}
    <button className="discovery-link" onClick={() => { setResult(null); setRetry(n => n+1); }}>Reintentar</button></p>;
  const label = 'Porque buscaste «' + query + '»';
  return <DiscoverySongs {...controls} tracks={tracks} title={label} eyebrow="YOUTUBE MUSIC · A CONTINUACIÓN"
    action={<button className="discovery-link" onClick={() => goMix({label, tracks})}>Ver todas ({tracks.length})</button>} />;
}

export function SearchRecommendations({searches, account, onEditPrefs, ...controls}) {
  const offline = useConnectionStore(s => s.effectiveOffline);
  const queries = recentQueries(searches);
  const [selected, select] = useState(null);
  const query = queries.includes(selected) ? selected : queries[0];
  if (!query || offline) return null;
  return <section className="discovery search-recs" aria-label="Recomendaciones de YouTube Music">
    {queries.length > 1 && <div role="group" aria-label="Elegir búsqueda">
      {queries.map(q => <button key={q} aria-pressed={q === query} onClick={() => select(q)}>{q}</button>)}
    </div>}
    <UpNext key={JSON.stringify([query, account])} query={query} account={account} {...controls} />
    {onEditPrefs && <button className="discovery-link" onClick={onEditPrefs}>Elegir géneros y artistas</button>}
  </section>;
}
