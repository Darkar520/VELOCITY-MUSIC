import {render,screen,cleanup,fireEvent,waitFor,act} from '@testing-library/react';
import {it,expect,beforeEach,afterEach,vi} from 'vitest';
import {SearchTab} from '../SearchTab.jsx';
import {DetailView} from '../DetailView.jsx';
import {api} from '../../api.js';
import {useConnectionStore} from '../../store/connectionStore.js';
import {useLibraryStore} from '../../store/libraryStore.js';
import {usePlayerStore} from '../../store/playerStore.js';
import {cacheTrack} from '../../catalog.js';
import {T,resetStores} from '../../__tests__/uiFixtures.js';

const song = {type:'song',id:'track-12345',title:'Flashing Lights',artist:'Kanye West'};
const playlist = {type:'playlist',playlistId:'PL123',title:'Lo mejor'};
const result = {
  chips:[{label:'Canciones',params:'a%3D'}],
  correction:{automatic:true,corrected:'kanye west',original:'kayne weest',params:'strict'},
  blocks:[{type:'top',entity:{type:'artist',artistId:'UC123',title:'Kanye West'},items:[song]},
    playlist,{type:'video',id:'video-12345',title:'All Day',artist:'Kanye West'},
    {type:'shelf',title:'Otros álbumes',params:'albums',items:[{type:'album',albumId:'MPRE',title:'Graduation'}]}],
  continuation:'next',
};
let props;
beforeEach(()=>{
  resetStores();
  props={T,play:vi.fn(),addSearch:vi.fn(),removeSearch:vi.fn(),recentSearches:['Radiohead'],
    goArtist:vi.fn(),goAlbum:vi.fn(),goPlaylist:vi.fn(),onToggleFav:vi.fn(),downloadMany:vi.fn(),savePlaylist:vi.fn()};
  vi.spyOn(api,'searchSuggestions').mockResolvedValue([{type:'query',title:'kanye west'},playlist]);
  vi.spyOn(api,'searchYtm').mockResolvedValue(result);
  vi.spyOn(api,'moreYtm').mockResolvedValue({blocks:[{...song,id:'next-track',title:'Ultralight Beam'}]});
  vi.spyOn(api,'ytmPlaylist').mockResolvedValue({tracks:[song]});
  vi.spyOn(api,'radio');
  vi.spyOn(api,'artist');
});
afterEach(()=>{
  cleanup();
  useConnectionStore.getState().setManualOffline(false,false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const input=()=>screen.getByRole('combobox');
const type=value=>{fireEvent.focus(input());fireEvent.change(input(),{target:{value}});};
const key=key=>fireEvent.keyDown(input(),{key});

it('edits and deletes previous queries, does not record a partial query on blur',()=>{
  render(<SearchTab {...props}/>);
  fireEvent.focus(input());
  fireEvent.click(screen.getByLabelText('Quitar Radiohead'));
  expect(props.removeSearch).toHaveBeenCalledWith('Radiohead');
  fireEvent.click(screen.getByLabelText('Completar con Radiohead'));
  expect(input().value).toBe('Radiohead');
  type('rad');
  fireEvent.blur(input());
  expect(props.addSearch).not.toHaveBeenCalled();
  expect(api.searchYtm).not.toHaveBeenCalled();
});
it('debounces, aborts stale requests, highlights completions and supports keyboard navigation', async()=>{
  render(<SearchTab {...props}/>);
  type('ka');
  expect(api.searchSuggestions).not.toHaveBeenCalled();
  await screen.findByText('nye west');
  const signal=api.searchSuggestions.mock.calls[0][1];
  type('kanye');
  expect(signal.aborted).toBe(true);
  expect((await screen.findByText('west')).tagName).toBe('STRONG');
  key('ArrowDown');key('ArrowDown');key('ArrowUp');key('Enter');
  await screen.findByText('Resultado principal');
  expect(props.addSearch).toHaveBeenCalledWith('kanye west');
  expect(api.searchYtm).toHaveBeenCalledOnce();
  expect(api.artist).not.toHaveBeenCalled();
  expect(api.radio).not.toHaveBeenCalled();
  type('otro');key('Escape');
  expect(screen.queryByRole('listbox')).toBeNull();
});
it('opens a suggested entity directly',async()=>{
  render(<SearchTab {...props}/>);
  type('lo');
  fireEvent.click(await screen.findByText('Lo mejor'));
  expect(props.goPlaylist).toHaveBeenCalledWith(playlist);
  expect(api.searchYtm).not.toHaveBeenCalled();
});
it('renders the mixed order, starts lightweight radio and follows chips, shelves and continuation',async()=>{
  render(<SearchTab {...props}/>);
  type('kayne weest'); key('Enter');
  fireEvent.click(await screen.findByText('Flashing Lights'));
  expect(props.play).toHaveBeenCalledWith(expect.objectContaining({id:song.id}),[song.id],{radio:true,lightRadio:true});
  expect(screen.getByText('Lo mejor').compareDocumentPosition(screen.getByText('All Day')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('Vídeo')).toBeTruthy();
  fireEvent.click(screen.getByText('Cargar más'));
  await screen.findByText('Ultralight Beam');
  fireEvent.click(screen.getByText('Canciones'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe('a%3D'));
  fireEvent.click(await screen.findByText('Ver todo'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe('albums'));
  fireEvent.click(await screen.findByText('Buscar «kayne weest»'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe('strict'));
});
it('automatically requests the next page only once while pending',async()=>{
  let intersect;
  vi.stubGlobal('IntersectionObserver',class {
    constructor(cb){intersect=cb;} observe(){} disconnect(){}
  });
  render(<SearchTab {...props}/>);
  type('kanye'); key('Enter');
  await screen.findByText('Cargar más');
  await act(async()=>{ intersect([{isIntersecting:true}]);intersect([{isIntersecting:true}]); });
  expect(api.moreYtm).toHaveBeenCalledOnce();
});
it('filters downloads and favorites instantly offline without calling search or fetch',()=>{
  const network=vi.fn();
  vi.stubGlobal('fetch',network);
  useConnectionStore.getState().setManualOffline(true,false);
  cacheTrack(song);
  cacheTrack({...song,id:'fav-123',title:'Stronger'});
  usePlayerStore.setState({downloaded:new Set([song.id])});
  useLibraryStore.setState({favs:['fav-123']});
  render(<SearchTab {...props}/>);
  type('Kányé');
  expect(screen.getByText(/Sin conexión/)).toBeTruthy();
  expect(screen.getByText('Flashing Lights')).toBeTruthy();
  expect(screen.getByText('Stronger')).toBeTruthy();
  expect(api.searchSuggestions).not.toHaveBeenCalled();
  expect(api.searchYtm).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});
it('opens saved playlists, albums and personal lists from the local catalog by their own keys',()=>{
  useConnectionStore.getState().setManualOffline(true,false);
  cacheTrack(song);
  const goMix=vi.fn();
  const trackIds=[song.id];
  useLibraryStore.setState({
    savedAlbums:[{albumId:'MPRE1',title:'Disco local',trackIds}],
    savedPlaylists:[{playlistId:'PL1',name:'Selección local',trackIds}],
    playlists:[{id:'list-1',name:'Lista local',trackIds}],
  });
  render(<SearchTab {...props} goMix={goMix}/>);
  type('local');
  fireEvent.click(screen.getByText('Disco local'));
  fireEvent.click(screen.getByText('Lista local'));
  fireEvent.click(screen.getByText('Selección local'));
  expect(props.goPlaylist).toHaveBeenCalledWith(expect.objectContaining({playlistId:'PL1'}));
  expect(goMix.mock.calls.map(([mix])=>mix.label)).toEqual(['Disco local','Lista local']);
  expect(goMix.mock.calls[0][0].tracks[0].id).toBe(song.id);
  expect(api.searchYtm).not.toHaveBeenCalled();
});
it('plays and downloads the playlist in order, and saves its canonical playlistId',async()=>{
  render(<DetailView {...props} view={{type:'ytm-playlist',label:playlist.title,playlistId:playlist.playlistId}}/>);
  fireEvent.click(await screen.findByText('Reproducir'));
  fireEvent.click(screen.getByText('Descargar todo'));
  fireEvent.click(screen.getByText('Guardar en Biblioteca'));
  expect(props.play.mock.calls[0][1]).toEqual([song.id]);
  expect(props.downloadMany).toHaveBeenCalledWith([song.id]);
  expect(props.savePlaylist).toHaveBeenCalledWith(expect.objectContaining({playlistId:'PL123'}));
});
