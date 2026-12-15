import { useCallback, useMemo, useRef, useState } from 'react';
import { bestCoverFor } from '../catalog.js';
import { tintedVars } from '../helpers.js';
import { FALLBACK_COVER } from '../constants.js';

export const artworkMode = value => value === 'app' || value === 'static' ? value : 'player';
const toHex = rgb => '#' + rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('');

// Keep bright text and the dark glyphs on filled controls legible, even on navy covers.
function brighten(rgb, target) {
  const linear = c => c <= 10 ? c / 3294.6 : ((c / 255 + .055) / 1.055) ** 2.4;
  for (let step = 0; step <= 20; step++) {
    const color = rgb.map(c => c + (255 - c) * step / 20);
    const [r, g, b] = color.map(linear);
    if (.2126 * r + .7152 * g + .0722 * b >= target) return toHex(color);
  }
  return '#ffffff';
}

export function paletteFromPixels(data) {
  // Count coverage by hue, grouping shadows and highlights of the same color.
  // Transparent edges do not vote. Ignore tiny colored logos on grayscale art.
  const groups = Array.from({ length: 24 }, () => ({ weight:0, r:0, g:0, b:0 }));
  let coverage = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2], alpha = data[i + 3] / 255;
    if (alpha < .25) continue;
    coverage += alpha;
    const peak = Math.max(r, g, b), range = peak - Math.min(r, g, b);
    if (range < 16 || peak < 30) continue;
    const hue = peak === r ? (g - b) / range
      : peak === g ? 2 + (b - r) / range : 4 + (r - g) / range;
    const group = groups[(Math.round(hue * 4) + 24) % 24];
    group.weight += alpha;
    group.r += r * alpha;
    group.g += g * alpha;
    group.b += b * alpha;
  }
  if (!coverage) return null;
  const best = groups.reduce((winner, group) => group.weight > winner.weight ? group : winner);
  const rgb = best.weight < coverage * .04 ? [139, 148, 161]
    : [best.r, best.g, best.b].map(c => c / best.weight);
  const scale = 205 / Math.max(...rgb);
  const light = rgb.map(c => c * scale);
  const ambient = toHex(light);
  return { ambient, accent:brighten(light, .38), accent2:brighten(light, .25), vars:tintedVars(ambient) };
}

function sampleArtwork(image) {
  try {
    const canvas = document.createElement('canvas');
    const size = 32;
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently:true });
    // Match object-fit:cover. A video thumbnail may have black side bars.
    const w = image.naturalWidth, h = image.naturalHeight, side = Math.min(w, h);
    ctx.drawImage(image, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
    return paletteFromPixels(ctx.getImageData(0, 0, size, size).data);
  } catch {
    // Cross-origin image or unavailable canvas. Keep the saved theme.
    return null;
  }
}

export function useArtworkTheme(track, base, preference) {
  const mode = artworkMode(preference);
  const src = track && mode !== 'static' ? bestCoverFor(track.id, track.cover) : '';
  const [colors, setColors] = useState(() => new Map());
  const lastSample = useRef(null);
  const palette = colors.get(src);
  const sample = useCallback(image => {
    if (!src || src === FALLBACK_COVER || lastSample.current === src) return;
    const value = sampleArtwork(image);
    if (!value) return;
    lastSample.current = src;
    setColors(previous => {
      // Bound memory for URL keys, and retain at most one inline image.
      const next = new Map(previous);
      for (const key of next.keys()) if (key.length > 2048) next.delete(key);
      next.set(src, value);
      if (next.size > 48) next.delete(next.keys().next().value);
      return next;
    });
  }, [src]);
  const playerTheme = useMemo(() => palette ? { ...base, ...palette } : base, [base, palette]);
  return {
    mode, playerTheme, T:mode === 'app' ? playerTheme : base,
    onArtworkReady:src && !palette ? sample : undefined,
  };
}
