import { afterEach, expect, it, vi } from 'vitest';
import { encodeArtwork, loadAndroidArtwork } from '../androidArtwork.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function canvas() {
  const context = {
    drawImage: vi.fn(),
    getImageData: () => ({ data: new Uint8ClampedArray(Array(1024).fill([0, 120, 255, 255]).flat()) }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,YWJj');
  return { context, encode };
}

it('uses the central square and the same vivid palette, with a hard IPC size limit', () => {
  const { context, encode } = canvas();
  const image = { naturalWidth: 1280, naturalHeight: 720 };
  encode.mockReturnValueOnce('data:image/jpeg;base64,' + 'A'.repeat(130000));
  const artwork = encodeArtwork(image);
  expect(artwork.jpeg).toBe('YWJj');
  expect(artwork.color).toMatch(/^#00[0-9a-f]{2}fa$/);
  expect(context.drawImage).toHaveBeenLastCalledWith(image, 280, 0, 720, 720, 0, 0, 256, 256);
  encode.mockReturnValue('data:image/jpeg;base64,' + 'A'.repeat(130000));
  expect(encodeArtwork(image)).toBeNull();
});

it('ignores a stale cover after skip, supports inline art offline and tolerates an unreadable image', () => {
  const { encode } = canvas();
  const images = [];
  vi.stubGlobal('Image', class {
    constructor() { this.naturalWidth = this.naturalHeight = 512; images.push(this); }
    removeAttribute() {}
  });
  const publish = vi.fn();
  const cancel = loadAndroidArtwork('/img?u=first', false, publish);
  const late = images[0].onload;
  cancel();
  loadAndroidArtwork('data:image/png;base64,aGVsbG8=', true, publish);
  late();
  expect(publish).not.toHaveBeenCalled();
  images[1].onload();
  expect(publish).toHaveBeenCalledTimes(1);
  encode.mockImplementation(() => { throw Error('canvas blocked'); });
  expect(() => images[1].onload()).not.toThrow();
  expect(publish).toHaveBeenCalledTimes(1);
});

it('does not open remote images in manual offline mode on a cache miss', async () => {
  const image = vi.fn();
  vi.stubGlobal('Image', image);
  const cached = vi.fn(async () => null);
  vi.stubGlobal('VelocityOfflineArtwork', { cached });
  loadAndroidArtwork('/img?u=example', true, vi.fn());
  await Promise.resolve();
  expect(cached).toHaveBeenCalledTimes(1);
  expect(image).not.toHaveBeenCalled();
});
