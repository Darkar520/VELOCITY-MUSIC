import React, {Profiler} from 'react';
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {T, makeTrack, resetStores, seedCatalog} from '../../__tests__/uiFixtures.js';
import {useLibraryStore} from '../../store/libraryStore.js';
import {LibraryTab} from '../LibraryTab.jsx';
import {HomeTab} from '../HomeTab.jsx';
import {SearchTab} from '../SearchTab.jsx';
import {ProfileTab} from '../ProfileTab.jsx';
import {TabHost} from '../TabHost.jsx';
import {CardRail, FeedSlot} from '../../components/FeedSlot.jsx';

beforeEach(resetStores);
afterEach(cleanup);

it.each(['home','search'])('lets the pointer drag blank margins on %s without capturing child controls or touch',tab=>{
  const {container}=render(<TabHost tab={tab}>{{[tab]:<button>Play</button>}}</TabHost>);
  const panel=container.querySelector('[data-tab]');
  const child=panel.querySelector('button');
  Object.defineProperties(panel,{scrollHeight:{value:1200},clientHeight:{value:500}});
  panel.setPointerCapture=vi.fn();
  const pointer=(target,type,y,pointerType='mouse')=>{
    const event=new MouseEvent(type,{bubbles:true,clientY:y,buttons:1,button:0});
    Object.defineProperties(event,{pointerId:{value:1},pointerType:{value:pointerType}});
    fireEvent(target,event);
  };
  pointer(child,'pointerdown',220);
  pointer(panel,'pointerdown',220,'touch');
  expect(panel.setPointerCapture).not.toHaveBeenCalled();
  pointer(panel,'pointerdown',220);
  expect(document.activeElement).toBe(panel);
  pointer(panel,'pointermove',130);
  expect(panel.scrollTop).toBe(90);
  pointer(panel,'pointermove',165);
  expect(panel.scrollTop).toBe(55);
  pointer(panel,'lostpointercapture',165);
  pointer(panel,'pointermove',200);
  expect(panel.scrollTop).toBe(55);
});

