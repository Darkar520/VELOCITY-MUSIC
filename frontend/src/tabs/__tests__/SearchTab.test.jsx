import {render,screen,cleanup,fireEvent,waitFor,act,within} from '@testing-library/react';
import {it,expect,beforeEach,afterEach,vi} from 'vitest';
import {SearchTab} from '../SearchTab.jsx';
import {DetailView} from '../DetailView.jsx';
import {api} from '../../api.js';
import {THEMES,BASE_VARS} from '../../constants.js';
import {useConnectionStore} from '../../store/connectionStore.js';
import {useLibraryStore} from '../../store/libraryStore.js';
import {usePlayerStore} from '../../store/playerStore.js';
import {cacheTrack} from '../../catalog.js';
import {accentInk,accentText} from '../search/organizeResults.js';
import {T,resetStores} from '../../__tests__/uiFixtures.js';

const PARAMS = {
  videos: 'EgWKAQIQAWoSEAQQAxAFEAkQChAVEA4QEBAR',
  songs: 'EgWKAQIIAWoSEAQQAxAFEAkQChAVEA4QEBAR',
  artists: 'EgWKAQIgAWoSEAQQAxAFEAkQChAVEA4QEBAR',
  albums: 'EgWKAQIYAWoSEAQQAxAFEAkQChAVEA4QEBAR',
  community: 'EgeKAQQoAEABahIQBBADEAUQCRAKEBUQDhAQEBE%3D',
  featured: 'EgeKAQQoADgBahIQBBADEAUQCRAKEBUQDhAQEBE%3D',
  profiles: 'EgWKAQJYAWoSEAQQAxAFEAkQChAVEA4QEBAR',
  episodes: 'EgWKAQJIAWoSEAQQAxAFEAkQChAVEA4QEBAR',
  podcasts: 'EgWKAQJQAWoSEAQQAxAFEAkQChAVEA4QEBAR',
};

const song = {type:'song',id:'track-12345',title:'Flashing Lights',artist:'Kanye West'};
const catalog = Array.from({length:60},(_,i)=>({...song,id:'catalog-'+i,title:'Song '+i,artist:'Artist '+(i%6)}));
const playlist = {type:'playlist',playlistId:'PL123',title:'Lo mejor'};

const result = {
  chips:[{label:'Canciones',params:'a%3D'}],
  correction:{automatic:true,corrected:'kanye west',original:'kayne weest',params:'strict'},
  blocks:[
    {type:'top',entity:{type:'artist',artistId:'UC123',title:'Kanye West',subtitle:'Artista • 347 M usuarios mensuales'},items:[song]},
    playlist,
    {type:'video',id:'video-12345',title:'All Day (Lyrics Video)',artist:'MusicLoudz'},
    {type:'episode',id:'ep-12345',title:'Drink Champs Full Episode',artist:'Drink Champs'},
    {type:'podcast',playlistId:'MPSP999',title:'NO FEAR NETWORK'},
    {type:'profile',artistId:'UCuser1',title:'bugsun'},
    {type:'shelf',title:'Otros álbumes',params:'albums',items:[{type:'album',albumId:'MPRE',title:'Graduation',subtitle:'Álbum • Kanye West • 2007'}]},
  ],
  continuation:'next',
};

const noisyRealWorldResult = {
  chips:[
    {label:'Vídeos',params:PARAMS.videos},
    {label:'Listas de la comunidad',params:PARAMS.community},
    {label:'Episodios',params:PARAMS.episodes},
    {label:'Perfiles',params:PARAMS.profiles},
    {label:'Canciones',params:PARAMS.songs},
    {label:'Listas de reproducción destacadas',params:PARAMS.featured},
    {label:'Álbumes',params:PARAMS.albums},
    {label:'Pódcasts',params:PARAMS.podcasts},
    {label:'Artistas',params:PARAMS.artists},
  ],
  blocks:[
    {type:'top',entity:{type:'video',id:'mimgWuGJKqE',title:'OUT OF MY MIND',artist:'Kanye West',subtitle:'Vídeo • Kanye West'},items:[]},
    {type:'song',id:'xJy1bCLx_Kc',title:'OUT OF MY MIND',artist:'Kanye West',subtitle:'Canción • Kanye West y Ye • 3,5 M reproducciones'},
    {type:'video',id:'07ipOgcPo30',title:'Out of my Mind but is made by Ye prime',artist:'F11 West'},
    {type:'video',id:'-D1z_P7lQ88',title:'Kanye West - OUT OF MY MIND (Lyrics)',artist:'MusicLoudz'},
    {type:'song',id:'song-fml',title:'FML',artist:'Kanye West',subtitle:'Canción • Kanye West • 20 M reproducciones'},
    {type:'song',id:'song-heart',title:'Heartless',artist:'Kanye West',subtitle:'Canción • Kanye West • 545 M reproducciones'},
    {type:'album',albumId:'MPREb_TLOP',title:'The Life Of Pablo',artist:'Kanye West',subtitle:'Álbum • Kanye West • 2016'},
    {type:'playlist',playlistId:'RDCLAKhiphop',title:'Kanye West · Out of My Mind',subtitle:'Lista de reproducción • YouTube Music • 92 canciones'},
    {type:'playlist',playlistId:'PLcommunity',title:'Kanye West Out of My Mind fan mix',artist:'Fan'},
    {type:'artist',artistId:'UCRY5dYsbIN5TylSbd7gVnZg',title:'Kanye West',cover:'',subtitle:'Artista • 349 M usuarios mensuales'},
    {type:'artist',artistId:'UCbJG1HvzgzaMe_15xfiUyWw',title:'JAY-Z',cover:'https://cdn.test/jayz-broken.jpg',subtitle:'Artista • 126 M usuarios mensuales'},
    {type:'episode',id:'ep-rogan',title:'Comentarios de Kanye West sobre Harriet Tubman'},
    {type:'podcast',playlistId:'MPSP_NFN',title:'NO FEAR NETWORK'},
    {type:'profile',artistId:'UC_bugsun',title:'bugsun'},
  ],
  continuation:'page2',
};

