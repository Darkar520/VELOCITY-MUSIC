import React from 'react';
import {render,fireEvent,screen,cleanup,act} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {ScreenShell} from './ScreenShell.jsx';
import {Icon} from '../Icons.jsx';
import { Display, ScreenPicker } from './Display.jsx';
import { screenFor, neighbor, useScreen, screenLink, deviceDescriptorFor, isCarAudioLabel } from './screen.js';
import { useLibraryStore } from '../store/libraryStore.js';
import { usePlayerStore } from '../store/playerStore.js';
import { cacheTrack } from '../catalog.js';
import { api } from '../api.js';

const a=cacheTrack({id:'tv1',title:'First',artist:'Band'});
const b=cacheTrack({id:'tv2',title:'Second',artist:'Band'});
function setup(mode='car'){
  useLibraryStore.setState({homeRows:[{mixes:[{label:'Rock',tracks:[a,b]}]}],favs:[a.id]});
  usePlayerStore.setState({queue:[b.id,a.id],downloaded:new Set([b.id])});
  const props={mode,play:vi.fn(),addSearch:vi.fn(),hydrateTracks:vi.fn(),player:{track:a,togglePlay:vi.fn(),next:vi.fn(),prev:vi.fn(),toggleFav:vi.fn()}};
  render(<Display {...props}/>);
  return props;
}
const click=name=>fireEvent.click(screen.getByRole('button',{name}));
afterEach(()=>{
  cleanup(); vi.restoreAllMocks(); localStorage.clear();
  useLibraryStore.setState({homeRows:[],favs:[],savedAlbums:[]});
  usePlayerStore.setState({queue:[],downloaded:new Set()});
});
it('selects only TV or vehicle environments by default and accepts explicit overrides',()=>{
  for(const ua of ['VelocityTV VelocityAndroid/3.50.0','Android TV','SMART-TV','FireTV AFTMM','HbbTV/1.3']) expect(screenFor(ua)).toBe('tv');
  for(const ua of ['VelocityCar','Tesla/2025.2','Android Automotive']) expect(screenFor(ua)).toBe('car');
  for(const ua of ['Android 15 Mobile','iPad','Windows','VelocityAndroid/3.50.0']) expect(screenFor(ua)).toBe('');
  expect(screenFor('VelocityTV','standard')).toBe('tv');
  expect(screenFor('Windows','car')).toBe('car');
  expect(screenLink('/auto/')).toBe('car');
  expect(screenLink('/tv')).toBe('tv');
  expect(screenLink('/auth/finish')).toBe('');
});
it('recognizes automotive headunits by default but not under standard choice',()=>{
  for(const ua of ['BYDAuto','Polestar','Rivian','CarPlay','VolvoCars','MBOS','CrKey Auto']) expect(screenFor(ua)).toBe('car');
  for(const ua of ['BYDAuto','Polestar','Rivian','CarPlay','VolvoCars','MBOS','CrKey Auto']) expect(screenFor(ua,'standard')).toBe('');
  for(const ua of ['Android 15 Mobile','iPad','Windows','VelocityAndroid/3.50.0']) {
    expect(screenFor(ua)).toBe('');
    expect(screenFor(ua,'standard')).toBe('');
  }
});
it('describes devices by kind and display name',()=>{
  expect(deviceDescriptorFor('VelocityTV')).toEqual({kind:'tv',name:'TV Android'});
  expect(deviceDescriptorFor('Tizen 7.0 TV')).toEqual({kind:'tv',name:'Samsung TV'});
  expect(deviceDescriptorFor('LG Web0S TV')).toEqual({kind:'tv',name:'LG TV'});
  expect(deviceDescriptorFor('FireTV AFTMM')).toEqual({kind:'tv',name:'Fire TV'});
  expect(deviceDescriptorFor('Android TV')).toEqual({kind:'tv',name:'Televisor'});
  expect(deviceDescriptorFor('Windows','tv')).toEqual({kind:'tv',name:'Televisor'});
  expect(deviceDescriptorFor('Tesla/2025.2')).toEqual({kind:'car',name:'Tesla'});
  expect(deviceDescriptorFor('Android Automotive')).toEqual({kind:'car',name:'Automóvil Android'});
  expect(deviceDescriptorFor('VelocityCar')).toEqual({kind:'car',name:'Automóvil Android'});
  expect(deviceDescriptorFor('Android 15 Mobile','car')).toEqual({kind:'car',name:'Automóvil'});
  expect(deviceDescriptorFor('iPad')).toEqual({kind:'tablet',name:'iPad'});
  expect(deviceDescriptorFor('SM-T970')).toEqual({kind:'tablet',name:'Tablet'});
  expect(deviceDescriptorFor('Lenovo Tab')).toEqual({kind:'tablet',name:'Tablet'});
  expect(deviceDescriptorFor('iPhone')).toEqual({kind:'mobile',name:'iPhone'});
  expect(deviceDescriptorFor('VelocityAndroid/3.50.0')).toEqual({kind:'mobile',name:'Android App'});
  expect(deviceDescriptorFor('Android 15 Mobile')).toEqual({kind:'mobile',name:'Teléfono'});
  expect(deviceDescriptorFor('Windows NT 10.0')).toEqual({kind:'desktop',name:'PC Windows'});
  expect(deviceDescriptorFor('Macintosh')).toEqual({kind:'desktop',name:'Mac'});
  expect(deviceDescriptorFor('Linux')).toEqual({kind:'desktop',name:'Computadora'});
  expect(deviceDescriptorFor('')).toEqual({kind:'device',name:'Dispositivo'});
  expect(deviceDescriptorFor()).toEqual({kind:'device',name:'Dispositivo'});
});
it('detects car Bluetooth audio labels without matching generic speakers',()=>{
  for(const label of ['Toyota HandsFree','FORD SYNC','Car Audio BT','Kia Motors','Audi MMI','BMW Bluetooth','BYD Audio']) expect(isCarAudioLabel(label)).toBe(true);
  for(const label of ['AirPods Pro','Altavoz del dispositivo','JBL Flip 6','','Realtek High Definition Audio','USB Audio','Nokia Buds']) expect(isCarAudioLabel(label)).toBe(false);
  expect(isCarAudioLabel(null)).toBe(false);
  expect(isCarAudioLabel(undefined)).toBe(false);
  expect(isCarAudioLabel(42)).toBe(false);
});
it('migrates an old TV preference to mobile and only offers the three current layouts',()=>{
  function Subject(){const mode=useScreen();return <><span>{mode||'standard'}</span><ScreenPicker/></>;}
  localStorage.setItem('velocity.screen','tv');
  render(<Subject/>);
  expect(screen.queryByText('Televisor')).toBeNull();
  expect(localStorage.getItem('velocity.screen')).toBe('standard');
  expect(screen.getByRole('button',{name:'Móvil'}).getAttribute('aria-pressed')).toBe('true');
  click('Automóvil');
  expect(screen.getByText('car')).toBeTruthy();
  expect(localStorage.getItem('velocity.screen')).toBe('car');
  click('Móvil');
  expect(screen.getByText('standard')).toBeTruthy();
});
it('escapes standard player sliders vertically and via Android Back without seeking',()=>{
  function Subject(){
    useScreen();
    return <div className="velocity-shell"><button>Cover</button><input type="range" defaultValue="37"/><button>Play</button></div>;
  }
  render(<Subject/>);
  const slider=screen.getByRole('slider');
  const [up,down]=screen.getAllByRole('button');
  [up,slider,down].forEach((el,i)=>{
    el.getClientRects=()=>[{}];
    el.getBoundingClientRect=()=>({left:10,top:i*72,width:50,height:36});
  });
  slider.focus();
  expect(fireEvent.keyDown(slider,{key:'ArrowRight'})).toBe(true);
  expect(document.activeElement).toBe(slider);
  for(const [key,target] of [['ArrowUp',up],['ArrowDown',down],['BrowserBack',up],['Escape',up]]){
    slider.focus();
    expect(fireEvent.keyDown(slider,{key})).toBe(false);
    expect(document.activeElement).toBe(target);
    expect(window.velocityDisplayBack).toBeUndefined();
  }
  slider.focus();
  expect(window.velocityDisplayBack()).toBe(true);
  expect(document.activeElement).toBe(up);
  expect(slider.value).toBe('37');
});
it('keeps vertical D-pad navigation in Profile past brightness even when the player is closer',()=>{
  function Profile(){
    useScreen();
    return <div className="velocity-shell">
      <section data-tab="profile">
        <button>Proxy</button><input aria-label="Brillo" type="range" defaultValue="70"/>
        <button disabled>Unavailable</button>
        <button>Este dispositivo</button><button>Televisor</button><button>Móvil</button>
        <button>Autoplay</button><button>Cuenta</button>
      </section>
      <button>Repetir</button>
    </div>;
  }
  render(<Profile/>);
  const slider=screen.getByRole('slider');
  const [proxy,,device,tv,standard,autoplay,account,repeat]=screen.getAllByRole('button');
  const place=(el,left,top,width=80)=>{
    el.getClientRects=()=>[{}];
    el.getBoundingClientRect=()=>({left,top,width,height:30});
    el.scrollIntoView=vi.fn();
  };
  place(proxy,340,0);
  place(slider,0,80,760);
  place(repeat,340,125);
  place(device,0,180);
  place(tv,0,240);place(standard,340,240);
  place(autoplay,670,320);place(account,340,400);
  slider.focus();
  const move=(key,to)=>{
    expect(fireEvent.keyDown(document.activeElement,{key})).toBe(false);
    expect(document.activeElement).toBe(to);
    expect(to.scrollIntoView).toHaveBeenCalledWith({block:'nearest',inline:'nearest'});
  };
  move('ArrowDown',device);
  move('ArrowDown',tv);
  move('ArrowRight',standard);
  move('ArrowDown',autoplay);
  move('ArrowDown',account);
  move('ArrowUp',autoplay);
  move('ArrowUp',standard);
  move('ArrowUp',device);
  move('ArrowUp',slider);
  expect(fireEvent.keyDown(slider,{key:'ArrowRight'})).toBe(true);
  move('ArrowUp',proxy);
  expect(slider.value).toBe('70');
  expect(repeat.scrollIntoView).not.toHaveBeenCalled();
});
it('selects the aligned neighbor without wrapping or jumping columns',()=>{
  const rect=(left,top)=>({left,top,width:80,height:55});
  const list=[rect(100,0),rect(210,95),rect(100,195),rect(0,95)];
  expect(['ArrowUp','ArrowRight','ArrowDown','ArrowLeft'].map(key=>neighbor(rect(100,95),list,key))).toEqual([0,1,2,3]);
  expect(neighbor(rect(0,0),list,'ArrowUp')).toBe(-1);
});
it('opens an album, plays in order and handles Back up to the launcher',()=>{
  const {play}=setup();
  click(/Rock/);click(/Second/);
  expect(play).toHaveBeenCalledWith(b,[a.id,b.id],expect.objectContaining({from:expect.objectContaining({label:'Rock'})}));
  act(()=>expect(window.velocityDisplayBack()).toBe(true));
  expect(screen.getByText('Rock')).toBeTruthy();
  expect(window.velocityDisplayBack()).toBe(false);
});
it('keeps transport commands and the active station when selecting from queue',()=>{
  const {play,player}=setup('car');
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.queryByLabelText('Buscar')).toBeNull();
  fireEvent.keyDown(document,{key:'MediaTrackNext'});
  fireEvent.keyDown(document,{key:'MediaTrackNext',repeat:true});
  expect(player.next).toHaveBeenCalledTimes(1);
  click('Cola');click(/Second/);
  expect(play).toHaveBeenCalledWith(b,[b.id,a.id],{keepMix:true});
  click('Me gusta');expect(player.toggleFav).toHaveBeenCalledWith(a.id);
  fireEvent.keyDown(document,{key:'Escape'});
  expect(screen.getByText('Para ti')).toBeTruthy();
});
it('provides downloads and local favorites with no search request',()=>{
  const search=vi.spyOn(api,'search');
  setup('car'); click('Biblioteca');click(/Descargas/);
  expect(screen.getByText('Second')).toBeTruthy();
  expect(search).not.toHaveBeenCalled();
});
it('hydrates missing album metadata only when that album is opened',()=>{
  useLibraryStore.setState({savedAlbums:[{albumId:'album',name:'Road',trackIds:['unknown-album-song']}]});
  const {hydrateTracks}=setup('car');
  click('Biblioteca');
  expect(hydrateTracks).not.toHaveBeenCalled();
  click(/Road/);
  expect(hydrateTracks).toHaveBeenCalledWith(['unknown-album-song']);
});
it('renders the full tabs, keeps lyrics out of navigation and passes media keys to the player',()=>{
  const navigate=vi.fn(),next=vi.fn();
  const nav=['Inicio','Buscar','Biblioteca','Perfil'].map(label=>({id:label,label,I:Icon.Home}));
  render(<ScreenShell mode="tv" player={{track:a,next,T:{accent:'#123456',accent2:'#456789'}}}
    receiver={{code:'ABC1'}} tab="Inicio" nav={nav} navigate={navigate} back={()=>true}>
    <div>Mis selecciones</div>
  </ScreenShell>);
  expect(screen.getByText('Mis selecciones')).toBeTruthy();
  expect(screen.queryByText(/Letras?/)).toBeNull();
  const search=screen.getByRole('button',{name:'Buscar'});
  search.focus();
  fireEvent.keyDown(search,{key:'Enter'});fireEvent.keyDown(search,{key:'Enter',repeat:true});
  expect(navigate).toHaveBeenCalledExactlyOnceWith('Buscar');
  fireEvent.keyDown(document,{key:'MediaTrackNext'});
  expect(next).toHaveBeenCalledTimes(1);
  expect(screen.getByText('First')).toBeTruthy();
});
it('makes account and the three screen choices reachable in the vehicle',()=>{
  setup();click('Perfil');
  for(const label of ['Automática','Móvil','Automóvil','Cerrar sesión']){
    expect(screen.getByRole('button',{name:label})).toBeTruthy();
  }
  expect(screen.queryByText('Normal')).toBeNull();
  expect(screen.queryByText('Televisor')).toBeNull();
  click('Cerrar sesión');click('Cancelar');
  expect(screen.getByText('Cerrar sesión')).toBeTruthy();
});
