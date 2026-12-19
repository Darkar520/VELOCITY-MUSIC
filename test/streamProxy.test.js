import test from 'node:test';
import { forPlayback } from '../shared/playbackBudget.js';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { Writable } from 'node:stream';
import { createServer } from 'node:http';
import express from 'express';
import compression from 'compression';
import {
  validateProxyParams,
  buildResponseHeaders,
  classifyUpstreamStatus,
  createStreamProxyHandler,
  planUpstreamRange,
  parseContentRange,
  RANGE_CHUNK_BYTES, DOWNLOAD_CHUNK_BYTES,
} from '../src/services/streamProxy.js';
import { createFirstAudioBlock } from '../src/services/firstAudioBlock.js';
import { createMediaContinuation } from '../src/services/mediaContinuation.js';
import { StreamCache } from '../src/services/streamCache.js';
import { createAudioPriority } from '../src/services/audioPriority.js';
import { createPlaybackMetrics } from '../src/services/playbackMetrics.js';

const RUNS = { numRuns: 100 };

test('a failed WEB_REMIX tail check evicts that exact cached URL at any offset and retries once under the same deadline', async () => {
  const url = 'https://media.googlevideo.com/videoplayback?c=WEB_REMIX&itag=251&clen=1750000&mime=audio%2Fwebm&lmt=2017&expire=2200000000';
  const key = 'yt:abcdefghijk#high';
  const cache = new StreamCache();
  const complete = createMediaContinuation({
    streamCache:cache, fetchImpl:async()=>new Response(null,{status:403}), extract:async()=>null,
  });
  for (const [offset,fromCache] of [[2*RANGE_CHUNK_BYTES,true],[RANGE_CHUNK_BYTES,false],[RANGE_CHUNK_BYTES,true]]) {
    cache.set(key,url);
    const calls = [];
    const handler = createStreamProxyHandler({
      firstBlock:{complete},
      resolveUrl:async (_,options)=>{ calls.push(options); return {url,fromCache}; },
    });
    const res = makeRes();
    await handler({query:{artist:'test',title:'track',id:'abcdefghijk',quality:'high'},headers:{range:'bytes='+offset+'-'}},res);
    assert.equal(res.statusCode,503);
    assert.deepEqual(calls.map(c => c.forceRefresh),[false,true]);
    assert.ok(calls[0].timeoutMs <= (offset === RANGE_CHUNK_BYTES ? 22000 : 10000));
    assert.ok(calls[1].timeoutMs <= calls[0].timeoutMs, 'the retry shares the original deadline');
    assert.equal(calls[1].preferComplete,true);
    assert.equal(cache.get(key),null);
  }
});
test('startup shares the preparation budget while continuation and seeks remain independent', async () => {
  const signed='/api/stream-proxy?sig=example';
  assert.equal(forPlayback(signed,28000),signed+'&startupMs=17000');
  assert.equal(forPlayback('https://example.com/audio',28000),'https://example.com/audio');
  for (const [offset,limit,startupMs] of [[0,45000],[0,45000,'90000'],[0,17000,'17000'],[RANGE_CHUNK_BYTES,22000,'5000'],[RANGE_CHUNK_BYTES*2,10000]]) {
    const budgets = [];
    const handler = createStreamProxyHandler({
      firstBlock:{complete:async url=>url},
      resolveUrl:async (_params,options)=>{ budgets.push(options.timeoutMs); return null; },
    });
    await handler({query:{artist:'artist',title:'title',startupMs},headers:{range:'bytes='+offset+'-'}},makeRes());
    assert.ok(budgets.length>0);
    assert.ok(budgets[0]<=limit && budgets[0]>limit-2000);
  }
});

// Mock mínimo de res de Express para capturar la respuesta.
function makeRes() {
  return {
    statusCode: null,
    body: null,
    headers: null,
    headersSent: false,
    ended: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(obj) {
      this.body = obj;
      this.headersSent = true;
      return this;
    },
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers;
      this.headersSent = true;
      return this;
    },
    end() {
      this.ended = true;
      return this;
    },
  };
}

// res tipo Writable que acumula el cuerpo (para el modo 'full' que hace pipe).
function makeStreamingRes() {
  const chunks = [];
  const res = new Writable({
    write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
  });
  res.statusCode = null; res.body = null; res.headers = null; res.headersSent = false;
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { res.body = o; res.headersSent = true; };
  res.writeHead = (c, h) => { res.statusCode = c; res.headers = h; res.headersSent = true; };
  res.chunks = chunks;
  return res;
}

// Body web a partir de un Buffer (lo que devuelve fetch de Node).
function webBody(buf) {
  return new Response(buf).body;
}

function contentRange(start, end, total) {
  return { start, end, total };
}

// Feature: velocity-music-streaming, Property 17: El proxy preserva las cabeceras
// de audio relevantes. Content-Type del upstream, Accept-Ranges: bytes, y
// Content-Range/Content-Length cuando el upstream los provee.
// Validates: Requirements 4.1, 4.3, 4.4
test('Property 17: preserva cabeceras de audio relevantes', () => {
  fc.assert(
    fc.property(
      fc.record({
        'content-type': fc.option(fc.constantFrom('audio/webm', 'audio/mp4', 'audio/aac'), {
          nil: undefined,
        }),
        'content-range': fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
        'content-length': fc.option(fc.integer({ min: 0 }).map(String), { nil: undefined }),
      }),
      (up) => {
        const getHeader = (name) => up[name];
        const h = buildResponseHeaders(getHeader);
        assert.equal(h['Accept-Ranges'], 'bytes');
        assert.equal(h['Content-Type'], up['content-type'] || 'audio/mp4');
        if (up['content-range']) {
          assert.equal(h['content-range'], up['content-range']);
        } else {
          assert.ok(!('content-range' in h));
        }
        if (up['content-length']) {
          assert.equal(h['content-length'], up['content-length']);
        }
      },
    ),
    RUNS,
  );
});

test('diagnostics count proxy body bytes and exact repeated requests without exposing track identity', async () => {
  const payload = Buffer.from('authorized-audio-fixture');
  const metrics = createPlaybackMetrics();
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn.example/audio' }),
    fetchImpl: async () => new Response(payload, {
      status: 206,
      headers: {
        'content-type': 'audio/webm',
        'content-range': `bytes 0-${payload.length - 1}/${payload.length}`,
      },
    }),
    playbackMetrics: metrics,
  });
  const req = {
    query: { artist: 'Private Artist', title: 'Private Track', id: 'private-id' },
    headers: { range: `bytes=0-${payload.length - 1}` },
  };
  const res = makeStreamingRes();
  await handler(req, res);
  const repeatedRes = makeStreamingRes();
  await handler(req, repeatedRes);

  const snapshot = metrics.snapshot();
  assert.equal(Buffer.concat(res.chunks).equals(payload), true);
  assert.equal(Buffer.concat(repeatedRes.chunks).equals(payload), true);
  assert.equal(snapshot.proxy.requests, 2);
  assert.equal(snapshot.proxy.rangeRequests, 2);
  assert.equal(snapshot.proxy.repeatedRequests, 1);
  assert.equal(snapshot.proxy.bodyBytesWritten, payload.length * 2);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('Private Artist'), false);
  assert.equal(serialized.includes('Private Track'), false);
  assert.equal(serialized.includes('private-id'), false);
});

// Feature: velocity-music-streaming, Property 18 (actualizada 2026-08):
// Los Range ACOTADOS y dentro del límite de chunk se reenvían sin modificar;
// los abiertos o grandes se acotan a RANGE_CHUNK_BYTES porque googlevideo
// (cliente android_vr) responde 403 a rangos abiertos y a chunks > ~1 MiB.
test('Property 18: Range acotado pequeño se reenvía sin modificar', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 100000 }),
      fc.integer({ min: 1, max: RANGE_CHUNK_BYTES }),
      async (start, len) => {
        const end = start + len - 1;
        const rangeValue = `bytes=${start}-${end}`;
        let forwarded;
        const fetchImpl = async (_url, init) => {
          forwarded = init.headers.Range;
          return {
            status: 206,
            headers: new Map([['content-type', 'audio/webm']]),
            body: null,
          };
        };
        const handler = createStreamProxyHandler({
          resolveUrl: async () => ({ url: 'https://cdn/audio' }),
          fetchImpl,
        });
        const req = { query: { artist: 'A', title: 'B' }, headers: { range: rangeValue } };
        await handler(req, makeRes());
        assert.equal(forwarded, rangeValue);
      },
    ),
    RUNS,
  );
});

