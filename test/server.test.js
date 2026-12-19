import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

import { createApp } from '../src/app.js';
import { StreamCache } from '../src/services/streamCache.js';
import { signStreamParams } from '../src/lib/streamSign.js';
import { verifyStreamParams } from '../src/lib/streamSign.js';
import {
  createMemoryUserRepo,
  createMemoryPlaylistRepo,
  createMemoryFavoritesRepo,
  createMemoryHistoryRepo,
  createMemoryTrackRepo,
} from '../src/repositories/memory.js';

const JWT_SECRET = 'test-secret';

function buildTestApp(overrides = {}) {
  return createApp({
    cache: new StreamCache(),
    catalogImpl: async (q) => [
      { id: 'v1', title: `${q} song`, artist: 'Tester', durationSeconds: 200 },
    ],
    extractorImpl: async () => 'https://cdn.example.com/audio.webm',
    getActiveMode: () => 'full',
    startTime: Date.now(),
    userRepo: createMemoryUserRepo(),
    playlistRepo: createMemoryPlaylistRepo(),
    favoritesRepo: createMemoryFavoritesRepo(),
    historyRepo: createMemoryHistoryRepo(),
    trackRepo: createMemoryTrackRepo(['v1']),
    jwtSecret: JWT_SECRET,
    staticDir: null,
    ...overrides,
  });
}

async function loginToken(app, email = 'resolve-user@example.com') {
  const creds = { email, password: 'Abcdef123!xyz' };
  await request(app).post('/api/auth/register').send(creds);
  const login = await request(app).post('/api/auth/login').send(creds).expect(200);
  return login.body.token;
}

function signedQuery(params) {
  const { exp, sig } = signStreamParams(params, JWT_SECRET);
  return { ...params, exp, sig };
}

// Smoke (5.2): /api/status responde con el esquema correcto y el modo activo.
// Nota: el límite estricto de 500 ms del Requisito 5.2 se mide en condiciones
// normales; aquí usamos un margen amplio para evitar fragilidad cuando la suite
// completa corre en paralelo y el event loop está cargado.
test('Smoke: GET /api/status responde con el esquema y modo activo', async () => {
  const app = buildTestApp();
  const t0 = Date.now();
  const res = await request(app).get('/api/status').expect(200);
  const elapsed = Date.now() - t0;
  assert.ok(['operational', 'degraded'].includes(res.body.status));
  assert.equal(res.body.resolutionMode, 'full');
  assert.equal(typeof res.body.uptimeSeconds, 'number');
  assert.ok(elapsed <= 2000);
});

test('GET /api/qualities mantiene alta disponible y anuncia media como valor inicial', async () => {
  const res = await request(buildTestApp()).get('/api/qualities').expect(200);
  assert.equal(res.body.default, 'medium');
  assert.deepEqual(res.body.qualities.map(({ id }) => id), ['high', 'medium', 'low']);
  assert.match(res.body.qualities.find(({ id }) => id === 'high').label, /160kbps/);
  assert.match(res.body.qualities.find(({ id }) => id === 'medium').label, /128kbps/);
});

test('GET /api/status refleja el snapshot actualizado al recuperarse el watchdog', async () => {
  let mode = 'degraded';
  const extractorDiagnostics = {
    available: null,
    ready: null,
    probeStatus: 'timeout',
    javascriptRuntime: { configured: null },
  };
  const app = buildTestApp({
    getActiveMode: () => mode,
    extractorDiagnostics,
  });
  const before = await request(app).get('/api/status').expect(200);
  assert.equal(before.body.resolutionMode, 'degraded');
  assert.equal(before.body.extractor.probeStatus, 'timeout');

  Object.assign(extractorDiagnostics, {
    available: true,
    ready: true,
    probeStatus: 'ok',
    version: '2026.08.19',
    javascriptRuntime: { configured: true },
  });
  mode = 'full';
  const after = await request(app).get('/api/status').expect(200);
  assert.equal(after.body.resolutionMode, 'full');
  assert.equal(after.body.extractor.probeStatus, 'ok');
  assert.equal(after.body.extractor.ready, true);
});

test('GET /api/search valida q y mapea resultados de YouTube Music', async () => {
  const app = buildTestApp();
  await request(app).get('/api/search').expect(400);
  const res = await request(app).get('/api/search').query({ q: 'daft punk' }).expect(200);
  assert.ok(Array.isArray(res.body.results));
  assert.equal(res.body.results[0].artist, 'Tester');
  assert.equal(res.body.results[0].streamUrl, null);
});

