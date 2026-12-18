import React from 'react';
import {render,screen,fireEvent,cleanup,within,renderHook} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {HomePreferences,useHomeLayout} from '../components/HomePreferences.jsx';
import {HomeDiscovery} from '../components/HomeDiscovery.jsx';
import {homeLayout,homeRanking,HOME_SECTIONS} from '../feed/homeLayout.js';
import {usePersonalizedShelves} from '../hooks/usePersonalizedShelves.js';
import {api} from '../api.js';

afterEach(()=>{cleanup();vi.restoreAllMocks();localStorage.clear();});
const song=(id,artist)=>({id,title:'Song '+id,artist});
const known=song('liked','Soda Stereo'), related=song('related','Soda Stereo'), fresh=song('new','Eagles');
const tracks=[related,known,fresh,...Array.from({length:47},(_,i)=>song(String(i),'Artist '+i))];
const featured={label:'Tu frecuencia',featured:true,tracks};
const rows=[{section:'En tu frecuencia',mixes:[featured]},{section:'Tus playlists',mixes:[
  {label:'Old',tracks:[known,related]},{label:'New',tracks:[fresh]},
]}];

function Home({account='one'}) {
  const settings=useHomeLayout(account);
  return <>
    <HomePreferences key={account} {...settings} onEditPrefs={vi.fn()}/>
    <HomeDiscovery account={account} layout={settings.layout} rows={rows} searchSection={<p>Mis búsquedas</p>} play={vi.fn()} goMix={vi.fn()}/>
  </>;
}
const click=name=>fireEvent.click(screen.getByRole('button',{name}));
const open=()=>click('Personalizar Inicio');

it('persists visibility, order and mode per account, including cancel and reset',()=>{
  const first=render(<Home/>);
  click('Descubrir');
  open();click('Subir A continuación');
  fireEvent.click(screen.getByRole('checkbox',{name:'Playlists y colecciones'}));
  click('Guardar');
  first.unmount();
  const {container,rerender}=render(<Home/>);
  expect(container.querySelector('.discovery-cycle').firstElementChild.textContent).toBe('Mis búsquedas');
  expect(screen.queryByText('Tus playlists')).toBeNull();
  expect(screen.getByRole('button',{name:'Descubrir'}).getAttribute('aria-pressed')).toBe('true');
  open();click('Restablecer');click('Cancelar cambios');
  expect(screen.queryByText('Tus playlists')).toBeNull();
  rerender(<Home account="two"/>);
  expect(screen.getByText('Tus playlists')).toBeTruthy();
  expect(container.querySelector('.discovery-cycle').firstElementChild.className).toBe('discovery-hero');
  rerender(<Home/>);
  expect(screen.queryByText('Tus playlists')).toBeNull();
  open();click('Restablecer');click('Guardar');
  expect(screen.getByText('Tus playlists')).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('velocity.home-layout.one'))).toEqual(homeLayout());
});

it('preserves a usable section and recovers from unknown, duplicate and corrupted settings',()=>{
  expect(homeLayout({order:['songs','songs','other'],hidden:Object.keys(HOME_SECTIONS),mode:'constructor'}))
    .toEqual({order:['songs','featured','search','personal','playlists'],hidden:[],mode:'balanced'});
  localStorage.setItem('velocity.home-layout.one','bad json');
  render(<Home/>);
  open();
  const toggles=screen.getAllByRole('checkbox');
  toggles.slice(1).forEach(el=>fireEvent.click(el));
  expect(toggles[0].disabled).toBe(true);
  click('Guardar');
  expect(screen.queryByText('Mis búsquedas')).toBeNull();
  expect(screen.getByText('Tu frecuencia')).toBeTruthy();
});

it('keeps customization usable if the browser refuses to persist it',()=>{
  vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error('quota');});
  render(<Home/>);
  click('Conocidas');
  expect(screen.getByRole('status').textContent).toMatch(/sesión/);
  expect(screen.getByRole('button',{name:'Conocidas'}).getAttribute('aria-pressed')).toBe('true');
});

it.each([['balanced',related,'Old'],['discover',fresh,'New'],['familiar',known,'Old']])(
  'plays exactly the spotlight displayed in %s mode and preserves playlist tracks', (mode,first,mix)=>{
    const play=vi.fn(),goMix=vi.fn();
    const before=JSON.stringify(rows);
    render(<HomeDiscovery layout={homeLayout({mode})} rows={rows} favs={[known.id]} prefs={{artists:[{name:known.artist}]}} play={play} goMix={goMix}/>);
    click('Reproducir selección');click('Explorar mix');
    const {label,tracks:shown}=goMix.mock.calls[0][0];
    expect(shown).toHaveLength(50);
    expect(play).toHaveBeenCalledWith(first,shown.map(t=>t.id),{mixLabel:label});
    const playlists=screen.getByRole('region',{name:'Tus playlists'});
    expect(within(playlists).getAllByRole('button')[0].getAttribute('aria-label')).toBe('Abrir '+mix);
    click('Reproducir mix Old');
    expect(play).toHaveBeenLastCalledWith(known,[known.id,related.id],{mixLabel:'Old'});
    expect(JSON.stringify(rows)).toBe(before);
  });

it('distinguishes a known song from a related artist and retains provider order on ties',()=>{
  const familiar=homeRanking('familiar',[known.id],[],[known],[]);
  const other=song('other','The Doors');
  expect(familiar.songs([fresh,related,other,known])).toEqual([known,related,fresh,other]);
  expect(homeRanking('discover',[],[],[],[]).featured(featured)).toBe(featured);
});

it('disabling personal mixes avoids resolving hidden search radios',()=>{
  const search=vi.spyOn(api,'search').mockResolvedValue([]);
  const radio=vi.spyOn(api,'radio').mockResolvedValue([]);
  const {result}=renderHook(()=>usePersonalizedShelves({enabled:false,account:'one',searches:['Queen'],rows,recent:[],favs:[]}));
  expect(result.current).toEqual([]);
  expect(search).not.toHaveBeenCalled();expect(radio).not.toHaveBeenCalled();
});
