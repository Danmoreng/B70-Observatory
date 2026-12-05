import { QWEN4_XE_SERVE } from '@observatory/contracts';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { normalizeXeServeImages } from '../../src/gateway/xe-serve-images.js';

it('converts an inline WebP tool result for XE Serve and leaves other parts intact', async () => {
  const webp = await sharp({
    create: { width: 96, height: 64, channels: 4, background: '#99bbaacc' },
  })
    .webp()
    .toBuffer();
  const url = 'data:image/webp;base64,' + webp.toString('base64');
  const body = {
    model: QWEN4_XE_SERVE,
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Describe the rendered image.' }] },
      {
        role: 'tool',
        content: [
          { type: 'image_url', image_url: { url, detail: 'high' } },
          { type: 'image_url', image_url: { url: 'https://example.test/portable.webp' } },
        ],
      },
    ],
  };
  const unchanged = structuredClone(body);
  await expect(normalizeXeServeImages({ ...unchanged, model: 'Qwen4-35B-A3B' })).resolves.toBe(
    false
  );
  expect(unchanged).toEqual(body);

  await expect(normalizeXeServeImages(body)).resolves.toBe(true);
  expect(body.messages[0]).toEqual(unchanged.messages[0]);
  expect(body.messages[1]?.content[1]).toEqual(unchanged.messages[1]?.content[1]);
  const part = body.messages[1]?.content[0];
  if (!part || !('image_url' in part) || !part.image_url)
    throw new Error('Expected the converted image part');
  const converted = part.image_url;
  expect(converted.detail).toBe('high');
  expect(converted.url).toMatch(/^data:image\/jpeg;base64,/);
  expect(await sharp(Buffer.from(converted.url.split(',')[1]!, 'base64')).metadata()).toMatchObject(
    { format: 'jpeg', width: 96, height: 64, hasAlpha: false }
  );
  await expect(normalizeXeServeImages(body)).resolves.toBe(false);
});

it('rejects malformed WebP as a client request error', async () => {
  await expect(
    normalizeXeServeImages({
      model: QWEN4_XE_SERVE,
      messages: [
        { content: [{ type: 'image_url', image_url: { url: 'data:image/webp;base64,AAAA' } }] },
      ],
    })
  ).rejects.toMatchObject({ httpStatus: 400, code: 'invalid_request_body' });
});
