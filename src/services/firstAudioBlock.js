import { RANGE_CHUNK_BYTES, parseContentRange, buildResponseHeaders } from './streamProxy.js';

// Only resolved CDN URLs, including the exact format and expiry, are keys.
// Never trust an id supplied by a browser as proof that two bodies match.
export function createFirstAudioBlock({ fetchImpl = fetch, maxEntries = 128, now = Date.now } = {}) {
  const cache = new Map();
  const active = new Map();
  const prepared = new Map();
  function get(url) {
    const hit = cache.get(url);
    if (!hit) return null;
    cache.delete(url);
    if (hit.until <= now()) return null;
    cache.set(url, hit);
    return hit;
  }
  async function read(url) {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !target.hostname.endsWith('.googlevideo.com') ||
        target.pathname !== '/videoplayback' || target.port || target.username || target.password) return;
    const until = Math.min(now() + 5 * 60000, Number(target.searchParams.get('expire') || Infinity) * 1000);
    if (!(until > now())) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    let reader;
    try {
      const r = await fetchImpl(url, {
        headers: { Range: 'bytes=0-' + (RANGE_CHUNK_BYTES - 1) }, redirect: 'error', signal: controller.signal,
      });
      const range = parseContentRange(r.headers.get('content-range'));
      if (r.status !== 206 || !r.body || range?.start !== 0 || !Number.isSafeInteger(range.total)
          || range.total < 1 || range.end >= range.total || !/^(audio\/|video\/webm)/i.test(r.headers.get('content-type'))) return;
      const size = Math.min(RANGE_CHUNK_BYTES, range.total);
      if (range.end < size - 1) return;
      const data = Buffer.allocUnsafe(size);
      reader = r.body.getReader();
      let offset = 0;
      while (offset < size) {
        const {done, value} = await reader.read();
        if (done || controller.signal.aborted) return;
        const chunk = value.subarray(0, size - offset);
        data.set(chunk, offset);
        offset += chunk.length;
      }
      const headers = buildResponseHeaders(name => r.headers.get(name));
      headers['content-range'] = 'bytes 0-' + (size - 1) + '/' + range.total;
      headers['content-length'] = String(size);
      cache.set(url, { data, headers, until });
      if (cache.size > maxEntries) cache.delete(cache.keys().next().value);
    } finally {
      clearTimeout(timeout);
      controller.abort();
      reader?.cancel().catch(() => {});
    }
  }
  function warm(url, signature) {
    // Only the server can register a preparation. The signed route still
    // verifies all parameters and expiry before consulting this index.
    if (signature) {
      prepared.delete(signature);
      prepared.set(signature, url);
      if (prepared.size > maxEntries) prepared.delete(prepared.keys().next().value);
    }
    if (get(url)) return Promise.resolve();
    if (active.has(url)) return active.get(url);
    if (active.size >= 4) return Promise.resolve();
    const promise = read(url).catch(() => {}).finally(() => active.delete(url));
    active.set(url, promise);
    return promise;
  }
  return {get, warm, getPrepared: signature => get(prepared.get(signature))};
}