// ── planUpstreamRange: casos concretos de la normalización ──
test('planUpstreamRange: normalización de rangos de cliente', () => {
  assert.deepEqual(planUpstreamRange(undefined), { kind: 'full' });
  assert.deepEqual(planUpstreamRange(''), { kind: 'full' });
  assert.deepEqual(planUpstreamRange('bytes=0-'), {
    kind: 'bounded', range: `bytes=0-${RANGE_CHUNK_BYTES - 1}`,
  });
  assert.deepEqual(planUpstreamRange('bytes=100000-'), {
    kind: 'bounded', range: `bytes=100000-${100000 + RANGE_CHUNK_BYTES - 1}`,
  });
  assert.deepEqual(planUpstreamRange('bytes=0-1023'), { kind: 'passthrough', range: 'bytes=0-1023' });
  assert.deepEqual(planUpstreamRange(`bytes=0-${RANGE_CHUNK_BYTES - 1}`), {
    kind: 'passthrough', range: `bytes=0-${RANGE_CHUNK_BYTES - 1}`,
  });
  // Un byte más que el chunk → se acota.
  assert.deepEqual(planUpstreamRange(`bytes=0-${RANGE_CHUNK_BYTES}`), {
    kind: 'bounded', range: `bytes=0-${RANGE_CHUNK_BYTES - 1}`,
  });
  // Rango acotado enorme (petición típica de Chrome) → acotado.
  assert.deepEqual(planUpstreamRange('bytes=0-15728640'), {
    kind: 'bounded', range: `bytes=0-${RANGE_CHUNK_BYTES - 1}`,
  });
  // Sufijo y basura → passthrough (lo decide el upstream).
  assert.deepEqual(planUpstreamRange('bytes=-500'), { kind: 'passthrough', range: 'bytes=-500' });
  assert.deepEqual(planUpstreamRange('garbage'), { kind: 'passthrough', range: 'garbage' });
});

// Propiedad: para cualquier rango con start válido, el plan nunca deja un
// rango abierto o mayor que RANGE_CHUNK_BYTES hacia upstream.
test('planUpstreamRange PBT: nunca envía rangos abiertos ni chunks grandes', () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 10 ** 9 }), fc.integer({ min: 0, max: 10 ** 9 }), (a, b) => {
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      for (const range of [`bytes=${start}-`, `bytes=${start}-${end}`]) {
        const plan = planUpstreamRange(range);
        assert.ok(plan.kind === 'passthrough' || plan.kind === 'bounded');
        const m = /^bytes=(\d+)-(\d+)$/.exec(plan.range);
        assert.ok(m, `el plan debe ser un rango acotado, fue ${plan.range}`);
        const planStart = Number(m[1]);
        const planEnd = Number(m[2]);
        assert.equal(planStart, start, 'el start debe conservarse');
        assert.ok(planEnd - planStart + 1 <= RANGE_CHUNK_BYTES, 'el chunk no debe superar el límite');
      }
    }),
    RUNS,
  );
});

// ── parseContentRange ──
test('parseContentRange: parses válido, null ante basura', () => {
  assert.deepEqual(parseContentRange('bytes 0-524287/3810167'), contentRange(0, 524287, 3810167));
  assert.deepEqual(parseContentRange('bytes */3810167'), { start: null, end: null, total: 3810167 });
  assert.deepEqual(parseContentRange('bytes 0-524287/*'), { start: 0, end: 524287, total: null });
  assert.equal(parseContentRange('bytes 5-3/10'), null);
  assert.equal(parseContentRange('garbage'), null);
  assert.equal(parseContentRange(null), null);
});

// ── Handler: rangos abiertos del navegador → chunk acotado upstream ──
test('Handler: bytes=0- del navegador se acota a un chunk y se responde 206', async () => {
  let forwarded;
  const fetchImpl = async (_url, init) => {
    forwarded = init.headers.Range;
    return {
      status: 206,
      headers: new Map([
        ['content-type', 'audio/webm'],
        ['content-range', `bytes 0-${RANGE_CHUNK_BYTES - 1}/3000000`],
        ['content-length', String(RANGE_CHUNK_BYTES)],
      ]),
      body: webBody(Buffer.alloc(RANGE_CHUNK_BYTES)),
    };
  };
  const handler = createStreamProxyHandler({ resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=0-' } }, res);
  assert.equal(forwarded, `bytes=0-${RANGE_CHUNK_BYTES - 1}`);
  assert.equal(res.statusCode, 206);
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
});

// ── Handler: seek del navegador (bytes=N-) → chunk acotado desde N ──
test('Handler: seek bytes=1500000- se acota a un chunk desde 1500000', async () => {
  let forwarded;
  const fetchImpl = async (_url, init) => {
    forwarded = init.headers.Range;
    return {
      status: 206,
      headers: new Map([
        ['content-type', 'audio/webm'],
        ['content-range', `bytes 1500000-${1500000 + RANGE_CHUNK_BYTES - 1}/3000000`],
      ]),
      body: webBody(Buffer.alloc(RANGE_CHUNK_BYTES)),
    };
  };
  const handler = createStreamProxyHandler({ resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=1500000-' } }, res);
  assert.equal(forwarded, `bytes=1500000-${1500000 + RANGE_CHUNK_BYTES - 1}`);
  assert.equal(res.statusCode, 206);
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
});

test('Handler: un 206 que anuncia el resto del archivo se recorta a un rango honesto', async () => {
  const total = 3646010;
  let upstreamSignal;
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async (_url, { headers, signal }) => {
      upstreamSignal = signal;
      assert.equal(headers.Range, `bytes=0-${RANGE_CHUNK_BYTES - 1}`);
      // Reproduce la cabecera observada en producción. El body entrega el
      // primer bloque y queda abierto, como la petición que congeló el audio.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(RANGE_CHUNK_BYTES));
          signal.addEventListener('abort', () => controller.error(new Error('upstream cancelled')), { once: true });
        },
      });
      return {
        status: 206,
        headers: new Map([
          ['content-type', 'audio/webm'],
          ['content-range', `bytes 0-${total - 1}/${total}`],
          ['content-length', String(total)],
        ]),
        body,
      };
    },
    timeoutMs: 100,
  });
  const res = makeStreamingRes();
  const started = Date.now();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=0-' } }, res);
  assert.ok(Date.now() - started < 1000, 'no espera a que el upstream complete el archivo');
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-range'], `bytes 0-${RANGE_CHUNK_BYTES - 1}/${total}`);
  assert.equal(res.headers['content-length'], String(RANGE_CHUNK_BYTES));
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
  assert.equal(res.writableEnded, true);
  assert.equal(upstreamSignal.aborted, true, 'se cancela el resto del body upstream');
});

test('Handler: la reanudación desde byte 520192 también anuncia solo el bloque entregado', async () => {
  const start = 520192;
  const total = 3646010;
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async (_url, { headers }) => {
      assert.equal(headers.Range, `bytes=${start}-${start + RANGE_CHUNK_BYTES - 1}`);
      return {
        status: 206,
        headers: new Map([
          ['content-type', 'audio/webm'],
          ['content-range', `bytes ${start}-${total - 1}/${total}`],
          ['content-length', String(total - start)],
        ]),
        body: webBody(Buffer.alloc(RANGE_CHUNK_BYTES)),
      };
    },
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: `bytes=${start}-` } }, res);
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-range'], `bytes ${start}-${start + RANGE_CHUNK_BYTES - 1}/${total}`);
  assert.equal(res.headers['content-length'], String(RANGE_CHUNK_BYTES));
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
  assert.equal(res.writableEnded, true);
});

test('Handler: un body más corto que el rango prometido destruye la respuesta y registra causa segura', async () => {
  const total = 3646010;
  const warnings = [];
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio?secret=test' }),
    fetchImpl: async () => ({
      status: 206,
      headers: new Map([
        ['content-type', 'audio/webm'],
        ['content-range', `bytes 0-${total - 1}/${total}`],
        ['content-length', String(total)],
      ]),
      body: webBody(Buffer.alloc(520192)),
    }),
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=0-' } }, res);
  assert.equal(res.headers['content-length'], String(RANGE_CHUNK_BYTES));
  assert.equal(Buffer.concat(res.chunks).length, 520192);
  assert.equal(res.destroyed, true);
  assert.equal(res.writableEnded, false);
  assert.match(warnings.join(' '), /STREAM_UPSTREAM_SHORT_BODY/);
  assert.doesNotMatch(warnings.join(' '), /secret=test/);
});

test('Handler: rechaza un Content-Range con inicio incorrecto antes de enviar cabeceras', async () => {
  let calls = 0;
  const warnings = [];
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async () => {
      calls += 1;
      return {
        status: 206,
        headers: new Map([['content-range', 'bytes 1-524288/3646010']]),
        body: webBody(Buffer.alloc(1)),
      };
    },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  const res = makeRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=0-' } }, res);
  assert.equal(calls, 2, 'una URL fresca recibe un intento de recuperación');
  assert.equal(res.statusCode, 502);
  assert.match(res.body.error, /rango solicitado/);
  assert.match(warnings.join(' '), /STREAM_UPSTREAM_RANGE_MISMATCH/);
});

