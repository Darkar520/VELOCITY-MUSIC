import React from 'react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {act,cleanup,fireEvent,render,renderHook,screen,waitFor} from '@testing-library/react';
import {useHomeStations} from '../hooks/useHomeStations.js';
import {useRemote} from './screen.js';

const rect=(left,top,width,height)=>({left,top,width,height,right:left+width,bottom:top+height});
const key=key=>fireEvent.keyDown(document.activeElement,{key});
const current=()=>document.activeElement.textContent;
function Feed({list=['A','B','C'],version=0,onPlay,onMenu,layer='home'}){
  useRemote(true,()=>true,{},layer);
  return <div className="vm-full" data-screen="tv">
    <header><nav><button aria-current="page">Inicio</button></nav></header>
    <main>
      <section data-tab="home" hidden={layer!=='home'}>
        <div className="discovery">
          <div role="region" aria-label="Playlists" tabIndex={0} key={version}>
            {list.map(id=><article key={id} data-feed-item={id}>
              <button data-feed-primary="" onClick={onPlay}>{id}</button>
              <button className="discovery-mix-play" onClick={onMenu}>Play {id}</button>
            </article>)}
          </div>
          <div className="home-pages"><button>Más</button></div>
          <div role="region" aria-label="Canciones" tabIndex={0} style={{'--song-rows':4}}>
            {Array.from({length:10},(_,i)=><div key={i} data-feed-item={i}>
              <button data-feed-primary="">Canción {i}</button><button className="discovery-icon">Me gusta</button>
              <button className="discovery-icon" onClick={onMenu}>Opciones</button>
            </div>)}
          </div>
        </div>
      </section>
      {layer==='detail'&&<button>Volver</button>}
    </main>
  </div>;
}
beforeEach(()=>{
  vi.spyOn(HTMLElement.prototype,'getClientRects').mockImplementation(function(){
    return this.closest('[hidden]')?[]:[this.getBoundingClientRect()];
  });
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(){
    const home=this.closest('[data-tab]');
    if(!home)return rect(0,0,90,36);
    if(this===home)return rect(0,50,240,350);
    const item=this.closest('[data-feed-item]');
    if(!item)return rect(0,50,240,340);
    const rail=item.parentElement;
    const i=Array.from(rail.children).indexOf(item);
    const song=rail.style.getPropertyValue('--song-rows');
    const x=120*(song?Math.floor(i/4):i)-rail.scrollLeft;
    return rect(x,500-home.scrollTop+(song?120+(i%4)*54:0),110,song?50:96);
  });
  vi.spyOn(HTMLElement.prototype,'clientHeight','get').mockReturnValue(350);
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();});

it('uses the sidebar on TV and scrolls the selected empty margin without stealing focus',()=>{
  function Standard(){
    useRemote(true,()=>true,{},'home');
    return <div className="velocity-shell" data-screen="tv">
      <nav data-side="" aria-label="Secciones"><button aria-current="page">Inicio</button><button>Buscar</button></nav>
      <main><section tabIndex={-1} data-tab="home"><button>Recomendaciones</button></section></main>
    </div>;
  }
  const {container}=render(<Standard/>);
  key('ArrowDown');expect(current()).toBe('Buscar');
  key('ArrowRight');expect(current()).toBe('Recomendaciones');
  const panel=container.querySelector('[data-tab]');
  panel.focus();key('ArrowDown');
  expect(panel.scrollTop).toBeGreaterThan(0);
  expect(document.activeElement).toBe(panel);
  key('ArrowUp');expect(panel.scrollTop).toBe(0);
});

it('stops on the first and last card and scrolls only its own rail',()=>{
  const {container}=render(<Feed/>);
  const home=container.querySelector('[data-tab]');
  home.scrollTop=435;
  screen.getByText('A').focus();
  key('ArrowLeft');expect(current()).toBe('A');
  key('ArrowRight');expect(current()).toBe('B');
  key('ArrowRight');key('ArrowRight');expect(current()).toBe('C');
  expect(home.scrollTop).toBe(435);
  expect(screen.getByRole('region',{name:'Playlists'}).scrollLeft).toBe(110);
  key('ArrowLeft');key('ArrowLeft');
  expect(current()).toBe('A');
  expect(home.scrollTop).toBe(435);
});

