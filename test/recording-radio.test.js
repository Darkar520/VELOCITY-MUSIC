import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import {createApp} from '../src/app.js';
import {createMemoryUserRepo} from '../src/repositories/memory.js';
import {radioNeighborhood, radioAnchors, orderRecordingRadio} from '../src/lib/recordingRadio.js';
import {catalogPlays, rankArtistSongs} from '../src/lib/artistDiscography.js';
import {mergeRadioTail,withinStation} from '../frontend/src/radioNext.js';
import {recordingStation, fillOfficialArtwork, enrichArtistHits} from '../src/extractors/ytmusic.js';
import {parseRadioNext,parseRelated} from '../src/lib/ytmRadioParser.js';
import {parsePlaylistPage} from '../src/lib/ytmSearchParser.js';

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

const atv = 'MUSIC_VIDEO_TYPE_ATV';
const official = (id,artist=id) => ({...track(id,artist),type:'song',musicVideoType:atv,
  artistId:'UC'+artist,artists:[{name:artist,artistId:'UC'+artist}]});
const graphFor = (...names) => radioNeighborhood(official('seed'),names.map(name=>({name,artistId:'UC'+name})),{artists:[],tracks:[]});

test('distinct verified anchors, no first-row exception, and no expansion by stray consensus',()=>{
  const graph = graphFor('a','c','d');
  const direct = [official('stray'),{...official('clip','a'),musicVideoType:'MUSIC_VIDEO_TYPE_OMV'},
    official('a'),official('b','a'),official('c'),official('d')];
  assert.deepEqual(radioAnchors(graph,direct).map(t=>t.id),['a','c','d']);
  const rows = orderRecordingRadio(graph,direct,[
    [official('stray'),official('other','c'),official('seed')],
    [official('stray'),official('d'),{...official('copy','a'),title:'Song a (Live)'}],
  ],50);
  assert.equal(rows[0].id,'d');
  assert.deepEqual(rows.map(t=>t.id).sort(),['a','b','c','d','other']);
  assert.deepEqual(withinStation([track('other','a'),track('foreign')],direct),[track('other','a')]);
});

test('permuting direct and failed stations cannot promote an outsider or defeat the strict cap',()=>{
  const graph = graphFor('a','b','c','d');
  const direct=[official('off'),...Array.from({length:48},(_,i)=>official('s'+i,'abcd'[i%4]))];
  const rows = orderRecordingRadio(graph,direct,[[],[]],100);
  assert.deepEqual(rows,orderRecordingRadio(graph,[...direct].reverse(),[],100));
  assert.equal(rows.length,20);
  assert.ok(rows.every((t,i)=>t.id!=='off' && t.artistId!==rows[i-1]?.artistId));
  for (const id of ['UCa','UCb','UCc','UCd']) assert.equal(rows.filter(t=>t.artistId===id).length,5);
  assert.deepEqual(orderRecordingRadio(graphFor(),direct,[],15),[]);
});

const run = (text,browseId,pageType='MUSIC_PAGE_TYPE_ARTIST') => ({text,navigationEndpoint:{
  browseEndpoint:{browseId,browseEndpointContextSupportedConfigs:{browseEndpointContextMusicConfig:{pageType}}}}});
const watch = (videoId,type=atv)=>({watchEndpoint:{videoId,watchEndpointMusicSupportedConfigs:{watchEndpointMusicConfig:{musicVideoType:type}}}});
const cover = {url:'https://yt3.googleusercontent.com/art=w544-h544',width:544,height:544};
function panel(id,type=atv,artist=id) {
  return {playlistPanelVideoRenderer:{videoId:id,title:{runs:[{text:'Song '+id}]},navigationEndpoint:watch(id,type),
    thumbnail:{thumbnails:[cover,{url:'https://i.ytimg.com/vi/'+id+'/hqdefault.jpg',width:853,height:479}]},
    lengthText:{runs:[{text:'2:46'}]},longBylineText:{runs:[run(artist,'UC'+artist),run('USB','MPREb_Album','MUSIC_PAGE_TYPE_ALBUM')]}}};
}
const chip = {playlistId:'RDATtuner',params:'opaque%3D'};
function next(contents) {
  const musicQueueRenderer={content:{playlistPanelRenderer:{contents}},subHeaderChipCloud:{chipCloudRenderer:{
    chips:[{chipCloudChipRenderer:{uniqueId:'Discover',navigationEndpoint:{queueUpdateCommand:{fetchContentsCommand:{watchEndpoint:chip}}}}}]
  }}};
  return {contents:{singleColumnMusicWatchNextResultsRenderer:{tabbedRenderer:{watchNextTabbedResultsRenderer:{tabs:[
    {tabRenderer:{content:{musicQueueRenderer}}},{tabRenderer:{endpoint:{browseEndpoint:{browseId:'MPTRt_related'}}}},
  ]}}}}};
}

