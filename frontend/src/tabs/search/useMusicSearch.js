import {useTabSelector} from '../TabHost.jsx';
import {useCallback, useMemo, useDeferredValue, useEffect, useRef, useState} from 'react';
import {api} from '../../api.js';
import {normalizeTrack,trackById} from '../../catalog.js';
import {useLibraryStore} from '../../store/libraryStore.js';
import {usePlayerStore} from '../../store/playerStore.js';
import {filterMusicSearchResult} from '../../../../shared/musicSearchFilter.js';
import {flattenMusicalBlocks,resolveActiveFilterKind} from './organizeResults.js';

const empty = {blocks:[],chips:[],continuation:null};
const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
export function prepareRow(row) {
  if (row.items) return {...row,items:row.items.map(prepareRow),entity:row.entity && prepareRow(row.entity)};
  if (!row.id) return row;
  return {...row,...normalizeTrack(row)};
}

export function createSearchIndex(library, downloaded) {
  const collections = [...library.playlists,...library.savedPlaylists,...library.savedAlbums];
  const ids = new Set([...downloaded,...library.favs,...library.recent,...collections.flatMap(c=>c.trackIds || [])]);
  const tracks = [...ids].map(trackById).filter(Boolean);
  const text = (row,title=row.title) => norm([title,row.artist,row.album].join(' '));
  const entries = tracks.map(track => ({words:text(track), item:{...track,type:'song'}}));
  for (const c of collections) {
    const title = c.name || c.label || c.title || c.album;
    if (!title) continue;
    const group = c.trackIds?.map(trackById).filter(Boolean) || (c.albumId ? tracks.filter(t=>t.albumId===c.albumId) : []);
    entries.push({words:text(c,title), item:{type:c.albumId ? 'album' : 'playlist', title,cover:c.cover,
      subtitle:c.albumId?'Álbum guardado':'En tu biblioteca',tracks:group, playlistId:c.playlistId,local:true}});
  }
  return entries;
}

export function localResults(query, library, downloaded, index) {
  if (!query.trim()) return empty;
  const terms = norm(query).split(/\s+/);
  const entries = index || createSearchIndex(library,downloaded);
  return {...empty,blocks:entries.filter(({words})=>terms.every(word=>words.includes(word))).map(row=>row.item)};
}

export function useMusicSearch(offline) {
  const [draft,setDraft] = useState('');
  const [request,setRequest] = useState({q:'',params:''});
  const [data,setData] = useState(empty);
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [moreError,setMoreError] = useState('');
  const [moreLoading,setMoreLoading] = useState(false);
  const [loadedMore,setLoadedMore] = useState(false);
  const [emptyMore,setEmptyMore] = useState(false);
  const moreRef = useRef();
  const artistPreview = useRef(null);
  const seenTokensRef = useRef(new Set());
  const deferred = useDeferredValue(draft);
  const needed = offline && !!deferred.trim();
  const favs = useTabSelector(useLibraryStore,s=>needed && s.favs);
  const recent = useTabSelector(useLibraryStore,s=>needed && s.recent);
  const savedPlaylists = useTabSelector(useLibraryStore,s=>needed && s.savedPlaylists);
  const savedAlbums = useTabSelector(useLibraryStore,s=>needed && s.savedAlbums);
  const playlists = useTabSelector(useLibraryStore,s=>needed && s.playlists);
  const version = useTabSelector(useLibraryStore,s=>needed && s.catVer);
  const downloaded = useTabSelector(usePlayerStore,s=>needed && s.downloaded);
  const index = useMemo(()=>needed
    ? createSearchIndex({favs,recent,savedPlaylists,savedAlbums,playlists},downloaded) : [],
    [needed,favs,recent,savedPlaylists,savedAlbums,playlists,version,downloaded]);
  const local = useMemo(()=>offline ? localResults(deferred,null,null,index) : empty,[deferred,index,offline]);
  const submittedQuery = request.q;
  const submit = (q,params='',preview) => {
    setDraft(q);
    const nextQ = q.trim();
    const sameQuery = Boolean(nextQ) && nextQ === request.q;
    // Clear results in the same render as the filter change while keeping the
    // chip bar stable across filters for the same query (including returning to Todo).
    setData(old => sameQuery ? {...empty,chips:old.chips} : empty);
    const retry = error && request.q === nextQ && request.params === params;
    setRequest({q:nextQ,params,preview:retry ? request.preview : preview});
  };
  useEffect(()=>{
    setError('');
    setMoreError('');
    setMoreLoading(false);
    setLoadedMore(false);
    setEmptyMore(false);
    seenTokensRef.current = new Set();
    if (offline || artistPreview.current?.query !== request.q) artistPreview.current = null;
    if (!request.q || offline) {
      setData(empty);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    api.searchYtm(request.q,request.params,controller.signal).then(rawPage=>{
      if (controller.signal.aborted) return;
      const page = filterMusicSearchResult(rawPage);
      // Featured search may omit lists from Todo. Keep verified cards first so
      // flattenMusicalBlocks deduplicates by playlistId in favor of the preview.
      let blocks = [...(request.preview || []), ...page.blocks.map(prepareRow)];
      if (page.rankedArtistId && !request.params) {
        artistPreview.current = {query:request.q, hits:flattenMusicalBlocks(blocks).filter(t=>t.type==='song')};
      } else if (artistPreview.current && request.params &&
          resolveActiveFilterKind(request.params,page.chips,blocks)==='songs') {
        blocks = [...artistPreview.current.hits, ...blocks];
      }
      setData(old=>({...page,blocks,preview:request.preview,chips:page.chips?.length ? page.chips : old.chips}));
    }).catch(()=>{
      if (!controller.signal.aborted) setError('No se pudo consultar el catálogo.');
    }).finally(()=>{
      if (!controller.signal.aborted) setLoading(false);
    });
    return ()=>{
      controller.abort();
      moreRef.current?.abort();
      moreRef.current = null;
    };
  },[request,offline]);
  const loadMore = useCallback(async () => {
    const token = data.continuation;
    if (!token || offline || moreRef.current) return;
    const controller = new AbortController();
    moreRef.current = controller;
    setMoreError('');
    setMoreLoading(true);
    try {
      seenTokensRef.current.add(token);
      const rawPage = await api.moreYtm(token,controller.signal);
      if (controller.signal.aborted) return;
      const page = filterMusicSearchResult(rawPage);
      const blocks = page.blocks.map(prepareRow);
      setLoadedMore(true);
      setEmptyMore(blocks.length === 0);
      const nextToken = page.continuation && !seenTokensRef.current.has(page.continuation)
        ? page.continuation
        : null;
      setData(old=>({...old,blocks:[...old.blocks,...blocks],
        continuation:nextToken}));
    } catch {
      if (!controller.signal.aborted) setMoreError('No se pudo cargar la siguiente página.');
    } finally {
      if (moreRef.current === controller) {
        moreRef.current = null;
        setMoreLoading(false);
      }
    }
  },[data.continuation,offline]);
  return {draft, setDraft, submittedQuery, submit, params:request.params, loading, error,
    moreLoading, moreError, loadedMore, emptyMore, loadMore, data:offline ? local : data};
}
