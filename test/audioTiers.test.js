import test from 'node:test';
import assert from 'node:assert/strict';
import { audioCandidate, playableUrl } from '../src/extractors/nativeAudio.js';
import { createTieredAudio } from '../src/extractors/tieredAudio.js';

const args = { videoId:'aqz-KE-bpKQ', quality:'high' };
const url = 'https://rr1.googlevideo.com/videoplayback?expire=9999999999';
test('access runs alongside official extraction and only an explicit restriction cancels it early',async()=>{
  for (const restricted of [true,false]) {
    let release,aborted=false,searches=0;
    const access = new Promise(r=>{release=r;});
    const chain=createTieredAudio(()=>assert.fail(),{
      native:{checkAccess:()=>access},
      python:{resolve:async (_,s)=>{
        s.addEventListener('abort',()=>{aborted=true;});
        release(restricted?{code:'YT_PREMIUM_REQUIRED'}:null);
        return restricted ? new Promise(()=>{}) : url;
      }},
      searchVideos:async()=>{searches++;return [];},
    });
    const result=chain.complete({...args,title:'Title',artist:'Artist'},{timeoutMs:400});
    if (restricted) await assert.rejects(result,{code:'YT_PREMIUM_REQUIRED'});
    else assert.equal(await result,url);
    assert.equal(aborted,restricted);
    assert.equal(searches>0,restricted);
  }
});

test('an extractor timeout never substitutes a third party recording or loses 35% of the budget',async t=>{
  const original=globalThis.setTimeout,delays=[];
  t.mock.method(globalThis,'setTimeout',(fn,ms,...rest)=>{
    delays.push(ms);
    return original(fn,ms,...rest);
  });
  let searches=0;
  const chain=createTieredAudio(()=>assert.fail(),{
    native:{checkAccess:async()=>null},
    python:{resolve:async()=>{throw Object.assign(new Error('expired'),{code:'YT_EXTRACTOR_TIMEOUT'});}},
    searchVideos:async()=>{searches++;return [];},
  });
  await assert.rejects(chain.complete({...args,title:'Title',artist:'Artist'},{timeoutMs:18000}),{code:'YT_EXTRACTOR_TIMEOUT'});
  assert.ok(delays.includes(18000));
  assert.equal(searches,0);
});
test('a stalled complete or final tier times out even without an outer resolver', async () => {
  const hang = () => new Promise(()=>{});
  const chain = createTieredAudio(hang,{python:{resolve:hang}});
  for (const work of [chain.complete,chain.extract]) {
    await assert.rejects(work(args,{timeoutMs:40}),{code:'YT_EXTRACTOR_TIMEOUT',retryable:true});
  }
});
test('exact continuations can use the supplied budget without killing a healthy worker at 12.5 s', async t => {
  const timer = globalThis.setTimeout;
  const delays = [];
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    delays.push(ms);
    return timer(fn,ms,...args);
  });
  const chain = createTieredAudio(async()=>null,{python:{resolve:async()=>url}});
  assert.equal(await chain.complete(args,{formatId:'140',timeoutMs:19800}),url);
  assert.ok(delays.includes(19800));
  assert.ok(!delays.includes(12500));
});

test('metadata refresh cannot join an outstanding stale resolution', async () => {
  const calls = [];
  const chain = createTieredAudio(async()=>null,{
    python:{resolve:async input=>{
      calls.push(!!input.refreshMetadata);
      return input.refreshMetadata ? url + '&fresh=1' : url;
    }},
  });
  const options = {formatId:'140',timeoutMs:2000};
  const fresh = {...options,refreshMetadata:true};
  const results = await Promise.all([options,fresh,fresh].map(opts=>chain.complete(args,opts)));
  assert.deepEqual(calls,[false,true]);
  assert.deepEqual(results,[url,url+'&fresh=1',url+'&fresh=1']);
});

test('a continuation uses a shared persistent worker with the exact format, never the prefix extractor', async () => {
  let calls = 0;
  const chain = createTieredAudio(async()=>null, {
    native:{resolve:async()=>null},
    python:{resolve:async input=>{
      calls++;
      assert.deepEqual(input,{...args,formatId:'251'});
      return url;
    }},
  });
  const options = {formatId:'251',timeoutMs:2000};
  assert.deepEqual(await Promise.all([chain.complete(args, options),chain.complete(args, options)]),[url,url]);
  assert.equal(calls,1);
});

test('only an exact-ID fallback runs if the continuation worker is unavailable', async () => {
  let calls = 0;
  const chain = createTieredAudio(async()=>null, {
    python:{resolve:async()=>null},
    exactFallback:async (input,opts)=>{
      calls++;
      assert.equal(input.videoId,args.videoId);
      assert.ok(opts.timeoutMs<=2000);
      return url;
    },
  });
  assert.equal(await chain.complete(args,{timeoutMs:2000}),url);
  assert.equal(calls,1);
});
test('native candidates preserve AAC negotiation and reject non-media transports', () => {
  const opus = {url,mimeType:'audio/webm; codecs="opus"',bitrate:160000};
  const aac = {url,mimeType:'audio/mp4; codecs="mp4a.40.2"',bitrate:128000};
  assert.equal(audioCandidate([opus,aac]),opus);
  assert.equal(audioCandidate([opus,aac],'high-aac'),aac);
  assert.equal(audioCandidate([opus],'low-aac'),undefined);
  for (const bad of ['http://rr1.googlevideo.com/videoplayback','https://rr1.googlevideo.com/manifest/hls.m3u8',
    'https://example.org/videoplayback','https://rr1.googlevideo.com/dash.mpd']) assert.equal(playableUrl(bad),false);
});
test('tier chain short-circuits, shares a deadline, and never calls the exe after cancellation', async () => {
  const calls = [];
  const native = {resolve: async () => { calls.push(0); return null; }};
  const python = {resolve: async () => { calls.push(1); return url; }};
  const chain = createTieredAudio(async (_,opts) => {
    calls.push(2); assert.ok(opts.timeoutMs<=10000); return url;
  },{native,python});
  assert.equal(await chain.extract(args,{timeoutMs:10000}),url);
  assert.deepEqual(calls,[0,1]);
  python.resolve = async () => null;
  await chain.extract(args,{timeoutMs:10000});
  assert.deepEqual(calls,[0,1,0,2]);
  await chain.extract(args,{signal:AbortSignal.abort()});
  assert.deepEqual(calls,[0,1,0,2]);
  native.resolve = async () => url;
  assert.equal(await chain.extract(args),url);
  assert.deepEqual(calls,[0,1,0,2]);
});

test('Python failure and native error preserve time for the executable', async () => {
  const calls = [];
  const native = {resolve:async()=>{ throw Error('cold'); }};
  const python = {resolve:async()=>{ calls.push('python'); return null; }};
  const chain = createTieredAudio(async (_,{timeoutMs})=>{
    assert.ok(timeoutMs > 0 && timeoutMs <= 18000);
    calls.push('exe');
    return url;
  },{native,python});
  assert.equal(await chain.extract(args),url);
  assert.deepEqual(calls,['python','exe']);
});