test('GET /api/album no conserva una respuesta vacía en la caché de detalles', async () => {
  let calls = 0;
  const app = buildTestApp({
    albumImpl: async (id) => {
      calls += 1;
      return calls === 1
        ? { albumId: id, name: 'Album', tracks: [] }
        : { albumId: id, name: 'Album', tracks: [{ id: 'real-track', title: 'Real' }] };
    },
  });

  const first = await request(app).get('/api/album').query({ id: 'album-1' }).expect(200);
  const second = await request(app).get('/api/album').query({ id: 'album-1' }).expect(200);

  assert.deepEqual(first.body.tracks, []);
  assert.equal(second.body.tracks[0].id, 'real-track');
  assert.equal(calls, 2);
  assert.equal(second.headers['x-cache'], 'MISS');
});

test('GET /api/resolve sin JWT → 401', async () => {
  const app = buildTestApp();
  await request(app)
    .get('/api/resolve')
    .query({ artist: 'Daft Punk', title: 'One More Time' })
    .expect(401);
});

test('GET /api/resolve redirige a la URL del extractor (modo full)', async () => {
  const app = buildTestApp();
  const token = await loginToken(app);
  const res = await request(app)
    .get('/api/resolve')
    .set('Authorization', `Bearer ${token}`)
    .query({ artist: 'Daft Punk', title: 'One More Time' })
    .expect(302);
  assert.equal(res.headers.location, 'https://cdn.example.com/audio.webm');
});

test('GET /api/resolve usa la URL de stream explícita sin extractor', async () => {
  // El host importa: solo los de la allowlist (src/lib/streamUrlPolicy.js)
  // cortocircuitan el resolver desde el arreglo del SSRF.
  const url = 'https://cf-media.sndcdn.com/explicit.128.mp3';
  const app = buildTestApp();
  const token = await loginToken(app, 'stream-explicit@example.com');
  const res = await request(app)
    .get('/api/resolve')
    .set('Authorization', `Bearer ${token}`)
    .query({ artist: 'A', title: 'B', stream: url })
    .expect(302);
  assert.equal(res.headers.location, url);
});

// Regresión P0 (SSRF) end-to-end: el destino que elige el cliente en `stream`
// no debe salir por Location ni provocar un fetch del servidor a la red interna.
// Los tests unitarios cubren la política; este cubre el endpoint real.
test('GET /api/resolve ignora un `stream` fuera de la allowlist (SSRF)', async () => {
  const app = buildTestApp();
  const token = await loginToken(app, 'stream-ssrf@example.com');
  for (const evil of [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:5432/',
    'https://soundcloud.com.evil.tld/x',
  ]) {
    const res = await request(app)
      .get('/api/resolve')
      .set('Authorization', `Bearer ${token}`)
      .query({ artist: 'Daft Punk', title: 'One More Time', stream: evil })
      .expect(302);
    // Cae al extractor del test, nunca al destino pedido por el cliente.
    assert.equal(res.headers.location, 'https://cdn.example.com/audio.webm');
    assert.notEqual(res.headers.location, evil);
  }
});

test('Modo degraded rechaza la resolución de pista completa (14.5)', async () => {
  const app = buildTestApp({ getActiveMode: () => 'degraded' });
  const token = await loginToken(app, 'degraded@example.com');
  await request(app)
    .get('/api/resolve')
    .set('Authorization', `Bearer ${token}`)
    .query({ artist: 'A', title: 'B' })
    .expect(503);
});

test('GET /api/stream-proxy sin firma → 401', async () => {
  const app = buildTestApp();
  await request(app)
    .get('/api/stream-proxy')
    .query({ artist: 'A', title: 'B' })
    .expect(401);
});

test('GET /api/stream-sign requiere JWT y devuelve exp+sig', async () => {
  const app = buildTestApp();
  await request(app).get('/api/stream-sign').query({ artist: 'A', title: 'B' }).expect(401);
  const token = await loginToken(app, 'signer@example.com');
  const res = await request(app)
    .get('/api/stream-sign')
    .set('Authorization', `Bearer ${token}`)
    .query({ artist: 'A', title: 'B', id: 'v1', quality: 'high' })
    .expect(200);
  assert.equal(typeof res.body.exp, 'number');
  assert.equal(typeof res.body.sig, 'string');
  assert.ok(res.body.sig.length > 10);
});

