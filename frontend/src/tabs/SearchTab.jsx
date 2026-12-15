import React from 'react';
import {useState} from 'react';
import {api} from '../api.js';
import {SectionHeader} from '../components.jsx';
import {GENRES} from '../constants.js';
import {useConnectionStore} from '../store/connectionStore.js';
import {SearchField} from './search/SearchField.jsx';
import {Results} from './search/Results.jsx';
import {accentInk,accentText} from './search/organizeResults.js';
import {useMusicSearch,prepareRow} from './search/useMusicSearch.js';
import './search/search.css';

export const SearchTab = React.memo(function SearchTab({T, play, onToggleFav, recentSearches=[], addSearch, removeSearch, goArtist,
  goAlbum, goPlaylist, goMix, backendDown, ...actions}) {
  const toggleFav = onToggleFav || (()=>{});
  const effectiveOffline = useConnectionStore(s=>s.effectiveOffline);
  const offline = effectiveOffline || backendDown;
  const search = useMusicSearch(offline);
  const {draft, setDraft, submittedQuery, submit, data, params, loading, error} = search;
  const [actionError,setActionError] = useState('');
  const query = offline ? draft.trim() : submittedQuery;
  const send = (value,filter='') => {
    const q = value.trim();
    if (!q) return;
    setActionError('');
    if (!offline) addSearch?.(q);
    submit(q,filter);
  };
  const start = (track, term) => {
    const t = track.url || offline ? track : prepareRow(track);
    if (!offline) addSearch?.(term || t.title,t);
    play(t,[t.id],offline ? {} : {radio:true,lightRadio:true});
  };
  const choose = (row, fromSuggestion=false) => {
    if (row.id) return start(row,fromSuggestion ? row.title : query);
    if (fromSuggestion) addSearch?.(row.title);
    if (row.local) return row.playlistId ? goPlaylist(row) : goMix?.({label:row.title,tracks:row.tracks});
    if (row.artistId) return goArtist(row.artistId,row.title);
    if (row.albumId) return goAlbum(row.albumId,row.title,row.artist,null,row.cover);
    if (row.playlistId) return goPlaylist(row);
  };
  const heroPlay = async (block,shuffle) => {
    const {entity,items} = block;
    if (entity.id) return start(entity,query);
    const songs = items.filter(t=>t.id);
    try {
      if (!songs.length) {
        const data = entity.albumId ? await api.album(entity.albumId)
          : entity.playlistId ? await api.ytmPlaylist(entity.playlistId) : await api.artist(entity.artistId);
        songs.push(...(data.tracks || data.topSongs || []).map(prepareRow));
      }
      if (!songs.length) return choose(entity);
      if (shuffle) {
        for (let i=songs.length-1;i>0;i--) {
          const j = Math.floor(Math.random()*(i+1));
          [songs[i],songs[j]] = [songs[j],songs[i]];
        }
      }
      play(songs[0],songs.map(t=>t.id),{radio:true,lightRadio:true});
      addSearch?.(query,songs[0]);
    } catch { setActionError('No se pudo iniciar esta selección.'); }
  };
  return <section className="vm-find" style={{'--find-accent':T.accent,'--find-accent2':T.accent2 || T.accent,'--find-accent-ink':accentInk(T.accent),'--find-accent-text':accentText(T.accent, T.vars?.['--surf-0'] || '#0b0f16')}}>
    <header className="vm-find-head"><h1>Explorar</h1>{offline && <span role="status">Sin conexión · Biblioteca y descargas</span>}</header>
    <SearchField draft={draft} setDraft={value=>{setDraft(value);if (!value) submit('');}}
      submit={send} history={recentSearches} removeSearch={removeSearch} offline={offline}
      choose={row=>choose(row,true)}/>
    {query ? <>
      {actionError && <p role="alert">{actionError}</p>}
      {error && !offline && <p role="alert">{error} <button onClick={()=>submit(query,params)}>Reintentar</button></p>}
      <Results {...actions} T={T} data={data} search={search} offline={offline} choose={choose}
        heroPlay={heroPlay} toggleFav={toggleFav} send={send} goPlaylist={goPlaylist}/>
      {!loading && !error && !data.blocks.length && <p role="status">Sin resultados para «{query}».</p>}
    </> : offline ? <p>Busca por canción, artista, álbum o lista guardada.</p> : <>
      <SectionHeader label="Explorar géneros" accent={T.accent} />
      <div className="vm-genres">{GENRES.map(g=><button key={g.label} onClick={()=>send(g.q)}
        style={{'--genre':g.color}}>{g.label}</button>)}</div>
    </>}
  </section>;
});
