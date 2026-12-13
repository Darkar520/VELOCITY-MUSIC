import test from 'node:test';
import assert from 'node:assert/strict';
import { audioCandidate, playableUrl } from '../src/extractors/nativeAudio.js';
import { createTieredAudio } from '../src/extractors/tieredAudio.js';

const args = { videoId:'aqz-KE-bpKQ', quality:'high' };
const url = 'https://rr1.googlevideo.com/videoplayback?expire=9999999999';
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