test('Android queue signing requires a session, validates each track on its own and never resolves audio', async () => {
  let resolved = false;
  const app = buildTestApp({extractorImpl:async () => {resolved=true;}});
  const endpoint = '/api/stream-sign/queue';
  const song = {id:'abcdefghijk',title:'A',artist:'B',quality:'high',durationSeconds:184};
  await request(app).post(endpoint).send({tracks:[song]}).expect(401);
  const token = await loginToken(app,'queue-sign@example.com');
  const sign = tracks => request(app).post(endpoint).set('Authorization','Bearer '+token).send({tracks});
  for (const batch of [[],Array(101).fill(song),'tracks']) await sign(batch).expect(400);
  // Queues longer than the old 32-entry window are accepted in one page.
  const long = await sign(Array.from({length:100},(_,i) => ({...song,id:'track-'+String(i).padStart(5,'0')}))).expect(200);
  assert.equal(long.body.signatures.length,100);
  assert.ok(long.body.signatures.every(Boolean));
  const mixed = [song,null,{...song,title:'A\nB'},{...song,stream:7},{...song,id:'lmnopqrstuv'}];
  const res = await sign(mixed).expect(200);
  assert.equal(res.headers['cache-control'],'no-store');
  assert.equal(res.body.signatures.length,5);
  assert.deepEqual(res.body.invalid,[1,2,3]);
  assert.deepEqual(res.body.signatures.slice(1,4),[null,null,null]);
  assert.notEqual(res.body.signatures[0].sig,res.body.signatures[4].sig);
  // A signature from the batch opens the proxy; transport hints stay outside
  // the HMAC, while changing a signed field is still rejected.
  const {exp,sig} = res.body.signatures[0];
  const base = {transport:'2',artist:'B',title:'A',id:'abcdefghijk',quality:'high',durationSeconds:'184',exp:String(exp),sig};
  await request(app).get('/api/stream-proxy').query({...base,title:'Other'}).expect(401);
  await request(app).get('/api/stream-proxy').query({...base,delivery:'continuous',purpose:'recovery',_r:'1'})
    .expect(res => assert.notEqual(res.status,401));
  assert.equal(resolved,true,'only the proxy request resolves audio');
});

test('GET /api/playback/prepare autentica, resuelve y firma antes de devolver la fuente', async () => {
  let receivedOptions;
  let receivedParams;
  const app = buildTestApp({
    extractorImpl: async (params, options) => {
      receivedParams = params;
      receivedOptions = options;
      return 'https://cdn.example.com/track.webm';
    },
    extractorDiagnostics: {
      available: true,
      version: '2026.08.19',
      javascriptRuntime: { name: 'node', version: '24.6.0', available: true, configured: true },
      ready: true,
      playbackProbe: 'not_run',
      checkedAt: new Date().toISOString(),
    },
    getExtractorLoad: () => ({ activeProcesses: 2, queuedRequests: 3, maxConcurrent: 4, maxQueued: 32 }),
  });
  await request(app).get('/api/playback/prepare').query({ artist: 'A', title: 'B' }).expect(401);
  const token = await loginToken(app, 'prepare@example.com');
  const params = { artist: 'A', title: 'B', id: 'v1', quality: 'high' };
  const res = await request(app)
    .get('/api/playback/prepare')
    .set('Authorization', `Bearer ${token}`)
    .query(params)
    .expect(200);
  assert.equal(typeof receivedOptions.timeoutMs, 'number');
  assert.ok(receivedOptions.timeoutMs > 42000 && receivedOptions.timeoutMs <= 44000);
  assert.ok(receivedOptions.signal instanceof AbortSignal);
  assert.equal(receivedParams.videoId, 'v1');
  assert.equal(res.body.provider, 'youtube');
  assert.equal(verifyStreamParams({ ...params, ...res.body }, JWT_SECRET), true);
  assert.equal((await request(app).get('/api/status')).body.extractor.version, '2026.08.19');
  const status = (await request(app).get('/api/status')).body.extractor;
  assert.equal(status.playbackProbe, 'not_run');
  assert.deepEqual(status.load, { activeProcesses: 2, queuedRequests: 3, maxConcurrent: 4, maxQueued: 32 });
});

