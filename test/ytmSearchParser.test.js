import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import express from 'express';
import request from 'supertest';
import {parseYtmSearch,parseSuggestions,parseEntity,parsePlaylistPage} from '../src/lib/ytmSearchParser.js';
import {registerMusicSearch} from '../src/services/musicSearch.js';

for (const hl of ['es','en']) {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/ytm/'+hl+'.json',import.meta.url)));
  test(hl+' WEB_REMIX preserves order, card subitems, artist and real filters without labels', () => {
    const {blocks,chips} = parseYtmSearch(fixture.mixed);
    const expected = hl === 'es'
      ? ['top','album','song','video','video','artist','playlist','episode','profile','podcast']
      : ['top','album','album','song','video','video','artist','artist','profile','podcast'];
    assert.deepEqual(blocks.map(row=>row.type),expected);
    assert.equal(blocks[0].entity.title,'Kanye West');
    assert.equal(blocks[0].items[0].artist,'Kanye West');
    assert.equal(chips.length,9);
    assert.ok(chips.every(c=>c.params));
    const localized = JSON.parse(JSON.stringify(fixture.mixed, (k,v)=>k==='text' && typeof v==='string' ? '???' : v));
    assert.deepEqual(parseYtmSearch(localized).blocks.map(x=>x.type),expected);
  });
  test(hl+' real artist shelf, search link variant, suggestions and correction', () => {
    const shelf = structuredClone(fixture.shelves);
    const result = parseYtmSearch(shelf).blocks[0];
    assert.equal(result.type,'shelf');
    assert.ok(result.browseId.startsWith('VL'));
    assert.equal(result.items.length,2);
    shelf.sectionListRenderer.contents[0].musicShelfRenderer.bottomEndpoint = {searchEndpoint:{params:'filter'}};
    assert.equal(parseYtmSearch(shelf).blocks[0].params,'filter');
    assert.deepEqual(parseSuggestions(fixture.suggestions).map(row=>row.type),['query','query','artist','song']);
    assert.deepEqual(parseYtmSearch(fixture.typo).correction,{
      automatic:true, corrected:'kanye west',original:'kayne weest',params:'QgIIAQ%3D%3D',
    });
    assert.equal(parseYtmSearch({didYouMeanRenderer:fixture.typo.showingResultsForRenderer}).correction.automatic,false);
  });
  test(hl+' filtered rows and next page carry distinct video IDs, track order and continuation', () => {
    const a=parseYtmSearch(fixture.chip), b=parseYtmSearch(fixture.more);
    assert.equal(a.continuation,'TEST_NEXT_PAGE');
    assert.equal(b.continuation,'TEST_NEXT_PAGE');
    assert.equal(new Set([...a.blocks,...b.blocks].map(t=>t.id)).size,4);
    assert.ok(a.blocks[0].durationSeconds>0);
    const rows=fixture.chip.sectionListRenderer.contents[0].musicShelfRenderer;
    const page=parsePlaylistPage({continuationContents:{musicPlaylistShelfContinuation:rows}});
    assert.deepEqual(page.tracks,a.blocks);
    assert.equal(page.continuation,a.continuation);
  });
}
test('a display label alone is never sufficient to infer a recording',()=>{
  assert.equal(parseEntity({musicTwoRowItemRenderer:{title:{runs:[{text:'Song'}]}}}),null);
});
test('an empty suggestion response can recover immediately and the recovered result is cached',async()=>{
  const app=express();
  let calls=0;
  const items=[{type:'query',title:'kanye west'}];
  registerMusicSearch(app,async()=>({items:++calls===1?[]:items}));
  const get=()=>request(app).get('/api/search/suggestions?q=kanye').expect(200).then(r=>r.body.items);
  assert.deepEqual(await get(),[]);
  assert.deepEqual(await get(),items);
  assert.deepEqual(await get(),items);
  assert.equal(calls,2);
});
test('catalog routes coalesce in-flight requests and partition by filters, country and language',async()=>{
  const app=express();
  let calls=0, now=0;
  registerMusicSearch(app,async (kind,input)=>({kind,...input,n:++calls}),{now:()=>now,limit:2});
  const get=path=>request(app).get('/api/'+path).expect(200).then(r=>r.body);
  const url='search/ytm?q=kanye';
  await Promise.all([get(url),get(url)]);
  assert.equal(calls,1);
  await get(url+'&hl=en');
  assert.equal((await get(url)).n,1);
  await get(url+'&gl=CR');
  assert.equal((await get(url+'&hl=en')).n,4);
  await get(url+'&params=x');
  assert.equal(calls,5);
  now=300001;
  await get(url+'&params=x');
  assert.equal(calls,6);
  assert.equal((await get('search/ytm/more?continuation=a%2Bb')).continuation,'a+b');
  await request(app).get('/api/search/ytm/more').expect(400);
  await request(app).get('/api/playlist?id=https://invalid').expect(400);
  for(const [path,ttl] of [['search/suggestions?q=ab',120000],['playlist?id=PLtest',2700000]]) {
    const a=await get(path);
    now+=ttl-1;
    assert.equal((await get(path)).n,a.n);
    now++;
    assert.notEqual((await get(path)).n,a.n);
  }
});
