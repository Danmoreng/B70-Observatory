import { createHash } from 'node:crypto';
import type { Context, ImageContent } from '@earendil-works/pi-ai';
import sharp from 'sharp';
import { xeServeWebpToJpeg } from '../gateway/xe-serve-images.js';

const MAX_CACHED_PREVIEWS = 64;
const MAX_CACHED_PREVIEW_BYTES = 512 * 1024;

/** Encode model previews without editing the saved transcript or changing pixel coordinates. */
export function createModelImageEncoder() {
  const previews = new Map<string, Promise<string | undefined>>();

  function preview(image: ImageContent, screenshot: boolean): Promise<string | undefined> {
    const key = createHash('sha256').update(image.mimeType).update(image.data).digest('hex');
    const cached = previews.get(key);
    if (cached) return cached;

    const encode = async () => {
      if (!screenshot) return xeServeWebpToJpeg(image.data);
      // Full resolution preserves the pixel coordinates used by the desktop tools.
      const jpeg = await sharp(Buffer.from(image.data, 'base64'), {
        limitInputPixels: 32 * 1024 * 1024,
      })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 88, chromaSubsampling: '4:4:4' })
        .toBuffer();
      const data = jpeg.toString('base64');
      return data.length < image.data.length ? data : undefined;
    };
    const pending = encode()
      .catch(() => undefined)
      .then((data) => {
        if (data && data.length > MAX_CACHED_PREVIEW_BYTES && previews.get(key) === pending)
          previews.delete(key);
        return data;
      });
    previews.set(key, pending);
    if (previews.size > MAX_CACHED_PREVIEWS) previews.delete(previews.keys().next().value!);
    return pending;
  }

  return async (image: ImageContent, screenshotTool: boolean, xeServe: boolean) => {
    const screenshot = screenshotTool && image.mimeType === 'image/png';
    const data =
      screenshot || (xeServe && image.mimeType === 'image/webp')
        ? await preview(image, screenshot)
        : undefined;
    return data ? { ...image, mimeType: 'image/jpeg', data } : image;
  };
}

export function isScreenshotTool(name: string) {
  return /^(browser|desktop)_/.test(name);
}

export function createModelImageProjection(xeServe: boolean) {
  const encode = createModelImageEncoder();
  return async function project<T extends Context>(context: T, signal?: AbortSignal): Promise<T> {
    const messages = context.messages.slice();
    let changed = false;
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!;
      if (
        (message.role !== 'user' && message.role !== 'toolResult') ||
        typeof message.content === 'string'
      )
        continue;
      const screenshotTool = message.role === 'toolResult' && isScreenshotTool(message.toolName);
      const content = message.content.slice();
      let updated = false;
      for (const [partIndex, part] of message.content.entries()) {
        if (part.type !== 'image') continue;
        signal?.throwIfAborted();
        const image = await encode(part, screenshotTool, xeServe);
        content[partIndex] = image;
        updated ||= image !== part;
      }
      if (updated) {
        changed = true;
        messages[index] = { ...message, content };
      }
    }
    signal?.throwIfAborted();
    return changed ? { ...context, messages } : context;
  };
}
