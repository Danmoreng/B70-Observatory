import { QWEN4_XE_SERVE } from '@observatory/contracts';
import sharp from 'sharp';
import { GatewayError } from './errors.js';

const webpPrefix = 'data:image/webp;base64,';

export async function xeServeWebpToJpeg(data: string): Promise<string> {
  const webp = Buffer.from(data, 'base64');
  if (webp.toString('ascii', 0, 4) !== 'RIFF' || webp.toString('ascii', 8, 12) !== 'WEBP')
    throw new Error('Invalid WebP signature');
  const jpeg = await sharp(webp, { limitInputPixels: 16 * 1024 * 1024 })
    .rotate()
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90 })
    .toBuffer();
  return jpeg.toString('base64');
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** XE Serve can consume JPEG previews. Keep stored images and other engines' inputs intact. */
export async function normalizeXeServeImages(body: Record<string, unknown>): Promise<boolean> {
  if (body.model !== QWEN4_XE_SERVE || !Array.isArray(body.messages)) return false;
  const converted = new Map<string, string>();
  for (const message of body.messages) {
    const content = record(message)?.content;
    if (!Array.isArray(content)) continue;
    for (const value of content) {
      const part = record(value);
      if (part?.type !== 'image_url') continue;
      const image = record(part.image_url);
      const url = image?.url;
      if (!image || typeof url !== 'string' || !url.startsWith(webpPrefix)) continue;
      let jpeg = converted.get(url);
      if (!jpeg) {
        try {
          jpeg =
            'data:image/jpeg;base64,' + (await xeServeWebpToJpeg(url.slice(webpPrefix.length)));
          converted.set(url, jpeg);
        } catch {
          throw new GatewayError(
            'invalid_request_body',
            400,
            'Invalid WebP image in XE Serve input.'
          );
        }
      }
      image.url = jpeg;
    }
  }
  return converted.size > 0;
}
