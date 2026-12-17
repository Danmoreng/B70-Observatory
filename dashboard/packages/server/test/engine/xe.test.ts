import { describe, it, expect, vi, afterEach } from 'vitest';
import Fastify from 'fastify';
import { XeImages, xeRequest } from '../../src/engine/xe-images.js';
import { ImageInputSchema } from '../../src/engine/image-contract.js';
import { GpuScheduler } from '../../src/engine/gpu-scheduler.js';
import { EngineModes } from '../../src/engine/mode-controller.js';
import { createXeStudio } from '../../src/engine/xe-studio.js';
import { png } from './image-fixture.js';

const base = { key: 'a'.repeat(64), prompt: 'A blue poster' };
const id = 'c'.repeat(32);
const label = { type: 'text', desc: 'big white title', text: 'Sky', bbox: [20, 50, 180, 950] };
const layout = { style: 'art_style', art_style: 'linocut', elements: [label] };
afterEach(() => vi.useRealTimers());
describe('XE Imagen', () => {
  it('passes prompt or structured layout and saves editable Studio recipes', () => {
    const plain = xeRequest(ImageInputSchema.parse(base), 0);
    expect(plain).toMatchObject({ model: 'ideogram', prompt: base.prompt, seed: '0' });
    expect(plain).not.toHaveProperty('structured');
    const data = xeRequest(ImageInputSchema.parse({ ...base, layout }), 10);
    expect(data).not.toHaveProperty('prompt');
    expect(data).toMatchObject({
      structured: { ...layout, high_level_description: base.prompt },
      studio: { structured: true, layout: { elements: [{ ...label, color_palette: [] }] } },
    });
  });
  it.each([
    { elements: [{ ...label, bbox: [0, 0, 1001, 500] }] },
    { elements: [{ ...label, bbox: [0, 100, 100, 25] }] },
    { elements: [{ ...label, type: 'obj' }] },
    { elements: [{ ...label, text: '' }] },
    { style: 'photo', art_style: 'oil' },
    { color_palette: ['#123'] },
    { url: 'http://here' },
  ])('rejects invalid layout %o', (bad) => {
    expect(ImageInputSchema.safeParse({ ...base, layout: bad }).success).toBe(false);
  });
  it('resumes a submitted render by ID without submitting twice', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith('.png')
        ? new Response(new Uint8Array(png(64, 64)))
        : Response.json({ state: 'complete' })
    );
    const result = await new XeImages('http://127.0.0.1:8147', fetcher).render(
      {
        id,
        input: ImageInputSchema.parse(base),
        seed: 1,
        submitted: true,
        promptId: id,
        submittedAs: vi.fn(),
        progress: vi.fn(),
      },
      new AbortController().signal
    );
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/v1/images/' + id,
      '/v1/images/' + id + '.png',
    ]);
    expect(result.preview.toString('ascii', 8, 12)).toBe('WEBP');
  });
  it('admits further Studio requests while rendering and holds the GPU through the last batch job', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T11:00:00+01:00'));
    const image = vi.fn(async () => {});
    const text = vi.fn(async () => {});
    const gpu = new GpuScheduler({ image, text });
    const modes = new EngineModes(undefined, gpu);
    vi.spyOn(modes, 'allowsImages').mockReturnValue(true);
    const ids = ['a', 'b', 'c', 'd'].map((c) => c.repeat(32));
    const xe = new XeImages('http://127.0.0.1:8147');
    const responses = [{ id: ids[0] }, { jobs: [{ id: ids[1] }, { id: ids[2] }] }, { id: ids[3] }];
    const request = vi
      .spyOn(xe, 'request')
      .mockImplementation(async () =>
        responses.length
          ? Response.json(responses.shift(), { status: 202 })
          : Response.json({ error: 'Queue full' }, { status: 429 })
      );
    const finish = new Map<string, () => void>();
    vi.spyOn(xe, 'wait').mockImplementation(
      (job) => new Promise<void>((resolve) => finish.set(job, resolve))
    );
    const app = Fastify();
    const studio = createXeStudio(xe, gpu, modes);
    studio.register(app);
    const post = (prompt: string) =>
      app.inject({ method: 'POST', url: '/api/studio/v1/images', payload: { prompt } });
    try {
      expect((await post('first')).json().id).toBe(ids[0]);
      const second = post('batch').then((r) => r.json());
      await vi.waitFor(() => expect(finish.size).toBe(3));
      expect((await second).jobs).toHaveLength(2);
      expect((await post('third')).json().id).toBe(ids[3]);
      expect((await post('overflow')).statusCode).toBe(429);
      expect(request.mock.calls.map((c) => c[1])).toEqual(
        ['first', 'batch', 'third', 'overflow'].map((prompt) => ({ prompt }))
      );
      expect(image).toHaveBeenCalledTimes(1);
      for (const job of ids) if (job !== ids[2]) finish.get(job)!();
      await new Promise((resolve) => setImmediate(resolve));
      expect(text).not.toHaveBeenCalled();
      finish.get(ids[2]!)!();
      await vi.waitFor(() => expect(text).toHaveBeenCalledTimes(1));
    } finally {
      finish.forEach((done) => done());
      await studio.close();
      await app.close();
    }
  });
  it('rejects all waiting submissions on a failed switch and permits a fresh turn', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T11:00:00+01:00'));
    const image = vi.fn(async () => {}).mockRejectedValueOnce(new Error('Switch failed'));
    const gpu = new GpuScheduler({ image, text: async () => {} });
    const release = await gpu.acquireText();
    const modes = new EngineModes(undefined, gpu);
    vi.spyOn(modes, 'allowsImages').mockReturnValue(true);
    const xe = new XeImages('http://127.0.0.1:8147');
    const request = vi
      .spyOn(xe, 'request')
      .mockImplementation(async () => Response.json({ id }, { status: 202 }));
    vi.spyOn(xe, 'wait').mockResolvedValue();
    const app = Fastify();
    const studio = createXeStudio(xe, gpu, modes);
    studio.register(app);
    const post = () =>
      app.inject({ method: 'POST', url: '/api/studio/v1/images', payload: { prompt: 'Blue' } });
    try {
      await app.ready();
      const waiting = Promise.all([post(), post()]);
      await vi.waitFor(() => expect(modes.allowsImages).toHaveBeenCalledTimes(2));
      expect(gpu.status().waitingImages).toBe(1);
      release();
      expect((await waiting).map((r) => r.statusCode)).toEqual([503, 503]);
      expect(request).not.toHaveBeenCalled();
      expect((await post()).statusCode).toBe(202);
      expect(image).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await studio.close();
      await app.close();
    }
  });
  it('keeps the image lease after HTTP 202, releases after completion and blocks arbitrary routes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T11:00:00+01:00'));
    const steps: string[] = [];
    const gpu = new GpuScheduler({
      async image() {
        steps.push('image');
      },
      async text() {
        steps.push('text');
      },
    });
    const modes = new EngineModes(undefined, gpu);
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(new Headers(init?.headers).get('cookie')).toBeNull();
      const path = new URL(String(url)).pathname;
      if (path === '/') return new Response('<script src="/assets/studio.js"></script>');
      if (path === '/v1/images') return Response.json({ id }, { status: 202 });
      if (path === '/v1/images/' + id) {
        await new Promise((r) => setTimeout(r, 80));
        steps.push('complete');
        return Response.json({ state: 'complete' });
      }
      throw Error('Unexpected request');
    });
    const app = Fastify();
    const studio = createXeStudio(new XeImages('http://127.0.0.1:8147', fetcher), gpu, modes);
    studio.register(app);
    const post = () =>
      app.inject({
        method: 'POST',
        url: '/api/studio/v1/images',
        payload: { prompt: 'Blue' },
        headers: { cookie: 'secret=hidden' },
      });
    try {
      expect((await app.inject('/api/studio/gallery')).body).toContain(
        '"/api/studio/assets/studio.js"'
      );
      expect((await app.inject('/api/studio/v1/private')).statusCode).toBe(404);
      expect((await post()).statusCode).not.toBe(202);
      vi.spyOn(modes, 'allowsImages').mockReturnValue(true);
      vi.setSystemTime(new Date('2026-11-15T22:54:59+01:00'));
      expect((await post()).statusCode).toBe(202);
      expect(steps).toEqual(['image']);
      await vi.waitFor(() => expect(steps).toEqual(['image', 'complete', 'text']));
      vi.setSystemTime(new Date('2026-11-15T22:55:00+01:00'));
      const closed = await post();
      expect(closed.statusCode).toBe(409);
      expect(closed.json().error).toContain('22:55');
      expect(steps).toHaveLength(3);
    } finally {
      await studio.close();
      await app.close();
    }
  });
});