test('full download keeps response listeners bounded across many upstream chunks', async () => {
  const res = makeStreamingRes();
  const total = 12 * RANGE_CHUNK_BYTES + 17;
  const snapshots = [];
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async (_url, { headers }) => {
      snapshots.push(['close', 'error', 'finish'].map(event => res.listenerCount(event)));
      const start = Number(/^bytes=(\d+)-/.exec(headers.Range)[1]);
      const end = Math.min(start + RANGE_CHUNK_BYTES - 1, total - 1);
      return new Response(Buffer.alloc(end - start + 1, 7), { status: 206, headers: {
        'content-type': 'audio/webm', 'content-range': `bytes ${start}-${end}/${total}`,
      } });
    },
  });
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(Buffer.concat(res.chunks).length, total);
  for (const counts of snapshots) {
    assert.ok(counts.every(count => count <= 2), `response listeners grew with chunks: ${counts}`);
  }
});

test('full download crosses HTTP with backpressure and compression middleware bypassed', { timeout: 10000 }, async (t) => {
  const expected = Buffer.alloc(3 * RANGE_CHUNK_BYTES + 17, 9);
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async (_url, { headers }) => {
      const start = Number(/^bytes=(\d+)-/.exec(headers.Range)[1]);
      const end = Math.min(start + RANGE_CHUNK_BYTES, expected.length);
      return new Response(expected.subarray(start, end), { status: 206, headers: {
        'content-range': `bytes ${start}-${end - 1}/${expected.length}`,
      } });
    },
  });
  const app = express();
  app.use(compression({ filter: () => false }));
  app.get('/', (req, res) => {
    req.query = { artist: 'A', title: 'B' };
    handler(req, res).catch(error => res.destroy(error));
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}`, { signal: AbortSignal.timeout(5000) });
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected);
});

test('client disconnect aborts the upstream audio request while the body is streaming', { timeout: 5000 }, async (t) => {
  let resolveCalls = 0;
  let upstreamSignal;
  let upstreamController;
  let upstreamAborted = false;
  const metrics = createPlaybackMetrics();
  const handler = createStreamProxyHandler({
    timeoutMs: 1500,
    resolveUrl: async () => { resolveCalls++; return { url: 'https://cdn/audio' }; },
    fetchImpl: async (_url, { signal }) => {
      upstreamSignal = signal;
      signal.addEventListener('abort', () => {
        upstreamAborted = true;
        try { upstreamController?.error(new Error('upstream aborted')); } catch { /* already closed */ }
      }, { once: true });
      const body = new ReadableStream({
        start(controller) {
          upstreamController = controller;
          controller.enqueue(Buffer.from('first audio bytes'));
        },
        pull() { return new Promise(() => {}); },
      });
      return new Response(body, { status: 206, headers: {
        'content-type': 'audio/webm',
        'content-range': 'bytes 0-4095/1000000',
      } });
    },
    logger: { warn() {} },
    playbackMetrics: metrics,
  });
  const app = express();
  app.get('/', (req, res) => {
    handler(req, res).catch(error => res.destroy(error));
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const response = await fetch(`http://127.0.0.1:${server.address().port}?artist=A&title=B`, {
    headers: { Range: 'bytes=0-4095' },
  });
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await reader.cancel();
  await Promise.race([
    new Promise(resolve => upstreamSignal.addEventListener('abort', resolve, { once: true })),
    new Promise(resolve => setTimeout(resolve, 300)),
  ]);

  assert.equal(upstreamAborted, true, 'cierra el fetch upstream al abandonar la reproducción');
  assert.equal(resolveCalls, 1, 'no vuelve a resolver una pista sin cliente');
  assert.equal(metrics.snapshot().proxy.abortedResponses, 1);
});

test('client disconnect cancels a 403 retry backoff before another upstream request', { timeout: 5000 }, async (t) => {
  let fetchCalls = 0;
  let upstreamSignal;
  let retryStarted;
  const retryStartedPromise = new Promise(resolve => { retryStarted = resolve; });
  const handler = createStreamProxyHandler({
    timeoutMs: 3000, downloadChunkBytes: RANGE_CHUNK_BYTES,
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async (_url, { signal }) => {
      fetchCalls++;
      upstreamSignal = signal;
      if (fetchCalls === 1) {
        return new Response(Buffer.alloc(RANGE_CHUNK_BYTES, 7), { status: 206, headers: {
          'content-type': 'audio/webm',
          'content-range': `bytes 0-${RANGE_CHUNK_BYTES - 1}/${RANGE_CHUNK_BYTES * 2}`,
        } });
      }
      retryStarted();
      return new Response(null, { status: 403 });
    },
    logger: { warn() {} },
  });
  const app = express();
  app.get('/', (req, res) => {
    handler(req, res).catch(error => res.destroy(error));
  });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });

  const response = await fetch(`http://127.0.0.1:${server.address().port}?artist=A&title=B`);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await retryStartedPromise;
  await reader.cancel();
  await Promise.race([
    new Promise(resolve => upstreamSignal.addEventListener('abort', resolve, { once: true })),
    new Promise(resolve => setTimeout(resolve, 300)),
  ]);
  await new Promise(resolve => setTimeout(resolve, 900));

  assert.equal(upstreamSignal.aborted, true);
  assert.equal(fetchCalls, 2, 'no reintenta después de que el cliente abandona');
});

// ── Handler: sin Range (descargas/prebuffer) → encadena chunks y responde 200
// con el cuerpo completo ──
test('Handler: sin Range encadena chunks acotados y entrega el cuerpo completo como 200', async () => {
  const chunk = DOWNLOAD_CHUNK_BYTES;
  const total = 2 * chunk + 1234;
  const bodies = [Buffer.alloc(chunk, 1), Buffer.alloc(chunk, 2), Buffer.alloc(1234, 3)];
  const fetchedRanges = [];
  const fetchImpl = async (_url, init) => {
    const range = init.headers.Range;
    fetchedRanges.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    const start = Number(m[1]);
    const end = Number(m[2]);
    const i = Math.floor(start / chunk);
    const body = bodies[i];
    const realEnd = Math.min(end, start + body.length - 1);
    return {
      status: 206,
      headers: new Map([
        ['content-type', 'audio/webm'],
        ['content-range', `bytes ${start}-${realEnd}/${total}`],
        ['content-length', String(body.length)],
      ]),
      body: webBody(body),
    };
  };
  const handler = createStreamProxyHandler({ resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(fetchedRanges.length, 3, '3 chunks para dos bloques más 1234B');
  assert.equal(fetchedRanges[0], `bytes=0-${chunk - 1}`);
  assert.equal(fetchedRanges[1], `bytes=${chunk}-${2 * chunk - 1}`);
  assert.equal(fetchedRanges[2], `bytes=${2 * chunk}-${3 * chunk - 1}`);
  const joined = Buffer.concat(res.chunks);
  assert.equal(joined.length, total, 'el cuerpo entregado debe ser el archivo completo');
});

test('Handler: sin Range limita cada 206 sobredimensionado y continúa desde el byte realmente servido', async () => {
  const total = 2 * DOWNLOAD_CHUNK_BYTES + 1234;
  const expected = Buffer.alloc(total);
  expected.fill(11, 0, DOWNLOAD_CHUNK_BYTES);
  expected.fill(22, DOWNLOAD_CHUNK_BYTES, 2 * DOWNLOAD_CHUNK_BYTES);
  expected.fill(33, 2 * DOWNLOAD_CHUNK_BYTES);
  const fetchedRanges = [];
  const cancelled = [];
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio?secret=not-for-logs' }),
    fetchImpl: async (_url, { headers, signal }) => {
      assert.equal(signal.aborted, false, 'cerrar un chunk no cancela los siguientes');
      fetchedRanges.push(headers.Range);
      const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
      const start = Number(startText);
      const end = Math.min(Number(endText), total - 1);
      // El CDN anuncia TODO el resto, pero solo entrega el bloque pedido y
      // deja la conexión abierta. Era el bloqueo reproducido en producción.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(expected.subarray(start, end + 1));
          signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        },
        cancel() { cancelled.push(start); },
      });
      return new Response(body, { status: 206, headers: {
        'content-type': 'audio/webm',
        'content-range': `bytes ${start}-${total - 1}/${total}`,
        'content-length': String(total - start),
      } });
    },
    timeoutMs: 100,
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Length'], String(total));
  assert.equal(Buffer.concat(res.chunks).length, total, 'todos los bloques deben llegar');
  assert.deepEqual(Buffer.concat(res.chunks), expected, 'sin huecos ni bytes duplicados');
  assert.deepEqual(fetchedRanges, [
    `bytes=0-${DOWNLOAD_CHUNK_BYTES - 1}`,
    `bytes=${DOWNLOAD_CHUNK_BYTES}-${2 * DOWNLOAD_CHUNK_BYTES - 1}`,
    `bytes=${2 * DOWNLOAD_CHUNK_BYTES}-${3 * DOWNLOAD_CHUNK_BYTES - 1}`,
  ]);
  assert.deepEqual(cancelled, [0, DOWNLOAD_CHUNK_BYTES, 2 * DOWNLOAD_CHUNK_BYTES]);
});