test('parallel requests share one radio, correct artist profile and related tab. Tuner uses upstream commands',async()=>{
  const ids=[],profiles=[],browse=[];
  const client={async getArtist(id){
    profiles.push(id);
    return {similarArtists:['a','b','c','d'].map(name=>({artistId:'UC'+name,name}))};
  },async constructRequest(k,body){
    if(k==='browse'){browse.push(body.browseId);return {};}
    ids.push(body.videoId);
    if(body.videoId!=='seed') throw Error('offline');
    if(body.playlistId===chip.playlistId) {
      assert.equal(body.params,chip.params);
      return next([panel('d'),panel('bad')]);
    }
    return next([panel('seed'),panel('bad'),panel('clip','MUSIC_VIDEO_TYPE_UGC','a'),...['a','b','c','d'].map(id=>panel(id))]);
  }};
  const [a,b]=await Promise.all([recordingStation(client,'seed'),recordingStation(client,'seed')]);
  assert.equal(a,b);
  assert.deepEqual(ids,['seed','a','b','c']);
  assert.deepEqual(profiles,['UCseed']);
  assert.deepEqual(browse,['MPTRt_related']);
  assert.deepEqual(a.map(t=>t.id),['a','b','c','d']);
  const tuned = await recordingStation(client,'seed','discover');
  assert.equal(tuned[0].id,'d');
  assert.ok(!tuned.some(t=>t.id==='bad'));
});

test('tastes only break verified ties without rotating the opening or admitting foreign candidates',()=>{
  const rows = ['a','b','c'].map(id=>({...official(id),radioScore:id==='c'?1:10}));
  const options={favorites:new Set(['UCb','UCc','UCforeign']),recentIds:['b']};
  assert.deepEqual(mergeRadioTail([], [...rows,track('foreign')], options).map(t=>t.id),['b','a','c']);
  assert.deepEqual(mergeRadioTail([], rows, {recentIds:['a']}).map(t=>t.id),['a','b','c']);
});

test('album artwork is resolved once and song fallback requires the exact recording',async()=>{
  let calls=0;
  const client={async getAlbum(){calls++;return {thumbnails:[cover]}},async getSong(){return {videoId:'foreign',thumbnails:[cover]}}};
  const rows = await fillOfficialArtwork(client,[{...official('1'),albumId:'MPREb_1'},{...official('2'),albumId:'MPREb_1'},official('3')]);
  assert.equal(calls,1);
  assert.equal(rows[0].cover,cover.url);
  assert.equal(rows[1].artworkUrl,cover.url);
  assert.ok(!rows[2].cover);
});

