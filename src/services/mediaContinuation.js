import { createCancellableInflight, withAbortableTimeout } from '../lib/concurrency.js';
import { playableUrl } from '../extractors/nativeAudio.js';

export const CONTINUATION_TIMEOUT_MS = 22000;

// Some Music responses serve the first range without serving the entire
// track. Never join fragments of two encodings, even for the same ID.
function representation(url) {
  if (!playableUrl(url)) return null;
  const target = new URL(url);
  const p = target.searchParams;
  if (target.port || !['itag','clen','lmt'].every(key => /^\d+$/.test(p.get(key)))) return null;
  const total = Number(p.get('clen'));
  if (!Number.isSafeInteger(total) || total < 1 || !/^audio\/(webm|mp4)$/.test(p.get('mime'))) return null;
  return {
    key: [p.get('itag'), total, p.get('lmt'), p.get('mime')].join('/'),
    client: p.get('c'), formatId: p.get('itag'), total, expires: Number(p.get('expire')) * 1000,
  };
}

export function createMediaContinuation({extract, fetchImpl = fetch, now = Date.now, streamCache}) {
  const cache = new Map();
  const share = createCancellableInflight();
  let active = 0;
  async function check(url, total, signal) {
    const last = total - 1;
    const res = await fetchImpl(url, {
      headers:{Range:'bytes=' + last + '-' + last}, redirect:'error', signal,
    });
    try {
      return res.status === 206 && res.headers.get('content-range') === 'bytes ' + last + '-' + last + '/' + total;
    } finally { await res.body?.cancel(); }
  }
  return async function complete(url, {videoId, quality}, {priority, background, signal}) {
    const ref = representation(url);
    if (ref?.client !== 'WEB_REMIX' || !/^[\w-]{11}$/.test(videoId)) return url;
    const key = videoId + ':' + ref.key;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      if (hit.until > now()) {
        cache.set(key, hit);
        return hit.url;
      }
    }
    return share(key, async shared => {
      if (active >= 8) return null;
      active++;
      try {
        const candidate = await withAbortableTimeout(async budget => {
          const probe = target => withAbortableTimeout(s => check(target, ref.total, s), 1200, false, budget);
          if (await probe(url)) return url;
          // The worker can return an exact match with stale media metadata.
          // Refresh once only on a failed range, within the shared deadline.
          for (const refreshMetadata of [false, true]) {
            if (budget.aborted) return null;
            const alternate = await priority('resolve', background, budget,
              () => extract({videoId,quality}, {signal:budget,timeoutMs:17000,formatId:ref.formatId,refreshMetadata}));
            const info = representation(alternate);
            if (info?.key !== ref.key || !(info.expires > now() + 15000)) return null;
            if (await probe(alternate)) return alternate;
          }
          return null;
        }, CONTINUATION_TIMEOUT_MS, null, shared);
        if (candidate) {
          const expires = representation(candidate).expires - 15000;
          const until = Math.min(expires, now() + 5 * 60000);
          if (!(until > now())) return null;
          // Keep a verified continuation across the five-minute in-memory
          // lookup window and server restarts. A late prefetch must not
          // replace a newer resolution of this quality or extend its TTL.
          const streamKey = 'yt:' + videoId + (quality ? '#' + quality : '');
          if (candidate !== url && streamCache && !shared.aborted) {
            const current = streamCache.getEntry(streamKey);
            const ttl = Math.floor((Math.min(current?.expiresAt, expires) - now()) / 1000);
            if (current?.value === url && ttl > 0) streamCache.set(streamKey, candidate, ttl);
          }
          cache.set(key, {url:candidate, until});
          if (cache.size > 128) cache.delete(cache.keys().next().value);
        }
        return candidate;
      } finally { active--; }
    }, signal).catch(() => null);
  };
}
