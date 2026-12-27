import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import router from '../cloudflare-worker/router.js';

test('Cloudflare: la configuración activa las capacidades de caché usadas por el router', () => {
  const config = readFileSync(new URL('../cloudflare-worker/wrangler.toml', import.meta.url), 'utf8');
  assert.match(config, /compatibility_flags\s*=\s*\[[^\]]*"cache_option_enabled"/);
  assert.match(config, /compatibility_flags\s*=\s*\[[^\]]*"request_cf_overrides_cache_rules"/);
});

test('Cloudflare: streaming conserva Range y evita caché del audio firmado', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (request, options) => {
    calls.push({ request, options });
    return new Response('audio', { status: 206, headers: { 'content-range': 'bytes 50-54/100' } });
  });
  const response = await router.fetch(new Request('https://velocitymusic.uk/api/stream-proxy?sig=test', {
    headers: { Range: 'bytes=50-', 'If-Range': 'etag' },
  }), {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].request.headers.get('range'), 'bytes=50-');
  assert.equal(calls[0].request.headers.get('if-range'), 'etag');
  assert.equal(calls[0].request.cache, 'no-store');
  assert.equal(calls[0].options?.cf?.cacheTtl, undefined, 'no-store no admite cacheTtl: 0 en workerd');
  assert.equal(response.headers.get('cache-control'), 'private, no-store, no-transform');
  assert.equal(response.headers.get('cloudflare-cdn-cache-control'), 'no-store');
  assert.equal(response.headers.get('content-range'), 'bytes 50-54/100');
  assert.equal(await response.text(), 'audio');
});

test('Cloudflare: las demás rutas API conservan su enrutamiento', async (t) => {
  let forwarded;
  t.mock.method(globalThis, 'fetch', async (request) => {
    forwarded = request;
    return new Response('ok');
  });
  await router.fetch(new Request('https://velocitymusic.uk/api/example'), {});
  assert.equal(forwarded.url, 'https://velocitymusic.uk/api/example');
  assert.equal(forwarded.method, 'GET');
});

test('Cloudflare: el proxy de imágenes reintenta fallos transitorios y luego devuelve la imagen', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return calls < 3
      ? new Response('backend temporalmente no disponible', { status: 503 })
      : new Response('image bytes', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  });
  const response = await router.fetch(new Request('https://velocitymusic.uk/img?u=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fabc123%2Fhqdefault.jpg'), {});
  assert.equal(calls, 3);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'image bytes');
});

test('Cloudflare: limita a dos reintentos los fallos persistentes de imagen', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('unavailable', { status: 503 }); });
  const image = await router.fetch(new Request('https://velocitymusic.uk/img?u=https%3A%2F%2Fi.ytimg.com%2Fvi%2Fabc123%2Fhqdefault.jpg'), {});
  assert.equal(image.status, 503);
  assert.equal(calls, 3);
});

test('Cloudflare: recupera un GET API tras una página HTML 503 del túnel', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return calls === 1
      ? new Response('<html>temporarily unavailable</html>', { status: 503, headers: { 'content-type': 'text/html' } })
      : Response.json({ items: ['ok'] });
  });
  const response = await router.fetch(new Request('https://velocitymusic.uk/api/search?q=radiohead'), {});
  assert.equal(calls, 2);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { items: ['ok'] });
});

test('Cloudflare: un stream firmado nunca se reintenta aunque el origen devuelva 503', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('unavailable', { status: 503 }); });
  const response = await router.fetch(new Request('https://velocitymusic.uk/api/stream-proxy?sig=test', {
    headers: { Range: 'bytes=0-' },
  }), {});
  assert.equal(response.status, 503);
  assert.equal(calls, 1);
});

for (const path of ['/api/playback/prepare', '/api/status', '/api/resolve', '/api/search/ytm']) {
  test(`Cloudflare: ${path} conserva el 503 JSON del origen en una sola llamada`, async t => {
    const body = '{"code":"YT_PREMIUM_REQUIRED","retryable":false}';
    const origin = t.mock.method(globalThis,'fetch',async () => new Response(body, {
      status:503, headers:{'Content-Type':'application/json; charset=utf-8','Retry-After':'12'},
    }));
    const response = await router.fetch(new Request('https://velocitymusic.uk' + path));
    assert.equal(origin.mock.callCount(), 1);
    assert.equal(response.status,503);
    assert.equal(response.headers.get('retry-after'),'12');
    assert.equal(await response.text(),body);
  });
}

test('Cloudflare: JSON estructurado y operaciones costosas tampoco se duplican', async t => {
  const origin = t.mock.method(globalThis,'fetch',async req => {
    const path = new URL(req.url).pathname;
    if (path === '/api/resolve') throw new TypeError('network');
    return new Response('error', {status:502,headers:{'content-type':
      path === '/api/status' ? 'Application/Problem+JSON; charset=UTF-8' : 'text/html'}});
  });
  for (const path of ['/api/status','/api/playback/prepare','/api/private','/api/search']) {
    await router.fetch(new Request('https://velocitymusic.uk'+path, {method:path === '/api/search'?'POST':'GET'}));
  }
  await assert.rejects(router.fetch(new Request('https://velocitymusic.uk/api/resolve')),/network/);
  assert.equal(origin.mock.callCount(),5);
});

test('Cloudflare: /api/status sí reintenta transporte y página de túnel', async t => {
  let calls = 0;
  t.mock.method(globalThis,'fetch',async () => {
    calls++;
    if (calls === 1) throw new TypeError('network');
    if (calls === 2) return new Response('<html/>',{status:503,headers:{'content-type':'text/html'}});
    return Response.json({status:'operational'});
  });
  const response = await router.fetch(new Request('https://velocitymusic.uk/api/status'));
  assert.equal(calls,3);
  assert.deepEqual(await response.json(),{status:'operational'});
});

test('Cloudflare: los assets estáticos siguen en Pages', async (t) => {
  let forwarded;
  t.mock.method(globalThis, 'fetch', async (request) => {
    forwarded = request;
    return new Response('asset');
  });
  const response = await router.fetch(new Request('https://velocitymusic.uk/assets/app.js'), {});
  assert.equal(forwarded.url, 'https://velocity-music.pages.dev/assets/app.js');
  assert.equal(await response.text(), 'asset');
});

test('Cloudflare: redirige http://velocitymusic.uk a https:// conservando ruta y método', async (t) => {
  const origin = t.mock.method(globalThis, 'fetch', async () => new Response('should-not-hit'));
  const getResp = await router.fetch(new Request('http://velocitymusic.uk/auto?from=car'), {});
  assert.equal(getResp.status, 301);
  assert.equal(getResp.headers.get('location'), 'https://velocitymusic.uk/auto?from=car');
  const postResp = await router.fetch(new Request('http://velocitymusic.uk/api/auth/login', { method: 'POST' }), {});
  assert.equal(postResp.status, 308);
  assert.equal(postResp.headers.get('location'), 'https://velocitymusic.uk/api/auth/login');
  assert.equal(origin.mock.callCount(), 0);
});

test('Cloudflare: /api/auth/config reintenta un 503 HTML transitorio del túnel', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return calls === 1
      ? new Response('<html>503</html>', { status: 503, headers: { 'content-type': 'text/html' } })
      : Response.json({ googleClientId: 'cid-123', spotifyClientId: '' });
  });
  const response = await router.fetch(new Request('https://velocitymusic.uk/api/auth/config'), {});
  assert.equal(calls, 2);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { googleClientId: 'cid-123', spotifyClientId: '' });
});