test('Handler: sin Range rechaza un bloque que empieza en otro byte y registra causa sin URL', async () => {
  const warnings = [];
  const total = RANGE_CHUNK_BYTES + 10;
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio?secret=not-for-logs' }),
    fetchImpl: async (_url, { headers }) => {
      const start = Number(/^bytes=(\d+)-/.exec(headers.Range)[1]);
      return new Response(Buffer.alloc(start === 0 ? RANGE_CHUNK_BYTES : 10), {
        status: 206, headers: {
          'content-range': `bytes ${start === 0 ? 0 : start + 1}-${start === 0 ? RANGE_CHUNK_BYTES - 1 : total - 1}/${total}`,
        },
      });
    },
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
  assert.equal(res.destroyed, true, 'no anuncia una descarga terminada con bytes faltantes');
  assert.match(warnings.join(' '), /STREAM_UPSTREAM_RANGE_MISMATCH/);
  assert.doesNotMatch(warnings.join(' '), /secret=|https:/);
});

test('Handler: sin Range un chunk corto falla explícitamente en vez de aceptar una descarga truncada', async () => {
  const warnings = [];
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async () => new Response(Buffer.alloc(7), { status: 206, headers: {
      'content-range': `bytes 0-${RANGE_CHUNK_BYTES - 1}/${RANGE_CHUNK_BYTES}`,
    } }),
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.destroyed, true);
  assert.equal(res.writableEnded, false);
  assert.match(warnings.join(' '), /STREAM_UPSTREAM_SHORT_BODY/);
});

test('Handler: no concatena el archivo entero si el CDN deja de respetar Range a mitad de descarga', async () => {
  const warnings = [];
  const total = RANGE_CHUNK_BYTES + 10;
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async (_url, { headers }) => headers.Range.startsWith('bytes=0-')
      ? new Response(Buffer.alloc(RANGE_CHUNK_BYTES), { status: 206, headers: {
        'content-range': `bytes 0-${RANGE_CHUNK_BYTES - 1}/${total}`,
      } })
      : new Response(Buffer.alloc(total), { status: 200 }),
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
  assert.equal(res.destroyed, true);
  assert.match(warnings.join(' '), /STREAM_UPSTREAM_RANGE_MISMATCH/);
});

test('Handler: audio firmado no es cacheable ni transformable por el CDN', async () => {
  const h = buildResponseHeaders(() => null);
  assert.equal(h['Cache-Control'], 'private, no-store, no-transform');
  assert.equal(h['Cloudflare-CDN-Cache-Control'], 'no-store');
  assert.equal(h['CDN-Cache-Control'], 'no-store');
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async () => new Response(Buffer.from('audio'), { status: 206, headers: {
      'content-range': 'bytes 0-4/5',
    } }),
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.headers['Cache-Control'], h['Cache-Control']);
  assert.equal(res.headers['Cloudflare-CDN-Cache-Control'], 'no-store');
});

// ── Handler: sin Range y upstream que ignora Range (CDN normal) → 200 tal cual ──
test('Handler: sin Range con upstream 200 se sirve tal cual (compatibilidad)', async () => {
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount += 1;
    return { status: 200, headers: new Map([['content-type', 'audio/webm']]), body: null };
  };
  const handler = createStreamProxyHandler({ resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl });
  const res = makeRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(fetchCount, 1, 'un solo fetch cuando el upstream responde 200');
});

test('Handler: sin Range con upstream 200 espera y entrega el body completo', async () => {
  const expected = Buffer.from('audio completo');
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async () => new Response(expected, {
      status: 200,
      headers: { 'content-type': 'audio/webm' },
    }),
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Buffer.concat(res.chunks), expected);
});

for (const frozenClock of [false, true]) {
test('Handler: deadline total de arranque incluye resolver, conexión y primer byte' + (frozenClock ? ' con reloj de pared detenido' : ''), async t => {
  if (frozenClock) {
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
  }
  let resolves = 0;
  let fetches = 0;
  // A short 15 ms budget can expire before a mocked fetch is scheduled on Windows.
  const timeoutMs = 100;
  const handler = createStreamProxyHandler({
    timeoutMs,
    resolveUrl: async (_params, options = {}) => {
      resolves += 1;
      assert.ok(options.timeoutMs > 0 && options.timeoutMs <= timeoutMs, 'el resolver recibe el presupuesto restante');
      return { url: `https://cdn/audio-${resolves}` };
    },
    fetchImpl: async (_url, { signal }) => {
      fetches += 1;
      const body = new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        },
      });
      return new Response(body, {
        status: 206,
        headers: {
          'content-type': 'audio/webm',
          'content-range': `bytes 0-${RANGE_CHUNK_BYTES - 1}/3000000`,
        },
      });
    },
  });
  const res = makeRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=0-' } }, res);
  assert.equal(resolves, 1, 'agotado el presupuesto no se inicia otra resolución');
  assert.equal(fetches, 1, 'agotado el presupuesto no se inicia otro fetch');
  assert.equal(res.statusCode, 504);
  assert.equal(res.body.error, 'La fuente de audio no está disponible.');
});
}

test('Handler: la resolución del extractor también expira dentro del deadline del proxy', async () => {
  let receivedTimeout = null;
  const handler = createStreamProxyHandler({
    timeoutMs: 20,
    resolveUrl: async (_params, options = {}) => {
      receivedTimeout = options.timeoutMs;
      return new Promise(() => {});
    },
  });
  const res = makeRes();
  const started = Date.now();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=0-' } }, res);
  assert.equal(res.statusCode, 504);
  assert.ok(receivedTimeout > 0 && receivedTimeout <= 20);
  assert.ok(Date.now() - started < 200, 'no deja la petición abierta 30 s durante resolución');
});

test('a transient 503 at byte zero gets one fresh complete source under the original deadline', async () => {
  for (const headers of [{}, {range:'bytes=0-'}]) {
    const attempts = [];
    const handler = createStreamProxyHandler({
      resolveUrl:async (_, opts) => {
        attempts.push(opts);
        return opts.forceRefresh ? {url:'https://cdn/fresh'} : {status:'degraded',retryable:true};
      },
      fetchImpl:async () => ({
        status:206,
        headers:new Map([['content-type','audio/mp4'],['content-range','bytes 0-3/4'],['content-length','4']]),
        body:webBody(Buffer.from('abcd')),
      }),
    });
    const res = makeStreamingRes();
    await handler({query:{artist:'A',title:'B'},headers},res);
    assert.equal(res.statusCode, headers.range ? 206 : 200);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].preferComplete,true);
    assert.ok(attempts[1].timeoutMs <= attempts[0].timeoutMs);
  }
});

test('a prefix without a usable tail gets only one replacement for a full request', async () => {
  const refresh = [];
  const handler = createStreamProxyHandler({
    firstBlock:{complete:async () => null},
    resolveUrl:async (_, opts) => { refresh.push(opts.forceRefresh); return {url:'https://cdn/prefix'}; },
  });
  const res = makeRes();
  await handler({query:{artist:'A',title:'B'},headers:{}},res);
  assert.equal(res.statusCode,503);
  assert.deepEqual(refresh,[false,true]);
});

test('no fresh resolution in a continuation, a short budget or after client cancellation', async () => {
  for (const [range,timeoutMs,aborted] of [['bytes=2048-',5000,false],['bytes=0-',500,false],['bytes=0-',5000,true]]) {
    let calls=0;
    const handler=createStreamProxyHandler({timeoutMs,resolveUrl:async () => {
      calls++;
      return {status:'degraded',retryable:true};
    }});
    await handler({query:{artist:'A',title:'B'},headers:{range},aborted},makeRes());
    assert.equal(calls,1);
  }
});

test('full download preserves signed duration and terminal source failure for the queue', async () => {
  let attempts = 0;
  const handler = createStreamProxyHandler({resolveUrl:async (args,options)=>{
    attempts++;
    assert.equal(args.durationSeconds,180);
    assert.equal(options.preferComplete,true);
    return {status:'degraded',errorCode:'YT_PREMIUM_REQUIRED',retryable:false};
  }});
  const res = makeRes();
  await handler({query:{artist:'A',title:'B',durationSeconds:'180',purpose:'download'},headers:{}},res);
  assert.equal(attempts,1);
  assert.equal(res.statusCode,503);
  assert.equal(res.body.code,'YT_PREMIUM_REQUIRED');
  assert.equal(res.body.retryable,false);
});

