import sharp from 'sharp';

export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 1200;
const MAX_INPUT_PIXELS = 40_000_000;

export class InvalidImage extends Error {
  constructor(public readonly reason: 'too_large' | 'unsupported_type' | 'corrupt') {
    super(reason);
  }
}

export interface ProcessedImage {
  readonly data: Buffer;
  readonly mimeType: 'image/webp';
  readonly width: number;
  readonly height: number;
  readonly byteSize: number;
}

/** Detects the real format from magic bytes; the declared Content-Type is never trusted. */
export function sniffImageType(data: Buffer): 'jpeg' | 'png' | 'webp' | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'png';
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP')
    return 'webp';
  return null;
}

/**
 * Re-encodes an uploaded photo: fixes orientation, bounds its size, drops all metadata
 * (EXIF/GPS) and outputs WebP, so the stored bytes never are the bytes the client sent.
 */
export async function processProductImage(
  input: Buffer,
  options: { maxSide?: number; quality?: number; maxInputBytes?: number } = {},
): Promise<ProcessedImage> {
  const maxSide = options.maxSide ?? MAX_IMAGE_SIDE;
  if (input.length === 0 || input.length > (options.maxInputBytes ?? MAX_UPLOAD_BYTES))
    throw new InvalidImage('too_large');
  const type = sniffImageType(input);
  if (!type) throw new InvalidImage('unsupported_type');
  try {
    const pipeline = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', animated: false })
      .rotate()
      .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .webp({ quality: options.quality ?? 82, effort: 4 });
    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    if (data.length > MAX_UPLOAD_BYTES) throw new InvalidImage('too_large');
    return { data, mimeType: 'image/webp', width: info.width, height: info.height, byteSize: data.length };
  } catch (error) {
    if (error instanceof InvalidImage) throw error;
    throw new InvalidImage('corrupt');
  }
}
