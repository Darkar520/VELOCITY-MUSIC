import test from 'node:test';
import assert from 'node:assert/strict';
import {createMediaContinuation} from '../src/services/mediaContinuation.js';
import {createAudioPriority} from '../src/services/audioPriority.js';

const initial = 'https://media.googlevideo.com/videoplayback?c=WEB_REMIX&itag=251&clen=750000&mime=audio%2Fwebm&lmt=2017&expire=2200000000';
const alternate = initial.replace('WEB_REMIX','TVHTML5');
const params = {videoId:'abcdefghijk',quality:'high'};
const opts = {priority:createAudioPriority(),background:true};
const ok = () => new Response('x',{status:206,headers:{'content-range':'bytes 749999-749999/750000'}});
const reject = () => new Response(null,{status:403});

test('a transient empty result can be renewed with only the time left after the queue and probe', async () => {
  let time = 1000;
  const calls = [];
  const complete = createMediaContinuation({
    now:()=>time,
    fetchImpl:async url=>url===initial ? reject() : ok(),
    extract:async (_args,{timeoutMs,refreshMetadata})=>{
      calls.push([refreshMetadata,timeoutMs]);
      time+=3000;
      return refreshMetadata ? alternate : null;
    },
  });
  const priority = (_kind,_background,_signal,run)=>{time+=1000;return run();};
  assert.equal(await complete(initial,params,{...opts,priority}),alternate);
  assert.deepEqual(calls,[[false,19800],[true,15800]]);
});

test('late admission cannot start another extractor or extend the range deadline', async () => {
  let time = 0;
  let started = 0;
  const complete = createMediaContinuation({
    now:()=>time,fetchImpl:async()=>reject(),
    extract:async()=>{started++;return alternate;},
  });
  const priority = (_kind,_background,_signal,run)=>{time+=21000;return run();};
  assert.equal(await complete(initial,params,{...opts,priority}),null);
  assert.equal(started,0);
});

test('a stale matching URL refreshes the extractor once and only promotes verified audio', async () => {
  for (const succeeds of [true,false]) {
    const fresh = alternate + '&version=2';
    const attempts = [], writes = [];
    const complete = createMediaContinuation({
      fetchImpl:async url=>url===fresh && succeeds ? ok() : reject(),
      extract:async (args,{refreshMetadata,formatId})=>{
        assert.deepEqual(args,params);
        assert.equal(formatId,'251');
        attempts.push(refreshMetadata);
        return refreshMetadata ? fresh : alternate;
      },
      streamCache:{getEntry:()=>({value:initial,expiresAt:Date.now()+60000}),set:(_,value)=>writes.push(value)},
    });
    const read = () => complete(initial,params,opts);
    assert.deepEqual(await Promise.all([read(),read()]),Array(2).fill(succeeds ? fresh : null));
    assert.deepEqual(attempts,[false,true]);
    assert.deepEqual(writes,succeeds ? [fresh] : []);
  }
});

test('only a verified, matching continuation replaces its own prefix and preserves the shorter TTL', async () => {
  for (const current of [initial, 'newer', null]) {
    const writes = [];
    const complete = createMediaContinuation({
      now:()=>1000,
      streamCache:{
        getEntry:key=>{assert.equal(key,'yt:abcdefghijk#high'); return current && {value:current,expiresAt:121000};},
        set:(...args)=>writes.push(args),
      },
      fetchImpl:async url=>url===initial ? reject() : ok(),
      extract:async (args,options)=>{
        assert.equal(options.formatId,'251');
        assert.equal(args.videoId,params.videoId);
        return alternate;
      },
    });
    assert.equal(await complete(initial,params,opts),alternate);
    assert.deepEqual(writes,current===initial ? [['yt:abcdefghijk#high',alternate,120]] : []);
  }
});

test('Music continuation checks the last byte, shares work and expires validated sources', async () => {
  let time = 1000;
  const events = [];
  const complete = createMediaContinuation({
    now:()=>time,
    fetchImpl:async (url, options) => {
      assert.equal(options.redirect,'error');
      assert.equal(options.headers.Range,'bytes=749999-749999');
      events.push(url);
      return url === initial ? reject() : ok();
    },
    extract:async args => { assert.deepEqual(args,params); return alternate; },
  });
  const read = () => complete(initial,params,opts);
  assert.deepEqual(await Promise.all([read(),read()]),[alternate,alternate]);
  assert.equal(await read(),alternate);
  assert.deepEqual(events,[initial,alternate]);
  time += 300001;
  assert.equal(await read(),alternate);
  assert.equal(events.length,4);
});

test('A mismatched encoding, length, revision, expiry, or unverified response cannot resume a partial', async () => {
  for (const candidate of [alternate.replace('251','250'), alternate.replace('750000','750001'),
    alternate.replace('2017','2018'), alternate.replace('2200000000','1'), alternate.replace('webm','mp4'),
    alternate.replace('https:', 'http:'), alternate, null]) {
    const complete = createMediaContinuation({
      fetchImpl:async url => url === initial ? reject() : url === alternate ? new Response('x') : ok(),
      extract:async () => candidate,
    });
    assert.equal(await complete(initial,params,opts),null);
  }
});

test('Valid Music ranges do not invoke a second extractor and unrelated sources are untouched', async () => {
  let probes = 0;
  let extractions = 0;
  const complete = createMediaContinuation({
    fetchImpl:async () => { probes++; return ok(); },
    extract:async () => { extractions++; },
  });
  assert.equal(await complete(initial,params,opts), initial);
  assert.equal(await complete(alternate,params,opts), alternate);
  assert.equal(probes,1);
  assert.equal(extractions,0);
});
