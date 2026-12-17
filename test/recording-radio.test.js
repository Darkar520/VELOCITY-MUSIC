import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {createApp} from '../src/app.js';
import {radioAnchors, orderRecordingRadio} from '../src/lib/recordingRadio.js';
import {catalogPlays, rankArtistSongs} from '../src/lib/artistDiscography.js';
import {withinStation} from '../frontend/src/radioNext.js';
import {recordingStation, enrichArtistHits} from '../src/extractors/ytmusic.js';

const track = (id,artist = id) => ({id, artist, title:'Song '+id});

test('radio retries an empty response immediately and caches the recovered queue', async()=>{
  let calls = 0;
  const app = createApp({staticDir:null, getActiveMode:()=> 'full',
    radioImpl:async()=> ++calls === 1 ? [] : [track('recovered')]});
  const get = () => request(app).get('/api/radio').query({id:'seed'}).expect(200);
  assert.deepEqual((await get()).body.tracks,[]);
  assert.deepEqual((await get()).body.tracks,[track('recovered')]);
  assert.equal((await get()).headers['x-cache'],'HIT');
  assert.equal(calls,2);
});

test('reads only labelled play counts and ranks leads before guest credits, preserving ties',()=>{
  assert.equal(catalogPlays('2.7B plays'),2700000000);
  assert.equal(catalogPlays('15,3 M reproducciones'),15300000);
  assert.equal(catalogPlays('642K plays'),642000);
  assert.equal(catalogPlays('2025'),null);
  assert.equal(catalogPlays('4:26'),null);
  const songs = [
    {...track('g'),guestCredit:true,plays:500}, {...track('b'),plays:12},
    {...track('a'),plays:40}, {...track('c'),plays:12},
    {...track('d'),title:'Song a (Live)',plays:10},
    track('z'),
  ];
  assert.deepEqual(rankArtistSongs(songs).map(t=>t.id),['a','b','c','g','z']);
});

test('keeps the search intact on missing shelves and avoids artist lookup for a song',async()=>{
  let calls=0;
  const client={constructRequest:async()=>{calls++;throw Error('unavailable');}};
  const result={blocks:[{type:'top',entity:{type:'artist',title:'Soda Stereo',artistId:'UC1'},items:[]}]};
  assert.equal(await enrichArtistHits(client,result,'Soda Stereo live'),result);
  assert.equal(calls,0);
  assert.equal(await enrichArtistHits(client,result,'Soda Stereo'),result);
  assert.equal(calls,1);
});

test('station uses distinct anchors and rejects unrelated second-hop recommendations',()=>{
  const direct = [track('a'),track('b','a'),track('c'),track('d')];
  assert.deepEqual(radioAnchors(direct).map(t=>t.id),['a','c','d']);
  const rows = orderRecordingRadio('seed',direct,[
    [track('stray'),track('match'),track('other','a'),track('seed')],
    [track('match'),track('d'),{...track('copy'),title:'Song a (Live)'}],
  ],50);
  assert.deepEqual(rows.map(t=>t.id),['a','b','d','c','match','other']);
  assert.deepEqual(withinStation([track('other','a'),track('stray')],direct),[track('other','a')]);
});

test('sufficient independent agreement demotes an isolated result; outages keep direct order',()=>{
  const direct=Array.from({length:12},(_,i)=>track('s'+i));
  const shared=direct.slice(2);
  assert.ok(!orderRecordingRadio('seed',direct,[shared,shared],8).includes(direct[1]));
  assert.deepEqual(orderRecordingRadio('seed',direct,[[],[]],12),direct);
});

test('parallel requests share one seed and at most three neighbors; failed neighbors do not erase it',async()=>{
  const ids=[];
  const client={async getUpNexts(id){
    ids.push(id);
    if(id!=='seed') throw Error('offline');
    return ['seed','a','b','c','d'].map(videoId=>({videoId,title:'Song '+videoId,artists:'Artist '+videoId}));
  }};
  const [a,b]=await Promise.all([recordingStation(client,'seed'),recordingStation(client,'seed')]);
  assert.equal(a,b);
  assert.deepEqual(ids,['seed','a','b','c']);
  assert.deepEqual(a.map(t=>t.id),['a','b','c','d']);
});
