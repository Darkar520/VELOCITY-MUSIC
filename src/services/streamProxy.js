import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { MAX_REDIRECTS, isRedirectStatus, resolveRedirect } from '../lib/redirectPolicy.js';
import { CONTINUATION_TIMEOUT_MS } from './mediaContinuation.js';
import { startupBudget } from '../../shared/playbackBudget.js';

/**
 * Stream_Proxy — reenvía audio upstream al cliente con soporte de HTTP Range y
 * streaming progresivo.
 *
 * La lógica pura (validación, construcción de cabeceras, mapeo de estado y la
 * planificación de Range) se separa para poder probarla con PBT; el handler de
 * Express integra el I/O.
 *
 * Requisitos: 4.1–4.8, 15.3
 *
 * ── Normalización de Range (2026-08, bug 'no se puede reproducir lo no
 * descargado') ──
 * Los URLs que devuelve yt-dlp hoy (cliente android_vr, el único que evita
 * los PO tokens de YouTube) SOLO sirven rangos ACOTADOS y por debajo de ~1 MiB:
 *   bytes=0-4095        → 206
 *   bytes=0-            → 403   ← lo que envía el <audio> del navegador
 *   bytes=1000000-      → 403   ← seek normal
 *   sin Range           → 403   ← descargas / prebuffer
 *   bytes=0-1048575     → 403   ← chunk > ~1 MiB
 * Antes, el proxy reenviaba el Range del cliente 'sin modificar' (Requisito
 * 4.2), así que TODA reproducción de streaming fallaba con 502 y solo las
 * pistas descargadas (blob:) sonaban. El proxy ahora ACOTA todo Range abierto
 * o grande a chunks de RANGE_CHUNK_BYTES y, para peticiones sin Range,
 * encadena chunks hasta el final entregando un cuerpo 200 completo. El
 * navegador recibe un 206 honesto (Content-Range incluido) y continúa pidiendo
 * el siguiente trozo solo; el streaming/seek/descargas vuelven a funcionar
 * contra googlevideo sin tocar el contrato del cliente.
 */

export const PROXY_TIMEOUT_MS = 10000;

/**
 * Tamaño máximo del chunk que se pide upstream. googlevideo (URLs android_vr)
 * sirve rangos acotados de hasta ~768 KiB–1 MiB; 512 KiB deja margen y
 * equivale a ~26 s de Opus 160 kbps (el navegador pide el siguiente trozo
 * cuando lo necesita).
 */
export const RANGE_CHUNK_BYTES = 512 * 1024;
export const DOWNLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
const AUDIO_CACHE_HEADERS = {
  'Cache-Control': 'private, no-store, no-transform',
  'CDN-Cache-Control': 'no-store',
  'Cloudflare-CDN-Cache-Control': 'no-store',
};

/** Valida artist/title: no vacíos, cada uno [1, 256]. (4.5) */
export function validateProxyParams(artist, title) {
  const a = String(artist ?? '').trim();
  const t = String(title ?? '').trim();
  if (!a || a.length > 256) return { ok: false, param: 'artist' };
  if (!t || t.length > 256) return { ok: false, param: 'title' };
  return { ok: true, artist: a, title: t };
}

/**
 * Construye las cabeceras de respuesta a partir de las cabeceras upstream.
 * (4.1, 4.3, 4.4) — `getHeader(name)` lee una cabecera upstream (case-insensitive).
 */
export function buildResponseHeaders(getHeader) {
  const headers = {
    'Content-Type': getHeader('content-type') || 'audio/mp4',
    'Accept-Ranges': 'bytes',
    ...AUDIO_CACHE_HEADERS,
  };
  for (const name of ['content-range', 'content-length']) {
    const value = getHeader(name);
    if (value) headers[name] = value;
  }
  return headers;
}

/**
 * Mapea el estado upstream a la acción del proxy.
 * 200/206 → pasar; cualquier otro → 502. (4.6)
 */
export function classifyUpstreamStatus(status) {
  if (status === 200 || status === 206) return { pass: true, status };
  return { pass: false, status: 502 };
}

/**
 * Parsea `Content-Range: bytes <start>-<end>/<total>` (o `*` para total).
 * @returns {{ start: number|null, end: number|null, total: number|null } | null}
 */
