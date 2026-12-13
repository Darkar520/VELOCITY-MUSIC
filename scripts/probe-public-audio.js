// Local staging only. Run after npm run start:staging. No credentials, media
// URLs or audio files in the report. The Worker actually forwards to Express.
import assert from 'node:assert/strict';
import router from '../cloudflare-worker/router.js';

const origin = 'http://127.0.0.1:3001';
const network = globalThis.fetch;
const get = (path,init={})=>network(origin+path,{...init,redirect:'error',signal:AbortSignal.timeout(55000)});
const ids = ['dsjrVxPbPU8','pps-cnWs1qI'];
const health = await (await get('/api/status')).json();
assert.equal(health.status,'operational');
const {token} = await (await get('/api/auth/guest',{method:'POST'})).json();
assert.ok(token);
const headers = {Authorization:'Bearer '+token};
const {tracks} = await (await get('/api/tracks?ids='+ids,{headers})).json();
assert.equal(tracks.length,ids.length);
for (const {id,title,artist,durationSeconds} of tracks) {
  assert.ok(durationSeconds > 0 && ids.includes(id));
  const params = new URLSearchParams({id,title,artist,durationSeconds,quality:'low',purpose:'download',refresh:'1'});
  const start = Date.now();
  let calls = 0, response;
  try {
    globalThis.fetch = request => {
      assert.equal(new URL(request.url).origin,origin);
      calls++;
      return network(request,{redirect:'error',signal:AbortSignal.timeout(30000)});
    };
    response = await router.fetch(new Request(origin+'/api/playback/prepare?'+params,{headers}),{});
  } finally { globalThis.fetch = network; }
  assert.equal(calls,1);
  const data = await response.json();
  const result = {id,title,durationSeconds,calls,status:response.status,prepareMs:Date.now()-start};
  if (!response.ok) {
    console.log(JSON.stringify({...result,code:data.code,retryable:data.retryable}));
    assert.equal(response.status,503);
    assert.equal(data.retryable,false);
    assert.match(data.code,/^YT_(PREMIUM_REQUIRED|VIDEO_UNAVAILABLE|GEO_RESTRICTED|AUTH_REQUIRED)$/);
    continue;
  }
  const path = data.proxyUrl;
  assert.ok(path.startsWith('/api/stream-proxy?'));
  const signed = new URL(path,origin).searchParams;
  assert.equal(signed.get('id'),id);
  assert.equal(signed.get('title'),title);
  assert.equal(signed.get('artist'),artist);
  assert.equal(Number(signed.get('durationSeconds')),durationSeconds);
  const full = await get(path);
  assert.equal(full.status,200);
  const mime = full.headers.get('content-type');
  const total = Number(full.headers.get('content-length'));
  assert.ok(total>0 && /^audio\//.test(mime));
  const bytes = new Uint8Array(await full.arrayBuffer());
  assert.equal(bytes.length,total);
  const last = total-1;
  const check = await get(path,{headers:{Range:'bytes='+last+'-'+last}});
  assert.equal(check.status,206);
  assert.equal(check.headers.get('content-range'),'bytes '+last+'-'+last+'/'+total);
  const tail = new Uint8Array(await check.arrayBuffer());
  assert.equal(tail.length,1);
  assert.equal(tail[0],bytes[last]);
  console.log(JSON.stringify({...result,mime,total,received:bytes.length,rLast:check.status,elapsedMs:Date.now()-start}));
}
