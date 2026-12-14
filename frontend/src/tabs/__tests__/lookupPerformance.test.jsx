import {expect,it,vi} from 'vitest';
import {createDownloadLookup} from '../DetailView.jsx';
import {localResults} from '../search/useMusicSearch.js';

it('avoids catalog work for an empty offline query',()=>{
  const trap=new Proxy({},{get(){throw Error('visited library');}});
  expect(localResults('',trap,trap).blocks).toEqual([]);
  expect(localResults('   ',trap,trap).blocks).toEqual([]);
});

it('matches equivalent recordings in constant time after one index pass',()=>{
  const songs=Array.from({length:638},(_,i)=>({id:String(i),artist:'Artist '+i,title:'Song '+i}));
  const get=vi.fn(id=>songs[Number(id)]);
  const match=createDownloadLookup(new Set(songs.map(t=>t.id)),get);
  expect(get).toHaveBeenCalledTimes(638);
  const page=songs.slice(-50).map(t=>({...t,id:'other'+t.id,title:t.title.toUpperCase()}));
  expect(page.every(match)).toBe(true);
  const mutable = {...page[0]};
  expect(match(mutable)).toBe(true);
  mutable.artist = 'Other';
  expect(match(mutable)).toBe(false);
  mutable.artist = page[0].artist;
  mutable.title = 'Other';
  expect(match(mutable)).toBe(false);
  const samples=Array.from({length:15},()=>{
    const start=performance.now();
    page.forEach(match);
    return performance.now()-start;
  }).sort((a,b)=>a-b);
  expect(samples[7]).toBeLessThan(2);
  expect(get).toHaveBeenCalledTimes(638);
});