export function parseContentRange(value) {
  if (!value || typeof value !== 'string') return null;
  // Formas: `bytes S-E/T` (206), `bytes */T` (416), `bytes S-E/*` (total desconocido).
  const m = /^\s*bytes\s+(\d+|\*)\s*(?:-\s*(\d+|\*))?\s*\/\s*(\d+|\*)\s*$/i.exec(value.trim());
  if (!m) return null;
  const num = (s) => (s === '*' ? null : Number(s));
  const start = num(m[1]);
  const end = num(m[2] ?? '*');
  const total = num(m[3]);
  if (start !== null && end !== null && end < start) return null;
  return { start, end, total };
}

// Algunos CDN anuncian el resto del archivo aun si solo entregan el bloque
// solicitado. El cursor de transferencia debe seguir lo que se sirve, no ese
// final sobredimensionado. La misma validación se usa para playback y descarga.
function boundedContentRange(requestedRange, contentRange) {
  const requested = /^bytes=(\d+)-(\d+)$/.exec(requestedRange || '');
  const received = parseContentRange(contentRange);
  const start = Number(requested?.[1]);
  const requestedEnd = Number(requested?.[2]);
  if (
    !requested || !received || !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) || !Number.isSafeInteger(received.start) ||
    !Number.isSafeInteger(received.end) || !Number.isSafeInteger(received.total) ||
    requestedEnd < start || received.start !== start || received.end < start ||
    received.total <= start || received.end >= received.total
  ) return null;
  return { start, end: Math.min(requestedEnd, received.end, received.total - 1), total: received.total };
}

/**
 * Planifica qué Range enviar upstream a partir del Range del cliente.
 *
 *   sin Range                 → { kind: 'full' }        (encadenar chunks 0→fin, responder 200)
 *   bytes=N-   (abierto)      → { kind: 'bounded', range: bytes=N-(N+CHUNK-1) }
 *   bytes=N-M  ≤ CHUNK        → { kind: 'passthrough' } (se reenvía tal cual)
 *   bytes=N-M  > CHUNK        → { kind: 'bounded', range: bytes=N-(N+CHUNK-1) }
 *   bytes=-S   (sufijo)       → { kind: 'passthrough' } (raro en media)
 *   malformado                → { kind: 'passthrough' } (que decida el upstream)
 *
 * @param {string|undefined|null} clientRange
 * @returns {{ kind: 'full' } | { kind: 'passthrough', range: string } | { kind: 'bounded', range: string }}
 */
export function planUpstreamRange(clientRange) {
  if (!clientRange || typeof clientRange !== 'string') return { kind: 'full' };
  const raw = clientRange.trim();
  const m = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)$/i.exec(raw);
  if (!m || (m[1] === '' && m[2] === '')) return { kind: 'passthrough', range: clientRange };

  const startRaw = m[1];
  const endRaw = m[2];

  // Sufijo (bytes=-N): sin start conocido; se reenvía tal cual.
  if (startRaw === '') return { kind: 'passthrough', range: clientRange };

  const start = Number(startRaw);
  if (!Number.isFinite(start) || start < 0) return { kind: 'passthrough', range: clientRange };

  // Acotado (bytes=N-M).
  if (endRaw !== '') {
    const end = Number(endRaw);
    if (!Number.isFinite(end) || end < start) return { kind: 'passthrough', range: clientRange };
    if (end - start + 1 <= RANGE_CHUNK_BYTES) return { kind: 'passthrough', range: clientRange };
    return { kind: 'bounded', range: 'bytes=' + start + '-' + (start + RANGE_CHUNK_BYTES - 1) };
  }

  // Abierto (bytes=N-): acotar a un chunk.
  return { kind: 'bounded', range: 'bytes=' + start + '-' + (start + RANGE_CHUNK_BYTES - 1) };
}

/**
 * Crea el handler de Express del Stream_Proxy.
 *
 * @param {object} deps
 * @param {(params:object, ctx:object)=>Promise<{url:string}>} deps.resolveUrl
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {number} [deps.timeoutMs]
 */
