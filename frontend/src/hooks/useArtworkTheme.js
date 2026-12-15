import { useCallback, useMemo, useRef, useState } from 'react';
import { bestCoverFor } from '../catalog.js';
import { relativeLuminance, tintedVars } from '../helpers.js';
import { FALLBACK_COVER } from '../constants.js';

export const artworkMode = value => value === 'app' || value === 'static' ? value : 'player';
const toHex = rgb => '#' + rgb.map(c => Math.round(c).toString(16).padStart(2, '0')).join('');

// Keep bright text and the dark glyphs on filled controls legible, even on navy covers.
function brighten(rgb, target) {
  if (relativeLuminance(rgb) >= target) return toHex(rgb);
  // Add only the minimum white needed at the original hue.
  let lo = 0, hi = 1;
  const mix = a => rgb.map(c => c + (255 - c) * a);
  for (let step = 0; step < 8; step++) {
    const mid = (hi + lo) / 2;
    if (relativeLuminance(mix(mid)) >= target) hi = mid;
    else lo = mid;
  }
  return toHex(mix(hi));
}

export function paletteFromPixels(data) {
  // Count coverage by hue, grouping shadows and highlights of the same color.
  // Transparent edges do not vote. Ignore tiny colored logos on grayscale art.
  const groups = Array.from({ length: 36 }, () => ({ weight:0, r:0, g:0, b:0 }));
  let coverage = 0, whites = 0, blacks = 0, grays = 0, graySum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2], alpha = data[i + 3] / 255;
    if (alpha < .25) continue;
    coverage += alpha;
    const peak = Math.max(r, g, b), range = peak - Math.min(r, g, b);
    // White space is part of the composition. Count it separately from dark
    // shadows and middle grays so a small colorful crest cannot repaint it.
    if (peak >= 214 && range <= 32) { whites += alpha; continue; }
    if (peak < 30) { blacks += alpha; continue; }
    const saturation = range / peak;
    if (range < 16 || saturation < .12) {
      grays += alpha;
      graySum += alpha * (r + g + b) / 3;
      continue;
    }
    const hue = peak === r ? (g - b) / range
      : peak === g ? 2 + (b - r) / range : 4 + (r - g) / range;
    const group = groups[(Math.round(hue * 6) + 36) % 36];
    const weight = alpha * (.62 + .38 * saturation) * Math.min(1, peak / 100);
    group.weight += weight;
    group.r += r * weight;
    group.g += g * weight;
    group.b += b * weight;
  }
  if (!coverage) return null;
  // Pool adjacent hues before choosing the winner so a sky gradient can
  // outweigh a smaller, uniformly colored object. Red wraps around zero.
  const best = groups.reduce((winner, group, i) => {
    const left = groups[(i + 35) % 36], right = groups[(i + 1) % 36];
    const weight = group.weight + left.weight + right.weight;
    if (weight <= winner.weight) return winner;
    const rgb = ['r','g','b'].map(k => (group[k] + left[k] + right[k]) / weight);
    return { weight, rgb };
  }, { weight:0 });
  const neutral = Math.max(whites, grays, blacks);
  const neutralWins = neutral >= coverage * .4 && neutral > best.weight;
  let light;
  if (neutralWins || best.weight < coverage * .04) {
    const shade = whites === neutral ? 250 : blacks === neutral ? 64 : Math.max(96, graySum / grays);
    light = [shade, shade, shade];
  } else {
    const peak = Math.max(...best.rgb), floor = Math.min(...best.rgb);
    // Preserve hue, restoring chroma before lifting text for legibility.
    const chroma = 250 * (1 - .64 * floor / peak);
    light = best.rgb.map(c => 250 - chroma * (peak - c) / (peak - floor));
  }
  const ambient = toHex(light);
  const vars = { ...tintedVars(ambient), '--txt-2':'#b2becd', '--txt-3':'#a4afc0' };
  // Small labels also appear on tinted cards. Keep the full saturation of
  // the ambient layer and adjust foreground brightness for the lightest card.
  const surface = vars['--surf-2'].match(/[a-f0-9]{2}/gi).map(v => parseInt(v, 16));
  const accent = brighten(light, Math.max(.32, 4.6 * (relativeLuminance(surface) + .05) - .05));
  const accent2 = brighten(light.map(c => c * .85), .235);
  return { ambient, accent, accent2, vars };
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
    // Keep the last displayed palette if this image is unreadable.
    return null;
  }
}

export function useArtworkTheme(track, base, preference) {
  const mode = artworkMode(preference);
  const src = track && mode !== 'static' ? bestCoverFor(track.id, track.cover) : '';
  const [colors, setColors] = useState(() => new Map());
  const lastSample = useRef(null);
  const current = colors.get(src);
  // Only a palette selected for display can become the next fallback. A late
  // image from a skipped track can enter the cache without taking over the UI.
  const [lastDisplayed, setLastDisplayed] = useState(null);
  const palette = track && mode !== 'static' ? current || lastDisplayed : null;
  if (palette !== lastDisplayed) setLastDisplayed(palette);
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
    onArtworkReady:src && !current ? sample : undefined,
  };
}
