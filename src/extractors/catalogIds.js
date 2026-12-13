import { normalizeText } from '../lib/normalize.js';
import { withAbortableTimeout, createCancellableInflight } from '../lib/concurrency.js';

// Keep the saved ID as the library and download key. Only the extractor
// needs a YouTube ID. A prefix cannot be continued using a numeric ID, so
// resolve a complete representation even for interactive playback.
export function withCatalogIds(extract, { search, complete }) {
  const lookup = createCancellableInflight();
  return async function resolve(args = {}, options = {}) {
    const id = String(args.videoId || '');
    if (id.length === 11 || !/^\d+$/.test(id)) return extract(args, options);
    const { signal, timeoutMs = 9000 } = options;
    const deadline = Date.now() + timeoutMs;
    const artist = normalizeText(args.artist);
    const title = normalizeText(args.title);
    if (!artist || !title || signal?.aborted || timeoutMs <= 0) return null;
    const key = JSON.stringify([artist, title]);
    const candidates = await withAbortableTimeout(
      budget => lookup(key, shared => search(args.artist + ' ' + args.title, 8, shared), budget),
      Math.min(2500, timeoutMs), [], signal,
    );
    const track = Array.isArray(candidates) && candidates.find(item =>
      /^[\w-]{11}$/.test(item?.id || '') &&
      normalizeText(item.artist) === artist && normalizeText(item.title) === title);
    const remaining = deadline - Date.now();
    if (!track || signal?.aborted || remaining <= 0) return null;
    return complete({ ...args, videoId:track.id }, { ...options, timeoutMs:remaining });
  };
}
