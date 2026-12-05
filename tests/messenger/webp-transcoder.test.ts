import { describe, expect, it } from 'vitest';
import { encodeRgbaFramesToGif, isWebpBuffer } from '../../src/messenger/webp-transcoder.js';

describe('webp-transcoder (GIF89a encoder + WebP sniffer)', () => {
  it('sniffs WebP by RIFF....WEBP magic header or image/webp MIME type', () => {
    const validHeader = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x10, 0, 0, 0]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8X', 'ascii')
    ]);
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    expect(isWebpBuffer(validHeader)).toBe(true);
    expect(isWebpBuffer(pngHeader, 'image/webp; charset=binary')).toBe(true);
    expect(isWebpBuffer(pngHeader, 'image/png')).toBe(false);
  });

  it('encodes multi-frame RGBA buffers with alpha transparency into a valid looping GIF89a', () => {
    const width = 4;
    const height = 4;

    const makeFrame = (r: number, g: number, b: number): Uint8Array => {
      const rgba = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 4;
          const isBorder = x === 0 || y === 0;
          rgba[idx] = isBorder ? 0 : r;
          rgba[idx + 1] = isBorder ? 0 : g;
          rgba[idx + 2] = isBorder ? 0 : b;
          rgba[idx + 3] = isBorder ? 0 : 255;
        }
      }
      return rgba;
    };

    const gif = encodeRgbaFramesToGif(width, height, [
      { rgba: makeFrame(255, 0, 0), delayMs: 80 },
      { rgba: makeFrame(0, 120, 255), delayMs: 120 }
    ]);

    // GIF89a signature + NETSCAPE2.0 loop extension + GIF trailer byte 0x3b
    expect(gif.subarray(0, 6).toString('ascii')).toBe('GIF89a');
    expect(gif.includes(Buffer.from('NETSCAPE2.0', 'ascii'))).toBe(true);
    expect(gif[gif.length - 1]).toBe(0x3b);
    expect(gif.byteLength).toBeGreaterThan(40);
  });
});
