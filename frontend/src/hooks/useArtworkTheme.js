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

const hueGroups = () => Array.from({ length: 36 }, () => ({ weight:0, r:0, g:0, b:0 }));

function addHue(groups, r, g, b, peak, range, weight, area = 0) {
  const hue = peak === r ? (g - b) / range
    : peak === g ? 2 + (b - r) / range : 4 + (r - g) / range;
  const group = groups[(Math.round(hue * 6) + 36) % 36];
  group.weight += weight;
  group.area = (group.area || 0) + area;
  group.r += r * weight;
  group.g += g * weight;
  group.b += b * weight;
}

function strongestHue(groups) {
  // Pool adjacent hues so shadows and highlights vote together. Red wraps around zero.
  return groups.reduce((winner, group, i) => {
    const left = groups[(i + 35) % 36], right = groups[(i + 1) % 36];
    const weight = group.weight + left.weight + right.weight;
    if (weight <= winner.weight) return winner;
    const rgb = ['r','g','b'].map(k => (group[k] + left[k] + right[k]) / weight);
    return { weight, rgb, area:(left.area || 0) + (group.area || 0) + (right.area || 0) };
  }, { weight:0 });
}

// On a dark field a title or a lit subject can identify the cover even when
// it occupies little space. Require separation from the actual shadow level.
function darkForeground(data, coverage, shadowLevel) {
  const groups = hueGroups();
  const minPeak = Math.max(80, shadowLevel + 48);
  let vivid = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2], alpha = data[i + 3] / 255;
    const peak = Math.max(r, g, b), range = peak - Math.min(r, g, b);
    if (alpha < .25 || peak < minPeak || range < 48 || range / peak < .4) continue;
    vivid += alpha;
    addHue(groups, r, g, b, peak, range, alpha);
  }
  const { weight, rgb } = strongestHue(groups);
  // A single pixel or competing hues cannot establish a foreground.
  if (weight < 2 || weight < .6 * vivid) return null;
  // A pure hue needs 2% coverage, a less saturated one proportionally more.
  const chroma = (Math.max(...rgb) - Math.min(...rgb)) / 255;
  return weight * chroma >= .02 * coverage ? rgb : null;
}

export function paletteFromPixels(data) {
  const groups = hueGroups();
  const salient = hueGroups();
  let vividWeight = 0;
  let coverage = 0, whites = 0, blacks = 0, grays = 0, graySum = 0;
  let dark = 0, darkSum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2], alpha = data[i + 3] / 255;
    if (alpha < .25) continue;
    coverage += alpha;
    const peak = Math.max(r, g, b), range = peak - Math.min(r, g, b);
    if (peak < 100) { dark += alpha; darkSum += alpha * peak; }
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
    const weight = alpha * (.62 + .38 * saturation) * Math.min(1, peak / 100);
    addHue(groups, r, g, b, peak, range, weight);
    // Compare chromatic contrast against a neutral of equal brightness.
    // Low-chroma backgrounds and dark shadows contribute little. Pool hue
    // neighbours before measuring support, so a gradient can beat a flat patch.
    if (range >= 42 && peak >= 90) {
      const strength = alpha * (range / 255) ** 1.55 * (.4 + .6 * saturation);
      vividWeight += strength;
      addHue(salient, r, g, b, peak, range, strength, alpha);
    }
  }
  if (!coverage) return null;
  const best = strongestHue(groups);
  const foreground = dark >= .5 * coverage ? darkForeground(data, coverage, darkSum / dark) : null;
  const neutral = Math.max(whites, grays, blacks);
  const neutralWins = neutral >= coverage * .4 && neutral > best.weight;
  const detail = strongestHue(salient);
  // Keep clearly monochrome artwork and multicolour crests on white neutral.
  const supported = detail.area >= Math.max(2, .035 * coverage) && detail.weight >= .022 * coverage;
  const chromaticArea = coverage - whites - grays - blacks;
  const distinct = !neutralWins || (neutral < .85 * coverage && detail.weight >= .6 * vividWeight
    && detail.area >= .6 * chromaticArea);
  const color = supported && distinct ? detail.rgb
    : foreground || (!neutralWins && best.weight >= coverage * .04 ? best.rgb : null);
  let light;
  if (!color) {
    const shade = whites === neutral ? 250 : blacks === neutral ? 64 : Math.max(96, graySum / grays);
    light = [shade, shade, shade];
  } else {
    const peak = Math.max(...color), floor = Math.min(...color);
    // Preserve hue, restoring chroma before lifting text for legibility.
    const saturation = 1 - floor / peak;
    const chroma = 250 * Math.min(1, saturation * (1 + .62 * (1 - saturation)));
    light = color.map(c => 250 - chroma * (peak - c) / (peak - floor));
  }
  const ambient = toHex(light);
  const vars = { ...tintedVars(ambient), '--txt-2':'#b2becd', '--txt-3':'#a4afc0' };
  // Small labels also appear on tinted cards. Keep the full saturation of
  // the ambient layer and adjust foreground brightness for the lightest card.
  const surface = vars['--surf-2'].match(/[a-f0-9]{2}/gi).map(v => parseInt(v, 16));
  const accent = brighten(light, Math.max(.32, 4.6 * (relativeLuminance(surface) + .05) - .05));
  const accent2 = brighten(light.map(c => c * .85), .235);
  // Bright yellows need less opacity behind white type than reds and blues.
  const colorGlow = color ? Math.min(1.48, .95 / Math.sqrt(relativeLuminance(light) + .08)) : 1;
  return { ambient, accent, accent2, vars, colorGlow };
}

export function sampleArtwork(image) {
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