test('a cached first block is only looked up after the proxy has verified the signed parameters', async () => {
  let registered;
  let lookups = 0;
  const app = buildTestApp({
    firstBlock: {
      warm(_url, sig) { registered = sig; },
      getPrepared(sig) {
        lookups++;
        assert.equal(sig,registered);
        return {headers:{'Content-Type':'audio/webm','Content-Length':'3','Content-Range':'bytes 0-2/3',
          'Cache-Control':'private, no-store, no-transform'},data:Buffer.from('abc')};
      },
    },
  });
  const token = await loginToken(app, 'prepared-block@example.com');
  const params = {artist:'A',title:'B',id:'v1',quality:'high'};
  const {body} = await request(app).get('/api/playback/prepare')
    .set('Authorization', 'Bearer ' + token).query(params).expect(200);
  assert.ok(registered && registered === body.sig);
  await request(app).get('/api/stream-proxy').query({...params,title:'Changed',exp:body.exp,sig:body.sig})
    .set('Range','bytes=0-').expect(401);
  assert.equal(lookups,0);
  await request(app).get(body.proxyUrl).set('Range','bytes=0-').expect(206)
    .expect('Content-Range','bytes 0-2/3').expect('Cache-Control','private, no-store, no-transform');
  assert.equal(lookups,1);
});

test('GET /api/playback/prepare exposes a trusted direct URL only in experimental modes and retains signed proxy', async () => {
  const sourceUrl = `https://rr1.googlevideo.com/videoplayback?ip=127.0.0.1&expire=${Math.floor(Date.now() / 1000) + 900}&mime=audio%2Fwebm`;
  const app = buildTestApp({ extractorImpl: async () => sourceUrl });
  const token = await loginToken(app, 'direct-prepare@example.com');
  const params = { artist: 'A', title: 'B', id: 'v1', quality: 'high' };

  const proxyOnly = await request(app)
    .get('/api/playback/prepare')
    .set('Authorization', `Bearer ${token}`)
    .query(params)
    .expect(200);
  assert.equal(proxyOnly.body.directUrl, undefined);
  assert.match(proxyOnly.body.proxyUrl, /^\/api\/stream-proxy\?/);

  const experimental = await request(app)
    .get('/api/playback/prepare')
    .set('Authorization', `Bearer ${token}`)
    .query({ ...params, playbackMode: 'direct-experimental' })
    .expect(200);
  assert.equal(experimental.body.directUrl, sourceUrl);
  const sameIP = await request(app).get('/api/playback/prepare')
    .set('Authorization', 'Bearer ' + token)
    .query({ ...params, playbackMode:'auto' }).expect(200);
  assert.equal(sameIP.body.directUrl, undefined);
  assert.match(sameIP.body.proxyUrl, /^\/api\/stream-proxy\?/);
  const mobile = await request(app).get('/api/playback/prepare')
    .set('Authorization', 'Bearer ' + token).set('CF-Connecting-IP', '192.0.2.30')
    .query({ ...params, playbackMode:'auto' }).expect(200);
  assert.equal(mobile.body.directUrl, undefined);
  assert.match(mobile.body.proxyUrl, /^\/api\/stream-proxy\?/);
  assert.ok(experimental.body.directExpiresAt > Math.floor(Date.now() / 1000));
  assert.match(experimental.body.proxyUrl, /^\/api\/stream-proxy\?/);
  assert.equal(verifyStreamParams({ ...params, ...experimental.body }, JWT_SECRET), true);
  const proxyParams = Object.fromEntries(new URLSearchParams(experimental.body.proxyUrl.split('?')[1]));
  assert.equal(verifyStreamParams(proxyParams, JWT_SECRET), true);
});

test('downloads reuse the complete extractor and renew its state only on forced retry', async () => {
  const calls = [];
  const app = buildTestApp({extractorImpl:async (args,opts) => {
    calls.push([args.videoId,opts.preferComplete === true, opts.refreshMetadata]);
    return 'https://cdn.example.com/full';
  }});
  const token = await loginToken(app,'downloadretry@example.com');
  await request(app).get('/api/playback/prepare').set('Authorization','Bearer ' + token)
    .query({artist:'A',title:'B',id:'abcdefghijk',purpose:'download'}).expect(200);
  await request(app).get('/api/playback/prepare').set('Authorization','Bearer ' + token)
    .query({artist:'A',title:'B',id:'abcdefghijk',purpose:'download',refresh:'1'}).expect(200);
  assert.deepEqual(calls,[['abcdefghijk',true,false],['abcdefghijk',true,true]]);
});

test('recovery bypasses the prefix cache and requests a complete source for the same track', async () => {
  const calls = [];
  const app = buildTestApp({extractorImpl:async (args,opts) => {
    calls.push([args.videoId,opts.preferComplete === true]);
    return opts.preferComplete ? 'https://cdn.example.com/full' : 'https://cdn.example.com/prefix';
  }});
  const token = await loginToken(app,'recovery@example.com');
  const prepare = purpose => request(app).get('/api/playback/prepare')
    .set('Authorization','Bearer ' + token)
    .query({artist:'A',title:'B',id:'abcdefghijk',purpose}).expect(200);
  await prepare('playback');
  await prepare('playback');
  await prepare('recovery');
  assert.deepEqual(calls,[['abcdefghijk',false],['abcdefghijk',true]]);
});

