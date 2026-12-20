import test from 'node:test';
import assert from 'node:assert/strict';
import { artworkHost, isVideoThumb, isGoogleArtHost } from '../shared/artworkHost.js';
globalThis.localStorage={getItem:()=>null,setItem:()=>{},removeItem:()=>{}};
const {bestCoverFor,cacheTrack,trackById}=await import('../frontend/src/catalog.js');
test('official metadata blocks video thumbnails even when cached or supplied as a proxy URL',()=>{
  const id='HVTPxnzLvUk';
  const video='/img?u='+encodeURIComponent('https://i.ytimg.com/vi/'+id+'/hqdefault.jpg');
  cacheTrack({id,cover:video});
  cacheTrack({id,artistId:'UCFred',albumId:'MPREb_USB',cover:''});
  assert.equal(bestCoverFor(id,video),'');
  assert.equal(trackById(id).cover,'');
  cacheTrack({id,cover:'https://yt3.googleusercontent.com/test=w544-h544'});
  assert.equal(new URL(bestCoverFor(id),'https://example.org').searchParams.get('official'),'1');
});
test('missing artwork displays an exact-recording fallback without inventing album metadata',()=>{
  const id='PkiIPzG37vQ';
  cacheTrack({id,title:'Mirror',artist:'Porter Robinson',cover:''});
  const fallback=new URL(bestCoverFor(id),'https://velocitymusic.uk');
  assert.equal(fallback.pathname,'/img');
  assert.equal(fallback.searchParams.get('u'),'https://i.ytimg.com/vi/PkiIPzG37vQ/hqdefault.jpg');
  assert.equal(trackById(id).cover,'');
  const official='https://lh3.googleusercontent.com/official.jpg';
  cacheTrack({id,cover:official});
  assert.equal(bestCoverFor(id),official);
});
test('fallback cannot turn foreign IDs or SoundCloud recordings into YouTube artwork',()=>{
  for(const id of ['bad/../id','https://evil.test','short',''])assert.equal(bestCoverFor(id),'');
  cacheTrack({id:'12345678901',source:'soundcloud',cover:''});
  assert.equal(bestCoverFor('12345678901'),'');
});
test('artwork classification uses only the direct or proxied hostname',()=>{
  const wrap=u=>'/img?'+new URLSearchParams({u,id:'song'});
  for (const project of [x=>x,wrap]) {
    assert.equal(isVideoThumb(project('https://i.ytimg.com/vi/id/a.jpg')),true);
    assert.equal(isVideoThumb(project('https://example.org/ytimg.com')),false);
    assert.equal(isGoogleArtHost(artworkHost(project('https://lh3.googleusercontent.com/photo'))),true);
    assert.equal(isGoogleArtHost(artworkHost(project('https://notgoogleusercontent.com/photo'))),false);
    assert.equal(isGoogleArtHost(artworkHost(project('https://example.org/?from=googleusercontent.com'))),false);
  }
  assert.equal(artworkHost('/img?u=invalid'),'');
});
