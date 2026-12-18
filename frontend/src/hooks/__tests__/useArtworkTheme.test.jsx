import React from 'react';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoverImg } from '../../components.jsx';
import { relativeLuminance } from '../../helpers.js';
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
  it('prefiere un motivo vivo a un fondo apagado de mayor superficie', () => {
    const area = (n, rgb) => Array(n).fill([...rgb,255]).flat();
    const field = [108,130,149];
    const ink = [235,34,81];
    const {ambient,colorGlow} = paletteFromPixels([...area(88,field),...area(12,ink)]);
    expect(ambient).toBe(paletteFromPixels(area(100,ink)).ambient);
    expect(colorGlow).toBeGreaterThan(1);
    expect(paletteFromPixels([...area(99,field),...area(1,ink)]).ambient)
      .toBe(paletteFromPixels(area(100,field)).ambient);
  });

  it('mantiene el matiz del detalle sobre gris y deja ganar a un campo claramente vivo', () => {
    const area = (n, rgb) => Array(n).fill([...rgb,255]).flat();
    const ink = [26,219,161];
    const accent = paletteFromPixels(area(100,ink)).ambient;
    expect(paletteFromPixels([...area(80,[162,161,161]),...area(20,ink)]).ambient).toBe(accent);
    expect(paletteFromPixels([...area(86,ink),...area(14,[255,0,0])]).ambient).toBe(accent);
  });
  describe('figuras y tipografía sobre fondos oscuros', () => {
    const area = (n, rgb) => Array(n).fill([...rgb,255]).flat();
    const channels = hex => hex.match(/[a-f0-9]{2}/gi).map(v => parseInt(v,16));
    const black = [4,4,4];

    it('recoge el azul iluminado entre sombras, espuma blanca y un detalle cálido', () => {
      const pixels = [
        ...area(61,black), ...area(16,[8,33,49]), ...area(8,[225,235,246]),
        ...area(7,[4,109,160]), ...area(6,[33,150,198]), ...area(2,[246,70,20]),
      ];
      const { ambient, accent } = paletteFromPixels(pixels);
      for (const hex of [ambient, accent]) {
        const [r,g,b] = channels(hex);
        expect(b).toBeGreaterThan(240);
        expect(g).toBeGreaterThan(125);
        expect(g).toBeLessThan(b - 30);
        expect(r).toBeLessThan(65);
      }
    });

    it('agrupa letras amarillas y reflejos dorados aunque predomine el negro', () => {
      const { ambient } = paletteFromPixels([
        ...area(53,black), ...area(7,[36,21,15]), ...area(14,[210,199,190]),
        ...area(12,[185,105,32]), ...area(8,[219,154,64]), ...area(6,[255,207,60]),
      ]);
      const [r,g,b] = channels(ambient);
      expect(r).toBeGreaterThan(240);
      expect(g).toBeGreaterThan(145);
      expect(g).toBeLessThan(210);
      expect(b).toBeLessThan(80);
    });

    it.each([
      ['rojas', [252,10,26]], ['amarillas', [255,224,10]], ['verdes', [0,240,30]],
      ['azules', [15,66,255]], ['violetas', [190,5,251]],
    ])('reconoce letras %s y protege el contraste de los controles', (_, ink) => {
      const expected = paletteFromPixels(area(1,ink));
      for (const bg of [black, [54,52,57], [5,28,61]]) {
        const palette = paletteFromPixels([...area(97,bg), ...area(3,ink)]);
        expect(palette.ambient).toBe(expected.ambient);
        const lum = hex => relativeLuminance(channels(hex)) + .05;
        expect(lum(palette.accent) / lum(palette.vars['--surf-2'])).toBeGreaterThanOrEqual(4.5);
        expect(lum(palette.accent2) / lum('#04060a')).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('descarta marcas minúsculas, píxeles transparentes y ruido tenue', () => {
      const neutral = paletteFromPixels(area(1,black));
      const field = area(99,black);
      expect(paletteFromPixels([...field,255,10,5,255])).toEqual(neutral);
      expect(paletteFromPixels([...field,...Array(50).fill([255,10,5,24]).flat()])).toEqual(neutral);
      expect(paletteFromPixels([...field,...area(20,[11,36,54])])).toEqual(neutral);
      expect(paletteFromPixels([...field,...area(20,[106,100,110])])).toEqual(neutral);
    });

    it('mantiene un fondo blanco con el mismo motivo que resalta sobre negro', () => {
      const mark = area(12,[6,133,230]);
      const on = bg => paletteFromPixels([...area(88,bg), ...mark]).ambient;
      expect(on(black)).toBe(paletteFromPixels(mark).ambient);
      expect(on([250,250,250])).toBe('#fafafa');
    });
  });

  it('suma azules cercanos del cielo por encima de nubes, sombras y un detalle naranja uniforme', () => {
    const area = (n, rgb) => Array(n).fill([...rgb,255]).flat();
    const pixels = [
      ...area(20,[69,182,240]), ...area(20,[69,150,240]), ...area(20,[69,122,240]),
      ...area(40,[248,250,255]), ...area(28,[250,125,25]), ...area(15,[0,6,16]),
    ];
    const {ambient,accent,accent2,vars} = paletteFromPixels(pixels);
    const rgb = hex => hex.match(/[a-f0-9]{2}/gi).map(v => parseInt(v,16));
    const [r,g,b] = rgb(ambient);
    expect(b).toBeGreaterThanOrEqual(245);
    expect(g).toBeGreaterThan(110);
    expect(g).toBeLessThan(172);
    expect(r).toBeLessThan(55);
    const contrast = (light,dark) => (relativeLuminance(rgb(light))+.05)/(relativeLuminance(rgb(dark))+.05);
    expect(contrast(accent,vars['--bg-0'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(accent,vars['--surf-2'])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(accent2,'#04060a')).toBeGreaterThanOrEqual(4.5);
  });

  it('respeta el blanco dominante aunque haya un escudo multicolor, y distingue blanco, gris y negro', () => {
    const surface = rgb => [...Array(70).fill([...rgb,255]), ...Array(16).fill(red), ...Array(14).fill(blue)].flat();
    const white = paletteFromPixels(surface([250,248,246]));
    const gray = paletteFromPixels(surface([142,142,142]));
    const black = paletteFromPixels(surface([4,4,4]));
    expect(white.ambient).toBe('#fafafa');
    expect(gray.ambient).toBe('#8e8e8e');
    expect(black.ambient).toBe('#404040');
    expect(white.accent).toBe('#fafafa');
    expect(white.vars['--bg-0']).not.toBe(black.vars['--bg-0']);
  });

  it('agrupa los rojos de ambos extremos del círculo cromático', () => {
    const { ambient } = paletteFromPixels([230,0,30,255, 230,30,0,255, 0,220,0,255]);
    expect(ambient.startsWith('#fa')).toBe(true);
  });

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

  it.each(['player','app'])('mantiene la paleta visible hasta que llega la siguiente en %s', mode => {
    const ctx = canvas();
    const { result, rerender } = renderHook(t => useArtworkTheme(t, pink, mode), { initialProps:track });
    act(() => result.current.onArtworkReady(image));
    const first = result.current.playerTheme;
    expect(first).not.toBe(pink);
    const check = expected => {
      expect(result.current.playerTheme).toBe(expected);
      expect(result.current.T).toBe(mode === 'app' ? expected : pink);
    };
    rerender({ id:'sin-portada' });
    check(first);
    rerender({ id:'b', cover:'blob:skipped' });
    const late = result.current.onArtworkReady;
    check(first);
    rerender({ id:'c', cover:'blob:target' });
    check(first);
    ctx.getImageData.mockReturnValueOnce({data:[20,200,10,255]});
    act(() => late(image));
    check(first);
    ctx.getImageData.mockReturnValueOnce({data:red});
    act(() => result.current.onArtworkReady(image));
    expect(result.current.playerTheme.accent).toBe(paletteFromPixels(red).accent);
    rerender(track);
    expect(result.current.playerTheme.accent).toBe(first.accent);
    expect(result.current.onArtworkReady).toBeUndefined();
    rerender(null);
    check(pink);
    rerender({ id:'d', cover:'blob:pending' });
    check(pink);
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