test('Handler: resolución degradada no se confunde con pista inexistente (404)', async () => {
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({
      status: 'degraded',
      mode: 'degraded',
      message: 'El proveedor no entregó una URL reproducible.',
    }),
  });
  const res = makeRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=0-' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.error, 'No se pudo resolver la pista.');
});

// ── Handler: 403 en el primer chunk sin Range → reintento forceRefresh ──
test('Handler: 403 intermedio reintenta el mismo bloque sin duplicar ni perder audio', async () => {
  const expected = Buffer.alloc(RANGE_CHUNK_BYTES + 123, 71);
  const ranges = [];
  let rejected = false;
  const handler = createStreamProxyHandler({
    downloadChunkBytes: RANGE_CHUNK_BYTES,
    resolveUrl: async () => ({ url: 'https://cdn/audio' }),
    fetchImpl: async (_url, { headers }) => {
      ranges.push(headers.Range);
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range);
      const start = Number(a), end = Math.min(Number(b), expected.length - 1);
      if (start > 0 && !rejected) { rejected = true; return new Response(null, { status: 403 }); }
      return new Response(expected.subarray(start, end + 1), { status: 206, headers: {
        'content-type': 'audio/webm', 'content-range': `bytes ${start}-${end}/${expected.length}`,
        'content-length': String(end - start + 1),
      } });
    },
  });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Buffer.concat(res.chunks), expected);
  assert.equal(ranges.length, 3);
  assert.equal(ranges[1], ranges[2]);
});

test('only purpose=download asks for a complete source in the background; interactive playback never does, with or without Range', async () => {
  const calls = [];
  const handler = createStreamProxyHandler({
    resolveUrl:async (_, opts) => {
      calls.push([opts.preferComplete,opts.background,opts.download]);
      return {url:'https://cdn/full'};
    },
    fetchImpl:async () => ({
      status:206,
      headers:new Map([['content-type','audio/mp4'],['content-range','bytes 0-3/4'],['content-length','4']]),
      body:webBody(Buffer.from('abcd')),
    }),
  });
  for (const [headers,purpose] of [[{},'download'],[{range:'bytes=0-'}],[{}]]) {
    const res=makeStreamingRes();
    await handler({query:{artist:'A',title:'B',id:'abcdefghijk',...(purpose && {purpose})},headers},res);
    assert.equal(res.statusCode,headers.range?206:200);
    assert.equal(Buffer.concat(res.chunks).toString(),'abcd');
  }
  assert.deepEqual(calls,[[true,true,true],[false,false,false],[false,false,false]]);
});

test('Handler: 403 en modo full dispara reintento con forceRefresh', async () => {
  let resolveCount = 0;
  let forced = false;
  const resolveUrl = async (_params, opts = {}) => {
    resolveCount += 1;
    if (opts.forceRefresh) forced = true;
    return { url: resolveCount === 1 ? 'https://cdn/expired' : 'https://cdn/fresh' };
  };
  const fetchImpl = async (url) => ({
    status: url.includes('expired') ? 403 : 206,
    headers: new Map([
      ['content-type', 'audio/webm'],
      ['content-range', `bytes 0-${RANGE_CHUNK_BYTES - 1}/${RANGE_CHUNK_BYTES}`],
    ]),
    body: url.includes('expired') ? null : webBody(Buffer.alloc(RANGE_CHUNK_BYTES, 7)),
  });
  const handler = createStreamProxyHandler({ resolveUrl, fetchImpl, timeoutMs: 5000 });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(resolveCount, 2);
  assert.equal(forced, true);
  assert.equal(res.statusCode, 200);
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
});

// Feature: velocity-music-streaming, Property 19: Validación de entrada del
// proxy. Para todo par inválido → 400 y no inicia petición upstream.
// Validates: Requirements 4.5
test('Property 19: validación de entrada del proxy', async () => {
  // validateProxyParams puro
  fc.assert(
    fc.property(
      fc.oneof(
        fc.constant(''),
        fc.constant('   '),
        // String de 257+ chars que sigue siendo inválido DESPUÉS de trim:
        // garantizamos que no sean solo espacios añadiendo caracteres no-espacio.
        fc.string({ minLength: 1, maxLength: 44 }).map(s => s.replace(/\s/g, 'x') + 'x'.repeat(256)),
      ),
      fc.string({ minLength: 1, maxLength: 50 }).filter((s) => s.trim().length >= 1),
      (badArtist, okTitle) => {
        const v = validateProxyParams(badArtist, okTitle);
        assert.equal(v.ok, false);
      },
    ),
    RUNS,
  );

  // El handler no llama a fetch cuando la validación falla.
  let fetchCalled = false;
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://x' }),
    fetchImpl: async () => {
      fetchCalled = true;
      return { status: 200, headers: new Map(), body: null };
    },
  });
  const res = makeRes();
  await handler({ query: { artist: '  ', title: 'B' }, headers: {} }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(fetchCalled, false);
});

// Feature: velocity-music-streaming, Property 20: Mapeo de fallos upstream del
// proxy a 502/504. Código != 200/206 → 502; timeout/fallo de conexión → 504.
// Validates: Requirements 4.6, 4.7
test('Property 20: mapeo de fallos upstream a 502/504', async () => {
  // classifyUpstreamStatus puro.
  fc.assert(
    fc.property(fc.integer({ min: 100, max: 599 }), (status) => {
      const cls = classifyUpstreamStatus(status);
      if (status === 200 || status === 206) {
        assert.equal(cls.pass, true);
      } else {
        assert.equal(cls.pass, false);
        assert.equal(cls.status, 502);
      }
    }),
    RUNS,
  );

  // Código inesperado → 502.
  const res502 = makeRes();
  await createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://x' }),
    fetchImpl: async () => ({ status: 403, headers: new Map(), body: null }),
  })({ query: { artist: 'A', title: 'B' }, headers: {} }, res502);
  assert.equal(res502.statusCode, 502);

  // Fallo de conexión / abort → 504.
  const res504 = makeRes();
  await createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://x' }),
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  })({ query: { artist: 'A', title: 'B' }, headers: {} }, res504);
  assert.equal(res504.statusCode, 504);
});

// Unit (7.6 del plan): error tras enviar cabeceras → termina sin estado adicional.
// Validates: Requirements 4.8
test('Unit: error tras cabeceras enviadas termina sin estado', async () => {
  const res = makeRes();
  res.headersSent = true;
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://x' }),
    fetchImpl: async () => {
      throw new Error('caída tras cabeceras');
    },
  });
  await handler({ query: { artist: 'A', title: 'B' }, headers: {} }, res);
  assert.equal(res.ended, true);
});

test('whole bodies request 512 KiB blocks from the first byte, never a refused 2 MiB probe', async () => {
  assert.equal(DOWNLOAD_CHUNK_BYTES, RANGE_CHUNK_BYTES);
  for (const purpose of ['download', undefined]) {
    const expected = Buffer.alloc(3 * RANGE_CHUNK_BYTES + 27, 43);
    const ranges = [];
    let resolutions = 0;
    const handler = createStreamProxyHandler({
      resolveUrl: async () => { resolutions++; return {url:'https://cdn/audio'}; },
      fetchImpl: async (_, {headers}) => {
        const [start,end] = headers.Range.slice(6).split('-').map(Number);
        ranges.push([start,end]);
        if (end-start+1 > 512*1024) return new Response(null, {status:403});
        const last = Math.min(end, expected.length-1);
        return new Response(expected.subarray(start,last+1), {status:206, headers:{
          'content-range':'bytes '+start+'-'+last+'/'+expected.length,
        }});
      },
    });
    const res = makeStreamingRes();
    await handler({query:{artist:'A',title:'B',...(purpose && {purpose})},headers:{}},res);
    assert.deepEqual(ranges,[0,1,2,3].map(n=>[n*524288,(n+1)*524288-1]));
    assert.equal(resolutions,1);
    assert.equal(res.statusCode,200);
    assert.equal(res.headers['Content-Length'],String(expected.length));
    assert.deepEqual(Buffer.concat(res.chunks),expected);
  }
});

test('one bounded lookahead starts before drain, never a third', async () => {
  const res = makeStreamingRes();
  const write = res.write.bind(res);
  const seen = [];
  res.write = chunk => {
    if (!res.chunks.length) assert.deepEqual(seen,[0,1]);
    return write(chunk);
  };
  const handler = createStreamProxyHandler({
    resolveUrl: async () => ({url:'https://cdn/audio'}),
    fetchImpl: async (_, {headers}) => {
      const start = Number(headers.Range.slice(6).split('-')[0]);
      seen.push(start);
      return new Response(Buffer.from([start]),{status:206,headers:{'content-range':'bytes '+start+'-'+start+'/3'}});
    },
  });
  await handler({query:{artist:'A',title:'B'},headers:{}},res);
  assert.deepEqual([...Buffer.concat(res.chunks)],[0,1,2]);
});