it('keeps the song row across columns, including an incomplete final column, without wrapping to Inicio',()=>{
  const {container}=render(<Feed/>);
  const home=container.querySelector('[data-tab]');
  home.scrollTop=435;
  screen.getByText('A').focus();
  key('ArrowDown');expect(current()).toBe('Canción 0');
  key('ArrowDown');key('ArrowRight');expect(current()).toBe('Canción 5');
  key('ArrowRight');expect(current()).toBe('Canción 9');
  key('ArrowLeft');key('ArrowDown');key('ArrowRight');expect(current()).toBe('Canción 6');
  key('ArrowDown');expect(current()).toBe('Canción 7');
  const top=home.scrollTop;
  for(let i=0;i<8;i++)key('ArrowDown');
  expect(current()).toBe('Canción 7');
  expect(home.scrollTop).toBe(top);
  key('ArrowUp');expect(current()).toBe('Canción 6');
});

it('recovers the same playlist after a replacement and its neighbor when removed',async()=>{
  const {container,rerender}=render(<Feed/>);
  container.querySelector('[data-tab]').scrollTop=435;
  screen.getByText('B').focus();
  rerender(<Feed version={1} list={['C','A','B']}/>);
  await waitFor(()=>expect(current()).toBe('B'));
  rerender(<Feed version={2} list={['C','A']}/>);
  await waitFor(()=>expect(current()).toBe('A'));
  expect(container.querySelector('[data-tab]').scrollTop).toBe(435);
});

it('restores focus after returning from a playlist, without restarting navigation',()=>{
  const {container,rerender}=render(<Feed/>);
  container.querySelector('[data-tab]').scrollTop=435;
  screen.getByText('B').focus();
  rerender(<Feed layer="detail"/>);
  expect(current()).toBe('Volver');
  rerender(<Feed/>);
  expect(current()).toBe('B');
  key('ArrowRight');expect(current()).toBe('C');
});

it('distinguishes a short OK from holding OK and cancels a hold on focus change',()=>{
  vi.useFakeTimers();
  const play=vi.fn(),menu=vi.fn();
  render(<Feed onPlay={play} onMenu={menu}/>);
  const a=screen.getByText('A');
  a.focus();
  key('Enter');fireEvent.keyUp(a,{key:'Enter'});
  expect(play).toHaveBeenCalledTimes(1);
  key('Enter');act(()=>vi.advanceTimersByTime(600));
  fireEvent.keyDown(a,{key:'Enter',repeat:true});fireEvent.keyUp(a,{key:'Enter'});
  expect(menu).toHaveBeenCalledTimes(1);
  expect(play).toHaveBeenCalledTimes(1);
  key('Enter');key('ArrowRight');act(()=>vi.advanceTimersByTime(600));
  expect(menu).toHaveBeenCalledTimes(1);
});

it.each([true,false])('preserves the TV visit and keeps the mobile refresh policy (preserveVisit=%s)',preserveVisit=>{
  let notify;
  const active={subscribe(fn){notify=fn;fn(true);return ()=>{};}};
  const options={account:'sample',mode:'balanced',active,preserveVisit,enabled:false,
    offline:false,rows:[],recent:[],favs:[],prefs:[],searches:[]};
  const {result}=renderHook(()=>useHomeStations(options));
  const first=result.current.profile;
  act(()=>{notify(false);notify(true);});
  const returned=result.current.profile;
  expect(returned===first).toBe(preserveVisit);
  act(()=>result.current.refresh());
  expect(result.current.profile).not.toBe(returned);
});

it('keeps the current row visible when the player dock shrinks the viewport',()=>{
  let changed;
  vi.stubGlobal('ResizeObserver',class {
    constructor(fn){changed=fn;}
    observe(){}
    disconnect(){}
  });
  const {container}=render(<Feed/>);
  const home=container.querySelector('[data-tab]');
  home.scrollTop=435;
  const button=screen.getByText('Canción 2');
  button.focus();
  changed();
  expect(home.scrollTop).toBe(435);
  home.getBoundingClientRect=()=>rect(0,50,240,235);
  changed();
  expect(document.activeElement).toBe(button);
  expect(button.getBoundingClientRect().bottom).toBeLessThanOrEqual(home.getBoundingClientRect().bottom);
  const saved=home.scrollTop;
  key('ArrowRight');
  expect(current()).toBe('Canción 6');
  expect(home.scrollTop).toBe(saved);
});
