import test from 'node:test';
import assert from 'node:assert/strict';
import { createYtDlpExtractor, selectAlternateVideoCandidates, YtDlpError } from '../src/extractors/ytdlp.js';
import { createTieredAudio, verifyPublicAudio } from '../src/extractors/tieredAudio.js';

const track = Object.freeze({artist:'Skrillex & DJ Smokey',title:'HOLD ON',videoId:'pps-cnWs1qI',durationSeconds:180,quality:'low'});
const song = {artist:track.artist,title:'HOLD ON',id:'Abc1234wXyZ',durationSeconds:181};
const ids = candidates=>selectAlternateVideoCandidates({...track,candidates}).map(c=>c.id);
test('artist separators and Topic suffixes preserve exact credits across whitespace',()=>{
  const gap=' '.repeat(4096);
  for (const separator of ['&','feat.','and','/']) {
    const artist='Skrillex'+gap+separator+gap+'DJ Smokey'+gap+'-'+gap+'Topic';
    assert.deepEqual(ids([{...song,artist}]),[song.id]);
    assert.deepEqual(ids([{...song,artist:artist.replace('DJ Smokey','Other')}]),[]);
  }
});
test('inverted lyric titles require explicit primary credit and a bounded duration gap',()=>{
  const lyric = {...song,artist:'LyricsZone',durationSeconds:188,title:'HOLD ON — Skrillex (Lyrics)'};
  assert.deepEqual(ids([lyric]),[song.id]);
  for (const title of ['HOLD ON - Another (Lyrics)','HOLD ON - Skrillex (Cover) (Lyrics)',
    'HOLD ON – Skrillex & Another (Audio)','Other - Skrillex (Lyrics)']) {
    assert.deepEqual(ids([{...lyric,title}]),[]);
  }
  assert.deepEqual(ids([{...lyric,durationSeconds:189},{...lyric,durationSeconds:null}]),[]);
});
const url = 'https://rr1.googlevideo.com/videoplayback?mime=audio%2Fmp4&clen=40000&dur=181';
const last = () => new Response('x',{status:206,headers:{'content-length':'1','content-range':'bytes 39999-39999/40000'}});

test('accepts exact titles with bilingual presentation suffixes and credited lyric channels',()=>{
  for (const suffix of ['(Official Lyric Video)','(Lyric Video)','[Lyrics]','[Official Audio]','- Letra',
    '(Audio Oficial)','(Letra Oficial)','(Letra/Lyrics)','(Sub Español)','- Lyrics','Lyrics','| Lyrics']) {
    assert.deepEqual(ids([{...song,title:track.title+' '+suffix}]),[song.id],suffix);
  }
  const lyric = {...song,title:'Skrillex - HOLD ON Lyrics',artist:'LyricsZone'};
  assert.deepEqual(ids([lyric]),[song.id]);
  assert.deepEqual(ids([{...lyric,durationSeconds:null},{...lyric,durationSeconds:170},
    {...lyric,title:'Skrillex & Another - HOLD ON (Lyrics)'},{...lyric,title:'Other - HOLD ON Lyrics'}]),[]);
});

test('A22 rejects new versions even after presentation tags, short clips, loops, wrong identity and conflicting credits',()=>{
  const modifiers = ['Slowed + Reverb','Remix','Cover','Live','Instrumental / Karaoke','1 Hour Loop','mashup',
    'en vivo','acoustic','acústico','slowed','reverb','sped up','nightcore','8D','parody','parodia','reaction',
    'reacción','tutorial','piano','guitar','bass boosted','shorts','edit','tribute'];
  assert.deepEqual(ids([
    ...modifiers.flatMap(v=>['',' (Lyrics)'].map(tag=>({...song,title:'HOLD ON'+tag+' ('+v+')'}))),
    ...[25,149,226,300].map(durationSeconds=>({...song,durationSeconds})),
    {...song,id:track.videoId},{...song,title:'Otra canción'}, {...song,artist:'Skrillex & Otra'},
  ]),[]);
  const title='HOLD ON (Live)';
  assert.equal(selectAlternateVideoCandidates({...track,title,candidates:[song,{...song,title}]}).length,1);
});

