import { hiResCover } from './helpers.js';
import { sampleArtwork } from './hooks/useArtworkTheme.js';

// Only the image inside our allowlisted proxy. Never forward a blob, account
// URL or the stream signature to the native artwork loader.
export function nativeCoverSource(cover, manual = false) {
  if (manual || typeof cover !== 'string') return '';
  const path = hiResCover(cover, 512);
  if (!path.startsWith('/img?')) return '';
  try {
    const source = new URL(new URLSearchParams(path.slice(5)).get('u'));
    if (source.protocol === 'https:' && !source.username && !source.password && !source.port &&
        /(^|\.)(googleusercontent\.com|ggpht\.com|ytimg\.com|mzstatic\.com)$/i.test(source.hostname) &&
        source.href.length <= 2048) return source.href;
  } catch { /* Malformed artwork is optional. */ }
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

export function loadAndroidArtwork(cover, manual, publish) {
  let stopped = false, image, objectUrl;
  async function load() {
    let src = cover;
    if (!src) return;
    if (src.startsWith('/offline-artwork/')) {
      const db = await import('./offline.js');
      src = await db.loadArtworkUrl(src);
    } else if (!/^(data:|blob:)/i.test(src)) {
      src = hiResCover(cover, 512);
      if (manual) {
        const hit = await globalThis.VelocityOfflineArtwork?.cached?.(src);
        const blob = await hit?.blob();
        if (!blob || stopped) return;
        src = objectUrl = URL.createObjectURL(blob);
      }
    }
    if (!src || stopped) return;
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
      if (!stopped && !manual && src !== cover && !cover.startsWith('/offline-artwork/')) image.src = cover;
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
