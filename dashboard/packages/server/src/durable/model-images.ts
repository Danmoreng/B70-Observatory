import { createHash } from 'node:crypto';
import type { Context, ImageContent, TextContent } from '@earendil-works/pi-ai';
import sharp from 'sharp';
import { xeServeWebpToJpeg } from '../gateway/xe-serve-images.js';

const MAX_IMAGES = 32;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_PREVIEWS = 64;
const MAX_CACHED_PREVIEW_BYTES = 512 * 1024;

/** Project the newest images into the model request without editing the saved transcript. */
export function createModelImageProjection(xeServe: boolean) {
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

  return async function project<T extends Context>(context: T, signal?: AbortSignal): Promise<T> {
    const messages = context.messages.slice();
    let imagesLeft = MAX_IMAGES;
    let bytesLeft = MAX_IMAGE_BYTES;
    let changed = false;
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (
        (message.role !== 'user' && message.role !== 'toolResult') ||
        typeof message.content === 'string'
      )
        continue;
      const screenshotTool =
        message.role === 'toolResult' && /^(browser|desktop)_/.test(message.toolName);
      const content: (TextContent | ImageContent)[] = [];
      let updated = false;
      for (const part of message.content.slice().reverse()) {
        if (part.type !== 'image') {
          content.push(part);
          continue;
        }
        signal?.throwIfAborted();
        if (imagesLeft === 0 || bytesLeft === 0) {
          updated = true;
          continue;
        }
        const screenshot = screenshotTool && part.mimeType === 'image/png';
        const data =
          screenshot || (xeServe && part.mimeType === 'image/webp')
            ? await preview(part, screenshot)
            : undefined;
        const image = data ? { ...part, mimeType: 'image/jpeg', data } : part;
        if (image.data.length > bytesLeft) {
          updated = true;
          continue;
        }
        content.push(image);
        imagesLeft--;
        bytesLeft -= image.data.length;
        updated ||= image !== part;
      }
      if (updated) {
        changed = true;
        messages[index] = {
          ...message,
          content: content.length
            ? content.reverse()
            : [{ type: 'text', text: '[Earlier image omitted from model context]' }],
        };
      }
    }
    signal?.throwIfAborted();
    return changed ? { ...context, messages } : context;
  };
}