test('first-block LRU coalesces, expires, preserves private 206, and rejects short bodies', async () => {
  let now = 0, calls = 0;
  const base = 'https://rr1.googlevideo.com/videoplayback?itag=';
  const firstBlock = createFirstAudioBlock({maxEntries:2,now:()=>now,fetchImpl:async (url,{headers}) => {
    calls++;
    assert.equal(headers.Range,'bytes=0-524287');
    return new Response(url.endsWith('bad') ? 'X' : 'ABC',{status:206,headers:{
      'content-range':'bytes 0-2/3','content-type':'audio/mp4',
    }});
  }});
  await Promise.all([firstBlock.warm(base+1),firstBlock.warm(base+1)]);
  assert.equal(calls,1);
  await firstBlock.warm(base+2);
  const handler = createStreamProxyHandler({firstBlock, resolveUrl:async()=>({url:base+1}),
    fetchImpl:async()=>{ throw Error('unexpected network'); }});
  const res = makeStreamingRes();
  await handler({query:{artist:'A',title:'B'},headers:{range:'bytes=0-'}},res);
  assert.equal(res.statusCode,206);
  assert.equal(res.headers['Cache-Control'],'private, no-store, no-transform');
  assert.equal(Buffer.concat(res.chunks).toString(),'ABC');
  await firstBlock.warm(base+3);
  const seek = makeStreamingRes();
  await handler({query:{artist:'A',title:'B'},headers:{range:'bytes=1-1'}},seek);
  assert.equal(seek.statusCode,206);
  assert.equal(seek.headers['content-range'],'bytes 1-1/3');
  assert.equal(seek.headers['content-length'],'1');
  assert.equal(Buffer.concat(seek.chunks).toString(),'B');
  assert.equal(firstBlock.get(base+2),null);
  await firstBlock.warm(base+'bad');
  assert.equal(firstBlock.get(base+'bad'),null);
  now = 300001;
  assert.equal(firstBlock.get(base+1),null);
});

test('a prepared first block skips resolution only for the exact signed request while it is cached', async () => {
  let now = 0;
  const url = 'https://audio.googlevideo.com/videoplayback?itag=140';
  const firstBlock = createFirstAudioBlock({now:()=>now,fetchImpl:async () =>
    new Response('abc',{status:206,headers:{'content-range':'bytes 0-2/3','content-type':'audio/mp4'}})});
  await firstBlock.warm(url,'prepared');
  let calls = 0;
  const handler = createStreamProxyHandler({firstBlock,resolveUrl:async () => { calls++; return {url}; }});
  const res = makeStreamingRes();
  await handler({query:{artist:'A',title:'B',sig:'prepared'},headers:{range:'bytes=0-'}},res);
  assert.equal(calls,0);
  assert.equal(res.statusCode,206);
  assert.equal(res.headers['Cache-Control'],'private, no-store, no-transform');
  assert.equal(Buffer.concat(res.chunks).toString(),'abc');
  assert.equal(firstBlock.getPrepared('different'),null);
  await handler({query:{artist:'A',title:'B',sig:'different'},headers:{range:'bytes=0-'}},makeStreamingRes());
  assert.equal(calls,1);
  now=300001;
  assert.equal(firstBlock.getPrepared('prepared'),null);
});

test('three downloads borrow spare capacity but prefetch gets the next free slot', async () => {
  const schedule = createAudioPriority();
  const order = [], done = [];
  const jobs = ['download','download','download','download','resolve'].map((kind, i) =>
    schedule(kind, true, null, () => new Promise(resolve => {order.push(i);done[i]=resolve;})));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order,[0,1,2]);
  done[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order,[0,1,2,4]);
  done[4]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order,[0,1,2,4,3]);
  done[1](); done[2](); done[3]();
  await Promise.all(jobs);
});

test('two complete downloads can resolve during prefetch, a third waits for interactive playback', async () => {
  const schedule = createAudioPriority();
  const order = [];
  const finish = {};
  const hold = (kind, id, background=true) => schedule(kind,background,null,() => {
    order.push(id);
    return new Promise(resolve => {finish[id]=resolve;});
  });
  const prefetch=hold('resolve','prefetch');
  const first=hold('download','first');
  const second=hold('download','second');
  const third=hold('download','third');
  const play=hold('resolve','play',false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,['prefetch','first','second','play']);
  finish.first();
  await first;
  assert.equal(order.includes('third'),false);
  finish.play();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(order.at(-1),'third');
  finish.prefetch(); finish.second(); finish.third();
  await Promise.all([prefetch,second,third,play]);
});

test('playback starts ahead of blocked downloads, cancellation removes pending work', async () => {
  const schedule = createAudioPriority(), order = [];
  let finish, ready;
  const wait = key => new Promise(resolve => {order.push(key); if(key==='d1')finish=resolve;else ready=resolve;});
  const a = schedule('resolve',true,null,()=>wait('d1'));
  const b = schedule('resolve',true,null,()=>order.push('d2'));
  const c = schedule('resolve',false,null,()=>wait('p1'));
  const abort = new AbortController();
  const d = schedule('resolve',true,abort.signal,()=>order.push('d3'));
  abort.abort();
  await assert.rejects(d,{name:'AbortError'});
  finish();
  await a;
  assert.deepEqual(order,['d1','p1']);
  ready();
  await Promise.all([b,c]);
  assert.deepEqual(order,['d1','p1','d2']);
});

// ── Media3/ExoPlayer y MediaPlayer: entrega continua, HEAD y truncamiento ──

function rangeServer(expected, seen = []) {
  return async (_url, { headers }) => {
    seen.push(headers.Range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || '');
    if (!m) return new Response(expected, { status: 200, headers: { 'content-type': 'audio/webm' } });
    const start = Number(m[1]);
    if (start >= expected.length) {
      return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + expected.length } });
    }
    const end = Math.min(Number(m[2]), expected.length - 1);
    return new Response(expected.subarray(start, end + 1), { status: 206, headers: {
      'content-type': 'audio/webm',
      'content-range': `bytes ${start}-${end}/${expected.length}`,
      'content-length': String(end - start + 1),
    } });
  };
}

function patterned(size) {
  const data = Buffer.alloc(size);
  for (let i = 0; i < size; i++) data[i] = (i * 31 + 7) & 0xff;
  return data;
}

test('interactive playback without Range keeps interactive priority and the 45 s budget; purpose=download stays in the background', async () => {
  const expected = patterned(RANGE_CHUNK_BYTES + 99);
  for (const [purpose, background, maxBudget] of [[undefined, false, 45000], ['download', true, 25000]]) {
    const blocks = [];
    const budgets = [];
    const handler = createStreamProxyHandler({
      resolveUrl: async (_params, options) => { budgets.push(options.timeoutMs); return { url: 'https://cdn/audio' }; },
      fetchImpl: rangeServer(expected),
      priority: (kind, isBackground, _signal, run) => { blocks.push([kind, isBackground]); return run(); },
    });
    const res = makeStreamingRes();
    await handler({ query: { artist: 'A', title: 'B', ...(purpose && { purpose }) }, headers: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Buffer.concat(res.chunks), expected);
    assert.ok(budgets[0] <= maxBudget && budgets[0] > maxBudget - 2000, `budget ${budgets[0]} for ${purpose || 'playback'}`);
    assert.ok(blocks.length >= 2 && blocks.every(([kind, isBackground]) => kind === 'block' && isBackground === background));
  }
});

test('ExoPlayer-style sequential open ranges receive the rest of the file with honest 206 headers', async () => {
  const expected = patterned(2 * RANGE_CHUNK_BYTES + 777);
  const clients = [
    { query: { delivery: 'continuous' }, headers: {} },
    { query: {}, headers: { 'user-agent': 'VelocityAndroid/3.48.0 AndroidXMedia3/1.10.1' } },
    { query: {}, headers: { 'user-agent': 'stagefright/1.2 (Linux;Android 16)' } },
  ];
  for (const client of clients) {
    for (const start of [0, RANGE_CHUNK_BYTES + 100, expected.length - 1]) {
      const seen = [];
      const handler = createStreamProxyHandler({ resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl: rangeServer(expected, seen) });
      const res = makeStreamingRes();
      await handler({ query: { artist: 'A', title: 'B', ...client.query }, headers: { ...client.headers, range: `bytes=${start}-` } }, res);
      assert.equal(res.statusCode, 206);
      assert.equal(res.headers['Content-Range'], `bytes ${start}-${expected.length - 1}/${expected.length}`);
      assert.equal(res.headers['Content-Length'], String(expected.length - start));
      assert.equal(res.headers['Accept-Ranges'], 'bytes');
      assert.deepEqual(Buffer.concat(res.chunks), expected.subarray(start));
      assert.equal(res.writableEnded, true);
      assert.ok(seen.every(range => /^bytes=\d+-\d+$/.test(range)), 'upstream only ever sees bounded blocks');
    }
  }
});

test('control: a browser without continuous delivery keeps the bounded 206 slice (A39/A46)', async () => {
  const expected = patterned(2 * RANGE_CHUNK_BYTES + 777);
  const handler = createStreamProxyHandler({ resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl: rangeServer(expected) });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B' }, headers: { range: 'bytes=1000-', 'user-agent': 'Mozilla/5.0 Chrome/140' } }, res);
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-range'], `bytes 1000-${1000 + RANGE_CHUNK_BYTES - 1}/${expected.length}`);
  assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES);
});

