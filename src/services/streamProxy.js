import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { MAX_REDIRECTS, isRedirectStatus, resolveRedirect } from '../lib/redirectPolicy.js';
import { CONTINUATION_TIMEOUT_MS, sameRepresentation } from './mediaContinuation.js';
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
// Downloads use the same block: a larger probe was always refused (403) and
// only added a round trip before every transfer.
export const DOWNLOAD_CHUNK_BYTES = RANGE_CHUNK_BYTES;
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

// Media clients that take Content-Length as the end of the resource. An open
// range must give them the rest of the file, not a 512 KiB slice they would
// report as end of stream (Media3/ExoPlayer, legacy Android MediaPlayer).
const CONTINUOUS_CLIENT_UA = /\b(?:stagefright|AndroidXMedia3|ExoPlayerLib)\/|\bVelocityAndroid\/[\d.]+\s+Media3\b/i;

export function wantsContinuousDelivery(req) {
  return req?.query?.delivery === 'continuous' ||
    CONTINUOUS_CLIENT_UA.test(String(req?.headers?.['user-agent'] || ''));
}

/** `bytes=N-` → N; cualquier otra forma → null. */
export function openRangeStart(clientRange) {
  const m = /^bytes\s*=\s*(\d+)\s*-\s*$/i.exec(String(clientRange ?? '').trim());
  const start = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(start) ? start : null;
}

/**
 * Elige cómo se sirve una petición:
 *   purpose=download             → descarga (prioridad de fondo, 25 s, fuente completa)
 *   sin Range                    → 200 completo encadenando bloques (interactivo por defecto)
 *   bytes=N- con entrega continua → 206 N-(total-1)/total encadenando bloques
 *   resto                        → relay acotado/passthrough (navegadores, A39/A46)
 */
