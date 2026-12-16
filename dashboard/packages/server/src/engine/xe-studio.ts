import type { FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { berlinMinutes } from '../durable/working-hours.js';
import type { GpuScheduler } from './gpu-scheduler.js';
import type { EngineModes } from './mode-controller.js';
import { XeImages, xeId } from './xe-images.js';

const reads =
  /^\/(?:health|assets\/[\w.-]+\.(?:js|css)|v1\/(?:options|queue|images\/[a-f0-9]{32}(?:\.png)?|gallery(?:\/(?:media|references|thumb)\/[\w-]+\.png)?))$/;
const writes =
  /^\/v1\/(?:gallery\/(?:search|update|remove|reference|remove-reference|migrate)|queue\/clear|images\/[a-f0-9]{32}\/cancel)$/;
const compute = /^\/v1\/(?:images|expand|ground|relate)$/;
const controls = /^\/v1\/(?:load|unload|sleep|wake)$/;
const submission = z.union([
  z.object({
    jobs: z
      .array(z.object({ id: xeId }))
      .min(1)
      .max(16),
  }),
  z.object({ id: xeId }),
]);

// Acknowledge native jobs as soon as XE accepts them. Keep the scheduler
// lease through the last terminal result, even if the submitting tab closes.
export function createXeStudio(
  xe: XeImages,
  gpu: GpuScheduler,
  modes: Pick<EngineModes, 'allowsImages' | 'status'>
) {
  const closing = new AbortController();
  const running = new Set<Promise<void>>();
  function submit(path: string, body: unknown) {
    if (!modes.allowsImages()) throw new Error('Select Hybrid or Studio mode to generate images.');
    if (berlinMinutes() >= 22 * 60 + 30)
      throw new Error('New image jobs close at 22:30 Europe/Berlin.');
    let accept!: (value: Response) => void, reject!: (error: unknown) => void;
    const accepted = new Promise<Response>((resolve, fail) => {
      accept = resolve;
      reject = fail;
    });
    const signal = AbortSignal.any([
      closing.signal,
      AbortSignal.timeout(Math.min(35, 22 * 60 + 50 - berlinMinutes()) * 60000),
    ]);
    const operation = gpu
      .runImage(async () => {
        signal.throwIfAborted();
        if (berlinMinutes() >= 22 * 60 + 30) throw new Error('Image cutoff reached.');
        const res = await xe.request(path, body);
        if (!res.ok) {
          accept(res);
          return;
        }
        const value = await res.json();
        const result = submission.parse(value);
        accept(Response.json(value, { status: res.status }));
        await Promise.allSettled(
          ('jobs' in result ? result.jobs : [result]).map((j) => xe.wait(j.id, signal))
        );
      }, signal)
      .catch(reject)
      .finally(() => running.delete(operation));
    running.add(operation);
    return accepted;
  }
  return {
    async close() {
      closing.abort();
      await Promise.allSettled(running);
    },
    register(app: FastifyInstance) {
      app.register(async (scope) => {
        scope.route({
          method: ['GET', 'POST'],
          url: '/api/studio/*',
          bodyLimit: 16 * 1024 * 1024,
          async handler(req, reply) {
            const path = req.url.slice('/api/studio'.length);
            const page = path === '/' || path === '/gallery' || path === '/layout';
            const post = req.method === 'POST';
            if (
              post
                ? !(writes.test(path) || compute.test(path) || controls.test(path))
                : !(page || reads.test(path))
            )
              return reply.code(404).send({ error: 'Unknown XE Imagen route.' });
            reply.header('cache-control', 'no-store');
            try {
              let response: Response;
              if (post) {
                if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
                  return reply.code(400).send({ error: 'Expected JSON.' });
                if (compute.test(path)) response = await submit(path, req.body);
                else if (controls.test(path)) {
                  const wake = path === '/v1/wake' && Object.keys(req.body).length === 0;
                  if ((!wake && modes.status().mode !== 'studio') || !modes.allowsImages())
                    return reply
                      .code(409)
                      .send({
                        error:
                          'In Hybrid mode the Observatory manages GPU memory. Select Studio mode for manual controls.',
                      });
                  response = await gpu.manual(() => xe.request(path, req.body));
                } else response = await xe.request(path, req.body);
              } else response = await xe.request(page ? '/' : path);
              if (page && response.ok) {
                const html = (await response.text()).replaceAll(
                  '="/assets/',
                  '="/api/studio/assets/'
                );
                return reply.type('text/html; charset=utf-8').send(html);
              }
              const mime = path.endsWith('.js')
                ? 'text/javascript'
                : path.endsWith('.css')
                  ? 'text/css'
                  : path.endsWith('.png')
                    ? 'image/png'
                    : 'application/json';
              reply.code(response.status).type(response.ok ? mime : 'application/json');
              return reply.send(
                response.body
                  ? Readable.fromWeb(response.body as import('node:stream/web').ReadableStream)
                  : null
              );
            } catch (error) {
              return reply
                .code(503)
                .send({ error: error instanceof Error ? error.message : 'XE Imagen unavailable.' });
            }
          },
        });
      });
    },
  };
}
