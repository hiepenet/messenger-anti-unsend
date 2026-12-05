import * as gifencModule from 'gifenc';

type GifencExports = {
  GIFEncoder: typeof gifencModule.GIFEncoder;
  quantize: typeof gifencModule.quantize;
  applyPalette: typeof gifencModule.applyPalette;
};

const resolvedGifenc: GifencExports =
  typeof gifencModule.GIFEncoder === 'function'
    ? gifencModule
    : ((gifencModule as unknown as { default: GifencExports }).default ?? gifencModule);

const { GIFEncoder, quantize, applyPalette } = resolvedGifenc;

export interface DecodedRgbaFrame {
  rgba: Uint8Array;
  delayMs: number;
}

export interface BrowserDecodedWebpResult {
  kind: 'png' | 'jpeg' | 'rgba-frames';
  width: number;
  height: number;
  imageBase64?: string;
  frames?: Array<{ rgbaBase64: string; delayMs: number }>;
}

export function isWebpBuffer(bytes: Buffer, mimeType?: string): boolean {
  const normalizedMime = (mimeType ?? '').split(';')[0].trim().toLowerCase();
  if (normalizedMime === 'image/webp') {
    return true;
  }
  return (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

export function encodeRgbaFramesToGif(
  width: number,
  height: number,
  frames: DecodedRgbaFrame[]
): Buffer {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid GIF dimensions');
  }
  if (!frames || frames.length === 0) {
    throw new Error('At least one RGBA frame is required');
  }

  const expectedByteLen = width * height * 4;
  const gif = GIFEncoder();

  for (const frame of frames) {
    if (frame.rgba.byteLength !== expectedByteLen) {
      throw new Error(
        `Frame byte length mismatch: expected ${expectedByteLen}, got ${frame.rgba.byteLength}`
      );
    }

    const palette = quantize(frame.rgba, 256, {
      format: 'rgba4444',
      oneBitAlpha: true
    });
    const indexed = applyPalette(frame.rgba, palette, 'rgba4444');
    const transparentIndex = palette.findIndex((c) => c.length >= 4 && c[3] === 0);
    const hasTransparent = transparentIndex >= 0;
    const delayMs = Math.max(20, Math.min(5000, Math.round(frame.delayMs || 80)));

    gif.writeFrame(indexed, width, height, {
      palette,
      delay: delayMs,
      repeat: 0,
      transparent: hasTransparent,
      transparentIndex: hasTransparent ? transparentIndex : 0,
      dispose: hasTransparent ? 2 : -1
    });
  }

  gif.finish();
  return Buffer.from(gif.bytes());
}