test('native parser selects the paired ATV and keeps every official credit and square cover',()=>{
  const song = panel('HVTPxnzLvUk',atv,'Fred');
  song.playlistPanelVideoRenderer.longBylineText.runs.splice(1,0,run('Skepta','UCSkepta'),run('PlaqueBoyMax','UCMax'));
  const omv=panel('video','MUSIC_VIDEO_TYPE_OMV');
  const ugc=panel('Jwr_JwnupUs','MUSIC_VIDEO_TYPE_UGC');
  const profile=panel('profile');
  profile.playlistPanelVideoRenderer.longBylineText.runs=[run('BJ MusicHD','UCprofile','MUSIC_PAGE_TYPE_USER_CHANNEL')];
  for(const wrapper of [{primaryRenderer:song,counterpart:[{counterpartRenderer:omv}]},
    {primaryRenderer:omv,counterpart:[{counterpartRenderer:song}]}]){
    const parsed=parseRadioNext(next([ugc,omv,profile,panel('podcast','MUSIC_VIDEO_TYPE_PODCAST_EPISODE'),
      panel('unknown',''),{playlistPanelVideoWrapperRenderer:wrapper}]));
    assert.equal(parsed.tracks.length,1);
    const t=parsed.tracks[0];
    assert.deepEqual(t.artists.map(a=>a.artistId),['UCFred','UCSkepta','UCMax']);
    assert.equal(t.artist,'Fred, Skepta, PlaqueBoyMax');
    assert.equal(t.album,'USB');
    assert.equal(t.albumId,'MPREb_Album');
    assert.equal(t.durationSeconds,166);
    assert.equal(t.cover,cover.url);
  }
});

test('playlist continuations and Related admit only official audio and artist shelves',()=>{
  const row=(id,type)=>({musicTwoRowItemRenderer:{title:{runs:[{text:id}]},subtitle:{runs:[run('Artist','UCArtist')]},navigationEndpoint:watch(id,type)}});
  const contents=[row('audio',atv),row('video','MUSIC_VIDEO_TYPE_OMV'),row('podcast','MUSIC_VIDEO_TYPE_PODCAST_EPISODE'),
    row('user','MUSIC_VIDEO_TYPE_UGC'),row('unknown','OTHER_ATV')];
  assert.deepEqual(parsePlaylistPage({continuationContents:{musicPlaylistShelfContinuation:{contents}}}).tracks.map(t=>t.id),['audio']);
  const shelf=(text,items)=>({musicCarouselShelfRenderer:{header:{musicCarouselShelfBasicHeaderRenderer:{title:{runs:[{text}]}}},contents:items}});
  const artist=browseId=>({musicTwoRowItemRenderer:{title:{runs:[{text:'artist'}]},navigationEndpoint:{browseEndpoint:{browseId}}}});
  const rel=parseRelated({contents:{sectionListRenderer:{contents:[shelf('You might also like',contents),
    shelf('Similar artists',[artist('UCgood'),artist('VLRDCLAK_bad')]),shelf('Other performances',[row('other',atv)])]}}});
  assert.deepEqual(rel.artists.map(a=>a.artistId),['UCgood']);
  assert.deepEqual(rel.tracks.map(t=>t.id),['audio']);
});

test('radio caches are isolated by tuner and arbitrary tuner input is rejected',async()=>{
  let calls=0;
  const app=createApp({staticDir:null,getActiveMode:()=> 'full',radioImpl:async(id,count,mode)=>{calls++;return [track(mode)]}});
  for(const mode of ['all','popular','discover','deep-cuts','all']){
    const res=await request(app).get('/api/radio').query({id:'seed',mode}).expect(200);
    assert.equal(res.body.tracks[0].id,mode);
  }
  await request(app).get('/api/radio').query({id:'seed',mode:'injected'}).expect(400);
  assert.equal(calls,4);
});

test('clients cannot relabel a channel as a recording or overwrite canonical credits',async()=>{
  const writes=[];
  const canonical=official('HVTPxnzLvUk','Fred');
  const app=createApp({staticDir:null,userRepo:createMemoryUserRepo(),jwtSecret:'only-for-testing-catalog-authentication',
    trackMetaRepo:{upsertMany:async tracks=>writes.push(...tracks),getMany:async()=>[]},
    songByIdImpl:async id=>id===canonical.id ? canonical : null});
  const {body}=await request(app).post('/api/auth/guest').expect(200);
  await request(app).post('/api/tracks').set('Authorization','Bearer '+body.token)
    .send({tracks:[official('Jwr_JwnupUs','fake'),official('HVTPxnzLvUk','wrong')]}).expect(201);
  assert.deepEqual(writes,[canonical]);
});