test('GET /api/playback/prepare omits untrusted direct hosts and rejects invalid modes before resolving', async () => {
  let extractorCalls = 0;
  const app = buildTestApp({ extractorImpl: async () => {
    extractorCalls += 1;
    return 'https://audio.attacker.example/file.mp3';
  } });
  const token = await loginToken(app, 'direct-policy@example.com');
  const headers = { Authorization: `Bearer ${token}` };

  const result = await request(app)
    .get('/api/playback/prepare')
    .set(headers)
    .query({ artist: 'A', title: 'B', playbackMode: 'auto' })
    .expect(200);
  assert.equal(result.body.directUrl, undefined);
  assert.equal(typeof result.body.proxyUrl, 'string');

  const beforeInvalidMode = extractorCalls;
  await request(app)
    .get('/api/playback/prepare')
    .set(headers)
    .query({ artist: 'A', title: 'B', playbackMode: 'direct' })
    .expect(400);
  assert.equal(extractorCalls, beforeInvalidMode);
});

test('GET /api/playback/prepare devuelve la causa tipada si el extractor falla', async () => {
  const app = buildTestApp({
    extractorImpl: async () => {
      throw Object.assign(new Error('YouTube requiere verificar el acceso a esta pista.'), {
        code: 'YT_AUTH_REQUIRED',
        retryable: false,
      });
    },
  });
  const token = await loginToken(app, 'prepare-error@example.com');
  const res = await request(app)
    .get('/api/playback/prepare')
    .set('Authorization', `Bearer ${token}`)
    .query({ artist: 'A', title: 'B' })
    .expect(503);
  assert.deepEqual(res.body, {
    error: 'YouTube requiere verificar el acceso a esta pista.',
    code: 'YT_AUTH_REQUIRED',
    retryable: false,
  });
});

test('GET /api/playback/prepare distingue timeout diagnóstico de binario ausente', async () => {
  let extractorCalls = 0;
  const app = buildTestApp({
    getActiveMode: () => 'degraded',
    extractorDiagnostics: {
      available: null,
      javascriptRuntime: { configured: null },
      probeStatus: 'timeout',
    },
    extractorImpl: async () => { extractorCalls += 1; return 'https://cdn.example.com/a.webm'; },
  });
  const token = await loginToken(app, 'prepare-timeout@example.com');
  const res = await request(app)
    .get('/api/playback/prepare')
    .set('Authorization', `Bearer ${token}`)
    .query({ artist: 'A', title: 'B' })
    .expect(503);
  assert.equal(res.body.code, 'YT_DIAGNOSTICS_TIMEOUT');
  assert.equal(res.body.retryable, true);
  assert.match(res.body.error, /no pudo verificar/);
  assert.equal(extractorCalls, 0);
});

// Integración (14.2): flujo auth → crear lista → añadir pista → listar.
test('Flujo de biblioteca: registro, login, lista y pista', async () => {
  const app = buildTestApp();
  const creds = { email: 'user@example.com', password: 'Abcdef123!xyz' };

  await request(app).post('/api/auth/register').send(creds).expect(201);
  const login = await request(app).post('/api/auth/login').send(creds).expect(200);
  const token = login.body.token;
  assert.ok(token);

  // Sin token → 401.
  await request(app).get('/api/playlists').expect(401);

  const auth = { Authorization: `Bearer ${token}` };
  const created = await request(app)
    .post('/api/playlists')
    .set(auth)
    .send({ name: 'Favoritas del verano' })
    .expect(201);
  const playlistId = created.body.id;

  await request(app)
    .post(`/api/playlists/${playlistId}/tracks`)
    .set(auth)
    .send({ trackId: 'v1' })
    .expect(201);

  const list = await request(app).get('/api/playlists').set(auth).expect(200);
  assert.equal(list.body.playlists.length, 1);

  // Favoritos.
  await request(app).post('/api/favorites').set(auth).send({ trackId: 'v1' }).expect(200);
  const favs = await request(app).get('/api/favorites').set(auth).expect(200);
  assert.deepEqual(favs.body.favorites, ['v1']);

  // Historial.
  await request(app).post('/api/history').set(auth).send({ trackId: 'v1' }).expect(201);
  const hist = await request(app).get('/api/history').set(auth).expect(200);
  assert.equal(hist.body.history.length, 1);
});