export function createStreamProxyHandler({
  resolveUrl, fetchImpl = fetch, timeoutMs = PROXY_TIMEOUT_MS, logger = console, playbackMetrics = null,
  priority = (_kind, _background, _signal, run) => run(), firstBlock = null,
  downloadChunkBytes = DOWNLOAD_CHUNK_BYTES,
  downloadStartupMs = timeoutMs === PROXY_TIMEOUT_MS ? 25000 : timeoutMs,
}) {
  return async function streamProxyHandler(req, res) {
    const v = validateProxyParams(req.query.artist, req.query.title);
    if (!v.ok) {
      return res
        .status(400)
        .json({ error: 'Parámetro "' + v.param + '" faltante o inválido.' });
    }

    const stream = String(req.query.stream || '').trim() || undefined;
    const videoId = String(req.query.id || '').trim() || undefined;
    const quality = String(req.query.quality || '').trim() || undefined;
    const metric = playbackMetrics?.startProxy({
      identity: [videoId || '', v.artist, v.title, quality || '', req.headers.range || ''].join('\0'),
      isRange: Boolean(req.headers.range),
    });
    let metricFinished = false;
    const finishMetric = () => {
      if (metricFinished) return;
      metricFinished = true;
      metric?.finish({ statusCode: res.statusCode, aborted: !res.writableEnded });
    };
    res.once?.('finish', finishMetric);
    res.once?.('close', finishMetric);
    if (metric && typeof res.write === 'function') {
      const write = res.write.bind(res);
      res.write = (chunk, encoding, callback) => {
        const byteCount = typeof chunk === 'string'
          ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : undefined)
          : chunk?.byteLength;
        const result = write(chunk, encoding, callback);
        metric.addBytes(byteCount);
        return result;
      };
    }

    // The route already checked the HMAC and expiry. Skip the asynchronous
    // URL resolver and its queue on an exact hit for this preparation.
    const prepared = req.headers.range === 'bytes=0-' && req.query.sig &&
      firstBlock?.getPrepared?.(req.query.sig);
    if (prepared) {
      res.writeHead(206, prepared.headers);
      res.write(prepared.data);
      res.end();
      return;
    }
    const plan = planUpstreamRange(req.headers.range);
    // The first range spends only what remains after preparation, including
    // retries. A user-supplied budget cannot raise the server's maximum.
    const secondBlock = firstBlock?.complete && plan.range?.startsWith('bytes=' + RANGE_CHUNK_BYTES + '-');
    let rangeBudget = timeoutMs;
    if (timeoutMs === PROXY_TIMEOUT_MS) {
      if (plan.range?.startsWith('bytes=0-')) rangeBudget = startupBudget(req.query.startupMs);
      else if (secondBlock) rangeBudget = CONTINUATION_TIMEOUT_MS;
    }
    const startupDeadline = Date.now() + (plan.kind === 'full' ? downloadStartupMs : rangeBudget);
    // A timer may fire before Date.now() advances to the next millisecond.
    // Once it fires, no retry can reclaim the apparent remainder.
    let startupExpired = false;
    const expireStartup = () => { startupExpired = true; };
    const remainingStartupMs = () => startupExpired ? 0 : Math.max(0, startupDeadline - Date.now());

    // Fetch upstream con redirects manuales (misma política que antes: cada
    // salto se valida con redirectPolicy para evitar SSRF vía open-redirect).
    const fetchUpstream = async (url, rangeHeader, signal) => {
      const headers = {};
      if (rangeHeader) headers.Range = rangeHeader;
      let currentUrl = url;
      let upstream = await fetchImpl(currentUrl, { headers, signal, redirect: 'manual' });
      let hops = 0;
      while (isRedirectStatus(upstream.status)) {
        if (hops >= MAX_REDIRECTS) {
          return { kind: 'redirectBlocked', reason: 'too_many' };
        }
        const next = resolveRedirect(currentUrl, upstream.headers.get('location'));
        if (!next.ok) {
          return { kind: 'redirectBlocked', reason: next.reason };
        }
        currentUrl = next.url;
        hops += 1;
        upstream = await fetchImpl(currentUrl, { headers, signal, redirect: 'manual' });
      }
      return { kind: 'ok', upstream };
    };

    // Espera datos reales antes de comprometer las cabeceras al cliente. Hay
    // upstreams que devuelven 200/206 y luego dejan el body sin emitir bytes;
    // sin este límite el navegador se queda esperando y nunca recibe `error`.
    const primeBody = async (upstream, controller) => {
      if (!upstream.body) return { reader: null, first: null, bytesRead: 0 };
      const reader = upstream.body.getReader();
      try {
        const readTimeout = res.headersSent ? timeoutMs : remainingStartupMs();
        if (readTimeout <= 0) throw new Error('startup timeout');
        const first = await readWithTimeout(reader, readTimeout, controller, res.headersSent ? undefined : expireStartup);
        return { reader, first, bytesRead: 0 };
      } catch {
        try { reader.cancel().catch(() => {}); } catch { /* ignore */ }
        return null;
      }
    };

    const bodyStream = (primed, controller, expectedBytes = null, abortAtLimit = true) => {
      if (!primed?.reader) return null;
      async function* chunks() {
        let result = primed.first;
        try {
          while (result && !result.done) {
            const chunk = Buffer.from(result.value);
            const remaining = expectedBytes == null ? chunk.length : expectedBytes - primed.bytesRead;
            const output = chunk.subarray(0, Math.max(0, remaining));
            primed.bytesRead += output.length;
            if (output.length) yield output;
            if (expectedBytes != null && primed.bytesRead === expectedBytes) {
              // El proveedor puede anunciar el archivo completo aunque se le
              // pidió un rango acotado. No esperar el resto de ese cuerpo.
              if (abortAtLimit) controller.abort();
              else {
                // streamFull comparte el controller con los siguientes chunks.
                // Cancelar solo el body actual, no toda la descarga.
                try { await primed.reader.cancel(); } catch { /* ignore */ }
              }
              return;
            }
            result = await readWithTimeout(primed.reader, timeoutMs, controller);
          }
          if (expectedBytes != null && primed.bytesRead < expectedBytes) {
            throw Object.assign(new Error('upstream body shorter than advertised range'), {
              code: 'STREAM_UPSTREAM_SHORT_BODY',
            });
          }
        } finally {
          try { primed.reader.releaseLock(); } catch { /* ignore */ }
        }
      }
      return Readable.from(chunks());
    };

    // Relay 200/206 simple (modos passthrough/bounded). El límite se aplica
    // también entre lecturas, no solo al establecimiento de la conexión.
    const relayUpstream = async (upstream, primed, controller, boundedRange = null) => {
      const responseHeaders = buildResponseHeaders((name) => upstream.headers.get(name));
      if (boundedRange) {
        responseHeaders['content-range'] = `bytes ${boundedRange.start}-${boundedRange.end}/${boundedRange.total}`;
        responseHeaders['content-length'] = String(boundedRange.end - boundedRange.start + 1);
      }
      res.writeHead(upstream.status, responseHeaders);
      const expectedBytes = boundedRange ? boundedRange.end - boundedRange.start + 1 : null;
      const stream = bodyStream(primed, controller, expectedBytes);
      if (!stream) return res.end();
      try {
        await pipeline(stream, res);
      } catch (err) {
        try {
          logger?.warn?.('[stream-proxy] cuerpo de audio incompleto', JSON.stringify({
            code: err?.code || 'STREAM_UPSTREAM_BODY_ERROR',
            expectedBytes,
            receivedBytes: primed.bytesRead,
            upstreamStatus: upstream.status,
          }));
        } catch { /* la telemetría no debe bloquear el proxy */ }
        // Las cabeceras ya salieron: cerrar el cuerpo incompleto permite que
        // el elemento <audio> emita error y active la recuperación acotada.
        if (!res.destroyed) res.destroy();
      }
    };

    // Modo 'full' (cliente sin Range — descargas/prebuffer): encadena chunks
    // acotados desde 0 hasta el final y los sirve como UN cuerpo 200 con
    // Content-Length = tamaño total (streaming progresivo). El timeout del
    // intento cubre la resolución + el PRIMER chunk; después la transferencia
    // fluye libre, igual que el relay simple (4.7 no debe matar descargas lentas).
    const streamFull = async (url, controller, resetDeadline, clearDeadline) => {
      let start = 0;
      let first = true;
      let contentLength = null;
      let blockSize = downloadChunkBytes;
      let nextBlock;
      // Reintentos de chunk con backoff: googlevideo aplica límites de ráfaga
      // por IP; un 403 puntual de un chunk se cura solo en ~1-2 s. Sin esto,
      // una descarga completa (muchos chunks seguidos) quedaba truncada en el
      // primer 403 de mitad de stream.
      // Reintentos de chunk SOLO para 403 y SOLO a mitad de stream: los 403
      // por ráfaga de googlevideo se curan en ~1-2 s. El PRIMER chunk falla
      // rápido (sin reintentos) para que el reintento con forceRefresh del
      // handler re-resuelva una URL fresca; reintentar una URL caducada 3 veces
      // solo añadiría latencia. Fallos no transitorios (redirect bloqueado,
      // red, otros estados) no se reintentan aquí.
      const fetchChunk = async (range, allowRetries) => {
        const attempts = allowRetries ? 3 : 1;
        let last;
        for (let i = 0; i < attempts; i++) {
          if (controller.signal.aborted) return { kind: 'networkError' };
          if (i > 0) {
            metric?.recordRetry();
            await sleep(i === 1 ? 800 : i === 2 ? 1800 : 3200, controller.signal);
            if (controller.signal.aborted) return { kind: 'networkError' };
          }
          try {
            resetDeadline();
            last = await priority('block', true, controller.signal, () => fetchUpstream(url, range, controller.signal));
          } catch {
            last = { kind: 'networkError' };
          } finally {
            clearDeadline();
          }
          if (
            last.kind === 'ok' &&
            (last.upstream.status === 206 || last.upstream.status === 200 || last.upstream.status === 416)
          ) {
            return last;
          }
          if (!allowRetries) return last;
          if (!(last.kind === 'ok' && last.upstream.status === 403)) return last;
          last.upstream.body?.cancel().catch(() => {});
        }
        return last;
      };
      async function loadBlock(offset) {
        const range = () => 'bytes=' + offset + '-' + (offset + blockSize - 1);
        let r = await fetchChunk(range(), offset > 0 && blockSize === RANGE_CHUNK_BYTES);
        if (blockSize > RANGE_CHUNK_BYTES && r.kind === 'ok' && r.upstream.status === 403) {
          r.upstream.body?.cancel().catch(() => {});
          metric?.recordRetry();
          blockSize = RANGE_CHUNK_BYTES;
          r = await fetchChunk(range(), offset > 0);
        }
        return { rangeHeader: range(), r };
      }
      while (true) {
        const {rangeHeader, r} = await (nextBlock || loadBlock(start));
        if (r.kind !== 'ok') {
          if (res.headersSent) { res.end(); return { kind: 'ok', upstream: null }; }
          if (typeof clearDeadline === 'function') clearDeadline();
          return r;
        }
        const up = r.upstream;

        // CDN que ignora Range → cuerpo completo; servir tal cual y terminar.
        if (up.status === 200) {
          if (!first) {
            // Ya se entregó un prefijo: concatenar ahora el archivo completo
            // duplicaría bytes y corrompería el audio/descarga.
            controller.abort();
            try {
              logger?.warn?.('[stream-proxy] CDN dejó de respetar Range', JSON.stringify({
                code: 'STREAM_UPSTREAM_RANGE_MISMATCH', requestedStart: start,
              }));
            } catch { /* la telemetría no debe bloquear el proxy */ }
            if (!res.destroyed) res.destroy();
            return { kind: 'ok', upstream: null };
          }
          const primed = await primeBody(up, controller);
          if (!primed) {
            if (res.headersSent) { res.end(); return { kind: 'ok', upstream: null }; }
            return { kind: 'networkError' };
          }
          if (first) {
            if (!res.headersSent) {
              const headers = buildResponseHeaders((name) => up.headers.get(name));
              res.writeHead(200, headers);
            }
            first = false;
          }
          const stream = bodyStream(primed, controller);
          if (stream) {
            try { await pipeline(stream, res); }
            catch { if (!res.destroyed) res.destroy(); }
          } else res.end();
          return { kind: 'ok', upstream: null };
        }

        // Fin del archivo alcanzado antes de lo esperado (416).
        if (up.status === 416) {
          if (first) {
            if (typeof clearDeadline === 'function') clearDeadline();
            return { kind: 'upstreamBad', status: 416 };
          }
          res.end();
          return { kind: 'ok', upstream: null };
        }

        if (up.status !== 206) {
          if (first) {
            if (typeof clearDeadline === 'function') clearDeadline();
            return { kind: 'upstreamBad', status: up.status };
          }
          // Error a mitad de stream: terminar sin estado adicional (4.8).
          res.end();
          return { kind: 'ok', upstream: null };
        }

        const boundedRange = boundedContentRange(rangeHeader, up.headers.get('content-range'));
        if (!boundedRange || (contentLength != null && boundedRange.total !== contentLength)) {
          try {
            logger?.warn?.('[stream-proxy] rango de descarga inválido', JSON.stringify({
              code: 'STREAM_UPSTREAM_RANGE_MISMATCH', requestedStart: start,
            }));
          } catch { /* la telemetría no debe bloquear el proxy */ }
          controller.abort();
          if (!res.headersSent) return { kind: 'upstreamRangeInvalid' };
          if (!res.destroyed) res.destroy();
          return { kind: 'ok', upstream: null };
        }

        // Si no hay body, la respuesta no está realmente lista para audio.
        // Detectarlo antes de escribir headers habilita el refresh interno.
        const primed = await primeBody(up, controller);
        if (!primed || !primed.reader) {
          if (res.headersSent) { res.end(); return { kind: 'ok', upstream: null }; }
          return { kind: 'networkError' };
        }

        if (first) {
          if (!res.headersSent) {
            contentLength = boundedRange.total;
            const fullHeaders = {
              'Content-Type': up.headers.get('content-type') || 'audio/mp4',
              'Accept-Ranges': 'bytes',
              ...AUDIO_CACHE_HEADERS,
            };
            // Content-Length honesto (total del archivo): si el stream muere a
            // mitad, el cliente detecta el cuerpo corto y reintenta la descarga
            // en lugar de aceptar un blob truncado silenciosamente.
            if (contentLength != null) fullHeaders['Content-Length'] = String(contentLength);
            res.writeHead(200, fullHeaders);
          }
          first = false;
        }

        // At most one future response. Its body stays flow-controlled while
        // the current sink waits for drain. Never advance past the actual end.
        if (boundedRange.end + 1 < boundedRange.total) nextBlock = loadBlock(boundedRange.end + 1);
        const expectedBytes = boundedRange.end - boundedRange.start + 1;
        const stream = bodyStream(primed, controller, expectedBytes, false);
        try {
          if (stream) {
            // pipeline deja listeners en su destino. Usar res repetidamente
            // acumulaba listeners por bloque durante descargas largas. Este
            // destino pertenece solo al bloque y no termina la respuesta HTTP.
            let onDrain = null;
            const sink = new Writable({ write(chunk, _encoding, done) {
              // compression puede envolver write sin conservar su callback,
              // incluso si filter=false. El booleano y drain sí se conservan.
              if (res.write(chunk)) done();
              else {
                onDrain = () => { onDrain = null; done(); };
                res.once('drain', onDrain);
              }
            } });
            const onError = (error) => sink.destroy(error);
            const onClose = () => sink.destroy(new Error('La conexión de audio se cerró.'));
            res.once('error', onError);
            res.once('close', onClose);
            try { await pipeline(stream, sink); }
            finally {
              res.removeListener('error', onError);
              res.removeListener('close', onClose);
              if (onDrain) res.removeListener('drain', onDrain);
            }
          }
        } catch (err) {
          try {
            logger?.warn?.('[stream-proxy] bloque de descarga incompleto', JSON.stringify({
              code: err?.code || 'STREAM_UPSTREAM_BODY_ERROR', expectedBytes,
              receivedBytes: primed.bytesRead, requestedStart: start,
            }));
          } catch { /* la telemetría no debe bloquear el proxy */ }
          controller.abort();
          // Error de red a mitad del cuerpo: terminar sin estado adicional (4.8).
          if (!res.headersSent) return { kind: 'networkError' };
          if (!res.destroyed) res.destroy();
          return { kind: 'ok', upstream: null };
        }

        if (boundedRange.end >= boundedRange.total - 1) break;
        start = boundedRange.end + 1;
        if (controller.signal.aborted || res.destroyed) break;
      }
      res.end();
      return { kind: 'ok', upstream: null };
    };

    /** Backoff simple entre reintentos de chunk. */
    function sleep(ms, signal) {
      if (signal?.aborted || ms <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        let timer;
        const finish = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          resolve();
        };
        timer = setTimeout(finish, ms);
        signal?.addEventListener('abort', finish, { once: true });
        if (signal?.aborted) finish();
      });
    }

    // Un intento = resolver (con o sin caché) + fetch upstream. Devuelve un
    // resultado tipado sin escribir en `res` (salvo en el modo 'full', que
    // empieza a transmitir en cuanto tiene el primer chunk), para poder
    // reintentar limpiamente con forceRefresh.
    const attempt = async (forceRefresh) => {
      let targetUrl;
      const resolveTimeout = remainingStartupMs();
      if (resolveTimeout <= 0) return { kind: 'networkError' };
      const resolveController = new AbortController();
      const abortResolve = () => resolveController.abort();
      const abortOnResponseClose = () => {
        if (!res.writableEnded) resolveController.abort();
      };
      req.once?.('aborted', abortResolve);
      res.once?.('close', abortOnResponseClose);
      try {
        const resolved = await raceWithTimeout(
          resolveUrl(
            { artist: v.artist, title: v.title, stream, videoId, quality,
              ...(req.query.durationSeconds > 0 && {durationSeconds:Number(req.query.durationSeconds)}) },
            // A download needs the entire file. On a cache miss go straight
            // to the complete-source resolver instead of extracting a prefix
            // and queuing a second extraction under the same startup deadline.
            { forceRefresh, preferComplete:plan.kind === 'full' || (forceRefresh && /^bytes=0-/i.test(plan.range || '')),
              background: plan.kind === 'full', download: plan.kind === 'full', timeoutMs: resolveTimeout, signal: resolveController.signal },
          ),
          resolveTimeout,
          abortResolve,
        );
        // `audioResolver` uses `degraded` when the provider could not produce
        // a playable URL (including provider timeouts). That is not evidence
        // that the track does not exist, so do not misreport it as HTTP 404.
        if (resolved?.status === 'degraded' || resolved?.mode === 'degraded') {
          return { kind: 'resolveError', status:503, code:resolved.errorCode, retryable:resolved.retryable };
        }
        targetUrl = resolved && resolved.url;
        const prefix = /^bytes=(\d+)-(\d+)$/i.exec(plan.range || '');
        if (targetUrl && !forceRefresh && prefix && Number(prefix[1]) < RANGE_CHUNK_BYTES) {
          const hit = firstBlock?.get(targetUrl);
          const start = Number(prefix[1]);
          const end = Math.min(Number(prefix[2]), (hit?.data.length || 0) - 1);
          if (hit && end >= start) {
            const total = parseContentRange(hit.headers['content-range']).total;
            res.writeHead(206, {
              ...hit.headers,
              'content-range': 'bytes ' + start + '-' + end + '/' + total,
              'content-length': String(end - start + 1),
            });
            res.write(hit.data.subarray(start,end+1));
            res.end();
            return {kind:'ok', upstream:null};
          }
        }
        // Keep the fast first block. For continuations require the same
        // representation with verified access to the last range.
        if (targetUrl && firstBlock?.complete && !/^bytes=0-/i.test(plan.range || '')) {
          targetUrl = await raceWithTimeout(
            firstBlock.complete(targetUrl, {videoId, quality}, {
              priority, background:plan.kind === 'full', signal:resolveController.signal,
              invalidateOnFailure: Boolean(secondBlock && resolved.fromCache),
            }), remainingStartupMs(), abortResolve,
          );
          if (!targetUrl) return {kind:'resolveError',status:503,retryable:plan.kind === 'full'};
        }
      } catch (err) {
        return { kind: 'resolveError', status: err && err.status ? err.status : 502 };
      } finally {
        req.removeListener?.('aborted', abortResolve);
        res.removeListener?.('close', abortOnResponseClose);
      }
      if (!targetUrl) return { kind: 'notFound' };
      if (remainingStartupMs() <= 0) return { kind: 'networkError' };

      const controller = new AbortController();
      watchResponseClose(res, controller);
      let timer = null;
      const resetDeadline = () => {
        clearTimeout(timer);
        const remaining = res.headersSent ? timeoutMs : remainingStartupMs();
        if (remaining <= 0) {
          controller.abort();
          return;
        }
        timer = setTimeout(() => {
          if (!res.headersSent) expireStartup();
          controller.abort();
        }, remaining);
      };
      const clearDeadline = () => {
        clearTimeout(timer);
        timer = null;
      };

      if (plan.kind === 'full') {
        return streamFull(targetUrl, controller, resetDeadline, clearDeadline);
      }

      try {
        const rangeHeader = plan.range || undefined;
        resetDeadline();
        const r = await priority('block', false, controller.signal,
          () => fetchUpstream(targetUrl, rangeHeader, controller.signal));
        clearDeadline();
        if (r.kind !== 'ok') return r;
        const cls = classifyUpstreamStatus(r.upstream.status);
        if (!cls.pass) return { kind: 'upstreamBad', status: r.upstream.status };
        let boundedRange = null;
        if (plan.kind === 'bounded' && r.upstream.status === 206) {
          boundedRange = boundedContentRange(rangeHeader, r.upstream.headers.get('content-range'));
          if (!boundedRange) {
            const requested = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
            const received = parseContentRange(r.upstream.headers.get('content-range'));
            const start = Number(requested?.[1]);
            try {
              logger?.warn?.('[stream-proxy] rango upstream inválido', JSON.stringify({
                code: 'STREAM_UPSTREAM_RANGE_MISMATCH',
                requestedStart: Number.isSafeInteger(start) ? start : null,
                receivedStart: received?.start ?? null,
                receivedEnd: received?.end ?? null,
                receivedTotal: received?.total ?? null,
              }));
            } catch { /* la telemetría no debe bloquear el proxy */ }
            controller.abort();
            return { kind: 'upstreamRangeInvalid' };
          }
        }
        const primed = await primeBody(r.upstream, controller);
        if (!primed) return { kind: 'networkError' };
        if (boundedRange && !primed.reader) return { kind: 'networkError' };
        return { kind: 'ok', upstream: r.upstream, primed, controller, boundedRange };
      } catch {
        clearDeadline();
        return { kind: 'networkError' };
      }
    };

    // 1er intento con caché. Si el upstream falla (URL de audio expirada/403) o
    // hay error de red, se reintenta UNA vez re-resolviendo con URL fresca.
    let r = await attempt(false);
    // A valid first block does not guarantee the complete source is usable.
    // Only restart from byte zero and share the original request deadline.
    // Never join bytes from two encodings or retry an explicit denial.
    const retryResolution = r.kind === 'resolveError' && r.status === 503 && r.retryable === true
      && (plan.kind === 'full' || /^bytes=0-/i.test(plan.range || '')) && remainingStartupMs() >= 1500;
    if (!res.destroyed && !res.headersSent && !req.aborted && remainingStartupMs() > 0 &&
        (retryResolution || r.kind === 'upstreamBad' || r.kind === 'networkError' || r.kind === 'upstreamRangeInvalid')) {
      r = await attempt(true);
    }

    if (res.destroyed) return;

    // Si ya se enviaron cabeceras (p.ej. fallo durante el pipe), solo terminar. (4.8)
    if (res.headersSent) return res.end();

    if (r.kind === 'ok' && r.upstream) {
      try {
        await relayUpstream(r.upstream, r.primed, r.controller, r.boundedRange);
        return;
      } catch {
        if (!res.headersSent) return res.status(504).json({ error: 'La fuente de audio no está disponible.' });
        return res.end();
      }
    }
    if (r.kind === 'redirectBlocked') {
      // No se reintenta: re-resolver daría el mismo salto. Se responde 502 sin
      // revelar el destino bloqueado.
      return res.status(502).json({ error: 'La fuente de audio redirigió a un destino no permitido.' });
    }
    if (r.kind === 'notFound') return res.status(404).json({ error: 'No se encontró una fuente de audio.' });
    if (r.kind === 'resolveError') return res.status(r.status).json({
      error:'No se pudo resolver la pista.',
      ...(r.code && {code:r.code,retryable:r.retryable !== false}),
    });
    if (r.kind === 'networkError') return res.status(504).json({ error: 'La fuente de audio no está disponible.' });
    if (r.kind === 'upstreamRangeInvalid') return res.status(502).json({ error: 'La fuente de audio no respetó el rango solicitado.' });
    // upstreamBad tras reintento.
    return res.status(502).json({ error: 'La fuente de audio respondió ' + r.status + '.' });
  };
}

function watchResponseClose(res, controller) {
  if (typeof res?.once !== 'function') return;
  const cleanup = () => {
    res.removeListener?.('close', onClose);
    res.removeListener?.('finish', cleanup);
  };
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
    cleanup();
  };
  res.once('close', onClose);
  res.once('finish', cleanup);
  if (res.destroyed && !res.writableEnded) onClose();
}

function readWithTimeout(reader, timeoutMs, controller, onTimeout) {
  let timer;
  return Promise.race([
    reader.read(),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        onTimeout?.();
        controller?.abort();
        reject(Object.assign(new Error('upstream idle timeout'), { code: 'STREAM_UPSTREAM_IDLE_TIMEOUT' }));
      }, timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function raceWithTimeout(promise, timeoutMs, onTimeout) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => {
          try { onTimeout?.(); } catch { /* best effort cancellation */ }
          reject(Object.assign(new Error('resolve timeout'), { status: 504 }));
        },
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}