test('ranks full credits, close duration and audio ahead of an intro and deduplicates IDs',()=>{
  assert.deepEqual(ids([
    {...song,id:'partial',artist:'LyricsZone',title:'Skrillex - HOLD ON (Lyrics)'},
    {...song,id:'intro',durationSeconds:201,title:'HOLD ON (Official Music Video)'},
    {...song,id:'video',title:'HOLD ON (Official Music Video)'},
    {...song,id:'audio',title:'HOLD ON (Audio Oficial)'},
    {...song,id:'audio'},
  ]),['audio','video','intro','partial']);
});

test('byte-zero and interactive terminal sources go directly to public uploads, preserving metadata and testing the final byte',async()=>{
  for (const code of ['YT_PREMIUM_REQUIRED','YT_AUTH_REQUIRED','YT_VIDEO_UNAVAILABLE','YT_GEO_RESTRICTED']) {
    for (const path of ['complete','extract']) {
      const calls=[],queries=[],ranges=[];
      const chain = createTieredAudio(()=>assert.fail('no repeated executable'),{
        native:{resolve:async()=>null},python:{resolve:async ({videoId})=>{
          calls.push(videoId);
          return videoId===track.videoId ? {code} : url;
        }},
        searchVideos:async q=>{ queries.push(q);return q.endsWith(' lyrics')?[song]:[{...song,id:track.videoId}]; },
        fetchImpl:async (_,opts)=>{ranges.push(opts.headers.Range);return last();},
      });
      assert.equal(await chain[path](track,{preferComplete:path==='complete'}),url);
      assert.deepEqual(calls,[track.videoId,song.id]);
      assert.ok(queries.some(q=>q.endsWith(' audio')));
      assert.ok(queries.some(q=>q.endsWith(' letra')));
      assert.deepEqual(ranges,['bytes=39999-39999']);
      assert.equal(track.videoId,'pps-cnWs1qI');
    }
  }
});

test('prefix-only, inconsistent ranges, truncated final byte and incompatible media durations cannot be saved as alternatives',async()=>{
  for (const response of [new Response('x'),new Response('x',{status:206}),
    new Response('',{status:206,headers:{'content-length':'1','content-range':'bytes 39999-39999/40000'}})]) {
    assert.equal(await verifyPublicAudio(url,track,null,async()=>response),null);
  }
  assert.equal(await verifyPublicAudio(url.replace('dur=181','dur=25'),track,null,last),null);
  const chain = createTieredAudio(()=>assert.fail(),{
    native:{checkAccess:async()=>({code:'YT_PREMIUM_REQUIRED'})},
    searchVideos:async()=>[song],python:{resolve:async()=>url},fetchImpl:async()=>new Response('x'),
  });
  await assert.rejects(chain.complete(track),{code:'YT_PREMIUM_REQUIRED',retryable:false});
});

test('formatId pins the original video, representation and client policy even on failure',async()=>{
  let searches=0;
  const searchVideos=async()=>{ searches++;return [song]; };
  const requests=[];
  const exactFallback=createYtDlpExtractor({searchVideos,logger:null,runUrl:async args=>{
    requests.push(args);
    throw new YtDlpError({code:'YT_PREMIUM_REQUIRED',message:'Premium',retryable:false});
  }});
  for (const result of [null,{code:'YT_PREMIUM_REQUIRED'}]) {
    const chain=createTieredAudio(()=>assert.fail(),{searchVideos,exactFallback,python:{resolve:async()=>result}});
    await assert.rejects(chain.complete(track,{formatId:'140'}),{code:'YT_PREMIUM_REQUIRED'});
  }
  assert.equal(searches,0);
  assert.equal(requests.length,1);
  assert.ok(requests[0].includes('140[protocol=https]'));
  assert.ok(requests[0].at(-1).endsWith(track.videoId));
});