test('a continuous open range beyond the end answers 416 with the real size', async () => {
  const expected = patterned(4000);
  const handler = createStreamProxyHandler({ resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl: rangeServer(expected) });
  const res = makeRes();
  await handler({ query: { artist: 'A', title: 'B', delivery: 'continuous' }, headers: { range: 'bytes=5000-' } }, res);
  assert.equal(res.statusCode, 416);
  assert.equal(res.headers['Content-Range'], 'bytes */4000');
});

test('a prepared first block in memory starts a continuous body and upstream continues after it', async () => {
  const expected = patterned(RANGE_CHUNK_BYTES + 4321);
  const seen = [];
  const firstBlock = {
    complete: async (url) => url,
    get: () => ({
      data: expected.subarray(0, RANGE_CHUNK_BYTES),
      headers: { 'Content-Type': 'audio/webm', 'content-range': `bytes 0-${RANGE_CHUNK_BYTES - 1}/${expected.length}` },
    }),
  };
  const handler = createStreamProxyHandler({ firstBlock, resolveUrl: async () => ({ url: 'https://cdn/audio' }), fetchImpl: rangeServer(expected, seen) });
  const res = makeStreamingRes();
  await handler({ query: { artist: 'A', title: 'B', delivery: 'continuous' }, headers: { range: 'bytes=0-' } }, res);
  assert.equal(res.statusCode, 206);
  assert.deepEqual(seen, [`bytes=${RANGE_CHUNK_BYTES}-${2 * RANGE_CHUNK_BYTES - 1}`]);
  assert.deepEqual(Buffer.concat(res.chunks), expected);
});

test('HEAD answers size and type from a one-byte probe and never pulls the audio body', async () => {
  const expected = patterned(3 * RANGE_CHUNK_BYTES);
  for (const [range, status, length, contentRange] of [
    [undefined, 200, String(expected.length), undefined],
    ['bytes=100-', 206, String(expected.length - 100), `bytes 100-${expected.length - 1}/${expected.length}`],
    [`bytes=${expected.length}-`, 416, undefined, `bytes */${expected.length}`],
  ]) {
    const seen = [];
    let readers = 0;
    let cancelled = 0;
    const handler = createStreamProxyHandler({
      resolveUrl: async () => ({ url: 'https://cdn/audio' }),
      fetchImpl: async (url, init) => {
        const response = await rangeServer(expected, seen)(url, init);
        const body = { getReader() { readers++; return response.body.getReader(); }, async cancel() { cancelled++; } };
        return { status: response.status, headers: response.headers, body };
      },
    });
    const res = makeRes();
    await handler({ method: 'HEAD', query: { artist: 'A', title: 'B' }, headers: range ? { range } : {} }, res);
    assert.deepEqual(seen, ['bytes=0-0']);
    assert.equal(readers, 0);
    assert.equal(cancelled, 1);
    assert.equal(res.statusCode, status);
    assert.equal(res.headers['Content-Length'], length);
    assert.equal(res.headers['Content-Range'], contentRange);
    assert.equal(res.ended, true);
  }
});

test('a failure after headers destroys the response instead of ending a truncated body', async () => {
  const expected = patterned(2 * RANGE_CHUNK_BYTES + 10);
  const failures = [
    ['network error', async () => { throw new Error('reset'); }],
    ['server error', async () => new Response(null, { status: 500 })],
    ['repeated 403', async () => new Response(null, { status: 403 })],
  ];
  for (const [name, laterBlock] of failures) {
    for (const request of [{ query: {}, headers: {} }, { query: { delivery: 'continuous' }, headers: { range: 'bytes=0-' } }]) {
      const serve = rangeServer(expected);
      const handler = createStreamProxyHandler({
        resolveUrl: async () => ({ url: 'https://cdn/audio' }),
        fetchImpl: async (url, init) => init.headers.Range.startsWith('bytes=0-') ? serve(url, init) : laterBlock(),
      });
      const res = makeStreamingRes();
      await handler({ query: { artist: 'A', title: 'B', ...request.query }, headers: request.headers }, res);
      assert.equal(res.destroyed, true, name);
      assert.equal(res.writableEnded, false, name);
      assert.equal(Buffer.concat(res.chunks).length, RANGE_CHUNK_BYTES, name);
    }
  }
});

