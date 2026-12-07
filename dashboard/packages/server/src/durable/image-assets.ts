import sharp from 'sharp';
import { validateAgentImage } from '@observatory/runner';

async function webpVariant(original: Buffer, edge: number, quality: number) {
  const { data, info } = await sharp(original, { limitInputPixels: 32 * 1024 * 1024 })
    .rotate()
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .webp({ quality, effort: 4 })
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, bytes: data.length };
}

export async function createImagePreview(original: Buffer) {
  const preview = await webpVariant(original, 1200, 78);
  const validation = validateAgentImage('image/webp', preview.data);
  if (!validation.ok) throw new Error('Image preview invalid: ' + validation.reason);
  return preview;
}

/** CPU-only derivatives: keep the original while bounding model input and web payloads. */
export async function createImageAssets(original: Buffer) {
  const preview = await createImagePreview(original);
  const web = await webpVariant(original, 1920, 82);
  return { preview, web };
}
