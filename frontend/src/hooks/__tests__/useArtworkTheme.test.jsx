import React from 'react';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoverImg } from '../../components.jsx';
import { FALLBACK_COVER, THEMES } from '../../constants.js';
import { paletteFromPixels, useArtworkTheme } from '../useArtworkTheme.js';

const pink = THEMES.neonPink;
const red = [180, 23, 15, 255];
const blue = [8, 18, 83, 255];
const track = { id:'item', cover:'/offline-artwork/a' };
const image = { naturalWidth:120, naturalHeight:80 };
function canvas() {
  const context = {
    drawImage:vi.fn(),
    getImageData:vi.fn().mockReturnValue({ data:blue }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
  return context;
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Color de la carátula', () => {
  it('agrupa tonos por superficie y descarta el píxel más saturado y los bordes transparentes', () => {
    const dark = paletteFromPixels(blue);
    const mixed = paletteFromPixels([...blue, ...blue, 255, 0, 0, 255, 255, 0, 0, 0]);
    expect(mixed).toEqual(dark);
    const [r,g,b] = dark.accent.match(/[a-f0-9]{2}/gi).map(v => parseInt(v, 16));
    expect(b).toBeGreaterThan(r);
    const [lr, lg, lb] = [r,g,b].map(c => ((c / 255 + .055) / 1.055) ** 2.4);
    expect((.2126 * lr + .7152 * lg + .0722 * lb + .05) / .053).toBeGreaterThan(6);
  });

  it('conserva una paleta neutra para fotos monocromas e ignora imágenes vacías', () => {
    expect(paletteFromPixels([1,2,3,0])).toBeNull();
    const gray = Array(50).fill([100,100,100,255]).flat();
    expect(paletteFromPixels([...gray, ...red])).toEqual(paletteFromPixels(gray));
  });

  it('mantiene el acento guardado, reutiliza la muestra sin descargar y desactiva el cálculo en Fijo', () => {
    const ctx = canvas();
    const { result, rerender } = renderHook(mode => useArtworkTheme(track, pink, mode), { initialProps:'static' });
    expect(result.current.onArtworkReady).toBeUndefined();
    expect(result.current.playerTheme).toBe(pink);
    rerender('player');
    const ready = result.current.onArtworkReady;
    act(() => { ready(image); ready(image); });
    const derived = result.current.playerTheme;
    expect(derived.accent).not.toBe(pink.accent);
    expect(result.current.T).toBe(pink);
    rerender('app');
    expect(result.current.T).toBe(derived);
    rerender('static');
    expect(result.current.T).toBe(pink);
    rerender('app');
    expect(result.current.T.accent).toBe(derived.accent);
    expect(ctx.drawImage).toHaveBeenCalledWith(image, 20, 0, 80, 80, 0, 0, 32, 32);
    expect(ctx.getImageData).toHaveBeenCalledTimes(1);
  });

  it('una carátula tardía no puede cambiar el color de la canción actual', () => {
    const ctx = canvas();
    const { result, rerender } = renderHook(t => useArtworkTheme(t, pink, 'app'), { initialProps:track });
    const first = result.current.onArtworkReady;
    rerender({ ...track, cover:'blob:local-b' });
    act(() => result.current.onArtworkReady(image));
    const current = result.current.T;
    ctx.getImageData.mockReturnValue({ data:red });
    act(() => first(image));
    expect(result.current.T).toBe(current);
    rerender(track);
    expect(result.current.T.accent).not.toBe(current.accent);
    rerender(null);
    expect(result.current.T).toBe(pink);
  });

  it('mantiene el tema y permite un segundo intento si el navegador bloquea el canvas', () => {
    canvas().getImageData.mockImplementationOnce(() => { throw new Error('SecurityError'); });
    const { result } = renderHook(() => useArtworkTheme(track, pink, 'app'));
    act(() => result.current.onArtworkReady(image));
    expect(result.current.T).toBe(pink);
    act(() => result.current.onArtworkReady(image));
    expect(result.current.T).not.toBe(pink);
  });

  it('reutiliza el elemento visible y omite la portada genérica', () => {
    const ready = vi.fn();
    const { container, rerender } = render(<CoverImg src={FALLBACK_COVER} onArtworkReady={ready} />);
    fireEvent.load(container.querySelector('img'));
    expect(ready).not.toHaveBeenCalled();
    rerender(<CoverImg src="blob:album" onArtworkReady={ready} />);
    const node = container.querySelector('img');
    fireEvent.load(node);
    expect(ready).toHaveBeenCalledWith(node);
  });
});
