import { hiResCover } from './helpers.js';
import { sampleArtwork } from './hooks/useArtworkTheme.js';
import { trackById } from './catalog.js';

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const ART_HOSTS = /(^|\.)(googleusercontent\.com|ggpht\.com|ytimg\.com|mzstatic\.com)$/i;

// Deterministic YouTube fallback for a recording id. Only 11-char ids can
// derive a video thumbnail; SoundCloud tracks never get one, even if their
// id happens to be 11 characters.
export function hqFallbackFor(trackId) {
  const id = String(trackId || '');
  if (!VIDEO_ID.test(id) || trackById(id)?.source === 'soundcloud') return '';
  return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

function allowlistedHttps(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port &&
      ART_HOSTS.test(parsed.hostname) && url.length <= 2048 ? parsed : null;
  } catch { return null; }
}

function primaryIsArtwork(cover) {
  if (typeof cover !== 'string' || !cover) return false;
  if (cover.startsWith('/img?')) {
    try { return ART_HOSTS.test(new URL(new URLSearchParams(cover.slice(5)).get('u')).hostname); }
    catch { return false; }
  }
  let parsed;
  try { parsed = new URL(cover); } catch { return false; }
  if (parsed.protocol !== 'https:' || !ART_HOSTS.test(parsed.hostname)) return false;
  // A bare ytimg path that is not /vi/<11>/... is not a recording artwork.
  return parsed.hostname === 'i.ytimg.com' ? /^\/vi\/[A-Za-z0-9_-]{11}\//.test(parsed.pathname) : true;
}

// Only the image inside our allowlisted proxy. Never forward a blob, account
// URL or the stream signature to the native artwork loader.
export function nativeCoverSource(cover, manual = false, trackId) {
  if (manual || typeof cover !== 'string') return '';
  const path = hiResCover(cover, 512);
  if (typeof path === 'string' && path.startsWith('/img?')) {
    try {
      const source = new URL(new URLSearchParams(path.slice(5)).get('u'));
      if (allowlistedHttps(source.href)) return source.href;
    } catch { /* Malformed artwork is optional. */ }
  } else if (typeof path === 'string' && allowlistedHttps(path)) {
    return path;
  }
  // Valid Google artwork that hiResCover left direct, or a missing/invalid
  // primary for a real recording, falls back deterministically to hqdefault.
  if (!cover || primaryIsArtwork(cover)) return hqFallbackFor(trackId);
  return '';
}

// Use the same square crop and palette as the player. Keep the JPEG under the
// Android channel's 140000 character message limit even for noisy covers.
export function encodeArtwork(image) {
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  if (!side) return null;
  const canvas = document.createElement('canvas');
  let palette;
  try { palette = sampleArtwork(image); } catch { /* Color is optional. */ }
  for (const size of [384, 256, 192]) {
    canvas.width = canvas.height = size;
    canvas.getContext('2d').drawImage(image, (image.naturalWidth - side) / 2,
      (image.naturalHeight - side) / 2, side, side, 0, 0, size, size);
    const url = canvas.toDataURL('image/jpeg', .84);
    if (url.startsWith('data:image/jpeg;base64,') && url.length <= 120000) {
      return { jpeg: url.split(',')[1], color: palette?.ambient || '' };
    }
  }
  return null;
}

export function loadAndroidArtwork(cover, manual, publish, trackId) {
  let stopped = false, image, objectUrl;
  const fallback = !manual ? hqFallbackFor(trackId) : '';
  async function load() {
    let src = cover;
    if (!src && fallback) src = fallback;
    if (!src) return;
    if (src.startsWith('/offline-artwork/')) {
      const db = await import('./offline.js');
      src = await db.loadArtworkUrl(src);
    } else if (!/^(data:|blob:)/i.test(src)) {
      src = hiResCover(cover, 512) || fallback;
      if (manual) {
        const hit = await globalThis.VelocityOfflineArtwork?.cached?.(src);
        const blob = await hit?.blob();
        if (!blob || stopped) return;
        src = objectUrl = URL.createObjectURL(blob);
      }
    }
    if (!src || stopped) return;
    const tried = new Set([src]);
    image = new Image();
    image.crossOrigin = 'anonymous';
    image.decoding = 'async';
    image.onload = () => {
      if (stopped) return;
      try {
        const art = encodeArtwork(image);
        if (art) publish(art);
      } catch { /* A missing or unreadable image must never block audio. */ }
    };
    image.onerror = () => {
      image.onerror = null;
      if (stopped || manual) return;
      // Stage 1: the original cover (e.g. direct lh3/yt3 instead of the proxy).
      if (!tried.has(cover) && cover && !cover.startsWith('/offline-artwork/') &&
        !/^(data:|blob:)/i.test(cover)) {
        tried.add(cover);
        image.onerror = () => {
          image.onerror = null;
          if (!stopped && fallback && !tried.has(fallback)) { tried.add(fallback); image.src = fallback; }
        };
        image.src = cover;
        return;
      }
      // Stage 2: deterministic hqdefault for the same recording.
      if (fallback && !tried.has(fallback)) { tried.add(fallback); image.src = fallback; }
    };
    image.src = src;
  }
  load().catch(() => {});
  return () => {
    stopped = true;
    if (image) { image.onload = image.onerror = null; image.removeAttribute('src'); }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
}
