import {useCallback, useEffect, useRef, useState} from 'react';
import {api} from '../../api.js';
import {normalizeTrack,trackById} from '../../catalog.js';
import {useLibraryStore} from '../../store/libraryStore.js';
import {usePlayerStore} from '../../store/playerStore.js';

const empty = {blocks:[],chips:[],continuation:null};
const norm = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
export function prepareRow(row) {
  if (row.items) return {...row,items:row.items.map(prepareRow),entity:row.entity && prepareRow(row.entity)};
  if (!row.id) return row;
  return {...row,...normalizeTrack(row)};
}

export function localResults(query, library, downloaded) {
  const terms = norm(query).split(/\s+/);
  const collections = [...library.playlists,...library.savedPlaylists,...library.savedAlbums];
  const ids = new Set([...downloaded,...library.favs,...library.recent,...collections.flatMap(c=>c.trackIds || [])]);
  const matches = row => terms.every(word=>norm([row.title,row.artist,row.album].join(' ')).includes(word));
  const tracks = [...ids].map(trackById).filter(Boolean);
  const blocks = tracks.filter(matches).map(t=>({...t,type:'song'}));
  for (const c of collections) {
    const title = c.name || c.label || c.title || c.album;
    if (!title) continue;
    if (!matches({...c,title})) continue;
    const group = c.trackIds?.map(trackById).filter(Boolean) || (c.albumId ? tracks.filter(t=>t.albumId===c.albumId) : []);
    blocks.push({type:c.albumId ? 'album' : 'playlist',title,cover:c.cover,subtitle:c.albumId?'Álbum guardado':'En tu biblioteca',
      tracks:group, playlistId:c.playlistId, local:true});
  }
  return {...empty,blocks};
}

export function useMusicSearch(offline) {
  const [draft,setDraft] = useState('');
  const [request,setRequest] = useState({q:'',params:''});
  const [data,setData] = useState(empty);
  const [loading,setLoading] = useState(false);
  const [error,setError] = useState('');
  const [moreError,setMoreError] = useState('');
  const [moreLoading,setMoreLoading] = useState(false);
  const moreRef = useRef();
  const library = useLibraryStore();
  const downloaded = usePlayerStore(s=>s.downloaded);
  const submittedQuery = request.q;
  const submit = (q,params='') => {
    setDraft(q);
    setRequest({q:q.trim(),params});
  };
  useEffect(()=>{
    setError('');
    setMoreError('');
    setMoreLoading(false);
    if (!request.q || offline) {
      setData(empty);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setData(old=>request.params ? {...empty,chips:old.chips} : empty);
    api.searchYtm(request.q,request.params,controller.signal).then(page=>{
      if (controller.signal.aborted) return;
      const blocks = page.blocks.map(prepareRow);
      setData(old=>({...page,blocks,chips:page.chips?.length ? page.chips : old.chips}));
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
      const page = await api.moreYtm(token,controller.signal);
      if (controller.signal.aborted) return;
      const blocks = page.blocks.map(prepareRow);
      setData(old=>({...old,blocks:[...old.blocks,...blocks],
        continuation:page.continuation === token ? null : page.continuation}));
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
    moreLoading, moreError, loadMore, data:offline ? localResults(draft,library,downloaded) : data};
}