test('WEB_REMIX eviction also covers whole bodies and continuous starts; a continuation never splices another encoding', async () => {
  const url = 'https://media.googlevideo.com/videoplayback?c=WEB_REMIX&itag=251&clen=1750000&mime=audio%2Fwebm&lmt=2017&expire=2200000000';
  const other = url.replace('itag=251', 'itag=250');
  const key = 'yt:abcdefghijk#high';
  const query = { artist: 'a', title: 't', id: 'abcdefghijk', quality: 'high' };
  for (const [headers, extra] of [[{}, {}], [{ range: 'bytes=0-' }, { delivery: 'continuous' }]]) {
    const cache = new StreamCache();
    cache.set(key, url);
    const complete = createMediaContinuation({ streamCache: cache, fetchImpl: async () => new Response(null, { status: 403 }), extract: async () => null });
    const refresh = [];
    const handler = createStreamProxyHandler({
      firstBlock: { complete },
      resolveUrl: async (_params, options) => { refresh.push(options.forceRefresh); return { url, fromCache: !options.forceRefresh }; },
      fetchImpl: async () => { throw new Error('no audio body without a verified tail'); },
    });
    const res = makeRes();
    await handler({ query: { ...query, ...extra }, headers }, res);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(refresh, [false, true]);
    assert.equal(cache.get(key), null);
  }
  const cache = new StreamCache();
  cache.set(key, url);
  const probed = [];
  const complete = createMediaContinuation({
    streamCache: cache, extract: async () => null,
    fetchImpl: async (target) => { probed.push(target); return new Response(null, { status: 403 }); },
  });
  let resolutions = 0;
  const handler = createStreamProxyHandler({
    firstBlock: { complete },
    resolveUrl: async () => ({ url: resolutions++ ? other : url, fromCache: resolutions === 1 }),
    fetchImpl: async () => { throw new Error('two encodings must not be spliced'); },
  });
  const res = makeRes();
  await handler({ query: { ...query, delivery: 'continuous' }, headers: { range: 'bytes=700000-' } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(resolutions, 2);
  assert.ok(probed.length > 0 && probed.every(target => target === url), 'the other encoding is never probed or served');
});

test('planDelivery separates download, whole-body, continuous and bounded requests', async () => {
  const { planDelivery, openRangeStart, wantsContinuousDelivery } = await import('../src/services/streamProxy.js');
  assert.equal(openRangeStart('bytes=123-'), 123);
  assert.equal(openRangeStart('bytes=1-2'), null);
  assert.equal(openRangeStart('bytes=-5'), null);
  assert.equal(wantsContinuousDelivery({ query: { delivery: 'continuous' }, headers: {} }), true);
  assert.equal(wantsContinuousDelivery({ query: {}, headers: { 'user-agent': 'Mozilla/5.0' } }), false);
  assert.deepEqual(planDelivery({ range: undefined, purpose: 'download', continuous: false }).chain, { start: 0, partial: false });
  assert.equal(planDelivery({ range: undefined, purpose: 'download', continuous: false }).download, true);
  assert.deepEqual(planDelivery({ range: 'bytes=9-', purpose: '', continuous: true }).chain, { start: 9, partial: true });
  assert.equal(planDelivery({ range: 'bytes=9-', purpose: 'download', continuous: true }).chain, null);
  assert.equal(planDelivery({ range: 'bytes=9-', purpose: '', continuous: false }).chain, null);
  assert.equal(planDelivery({ range: 'bytes=0-4095', purpose: '', continuous: true }).start, 0);
});

test('VelocityAndroid Media3 UA receives continuous delivery', async () => {
  const { wantsContinuousDelivery } = await import('../src/services/streamProxy.js');
  assert.equal(wantsContinuousDelivery({ query: {}, headers: { 'user-agent': 'VelocityAndroid/3.48.0 Media3' } }), true);
  assert.equal(wantsContinuousDelivery({ query: {}, headers: { 'user-agent': 'VelocityAndroid/3.47.1' } }), false);
});

test('purpose=recovery skips prepared/seed caches, avoids double forceRefresh and respects cooldown', async () => {
  const url = 'https://media.googlevideo.com/videoplayback?itag=251&expire=2200000000';
  const calls = [];
  let preparedHits = 0;
  let seedHits = 0;
  const firstBlock = {
    getPrepared: () => { preparedHits++; return { headers: { 'content-range': 'bytes 0-3/8', 'content-length': '4' }, data: Buffer.from('abcd') }; },
    get: () => { seedHits++; return { headers: { 'content-range': 'bytes 0-3/8', 'content-length': '4' }, data: Buffer.from('abcd') }; },
  };
  const handler = createStreamProxyHandler({
    firstBlock,
    recoveryCooldownMs: 5000,
    resolveUrl: async (_p, opts) => { calls.push(opts.forceRefresh); return { url }; },
    fetchImpl: async () => new Response(null, { status: 403 }),
  });

  // First recovery call: forceRefresh once (no double attempt(true)), bypasses prepared & seed.
  const res1 = makeRes();
  await handler({ query: { artist: 'a', title: 't', id: 'vid1', sig: 'sig1', purpose: 'recovery' }, headers: { range: 'bytes=0-' } }, res1);
  assert.equal(res1.statusCode, 502);
  assert.deepEqual(calls, [true]);
  assert.equal(preparedHits, 0);
  assert.equal(seedHits, 0);

  // A second request still bypasses prepared data. A real upstream
  // rejection permits a reactive retry even inside the proactive cooldown.
  const res2 = makeStreamingRes();
  await handler({ query: { artist: 'a', title: 't', id: 'vid1', sig: 'sig1', purpose: 'recovery' }, headers: { range: 'bytes=0-' } }, res2);
  assert.equal(res2.statusCode, 502);
  assert.equal(preparedHits, 0);
  assert.equal(seedHits, 0);
  assert.deepEqual(calls, [true, false, true]);
});

test('recovery cooldown limits only proactive refresh, never a failed seek or fresh prefix', async () => {
  const calls = [];
  const url = 'https://media.googlevideo.com/videoplayback?itag=251&expire=2200000000';
  let rejected = false, cacheReads = 0;
  const read = () => { cacheReads++; return null; };
  const handler = createStreamProxyHandler({
    recoveryCooldownMs: 5000, firstBlock: { get: read, getPrepared: read },
    resolveUrl: async (_p, opts) => { calls.push(opts.forceRefresh); return { url }; },
    fetchImpl: async (_url, { headers }) => {
      const range = new Headers(headers).get('range');
      const start = Number(/bytes=(\d+)/.exec(range)[1]);
      if (start === 700000 && !rejected) {
        rejected = true;
        return new Response(null,{status:403});
      }
      return new Response('abcd',{status:206,headers:{'content-range':'bytes '+start+'-'+(start+3)+'/700004',
        'content-length':'4','content-type':'audio/mp4'}});
    },
  });
  const query = { artist: 'a', title:'t', id:'vid1', sig:'one', purpose:'recovery' };
  for (const range of ['bytes=0-', 'bytes=700000-', 'bytes=0-', 'bytes=0-3']) {
    const res = makeStreamingRes();
    await handler({ query, headers: { range } },res);
    assert.equal(res.statusCode,206,range);
    assert.equal(Buffer.concat(res.chunks).toString(),'abcd');
  }
  assert.equal(rejected,true);
  assert.equal(cacheReads,0);
  assert.deepEqual(calls,[true,false,true,false,false]);
});

test('discarded upstream bodies are cancelled on redirect hops, non-206 and invalid bounded ranges', async () => {
  let cancelled = 0;
  const makeResponse = (status, headers = {}) => {
    const resp = new Response('payload', { status, headers });
    Object.defineProperty(resp, 'body', {
      value: {
        cancel: async () => { cancelled++; },
        getReader: () => { throw new Error('must not read discarded body'); },
      },
    });
    return resp;
  };
  let hop = 0;
  const redirectHandler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://media.googlevideo.com/start' }),
    fetchImpl: async () => (hop++ === 0
      ? makeResponse(302, { location: 'https://127.0.0.1/blocked' })
      : makeResponse(500)),
  });
  const r1 = makeRes();
  await redirectHandler({ query: { artist: 'a', title: 't' }, headers: { range: 'bytes=0-10' } }, r1);
  assert.equal(r1.statusCode, 502);
  assert.equal(cancelled, 1);

  const badStatusHandler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://media.googlevideo.com/bad' }),
    fetchImpl: async () => makeResponse(404),
  });
  const r2 = makeRes();
  await badStatusHandler({ query: { artist: 'a', title: 't' }, headers: { range: 'bytes=0-10' } }, r2);
  assert.equal(r2.statusCode, 502);
  assert.ok(cancelled >= 3);

  const badRangeHandler = createStreamProxyHandler({
    resolveUrl: async () => ({ url: 'https://media.googlevideo.com/range' }),
    fetchImpl: async () => makeResponse(206, { 'content-range': 'bytes 50-60/100' }),
  });
  const r3 = makeRes();
  await badRangeHandler({ query: { artist: 'a', title: 't' }, headers: { range: 'bytes=0-' } }, r3);
  assert.equal(r3.statusCode, 502);
  assert.ok(cancelled >= 5);
});

test('lookahead timeout on block N+1 does not abort block N while streaming', async () => {
  const chunk = Buffer.alloc(RANGE_CHUNK_BYTES, 0x41);
  const total = RANGE_CHUNK_BYTES * 2;
  let blockCalls = 0;
  let lookaheadExpired = false, lastAfterTimeout = false;
  const handler = createStreamProxyHandler({
    timeoutMs: 120,
    resolveUrl: async () => ({ url: 'https://media.googlevideo.com/two-blocks' }),
    fetchImpl: async (_url, { signal }) => {
      blockCalls++;
      if (blockCalls === 1) {
        return new Response(new ReadableStream({
          start(stream) {
            stream.enqueue(chunk.subarray(0, 1));
            const pulse = setInterval(() => {
              if (!lookaheadExpired) {
                stream.enqueue(chunk.subarray(1 + sent, 2 + sent));
                sent++;
                return;
              }
              clearInterval(pulse);
              lastAfterTimeout = !signal.aborted;
              stream.enqueue(chunk.subarray(1 + sent));
              stream.close();
            }, 30);
            let sent = 0;
            signal.addEventListener('abort', () => clearInterval(pulse), { once:true });
          },
        }), {
          status: 206,
          headers: {
            'content-type': 'audio/mp4',
            'content-range': `bytes 0-${RANGE_CHUNK_BYTES - 1}/${total}`,
            'content-length': String(RANGE_CHUNK_BYTES),
          },
        });
      }
      // Block 2 hangs until its own lookahead abort fires.
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          lookaheadExpired = true;
          reject(new Error('lookahead aborted'));
        }, { once: true });
      });
    },
  });
  const res = makeStreamingRes();
  res.destroy = () => { res.destroyed = true; res.end(); };
  await handler({ query: { artist: 'a', title: 't', delivery: 'continuous' }, headers: { range: 'bytes=0-' } }, res);
  const delivered = Buffer.concat(res.chunks);
  assert.equal(delivered.length, RANGE_CHUNK_BYTES, 'block 0 finishes completely despite lookahead timeout');
  assert.ok(lastAfterTimeout);
  assert.deepEqual(delivered,chunk);
});

test('disconnect during block 1 aborts its upstream signal and cancels its reader', async () => {
  const res = makeStreamingRes();
  const write = res.write.bind(res);
  let block = 0, block1Aborted = false, cancelled = false;
  res.write = bytes => {
    const ok = write(bytes);
    if (res.chunks.length === 2) setImmediate(() => res.destroy());
    return ok;
  };
  const handler = createStreamProxyHandler({
    timeoutMs: 5000,
    resolveUrl: async () => ({ url: 'https://media.googlevideo.com/abort' }),
    fetchImpl: async (_url, { signal }) => {
      const offset = block++ * RANGE_CHUNK_BYTES;
      if (offset) signal.addEventListener('abort', () => { block1Aborted = true; }, { once:true });
      const body = !offset ? Buffer.alloc(RANGE_CHUNK_BYTES) : new ReadableStream({
        start(stream) { stream.enqueue(new Uint8Array([7])); },
        cancel() { cancelled = true; },
      });
      return new Response(body,{status:206, headers:{
        'content-type':'audio/mp4','content-length':String(RANGE_CHUNK_BYTES),
        'content-range':'bytes '+offset+'-'+(offset+RANGE_CHUNK_BYTES-1)+'/'+(2*RANGE_CHUNK_BYTES),
      }});
    },
  });
  await handler({query:{artist:'a',title:'t',delivery:'continuous'}, headers:{range:'bytes=0-'}},res);
  assert.equal(res.chunks.length,2);
  assert.equal(block1Aborted,true);
  assert.equal(cancelled,true);
});