let props;
beforeEach(()=>{
  resetStores();
  props={
    T,play:vi.fn(),addSearch:vi.fn(),removeSearch:vi.fn(),recentSearches:['Radiohead'],
    goArtist:vi.fn(),goAlbum:vi.fn(),goPlaylist:vi.fn(),onToggleFav:vi.fn(),
    downloadMany:vi.fn(),savePlaylist:vi.fn(),startSelection:vi.fn(),
  };
  vi.spyOn(api,'searchSuggestions').mockResolvedValue([
    {type:'query',title:'kanye west'},
    playlist,
    {type:'video',id:'sug-vid',title:'Lyrics Video Suggestion'},
    {type:'episode',id:'sug-ep',title:'Podcast Episode Suggestion'},
    {type:'podcast',playlistId:'MPSP_S',title:'Podcast Show Suggestion'},
    {type:'profile',artistId:'UC_prof',title:'bugsun'},
  ]);
  vi.spyOn(api,'searchYtm').mockResolvedValue(result);
  vi.spyOn(api,'moreYtm').mockResolvedValue({
    blocks:[
      {type:'video',id:'more-vid',title:'Fan Remix Video'},
      {type:'episode',id:'more-ep',title:'Reaction Episode'},
      {type:'podcast',playlistId:'MPSP_M',title:'More Podcast'},
      {...song,id:'next-track',title:'Ultralight Beam'},
    ],
  });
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
const key=k=>fireEvent.keyDown(input(),{key:k});

it('muestra una sola sección editorial si Music corrige la búsqueda y confirma la grabación', async () => {
  const member = {type:'playlist',playlistId:'RDCLAKfound',title:'Clásicos de los 2000'};
  const other = {type:'playlist',playlistId:'RDCLAKother',title:'Otros éxitos'};
  api.searchYtm.mockResolvedValueOnce({
    blocks:[
      { type:'top', entity:song, items:[member] },
      { type:'shelf', title:'Listas', items:[member, other, playlist] },
    ],
  });
  api.ytmPlaylist.mockImplementation(async id => ({tracks:id === member.playlistId ? [song] : []}));
  render(<SearchTab {...props}/>);
  type('Flasing Ligths'); key('Enter');
  await screen.findByText(member.title);
  const section = screen.getByRole('region', {name:'Listas de reproducción destacadas'});
  expect(within(section).getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByText(other.title)).toBeNull();
  expect(screen.queryByText(playlist.title)).toBeNull();
  expect(api.ytmPlaylist).toHaveBeenCalledTimes(2);
});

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

it('debounces, aborts stale requests, excludes non-musical suggestions and supports keyboard navigation', async()=>{
  render(<SearchTab {...props}/>);
  type('ka');
  expect(api.searchSuggestions).not.toHaveBeenCalled();
  await screen.findByText('nye west');
  // Non-musical suggestions (video, episode, podcast, profile) must never appear.
  expect(screen.queryByText('Lyrics Video Suggestion')).toBeNull();
  expect(screen.queryByText('Podcast Episode Suggestion')).toBeNull();
  expect(screen.queryByText('Podcast Show Suggestion')).toBeNull();
  expect(screen.queryByText('bugsun')).toBeNull();

  const signal=api.searchSuggestions.mock.calls[0][1];
  type('kanye');
  expect(signal.aborted).toBe(true);
  expect((await screen.findByText('west')).tagName).toBe('STRONG');
  key('ArrowDown');key('ArrowDown');key('ArrowUp');key('Enter');
  await screen.findByRole('region',{name:'Resultado principal'});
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

it('creates a song mix from the chosen recording without playing, saving or mixing searches', async()=>{
  const goMix = vi.fn();
  let resolve;
  const next = api.radio.mockReturnValueOnce(new Promise(r=>{resolve=r;}))
    .mockResolvedValueOnce([{...song,id:'different',title:'New song'},song,song,...catalog]);
  const other = {...song,id:'different',title:'New song'};
  api.searchYtm.mockResolvedValueOnce({blocks:[song]}).mockResolvedValueOnce({blocks:[other]});
  render(<SearchTab {...props} goMix={goMix}/>);
  type(song.title);key('Enter');
  await waitFor(()=>expect(next).toHaveBeenCalledWith(song.id,100,expect.any(AbortSignal)));
  type(other.title);key('Enter');
  const open = await screen.findByRole('button',{name:'Abrir Mix de New song'});
  expect(next.mock.calls[0][2].aborted).toBe(true);
  await act(async()=>resolve([{...song,id:'stale',title:'Too late'}]));
  fireEvent.click(open);
  const ids=goMix.mock.calls[0][0].tracks.map(t=>t.id);
  expect(ids[0]).toBe(other.id);
  expect(ids).toHaveLength(50);
  expect(new Set(ids).size).toBe(50);
  expect(ids).toContain(song.id);
  expect(ids).not.toContain('stale');
  expect(props.play).not.toHaveBeenCalled();
  expect(props.savePlaylist).not.toHaveBeenCalled();
});

it('uses the title track when the catalog puts its album first',async()=>{
  const goMix = vi.fn();
  const titleTrack = {...song,id:'title-track',title:'Title Track'};
  const peer = {...song,id:'peer',title:'Another hit',artist:'Another artist'};
  const next = api.radio.mockResolvedValueOnce([song,peer,...catalog]);
  api.searchYtm.mockResolvedValueOnce({blocks:[
    {type:'top',entity:{type:'album',albumId:'MPRE_A',title:titleTrack.title,artist:song.artist},items:[]},
    song,titleTrack,
  ]});
  render(<SearchTab {...props} goMix={goMix}/>);
  type(titleTrack.title);key('Enter');
  fireEvent.click(await screen.findByRole('button',{name:'Abrir Mix de Title Track'}));
  expect(next).toHaveBeenCalledWith(titleTrack.id,100,expect.any(AbortSignal));
  const ids=goMix.mock.calls[0][0].tracks.map(t=>t.id);
  expect(ids[0]).toBe(titleTrack.id);
  expect(ids).toHaveLength(50);
  expect(ids).toEqual(expect.arrayContaining([peer.id,song.id]));
});

it('keeps the ranked artist queue and the generated list in the same order',async()=>{
  const goMix=vi.fn(), artistId='UC123';
  const tracks=catalog.slice(0,50).map(({title},i)=>({...song,title,artistId,id:'hit-'+i}));
  api.searchYtm.mockResolvedValueOnce({rankedArtistId:artistId,blocks:[
    {...result.blocks[0],items:tracks.slice(0,3)},...tracks.slice(3),{...song,artistId:'UCother'},
  ]});
  render(<SearchTab {...props} goMix={goMix}/>);
  type('Kanye West');key('Enter');
  const mixButton=(await screen.findByText('Esenciales de Kanye West')).closest('button');
  expect(mixButton.getAttribute('aria-label')).toBe('Abrir Esenciales de Kanye West');
  fireEvent.click(mixButton);
  const mix=goMix.mock.calls[0][0];
  expect(mix.playlistId).toBe('mix:search:artist:UC123');
  expect(api.artist).not.toHaveBeenCalled();
  expect(mix.tracks.map(t=>t.id)).toEqual(tracks.map(t=>t.id));
  fireEvent.click(within(screen.getByRole('region',{name:'Resultado principal'})).getByRole('button',{name:'Reproducir'}));
  expect(props.play.mock.calls[0][1]).toEqual(tracks.map(t=>t.id));
});

it('offers Radio for a single song without a top card and never repeats it below',async()=>{
  api.searchYtm.mockResolvedValueOnce({blocks:[{type:'shelf',title:'Canciones',items:[song]}]});
  render(<SearchTab {...props}/>);
  type(song.title); key('Enter');
  const hero = await screen.findByRole('region',{name:'Resultado principal'});
  expect(screen.getAllByText(song.title)).toHaveLength(1);
  fireEvent.click(within(hero).getByRole('button',{name:'Reproducir'}));
  expect(props.play).toHaveBeenLastCalledWith(expect.objectContaining({id:song.id}),[song.id],{radio:true,lightRadio:true});
  fireEvent.click(within(hero).getByRole('button',{name:'Radio'}));
  expect(props.play).toHaveBeenLastCalledWith(expect.objectContaining({id:song.id}),[song.id],{radio:true,lightRadio:true,newRadio:true});
});

it.each([
  {type:'artist',artistId:'UC123',title:'Kanye West'},
  {type:'album',albumId:'MPRE',title:'Graduation'},
])('preserves $type playback and shuffle while using one track to start Radio',async entity=>{
  const second={...song,id:'track-23456',title:'Stronger'};
  api.searchYtm.mockResolvedValueOnce({blocks:[{type:'top',entity,items:[song,second]}]});
  render(<SearchTab {...props}/>);
  type(entity.title); key('Enter');
  const hero = await screen.findByRole('region',{name:'Resultado principal'});
  fireEvent.click(within(hero).getByRole('button',{name:'Reproducir'}));
  expect(props.play.mock.calls.at(-1)[1]).toEqual([song.id,second.id]);
  fireEvent.click(within(hero).getByRole('button',{name:'Aleatorio'}));
  expect(props.play.mock.calls.at(-1)[1].slice().sort()).toEqual([song.id,second.id]);
  fireEvent.click(within(hero).getByRole('button',{name:'Radio'}));
  expect(props.play).toHaveBeenLastCalledWith(expect.objectContaining({id:song.id}),[song.id],{radio:true,lightRadio:true,newRadio:true});
});

it('loads a track for an artist without embedded songs and cancels a stale selection',async()=>{
  api.searchYtm.mockResolvedValueOnce({blocks:[{...result.blocks[0],items:[]},song]});
  let finish;
  api.artist.mockReturnValueOnce(new Promise(resolve=>{finish=resolve;}))
    .mockResolvedValueOnce({tracks:[],topSongs:[song]});
  render(<SearchTab {...props}/>);
  type('Kanye West'); key('Enter');
  const hero = await screen.findByRole('region',{name:'Resultado principal'});
  const radio = within(hero).getByRole('button',{name:'Radio'});
  fireEvent.click(radio);
  fireEvent.click(screen.getByText(song.title));
  expect(api.artist.mock.calls[0][1].aborted).toBe(true);
  await act(async()=>finish({topSongs:[{...song,id:'obsolete'}]}));
  expect(props.play).toHaveBeenCalledTimes(1);
  fireEvent.click(radio);
  await waitFor(()=>expect(props.play).toHaveBeenLastCalledWith(expect.objectContaining({id:song.id}),[song.id],
    {radio:true,lightRadio:true,newRadio:true}));
});

it('excludes videos/episodes/podcasts/profiles, organizes clean sections, starts lightweight radio and follows chips, shelves and continuation',async()=>{
  render(<SearchTab {...props}/>);
  type('kayne weest'); key('Enter');
  fireEvent.click(await screen.findByText('Flashing Lights'));
  expect(props.play).toHaveBeenCalledWith(expect.objectContaining({id:song.id}),[song.id],{radio:true,lightRadio:true});

  // Zero non-musical items or labels rendered.
  expect(screen.queryByText('All Day (Lyrics Video)')).toBeNull();
  expect(screen.queryByText('Drink Champs Full Episode')).toBeNull();
  expect(screen.queryByText('NO FEAR NETWORK')).toBeNull();
  expect(screen.queryByText('bugsun')).toBeNull();
  expect(screen.queryByText('Vídeo')).toBeNull();
  expect(screen.queryByText('Episodio')).toBeNull();

  // Continuation also strips videos/episodes/podcasts while keeping musical tracks.
  fireEvent.click(screen.getByText('Cargar más'));
  await screen.findByText('Ultralight Beam');
  expect(screen.queryByText('Fan Remix Video')).toBeNull();
  expect(screen.queryByText('Reaction Episode')).toBeNull();
  expect(screen.queryByText('More Podcast')).toBeNull();

  // Chips, shelf "Ver todo", and spelling correction keep working.
  fireEvent.click(within(screen.getByRole('navigation',{name:'Filtros de búsqueda'})).getByText('Canciones'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe('a%3D'));
  fireEvent.click(within(screen.getByRole('navigation',{name:'Filtros de búsqueda'})).getByText('Todo'));
  const albumsSection = await screen.findByRole('region',{name:'Álbumes'});
  fireEvent.click(within(albumsSection).getByText('Ver todo'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe('albums'));
  fireEvent.click(await screen.findByText('Buscar «kayne weest»'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe('strict'));
});

it('enforces strict chip order, Artists-before-Songs hierarchy, scoped Seleccionar, and visible artist avatar fallbacks',async()=>{
  api.searchYtm.mockResolvedValueOnce(noisyRealWorldResult);
  const {container} = render(<SearchTab {...props}/>);
  type('Kanye west out of my mind'); key('Enter');
  await screen.findByText('FML');

  // 1. Strict chip order: Todo -> Artistas -> Canciones -> Álbumes -> Listas, zero non-musical chips.
  const nav = screen.getByRole('navigation',{name:'Filtros de búsqueda'});
  const chipLabels = within(nav).getAllByRole('button').map(b => b.textContent);
  expect(chipLabels).toEqual(['Todo','Artistas','Canciones','Álbumes','Listas']);
  for (const forbidden of ['Vídeos','Episodios','Pódcasts','Perfiles','Listas de reproducción destacadas','Listas de la comunidad']) {
    expect(within(nav).queryByText(forbidden)).toBeNull();
  }

  // 2. Zero videos, episodes, podcasts or user profiles anywhere in Todo.
  expect(screen.queryByText('Out of my Mind but is made by Ye prime')).toBeNull();
  expect(screen.queryByText('Kanye West - OUT OF MY MIND (Lyrics)')).toBeNull();
  expect(screen.queryByText('Comentarios de Kanye West sobre Harriet Tubman')).toBeNull();
  expect(screen.queryByText('NO FEAR NETWORK')).toBeNull();
  expect(screen.queryByText('bugsun')).toBeNull();

  // 3. Promoted official song Hero instead of video Hero.
  const hero = screen.getByRole('region',{name:'Resultado principal'});
  expect(within(hero).getByText('OUT OF MY MIND')).toBeTruthy();
  expect(within(hero).getByText('Canción')).toBeTruthy();

  // 4. Section order strictly Artistas -> Canciones -> Álbumes -> Listas.
  const artistsSec = screen.getByRole('region',{name:'Artistas'});
  const songsSec = screen.getByRole('region',{name:'Canciones'});
  const albumsSec = screen.getByRole('region',{name:'Álbumes'});
  const playlistsSec = screen.getByRole('region',{name:'Listas de reproducción destacadas'});
  expect(within(playlistsSec).getByText('Kanye West · Out of My Mind')).toBeTruthy();
  expect(screen.queryByText(/fan mix/)).toBeNull();
  expect(artistsSec.compareDocumentPosition(songsSec) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(songsSec.compareDocumentPosition(albumsSec) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(albumsSec.compareDocumentPosition(playlistsSec) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // 5. Seleccionar is strictly inside the Canciones section (not floating loose).
  expect(within(songsSec).getByRole('button',{name:'Seleccionar'})).toBeTruthy();
  expect(screen.getAllByRole('button',{name:'Seleccionar'})).toHaveLength(1);

  // 6. Artist without cover URL (Kanye West) AND artist whose image errors (JAY-Z) render visible monogram fallback.
  expect(within(artistsSec).getByText('KW')).toBeTruthy();
  const jayImg = artistsSec.querySelector('img');
  expect(jayImg).toBeTruthy();
  fireEvent.error(jayImg);
  expect(artistsSec.querySelectorAll('[data-cover-fallback="active"]').length).toBe(2);
  expect(within(artistsSec).getByText('JZ')).toBeTruthy();

  // 7. Filtered Artistas view has 0 Seleccionar buttons.
  api.searchYtm.mockResolvedValueOnce({
    chips: noisyRealWorldResult.chips.map(c => ({...c, selected: c.params === PARAMS.artists})),
    blocks: [{type:'artist',artistId:'UC1',title:'Kanye West',cover:'',subtitle:'Artista • 349 M usuarios mensuales'}],
  });
  fireEvent.click(within(nav).getByText('Artistas'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe(PARAMS.artists));
  expect(screen.queryByRole('button',{name:'Seleccionar'})).toBeNull();

  // 8. Filtered Canciones view keeps Seleccionar inside the Canciones header.
  api.searchYtm.mockResolvedValueOnce({
    chips: noisyRealWorldResult.chips.map(c => ({...c, selected: c.params === PARAMS.songs})),
    blocks: [{type:'song',id:'s1',title:'FML',artist:'Kanye West'}],
  });
  fireEvent.click(within(nav).getByText('Canciones'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe(PARAMS.songs));
  const filteredSongs = screen.getByRole('region',{name:'Canciones'});
  expect(within(filteredSongs).getByRole('button',{name:'Seleccionar'})).toBeTruthy();
  fireEvent.click(within(filteredSongs).getByRole('button',{name:'Radio'}));
  expect(props.play).toHaveBeenCalledWith(expect.objectContaining({id:'s1'}),['s1'],{radio:true,lightRadio:true,newRadio:true});

  // 9. Listas goes straight to the editorial results, even if community comes first.
  let resolveListas;
  api.searchYtm.mockReturnValueOnce(new Promise(r => { resolveListas = r; }));
  fireEvent.click(within(nav).getByText('Listas'));
  const pressedWhileLoading = within(nav).getAllByRole('button').filter(b => b.getAttribute('aria-pressed') === 'true');
  expect(pressedWhileLoading.map(b => b.textContent)).toEqual(['Listas']);
  await act(async () => {
    resolveListas({
      chips: noisyRealWorldResult.chips.map(c => ({...c, selected: c.params === PARAMS.featured})),
      blocks: [{type:'playlist',playlistId:'PL1',title:'Kanye Mix',subtitle:'Lista de reproducción • Dripill'},
        {type:'playlist',playlistId:'RDCLAKhiphop',title:'Kanye West · Out of My Mind'}],
    });
  });
  expect(screen.queryByRole('button',{name:'Seleccionar'})).toBeNull();
  expect(screen.queryByRole('group',{name:'Tipo de listas'})).toBeNull();
  expect(screen.queryByText('Kanye Mix')).toBeNull();
  expect(screen.getByText('Kanye West · Out of My Mind')).toBeTruthy();
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe(PARAMS.featured));
  expect(container.querySelector('.vm-video')).toBeNull();
});

const featured = {type:'playlist',playlistId:'RDCLAK123',title:'Kanye West esenciales'};
const mixedPage = {
  chips:noisyRealWorldResult.chips,
  blocks:[
    song,
    {type:'artist',artistId:'UC123',title:'Artista invitado'},
    {type:'album',albumId:'AL123',title:'Álbum invitado'},
    featured,
  ],
};

it.each([
  ['Canciones','songs',null],
  ['Artistas','artists','Artista invitado'],
  ['Álbumes','albums','Álbum invitado'],
  ['Listas','playlists',featured.title],
])('routes heterogeneous %s results by identity and keeps controls on tracks only',async(label,kind,card)=>{
  api.searchYtm.mockResolvedValue(mixedPage);
  const {container}=render(<SearchTab {...props}/>);
  type('Kanye West'); key('Enter');
  const nav=await screen.findByRole('navigation',{name:'Filtros de búsqueda'});
  fireEvent.click(within(nav).getByText(label));
  await waitFor(()=>expect(container.querySelector('.vm-filtered-'+kind)).toBeTruthy());
  const section=container.querySelector('.vm-filtered-'+kind);
  expect(section.querySelectorAll('.vm-recording')).toHaveLength(1);
  expect(section.querySelectorAll('.vm-entity')).toHaveLength(card?2:3);
  const cards=section.querySelectorAll('.vm-artist-card,.vm-media-card');
  expect(cards).toHaveLength(card?1:0);
  if(card) expect(cards[0].textContent).toContain(card);
  const controls=within(section).getAllByLabelText('Añadir a Me gusta');
  expect(controls).toHaveLength(1);
  fireEvent.click(controls[0]);
  expect(props.onToggleFav).toHaveBeenCalledWith(song.id);
  for(const item of mixedPage.blocks.slice(1)) fireEvent.click(within(section).getByText(item.title));
  expect(props.goArtist).toHaveBeenCalledWith('UC123','Artista invitado');
  expect(props.goAlbum).toHaveBeenCalledWith('AL123','Álbum invitado',undefined,null,undefined);
  expect(props.goPlaylist).toHaveBeenCalledWith(featured);
  expect(props.play).not.toHaveBeenCalled();
  fireEvent.click(within(section).getByText(song.title));
  expect(props.play).toHaveBeenCalledOnce();
});

it('ignores repeat chips and allows an identical failed request to retry',async()=>{
  api.searchYtm.mockResolvedValue(mixedPage);
  render(<SearchTab {...props}/>);
  type('Kanye West'); key('Enter');
  const nav=await screen.findByRole('navigation',{name:'Filtros de búsqueda'});
  const chip=label=>fireEvent.click(within(nav).getByText(label));
  chip('Todo');
  expect(api.searchYtm).toHaveBeenCalledTimes(1);
  chip('Listas');
  await screen.findByText(featured.title);
  chip('Listas');
  expect(api.searchYtm).toHaveBeenCalledTimes(2);
  expect(api.searchYtm.mock.calls.map(c=>c[1])).toEqual(['',PARAMS.featured]);
  api.searchYtm.mockRejectedValueOnce(new Error('offline'));
  chip('Canciones');
  chip('Canciones');
  await screen.findByRole('alert');
  expect(api.searchYtm).toHaveBeenCalledTimes(3);
  chip('Canciones');
  await screen.findByRole('button',{name:'Seleccionar'});
  chip('Canciones');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(api.searchYtm).toHaveBeenCalledTimes(4);
});

it('checks editorial track membership, ignores unrelated lists and uses the featured token for Ver todo',async()=>{
  api.searchYtm.mockResolvedValue({chips:noisyRealWorldResult.chips,blocks:[
    {type:'top',entity:{type:'playlist',playlistId:'PLfan',title:'Soda Stereo fan'},items:[]},
    {type:'playlist',playlistId:'RDCLAK1',title:'Éxitos de los 80'},
    {type:'playlist',playlistId:'RDCLAK2',title:'Soda Stereophonics'},
    {type:'playlist',playlistId:'RDCLAK3',title:'Sin datos'},
    {type:'playlist',playlistId:'RDCLAK4',title:'Otra lista'},
  ]});
  api.ytmPlaylist.mockResolvedValueOnce({tracks:[{artist:'Soda Stéreo',title:'Persiana americana'}]})
    .mockResolvedValueOnce({tracks:[song]}).mockRejectedValueOnce(new Error('timeout'));
  render(<SearchTab {...props}/>);
  type('Soda Stereo'); key('Enter');
  await screen.findByText('Éxitos de los 80');
  expect(api.ytmPlaylist).toHaveBeenCalledTimes(3);
  expect(screen.queryByText(/Stereophonics|fan|Sin datos|Otra lista/)).toBeNull();
  api.searchYtm.mockResolvedValueOnce({blocks:[
    {type:'playlist',playlistId:'RDCLAK5',title:'Presentando a Soda Stereo'},
    {type:'playlist',playlistId:'RDCLAK5',title:'Duplicada'},
  ]});
  fireEvent.click(screen.getByText('Ver todo'));
  await waitFor(()=>expect(api.searchYtm.mock.calls.at(-1)[1]).toBe(PARAMS.featured));
  await screen.findByText('Presentando a Soda Stereo');
  expect(screen.getAllByText('Éxitos de los 80')).toHaveLength(1);
  expect(screen.queryByText('Duplicada')).toBeNull();
  expect(api.ytmPlaylist).toHaveBeenCalledTimes(3);
  type('Otra búsqueda'); key('Enter');
  await waitFor(()=>expect(screen.queryByText('Éxitos de los 80')).toBeNull());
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
  expect(screen.queryByRole('button',{name:'Radio'})).toBeNull();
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

it('guarantees WCAG AA contrast (>= 4.5:1) for active chips across every Velocity theme',()=>{
  const lum = hex => {
    const c = hex.replace('#','');
    const [r,g,b] = [0,2,4].map(i => {
      const v = parseInt(c.slice(i,i+2),16) / 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const [keyName, theme] of Object.entries(THEMES)) {
    const ink = accentInk(theme.accent);
    const l1 = Math.max(lum(theme.accent), lum(ink));
    const l2 = Math.min(lum(theme.accent), lum(ink));
    const ratio = (l1 + 0.05) / (l2 + 0.05);
    expect(ratio, `Theme ${keyName} (${theme.accent} vs ${ink})`).toBeGreaterThanOrEqual(4.5);

    const surf0 = theme.vars?.['--surf-0'] || BASE_VARS['--surf-0'];
    const textAccent = accentText(theme.accent, surf0);
    const tl1 = Math.max(lum(textAccent), lum(surf0));
    const tl2 = Math.min(lum(textAccent), lum(surf0));
    const textRatio = (tl1 + 0.05) / (tl2 + 0.05);
    expect(textRatio, `Theme ${keyName} text (${textAccent} on ${surf0})`).toBeGreaterThanOrEqual(4.5);
  }
});

it('keeps the filter chip bar mounted with Todo active when returning from a filtered chip', async () => {
  api.searchYtm.mockResolvedValueOnce(noisyRealWorldResult);
  render(<SearchTab {...props} />);
  type('Kanye west out of my mind'); key('Enter');
  const nav = await screen.findByRole('navigation', { name: 'Filtros de búsqueda' });

  api.searchYtm.mockResolvedValueOnce({
    chips: noisyRealWorldResult.chips.map(c => ({ ...c, selected: c.params === PARAMS.artists })),
    blocks: [{ type: 'artist', artistId: 'UC1', title: 'Kanye West', subtitle: 'Artista • 349 M usuarios mensuales' }],
  });
  fireEvent.click(within(nav).getByText('Artistas'));
  await waitFor(() => expect(api.searchYtm).toHaveBeenCalledTimes(2));

  let resolveTodo;
  api.searchYtm.mockReturnValueOnce(new Promise(r => { resolveTodo = r; }));
  fireEvent.click(within(nav).getByText('Todo'));

  // Chip bar must remain mounted while Todo loads, with only Todo pressed.
  const navWhileLoading = screen.getByRole('navigation', { name: 'Filtros de búsqueda' });
  const buttons = within(navWhileLoading).getAllByRole('button');
  expect(buttons.map(b => b.textContent)).toEqual(['Todo', 'Artistas', 'Canciones', 'Álbumes', 'Listas']);
  expect(buttons.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.textContent)).toEqual(['Todo']);

  await act(async () => { resolveTodo(noisyRealWorldResult); });
});

it('preserves the active Listas chip even when YTM omits params on the selected featured chip', async () => {
  api.searchYtm.mockResolvedValueOnce({
    chips: [
      { label: 'Artistas', params: PARAMS.artists, selected: false },
      { label: 'Listas de reproducción destacadas', params: '', selected: true },
    ],
    blocks: [{ type: 'playlist', playlistId: 'RDCLAK_ONLY', title: 'Kanye West Essentials' }],
  });
  render(<SearchTab {...props} />);
  type('Kanye West'); key('Enter');
  const nav = await screen.findByRole('navigation', { name: 'Filtros de búsqueda' });
  expect(within(nav).getAllByRole('button').map(b => b.textContent)).toEqual(['Todo', 'Artistas', 'Listas']);
  expect(within(nav).getByText('Listas').getAttribute('aria-pressed')).toBe('false');

  // When params is set (filtered Listas view) and YTM returns selected featured chip with empty params.
  api.searchYtm.mockResolvedValueOnce({
    chips: [
      { label: 'Artistas', params: PARAMS.artists, selected: false },
      { label: 'Listas de la comunidad', params: PARAMS.community, selected: false },
      { label: 'Listas de reproducción destacadas', params: '', selected: true },
    ],
    blocks: [{ type: 'playlist', playlistId: 'RDCLAK_ONLY', title: 'Kanye West Essentials' }],
  });
  fireEvent.click(within(nav).getByText('Artistas'));
  await waitFor(() => expect(api.searchYtm).toHaveBeenCalledTimes(2));
  expect(within(screen.getByRole('navigation', { name: 'Filtros de búsqueda' })).getByText('Listas')).toBeTruthy();
});

it('does not re-fetch checked playlists on Cargar más, suppresses empty Listas auto-loop and stops cyclic tokens', async () => {
  let intersect;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb) { intersect = cb; }
    observe() {}
    disconnect() {}
  });
  api.searchYtm.mockResolvedValueOnce({
    chips: noisyRealWorldResult.chips,
    blocks: [
      { type: 'playlist', playlistId: 'RDCLAK_M1', title: 'Clásicos 80' },
      { type: 'playlist', playlistId: 'RDCLAK_NO1', title: 'Otro Mix' },
    ],
    continuation: 'PAGE_2',
  });
  api.ytmPlaylist
    .mockResolvedValueOnce({ tracks: [{ artist: 'Soda Stereo', title: 'Persiana Americana' }] })
    .mockResolvedValueOnce({ tracks: [{ artist: 'Other', title: 'Unrelated' }] });

  render(<SearchTab {...props} />);
  type('Soda Stereo'); key('Enter');
  await screen.findByText('Clásicos 80');
  expect(api.ytmPlaylist).toHaveBeenCalledTimes(2);

  // Loading more songs in Todo must NOT re-query RDCLAK_M1 / RDCLAK_NO1 or drop Clásicos 80.
  api.moreYtm
    .mockResolvedValueOnce({ blocks: [{ type: 'song', id: 'soda-1', title: 'De Música Ligera', artist: 'Soda Stereo' }], continuation: 'PAGE_3' })
    .mockResolvedValueOnce({ blocks: [{ type: 'song', id: 'soda-2', title: 'Signos', artist: 'Soda Stereo' }], continuation: 'PAGE_2' });
  fireEvent.click(screen.getByText('Cargar más'));
  await screen.findByText('De Música Ligera');
  expect(screen.getByText('Clásicos 80')).toBeTruthy();
  expect(api.ytmPlaylist).toHaveBeenCalledTimes(2);

  // Cyclic continuation PAGE_3 -> PAGE_2 must terminate pagination cleanly.
  fireEvent.click(screen.getByText('Cargar más'));
  await screen.findByText('Signos');
  expect(screen.queryByText('Cargar más')).toBeNull();

  // In filtered Listas with 0 matches + continuation (new query with no Todo preview),
  // IntersectionObserver must NOT auto-fire loadMore.
  intersect = null;
  api.searchYtm
    .mockResolvedValueOnce({ chips: noisyRealWorldResult.chips, blocks: [{ type: 'song', id: 's-empty', title: 'Track', artist: 'Rare Artist' }] })
    .mockResolvedValueOnce({
      chips: noisyRealWorldResult.chips.map(c => ({ ...c, selected: c.params === PARAMS.featured })),
      blocks: [{ type: 'playlist', playlistId: 'RDCLAK_MISS', title: 'Jazz Nocturno' }],
      continuation: 'LISTAS_P2',
    });
  api.ytmPlaylist.mockResolvedValueOnce({ tracks: [{ artist: 'Miles Davis', title: 'So What' }] });
  type('Rare Artist'); key('Enter');
  await screen.findByText('Track');
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Filtros de búsqueda' })).getByText('Listas'));
  await screen.findByText('No encontramos listas destacadas relacionadas con esta búsqueda.');
  expect(intersect).toBeNull();
});

it('shows empty state in Todo when only non-editorial playlists exist, promotes decorated video titles and frames artist suggestions', async () => {
  // 1. Artist suggestion wraps CoverImg in visible outer ring container (.vm-choice-artist).
  api.searchSuggestions.mockResolvedValueOnce([
    { type: 'artist', artistId: 'UC_KW', title: 'Kanye West', cover: 'https://lh3.googleusercontent.com/black=w120-h120', subtitle: 'Artista • 347 M usuarios mensuales' },
  ]);
  const { container } = render(<SearchTab {...props} />);
  type('kanye');
  await screen.findByText('Kanye West');
  expect(container.querySelector('.vm-choice-artist')).toBeTruthy();

  // 2. Decorated video TopResult ("Kanye West - Runaway (Official Music Video)") promotes official song "Runaway".
  api.searchYtm.mockResolvedValueOnce({
    chips: noisyRealWorldResult.chips,
    blocks: [
      { type: 'top', entity: { type: 'video', id: 'vid-run', title: 'Kanye West - Runaway (Official Music Video)', artist: 'Kanye West' }, items: [] },
      { type: 'song', id: 'song-run', title: 'Runaway', artist: 'Kanye West' },
      { type: 'song', id: 'song-pwr', title: 'Power', artist: 'Kanye West' },
    ],
  });
  type('Kanye West Runaway'); key('Enter');
  const hero = await screen.findByRole('region', { name: 'Resultado principal' });
  expect(within(hero).getByText('Runaway')).toBeTruthy();

  // 3. Todo with only community playlists renders empty status instead of a blank screen.
  api.searchYtm.mockResolvedValueOnce({
    chips: [],
    blocks: [{ type: 'playlist', playlistId: 'PL_FAN_ONLY', title: 'Random User Mix', artist: 'FanUser' }],
  });
  type('consulta rara sin editoriales'); key('Enter');
  await screen.findByText('Sin resultados para «consulta rara sin editoriales».');

  // 4. Shelf "Ver todo" with a different params token highlights the structurally matching chip (not stale chip.selected).
  api.searchYtm.mockResolvedValueOnce({
    chips: [
      { label: 'Canciones', params: PARAMS.songs, selected: true },
      { label: 'Álbumes', params: PARAMS.albums, selected: false },
    ],
    blocks: [
      { type: 'shelf', title: 'Álbumes', params: 'albums', items: [{ type: 'album', albumId: 'MPRE_A', title: 'Graduation', artist: 'Kanye West' }] },
    ],
  });
  type('Kanye Graduation'); key('Enter');
  const albumsSection = await screen.findByRole('region', { name: 'Álbumes' });
  let resolveAlbums;
  api.searchYtm.mockReturnValueOnce(new Promise(r => { resolveAlbums = r; }));
  fireEvent.click(within(albumsSection).getByText('Ver todo'));
  const nav = screen.getByRole('navigation', { name: 'Filtros de búsqueda' });
  const pressed = within(nav).getAllByRole('button').filter(b => b.getAttribute('aria-pressed') === 'true');
  expect(pressed.map(b => b.textContent)).toEqual(['Álbumes']);
  await act(async () => { resolveAlbums({ chips: [], blocks: [{ type: 'album', albumId: 'MPRE_A', title: 'Graduation', artist: 'Kanye West' }] }); });
});