export function planDelivery({ range, purpose, continuous }) {
  const download = purpose === 'download';
  const plan = planUpstreamRange(range);
  const open = openRangeStart(range);
  let chain = null;
  if (plan.kind === 'full') chain = { start: 0, partial: false };
  else if (continuous && !download && open != null) chain = { start: open, partial: true };
  const bounded = /^bytes=(\d+)-/i.exec(plan.range || '');
  const start = chain ? chain.start : bounded ? Number(bounded[1]) : null;
  return { plan, download, chain, start };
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
  downloadStartupMs = timeoutMs === PROXY_TIMEOUT_MS ? 25000 : timeoutMs,
  recoveryCooldownMs = 5000,
}) {
  // Bounds forced yt-dlp refreshes triggered by ?purpose=recovery per key.
  const recoveryCooldowns = new Map();
  const recordRecovery = (key, now) => {
    if (!key || recoveryCooldownMs <= 0) return;
    recoveryCooldowns.delete(key);
    recoveryCooldowns.set(key, now);
    if (recoveryCooldowns.size > 2000) {
      recoveryCooldowns.delete(recoveryCooldowns.keys().next().value);
    }
  };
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
    const resolveParams = {
      artist: v.artist, title: v.title, stream, videoId, quality,
      ...(req.query.durationSeconds > 0 && { durationSeconds: Number(req.query.durationSeconds) }),
    };
    // purpose/delivery are transport hints outside the HMAC signature. They
    // only choose priority and framing, never which track is served.
    const purpose = String(req.query.purpose || '');
    const isRecovery = purpose === 'recovery';
    const recoveryKey = isRecovery ? String(req.query.sig || videoId || `${v.artist}\0${v.title}`) : '';
    const recoveryNow = Date.now();
    const recoveryThrottled = isRecovery && recoveryCooldownMs > 0
      && recoveryNow - (recoveryCooldowns.get(recoveryKey) || 0) < recoveryCooldownMs;
    const bypassCaches = isRecovery && !recoveryThrottled;
    const head = req.method === 'HEAD';
    const { plan, download, chain, start: startOffset } = planDelivery({
      range: req.headers.range, purpose, continuous: wantsContinuousDelivery(req),
    });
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
    // URL resolver and its queue on an exact hit for this preparation. A
    // continuous client needs the whole file, so it never takes this slice.
    const prepared = !head && !chain && !bypassCaches && req.headers.range === 'bytes=0-' && req.query.sig &&
      firstBlock?.getPrepared?.(req.query.sig);
    if (prepared) {
      res.writeHead(206, prepared.headers);
      res.write(prepared.data);
      res.end();
      return;
    }
    // The first range spends only what remains after preparation, including
    // retries. A user-supplied budget cannot raise the server's maximum.
    // Interactive playback (with or without Range) never inherits the 25 s
    // download budget or its background priority.
    const secondBlock = !chain && firstBlock?.complete && plan.range?.startsWith('bytes=' + RANGE_CHUNK_BYTES + '-');
    let startupMs = timeoutMs;
    if (download) startupMs = downloadStartupMs;
    else if (timeoutMs === PROXY_TIMEOUT_MS) {
      if (chain || head || startOffset === 0) startupMs = startupBudget(req.query.startupMs);
      else if (secondBlock) startupMs = CONTINUATION_TIMEOUT_MS;
    }
    const startupDeadline = Date.now() + startupMs;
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
          cancelBody(upstream);
          return { kind: 'redirectBlocked', reason: 'too_many' };
        }
        const next = resolveRedirect(currentUrl, upstream.headers.get('location'));
        if (!next.ok) {
          cancelBody(upstream);
          return { kind: 'redirectBlocked', reason: next.reason };
        }
        cancelBody(upstream);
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
                // streamChain comparte el controller con los siguientes chunks.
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
        truncate(res);
      }
    };

    const logRangeMismatch = (requestedStart) => {
      try {
        logger?.warn?.('[stream-proxy] rango de descarga inválido', JSON.stringify({
          code: 'STREAM_UPSTREAM_RANGE_MISMATCH', requestedStart,
        }));
      } catch { /* la telemetría no debe bloquear el proxy */ }
    };

    // Entrega encadenada: sin Range (200 con Content-Length total) o rango
    // abierto de un cliente continuo (206 N-(total-1)/total). Bloques de
    // RANGE_CHUNK_BYTES, como mucho uno adelantado. googlevideo rechaza
    // bloques de más de ~1 MiB, así que no se sondea con uno mayor. El
    // presupuesto de arranque cubre resolución + primer bloque; después cada
    // lectura tiene su propio límite. Un fallo tras las cabeceras destruye la
    // respuesta: el cliente detecta el cuerpo corto y reanuda por Range.
    const streamChain = async (url, controller, resetDeadline, clearDeadline, skipSeed = false) => {
      let start = chain.start;
      let first = true;
      let total = null;
      let nextBlock = null;
      // A prepared first block (already in memory) starts audio at once,
      // except when a forced refresh or recovery demands a fresh upstream.
      const seed = !download && !skipSeed && !bypassCaches ? firstBlock?.get?.(url) : null;
      const cancelPendingBlock = () => {
        if (!nextBlock) return;
        const pending = nextBlock;
        nextBlock = null;
        pending.then((entry) => cancelBody(entry?.r?.upstream)).catch(() => {});
      };
      // Reintentos de chunk SOLO para 403 y SOLO a mitad de stream: los 403
      // por ráfaga de googlevideo se curan en ~1-2 s. El PRIMER chunk falla
      // rápido (sin reintentos) para que el reintento con forceRefresh del
      // handler re-resuelva una URL fresca.
      const fetchChunk = async (range, allowRetries, blockController, manageMainDeadline) => {
        const attempts = allowRetries ? 3 : 1;
        let last;
        for (let i = 0; i < attempts; i++) {
          if (blockController.signal.aborted) return { kind: 'networkError' };
          if (i > 0) {
            metric?.recordRetry();
            await sleep(i === 1 ? 800 : i === 2 ? 1800 : 3200, blockController.signal);
            if (blockController.signal.aborted) return { kind: 'networkError' };
          }
          try {
            if (manageMainDeadline) resetDeadline();
            last = await priority('block', download, blockController.signal,
              () => fetchUpstream(url, range, blockController.signal));
          } catch {
            last = { kind: 'networkError' };
          } finally {
            if (manageMainDeadline) clearDeadline();
          }
          if (
            last.kind === 'ok' &&
            (last.upstream.status === 206 || last.upstream.status === 200 || last.upstream.status === 416)
          ) {
            return last;
          }
          if (!allowRetries) return last;
          if (!(last.kind === 'ok' && last.upstream.status === 403)) return last;
          cancelBody(last.upstream);
        }
        return last;
      };
      const loadBlock = async (offset, isLookahead = false) => {
        const seeded = seededBlock(seed, offset);
        if (seeded) return seeded;
        const rangeHeader = 'bytes=' + offset + '-' + (offset + RANGE_CHUNK_BYTES - 1);
        if (!isLookahead) {
          return { rangeHeader, r: await fetchChunk(rangeHeader, offset > chain.start, controller, true) };
        }
        // Lookahead gets its own controller/timer so a slow block N+1 header
        // never cancels block N while it is still streaming to the client.
        const lookaheadController = new AbortController();
        const abortLookahead = () => lookaheadController.abort();
        controller.signal.addEventListener('abort', abortLookahead, { once: true });
        const timer = setTimeout(abortLookahead, timeoutMs);
        try {
          if (controller.signal.aborted) return { rangeHeader, r: { kind: 'networkError' } };
          return { rangeHeader, r: await fetchChunk(rangeHeader, offset > chain.start, lookaheadController, false) };
        } finally {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', abortLookahead);
        }
      };
      const abandon = () => {
        cancelPendingBlock();
        controller.abort();
        truncate(res);
        return { kind: 'ok', upstream: null };
      };
      while (true) {
        const { rangeHeader, r } = await (nextBlock || loadBlock(start));
        nextBlock = null;
        if (r.kind !== 'ok') {
          if (res.headersSent) return abandon();
          clearDeadline();
          return r;
        }
        const up = r.upstream;

        // CDN que ignora Range → cuerpo completo; servir tal cual y terminar.
        if (up.status === 200) {
          if (!first) {
            // Ya se entregó un prefijo: concatenar ahora el archivo completo
            // duplicaría bytes y corrompería el audio/descarga.
            try { up.body?.cancel().catch(() => {}); } catch { /* ignore */ }
            try {
              logger?.warn?.('[stream-proxy] CDN dejó de respetar Range', JSON.stringify({
                code: 'STREAM_UPSTREAM_RANGE_MISMATCH', requestedStart: start,
              }));
            } catch { /* la telemetría no debe bloquear el proxy */ }
            return abandon();
          }
          const primed = await primeBody(up, controller);
          if (!primed) return { kind: 'networkError' };
          res.writeHead(200, buildResponseHeaders((name) => up.headers.get(name)));
          first = false;
          const stream = bodyStream(primed, controller);
          if (!stream) { res.end(); return { kind: 'ok', upstream: null }; }
          try { await pipeline(stream, res); } catch { truncate(res); }
          return { kind: 'ok', upstream: null };
        }

        if (up.status === 416) {
          try { up.body?.cancel().catch(() => {}); } catch { /* ignore */ }
          if (!first) return abandon();
          clearDeadline();
          // A continuous client asked beyond the end: report the real size.
          if (chain.start > 0) {
            return { kind: 'rangeNotSatisfiable', total: parseContentRange(up.headers.get('content-range'))?.total ?? null };
          }
          return { kind: 'upstreamBad', status: 416 };
        }

        if (up.status !== 206) {
          cancelBody(up);
          if (!first) return abandon();
          clearDeadline();
          return { kind: 'upstreamBad', status: up.status };
        }

        const boundedRange = boundedContentRange(rangeHeader, up.headers.get('content-range'));
        if (!boundedRange || (total != null && boundedRange.total !== total)) {
          cancelBody(up);
          logRangeMismatch(start);
          cancelPendingBlock();
          controller.abort();
          if (!res.headersSent) return { kind: 'upstreamRangeInvalid' };
          return abandon();
        }

        // Si no hay body, la respuesta no está realmente lista para audio.
        // Detectarlo antes de escribir headers habilita el refresh interno.
        const primed = await primeBody(up, controller);
        if (!primed || !primed.reader) {
          if (res.headersSent) return abandon();
          return { kind: 'networkError' };
        }

        if (first) {
          total = boundedRange.total;
          const headers = {
            'Content-Type': up.headers.get('content-type') || 'audio/mp4',
            'Accept-Ranges': 'bytes',
            ...AUDIO_CACHE_HEADERS,
          };
          // Content-Length honesto: si el stream muere a mitad, el cliente
          // detecta el cuerpo corto y reanuda con Range en lugar de aceptar
          // un archivo truncado.
          if (chain.partial) {
            headers['Content-Range'] = `bytes ${chain.start}-${total - 1}/${total}`;
            headers['Content-Length'] = String(total - chain.start);
            res.writeHead(206, headers);
          } else {
            headers['Content-Length'] = String(total);
            res.writeHead(200, headers);
          }
          first = false;
        }

        // At most one future response. Its body stays flow-controlled while
        // the current sink waits for drain. Never advance past the actual end.
        if (boundedRange.end + 1 < boundedRange.total) nextBlock = loadBlock(boundedRange.end + 1, true);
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
          if (!res.headersSent) {
            controller.abort();
            return { kind: 'networkError' };
          }
          return abandon();
        }

        if (boundedRange.end >= boundedRange.total - 1) break;
        start = boundedRange.end + 1;
        if (controller.signal.aborted || res.destroyed) return abandon();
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

    // A WEB_REMIX source whose tail failed verification. A replacement for a
    // continuation must be the same representation, or two encodings would be
    // spliced into one body.
    let continuationFailedUrl = null;

    // Un intento = resolver (con o sin caché) + fetch upstream. Devuelve un
    // resultado tipado sin escribir en `res` (salvo la entrega encadenada,
    // que empieza a transmitir en cuanto tiene el primer bloque), para poder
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
        const continuationRetry = forceRefresh && continuationFailedUrl != null;
        const resolved = await raceWithTimeout(
          resolveUrl(resolveParams, {
            forceRefresh,
            // A download, or a fresh source after a failed one, needs the
            // entire file: go straight to the complete-source resolver.
            preferComplete: download || (forceRefresh && (startOffset === 0 || continuationRetry)),
            background: download, download, timeoutMs: resolveTimeout, signal: resolveController.signal,
          }),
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
        if (targetUrl && continuationRetry && startOffset > 0 &&
            !sameRepresentation(continuationFailedUrl, targetUrl)) {
          return { kind: 'resolveError', status: 503, retryable: true };
        }
        const prefix = !chain && /^bytes=(\d+)-(\d+)$/i.exec(plan.range || '');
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
        // Keep the fast first block. Everything else (continuations, whole
        // bodies) requires the same representation with verified access to
        // the last range. A failed check drops that exact cached URL at any
        // offset, so the next request cannot inherit a poisoned source.
        if (targetUrl && firstBlock?.complete && (chain || startOffset !== 0)) {
          const verified = await raceWithTimeout(
            firstBlock.complete(targetUrl, {videoId, quality}, {
              priority, background: download, signal: resolveController.signal, invalidateOnFailure: true,
            }), remainingStartupMs(), abortResolve,
          );
          if (!verified) {
            continuationFailedUrl = targetUrl;
            return { kind: 'resolveError', status: 503, retryable: true, continuation: true };
          }
          targetUrl = verified;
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

      if (chain) {
        return streamChain(targetUrl, controller, resetDeadline, clearDeadline, forceRefresh);
      }

      try {
        const rangeHeader = plan.range || undefined;
        resetDeadline();
        const r = await priority('block', false, controller.signal,
          () => fetchUpstream(targetUrl, rangeHeader, controller.signal));
        clearDeadline();
        if (r.kind !== 'ok') return r;
        const cls = classifyUpstreamStatus(r.upstream.status);
        if (!cls.pass) {
          cancelBody(r.upstream);
          return { kind: 'upstreamBad', status: r.upstream.status };
        }
        let boundedRange = null;
        if (plan.kind === 'bounded' && r.upstream.status === 206) {
          boundedRange = boundedContentRange(rangeHeader, r.upstream.headers.get('content-range'));
          if (!boundedRange) {
            cancelBody(r.upstream);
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

    // HEAD answers type and size with a one-byte upstream probe. It never
    // pulls the audio body, so download managers cannot trigger a transfer.
    const respondHead = async () => {
      for (const forceRefresh of [false, true]) {
        const budget = remainingStartupMs();
        if (budget <= 0 || res.destroyed) break;
        const controller = new AbortController();
        watchResponseClose(res, controller);
        const timer = setTimeout(() => controller.abort(), budget);
        try {
          const resolved = await raceWithTimeout(resolveUrl(resolveParams, {
            forceRefresh, preferComplete: false, background: download, download, timeoutMs: budget, signal: controller.signal,
          }), budget, () => controller.abort());
          if (resolved?.status === 'degraded' || resolved?.mode === 'degraded') {
            return res.status(503).json({ error: 'No se pudo resolver la pista.' });
          }
          if (!resolved?.url) return res.status(404).json({ error: 'No se encontró una fuente de audio.' });
          const r = await fetchUpstream(resolved.url, 'bytes=0-0', controller.signal);
          if (r.kind !== 'ok') {
            return res.status(502).json({ error: 'La fuente de audio redirigió a un destino no permitido.' });
          }
          const up = r.upstream;
          try { await up.body?.cancel(); } catch { /* ignore */ }
          let total = null;
          if (up.status === 206) total = parseContentRange(up.headers.get('content-range'))?.total ?? null;
          else if (up.status === 200) {
            const size = Number(up.headers.get('content-length'));
            total = Number.isSafeInteger(size) && size > 0 ? size : null;
          } else {
            if (!forceRefresh) continue;
            return res.status(502).json({ error: 'La fuente de audio respondió ' + up.status + '.' });
          }
          const headers = {
            'Content-Type': up.headers.get('content-type') || 'audio/mp4',
            'Accept-Ranges': 'bytes',
            ...AUDIO_CACHE_HEADERS,
          };
          const asked = /^bytes=(\d+)-(\d*)$/i.exec(String(req.headers.range || '').trim());
          if (total != null && asked) {
            const first = Number(asked[1]);
            const last = asked[2] === '' ? total - 1 : Math.min(Number(asked[2]), total - 1);
            if (first >= total || last < first) {
              res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + total });
              return res.end();
            }
            res.writeHead(206, {
              ...headers,
              'Content-Range': `bytes ${first}-${last}/${total}`,
              'Content-Length': String(last - first + 1),
            });
            return res.end();
          }
          if (total != null) headers['Content-Length'] = String(total);
          res.writeHead(200, headers);
          return res.end();
        } catch {
          if (forceRefresh || res.destroyed) break;
        } finally {
          clearTimeout(timer);
        }
      }
      if (!res.headersSent && !res.destroyed) res.status(504).json({ error: 'La fuente de audio no está disponible.' });
    };
    if (head) return respondHead();

    // 1er intento con caché. Si el upstream falla (URL de audio expirada/403) o
    // hay error de red, se reintenta UNA vez re-resolviendo con URL fresca.
    // A recovery request from byte zero starts from a fresh source, bounded by
    // recoveryCooldownMs so a signed URL cannot force-refresh yt-dlp in a loop.
    const initialForce = bypassCaches && startOffset === 0;
    if (initialForce) recordRecovery(recoveryKey, recoveryNow);
    let r = await attempt(initialForce);
    // A valid first block does not guarantee the complete source is usable.
    // Retry a fresh resolution from byte zero, or after a failed tail check at
    // any offset, sharing the original deadline. Never retry an explicit denial
    // and never issue two consecutive forceRefresh attempts.
    const retryResolution = r.kind === 'resolveError' && r.status === 503 && r.retryable === true
      && (r.continuation || startOffset === 0) && remainingStartupMs() >= 1500;
    if (!initialForce && !recoveryThrottled && !res.destroyed && !res.headersSent && !req.aborted && remainingStartupMs() > 0 &&
        (retryResolution || r.kind === 'upstreamBad' || r.kind === 'networkError' || r.kind === 'upstreamRangeInvalid')) {
      if (isRecovery) recordRecovery(recoveryKey, Date.now());
      r = await attempt(true);
    }

    if (res.destroyed) return;

    // Si ya se enviaron cabeceras, el cuerpo terminó o se trunca. (4.8)
    if (res.headersSent) {
      if (!res.writableEnded) truncate(res);
      return;
    }

    if (r.kind === 'ok' && r.upstream) {
      try {
        await relayUpstream(r.upstream, r.primed, r.controller, r.boundedRange);
        return;
      } catch {
        if (!res.headersSent) return res.status(504).json({ error: 'La fuente de audio no está disponible.' });
        truncate(res);
        return;
      }
    }
    if (r.kind === 'rangeNotSatisfiable') {
      res.writeHead(416, {
        'Accept-Ranges': 'bytes', ...AUDIO_CACHE_HEADERS,
        ...(r.total != null && { 'Content-Range': 'bytes */' + r.total }),
      });
      return res.end();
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

// After the headers are out, only an aborted connection tells the client the
// body is incomplete. end() would present a truncated file as complete.
function cancelBody(upstream) {
  try { upstream?.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
}

function truncate(res) {
  if (res.destroyed || res.writableEnded) return;
  if (typeof res.destroy === 'function') res.destroy();
  else res.end?.();
}

// The first block already in memory, served from `offset` as a 206 block.
function seededBlock(hit, offset) {
  if (!hit?.data?.length || offset >= hit.data.length) return null;
  const total = parseContentRange(hit.headers?.['content-range'])?.total;
  if (!Number.isSafeInteger(total) || total < hit.data.length) return null;
  const end = hit.data.length - 1;
  const body = hit.data.subarray(offset);
  return {
    rangeHeader: 'bytes=' + offset + '-' + end,
    r: { kind: 'ok', upstream: new Response(body, { status: 206, headers: {
      'content-type': hit.headers['Content-Type'] || hit.headers['content-type'] || 'audio/mp4',
      'content-range': 'bytes ' + offset + '-' + end + '/' + total,
      'content-length': String(body.length),
    } }) },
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
