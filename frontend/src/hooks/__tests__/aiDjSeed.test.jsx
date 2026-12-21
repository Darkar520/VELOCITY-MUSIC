import {cleanup,renderHook} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {api} from '../../api.js';
import {cacheTrack} from '../../catalog.js';
import {useCatalogNavigation} from '../useCatalogNavigation.js';
afterEach(()=>{cleanup();vi.restoreAllMocks();localStorage.removeItem('velocity.dj.previous.anonymous');});
const options=()=>({setExpanded:vi.fn(),setView:vi.fn(),setOpenPlaylist:vi.fn(),setTab:vi.fn(),setDetailData:vi.fn(),setDetailLoading:vi.fn(),setCatVer:vi.fn(),showToast:vi.fn(),play:vi.fn(),recent:[],favs:[],downloaded:new Set(),playlists:[],savedPlaylists:[]});

const station=name=>{
  const tracks=Array.from({length:50},(_,i)=>({id:name+i,title:'Song '+i,artist:name+(i%5)}));
  return {seed:tracks[0],tracks};
};
it('Radio uses prepared stations immediately, rotates the last selection and keeps the original seed',async()=>{
  const radio=vi.spyOn(api,'radio');
  const a=station('First'),b=station('Second');
  const o={...options(),currentId:a.seed.id};
  const {result}=renderHook(()=>useCatalogNavigation(o));
  const first=result.current.startAiDj([a,b]);
  expect(o.play).toHaveBeenCalledTimes(1);
  await first;
  const [start,ids,opts]=o.play.mock.calls[0];
  expect(start.id).not.toBe(a.seed.id);
  expect(ids[0]).toBe(start.id);
  expect(new Set(ids).size).toBe(50);
  expect(opts).toMatchObject({radio:true,radioSeed:a.seed.id,from:{kind:'mix',label:'Tu radio'}});
  await result.current.startAiDj([a,b]);
  expect(o.play.mock.calls[1][2].radioSeed).toBe(b.seed.id);
  expect(radio).not.toHaveBeenCalled();
  expect(o.setView).not.toHaveBeenCalled();
});
it('Radio follows a recent search and abandons a late response if a new track takes over',async()=>{
  const a=station('Group');
  vi.spyOn(api,'search').mockResolvedValue([a.seed]);
  let finish;
  const radio=vi.spyOn(api,'radio').mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  const o={...options(),recentSearches:[a.seed.title]};
  const {result,rerender}=renderHook(currentId=>useCatalogNavigation({...o,currentId}));
  const work=result.current.startAiDj();
  await vi.waitFor(()=>expect(radio).toHaveBeenCalledOnce());
  rerender('different-track');
  expect(radio.mock.calls[0][2].aborted).toBe(true);
  finish(a.tracks);
  await work;
  expect(o.play).not.toHaveBeenCalled();
});

it('AI DJ starts from actual listening context and supplies 50 related recordings',async()=>{
 const seed={id:'dj-seed',title:'Creep',artist:'Radiohead'};cacheTrack(seed);
 const other={id:'download-only',title:'Unrelated download',artist:'Different artist'};cacheTrack(other);
 const radio=vi.spyOn(api,'radio').mockResolvedValue(Array.from({length:65},(_,i)=>({id:'dj-'+i,title:'Related '+i,artist:i%2?'Muse':'Radiohead'})));
 const o={...options(),recent:[seed.id],downloaded:new Set([other.id])};
 const {result,rerender}=renderHook(()=>useCatalogNavigation(o));
 const actions=result.current;
 rerender();
 for(const key of Object.keys(actions))expect(result.current[key]).toBe(actions[key]);
 await result.current.startAiDj();
 expect(radio.mock.calls[0][0]).toBe(seed.id);
 expect(o.play.mock.calls[0][0].id).toBe('dj-0'); // Related discovery precedes the just-played seed.
 expect(o.play.mock.calls[0][1]).toContain(seed.id);
 expect(o.play.mock.calls[0][1].length).toBe(50);
 expect(o.play.mock.calls[0][1]).not.toContain(other.id);
});
it('AI DJ cannot substitute a generic nominal search when no personal seed exists',async()=>{
 const search=vi.spyOn(api,'search');const o=options();
 const {result,rerender}=renderHook(()=>useCatalogNavigation(o));
 const actions=result.current;
 rerender();
 for(const key of Object.keys(actions))expect(result.current[key]).toBe(actions[key]);
 await result.current.startAiDj();
 expect(search).not.toHaveBeenCalled();expect(o.play).not.toHaveBeenCalled();
 expect(o.showToast.mock.calls.at(-1)[0]).toContain('50 canciones relacionadas');
});
