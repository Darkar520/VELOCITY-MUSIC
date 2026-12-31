import React,{useEffect,useRef,useState} from 'react';
import {api} from '../api.js';
import {SectionHeader} from '../components.jsx';
import {GENRES} from '../constants.js';
import {isEffectivelyOffline,useConnectionStore} from '../store/connectionStore.js';
import {usePlayerStore} from '../store/playerStore.js';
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
  const pendingSelection = useRef(null);
  useEffect(() => () => pendingSelection.current?.abort(), [offline,submittedQuery,params]);
  const query = offline ? draft.trim() : submittedQuery;
  const send = (value,filter='') => {
    const q = value.trim();
    if (!q) return;
    setActionError('');
    if (!offline) addSearch?.(q);
    submit(q,filter);
  };
  const start = (track, term, newRadio=false) => {
    if (newRadio && (offline || isEffectivelyOffline())) return;
    const t = track.url || offline ? track : prepareRow(track);
    if (!offline) addSearch?.(term || t.title,t);
    const options = offline ? {} : {radio:true,lightRadio:true};
    if (newRadio) options.newRadio = true;
    play(t,[t.id],options);
  };
  const choose = (row, fromSuggestion=false) => {
    pendingSelection.current?.abort();
    if (row.id) return start(row,fromSuggestion ? row.title : query);
    if (fromSuggestion) addSearch?.(row.title);
    if (row.local) return row.playlistId ? goPlaylist(row) : goMix?.({label:row.title,tracks:row.tracks});
    if (row.artistId) return goArtist(row.artistId,row.title);
    if (row.albumId) return goAlbum(row.albumId,row.title,row.artist,null,row.cover);
    if (row.playlistId) return goPlaylist(row);
  };
  const heroPlay = async (block,action='play') => {
    if (offline || isEffectivelyOffline()) return;
    pendingSelection.current?.abort();
    setActionError('');
    const {entity,items=[]} = block;
    if (entity.id) return start(entity,query,action==='radio');
    const songs = items.filter(t=>t.id);
    const controller = new AbortController();
    pendingSelection.current = controller;
    const {signal} = controller;
    try {
      if (!songs.length) {
        const data = entity.albumId ? await api.album(entity.albumId,signal)
          : entity.playlistId ? await api.ytmPlaylist(entity.playlistId,signal) : await api.artist(entity.artistId,signal);
        if (signal.aborted || isEffectivelyOffline()) return;
        const tracks = data.tracks?.length ? data.tracks : data.topSongs || [];
        songs.push(...tracks.filter(t=>t?.id).map(prepareRow));
      }
      if (!songs.length && action==='radio') return setActionError('No hay canciones disponibles para iniciar esta radio.');
      if (!songs.length) return choose(entity);
      if (action==='radio') return start(songs[0],query,true);
      if (action==='shuffle') {
        usePlayerStore.getState().setShuffle(true);
        const first = songs[Math.floor(Math.random() * songs.length)];
        play(first, [first.id, ...songs.filter(t => t.id !== first.id).map(t => t.id)], { radio: true, lightRadio: true });
        addSearch?.(query, first);
        return;
      }
      play(songs[0],songs.map(t=>t.id),{radio:true,lightRadio:true});
      addSearch?.(query,songs[0]);
    } catch {
      if (!signal.aborted) setActionError('No se pudo iniciar esta selección.');
    } finally {
      if (pendingSelection.current === controller) pendingSelection.current = null;
    }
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
        heroPlay={heroPlay} toggleFav={toggleFav} send={send} goPlaylist={goPlaylist} goMix={goMix}/>
      {!loading && !error && !data.blocks.length && <p role="status">Sin resultados para «{query}».</p>}
    </> : offline ? <p>Busca por canción, artista, álbum o lista guardada.</p> : <>
      <SectionHeader label="Explorar géneros" accent={T.accent} />
      <div className="vm-genres">{GENRES.map(g=><button key={g.label} onClick={()=>send(g.q)}
        style={{'--genre':g.color}}>{g.label}</button>)}</div>
    </>}
  </section>;
});