it('defers distant cards and sections and ignores intersection events in a hidden tab', () => {
  const watchers=[];
  vi.stubGlobal('IntersectionObserver',class {
    constructor(callback,options) {
      this.callback=callback;
      this.root=options.root;
      this.targets=new Set();
      watchers.push(this);
    }
    observe(node) { this.targets.add(node); }
    disconnect() { this.targets.clear(); }
  });
  try {
    const Feed=()=> <>
        <CardRail>{Array.from({length:20},(_,i)=><button key={i}>{i}</button>)}</CardRail>
        <FeedSlot><article>More music</article></FeedSlot>
      </>;
    const show=tab=><TabHost tab={tab}>{{
      home:<Feed/>,
      library:<div>Library</div>,
    }}</TabHost>;
    const {container,rerender}=render(show('home'));
    const rail=watchers.find(w=>w.root);
    const section=watchers.find(w=>!w.root);
    const last=container.querySelector('[data-index="19"]');
    const intersect=()=>act(()=>{
      rail.callback([{target:last,isIntersecting:true}]);
      section.callback([{isIntersecting:true}]);
    });
    expect(rail.targets.size).toBe(20);
    expect(container.querySelectorAll('button')).toHaveLength(4);
    rerender(show('library'));
    expect(rail.targets.size+section.targets.size).toBe(0);
    intersect();
    expect(last.childElementCount).toBe(0);
    expect(container.querySelector('article')).toBeNull();
    rerender(show('home'));
    expect(rail.targets.has(last)).toBe(true);
    intersect();
    expect(last.textContent).toBe('19');
    const article=container.querySelector('article');
    expect(article.textContent).toBe('More music');
    act(()=>rail.callback([{target:last,isIntersecting:false}]));
    expect(container.querySelectorAll('button')).toHaveLength(4);
    rerender(show('library'));
    rerender(show('home'));
    expect(container.querySelector('article')).toBe(article);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('home → library (500 liked) → profile → library restores the visible window after display:none', async () => {
  const tracks = Array.from({length:500},(_,i) => makeTrack({id:'t'+i, title:'Song '+i}));
  seedCatalog(tracks);
  useLibraryStore.setState({favs:tracks.map(t=>t.id)});
  const show = tab => <TabHost tab={tab}>{{
    home:<div>Inicio</div>,
    library:<LibraryTab T={T} openPlaylist="liked" selection={new Set()} />,
    profile:<div>Perfil</div>,
  }}</TabHost>;
  const {container, rerender} = render(show('home'));
  expect(container.querySelector('[data-tab=library]')).toBeNull();
  rerender(show('library'));
  const owner = container.querySelector('[data-tab=library]');
  const list = owner.querySelector('[data-window-size]');
  Object.defineProperty(owner,'clientHeight',{get:()=>owner.hidden ? 0 : 840});
  list.getBoundingClientRect=()=>({top:-owner.scrollTop});
  owner.scrollTop=72*200;
  fireEvent.scroll(owner);
  await waitFor(()=>expect(list.textContent).toContain('Song 200'));
  expect(list.children.length).toBeLessThan(40);
  expect(list.querySelectorAll('*').length).toBeLessThan(900);
  rerender(show('profile'));
  expect(owner.clientHeight).toBe(0);
  expect(owner.getAttribute('aria-hidden')).toBe('true');
  expect(owner.hasAttribute('inert')).toBe(true);
  owner.scrollTop=0;
  rerender(show('library'));
  expect(owner.scrollTop).toBe(72*200);
  expect(owner.hidden).toBe(false);
  expect(list.textContent).toContain('Song 200');
  expect(list.children.length).toBeLessThan(40);
});

it('preserves HomeTab across details and tab changes without committing to hidden panels', async () => {
  const commits=vi.fn();
  const show=(tab,hidden=false)=><TabHost tab={tab} hidden={hidden}>{{
    home:<HomeProbe commits={commits}/>,
    library:<div>Library</div>, profile:<div>Profile</div>, search:<div>Search</div>,
  }}</TabHost>;
  const {container,rerender}=render(show('home'));
  await act(async()=>{});
  const first=container.querySelector('[data-tab=home]').firstElementChild;
  commits.mockClear();
  for (const tab of ['library','profile','search','library']) rerender(show(tab));
  rerender(show('home',true));
  act(()=>useLibraryStore.setState({catVer:42, recent:['hidden']}));
  expect(commits).not.toHaveBeenCalled();
  rerender(show('home'));
  expect(container.querySelector('[data-tab=home]').firstElementChild).toBe(first);
  expect(commits.mock.calls.some(([,phase])=>phase==='mount')).toBe(false);
});

function HomeProbe({active,commits}) {
  return <Profiler id="home" onRender={commits}>
    <HomeTab active={active} T={T} displayName="Test" avatar="" email="" onboardPrefs={[]} backendDown recentSearches={[]}/>
  </Profiler>;
}

function PanelProbe({active, name, sample}) {
  const children={
    home:<HomeTab active={active} T={T} displayName="Test" avatar="" email="" onboardPrefs={[]} backendDown recentSearches={[]}/>,
    search:<SearchTab T={T} recentSearches={[]} backendDown/>,
    library:<LibraryTab T={T} selection={new Set()}/>,
    profile:<ProfileTab T={T} displayName="Test" email="" themeKey="emerald" settings={{autoplay:true}} customPalettes={[]} activePalette={{}} />,
  };
  return <Profiler id={name} onRender={sample}>{children[name]}</Profiler>;
}

it('only commits the selected real panel and never remounts a hidden tab',async()=>{
  const names=['home','library','profile','search'];
  let current='home';
  const entries=[];
  const sample=(name,phase)=>entries.push({name,phase,current});
  function show(selected) {
    current=selected;
    return <TabHost tab={selected} hidden={selected==='detail'}>{
      Object.fromEntries(names.map(name=>[name,<PanelProbe name={name} sample={sample}/>]))
    }</TabHost>;
  }
  const {rerender,container}=render(show('home'));
  const visited=new Map();
  for(const tab of ['home','library','profile','search','home','detail','home','library','profile','search','home']) {
    rerender(show(tab));
    await act(async()=>{});
    if(tab==='profile')act(()=>useLibraryStore.setState({catVer:43}));
    if(tab!=='detail'){
      const panel=container.querySelector('[data-tab='+tab+']');
      expect(panel.hidden).toBe(false);
      if(visited.has(tab)) expect(panel.firstElementChild).toBe(visited.get(tab));
      visited.set(tab,panel.firstElementChild);
    }
    for(const el of container.querySelectorAll('[data-tab][hidden]')){
      expect(el.getAttribute('aria-hidden')).toBe('true');
      expect(el.hasAttribute('inert')).toBe(true);
      expect(el.style.display).toBe('none');
    }
  }
  expect(entries.filter(e=>e.phase==='mount').map(e=>e.name)).toEqual(names);
  expect(entries.filter(e=>e.name!==e.current)).toEqual([]);
});

it('restores the collection index and starts a different playlist at its first row', () => {
  const show=(libraryView,tab='library')=><TabHost tab={tab} libraryView={libraryView}>{{
    library:<div>{libraryView||'Index'}</div>, profile:<div>Profile</div>,
  }}</TabHost>;
  const {container,rerender}=render(show(null));
  const owner=container.querySelector('[data-tab=library]');
  owner.scrollTop=320;
  fireEvent.scroll(owner);
  rerender(show('liked'));
  expect(owner.scrollTop).toBe(0);
  owner.scrollTop=14400;
  fireEvent.scroll(owner);
  rerender(show('liked','profile'));
  owner.scrollTop=0;
  rerender(show('liked'));
  expect(owner.scrollTop).toBe(14400);
  rerender(show('other'));
  expect(owner.scrollTop).toBe(0);
  rerender(show(null));
  expect(owner.scrollTop).toBe(320);
});

it('prepares settings after the initial frame and does not render idle work on a hidden tab', () => {
  let frame,task;
  vi.stubGlobal('IntersectionObserver',class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame',vi.fn(callback=>{frame=callback;return 12;}));
  vi.stubGlobal('cancelAnimationFrame',vi.fn());
  vi.stubGlobal('requestIdleCallback',vi.fn(callback=>{task=callback;return 34;}));
  vi.stubGlobal('cancelIdleCallback',vi.fn());
  try {
    const show=tab=><TabHost tab={tab}>{{
      profile:<FeedSlot prepare><article>Settings</article></FeedSlot>,
      library:<div>Library</div>,
    }}</TabHost>;
    const {container,rerender}=render(show('profile'));
    expect(container.querySelector('article')).toBeNull();
    expect(task).toBeUndefined();
    act(()=>frame());
    const old=task;
    rerender(show('library'));
    expect(globalThis.cancelIdleCallback).toHaveBeenCalledWith(34);
    act(()=>old());
    expect(container.querySelector('article')).toBeNull();
    rerender(show('profile'));
    act(()=>frame());
    act(()=>task());
    expect(container.querySelector('article').textContent).toBe('Settings');
  } finally {
    vi.unstubAllGlobals();
  }
});
