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
