import React, {Profiler} from 'react';
import {act, cleanup, fireEvent, render, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {T, makeTrack, resetStores, seedCatalog} from '../../__tests__/uiFixtures.js';
import {useLibraryStore} from '../../store/libraryStore.js';
import {LibraryTab} from '../LibraryTab.jsx';
import {HomeTab} from '../HomeTab.jsx';
import {TabHost} from '../TabHost.jsx';

beforeEach(resetStores);
afterEach(cleanup);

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
