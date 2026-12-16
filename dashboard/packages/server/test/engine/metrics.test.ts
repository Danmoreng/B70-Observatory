import { expect, it, vi } from 'vitest';
import { createEngineMetrics } from '../../src/engine/metrics.js';
import { EngineModes } from '../../src/engine/mode-controller.js';
import { GpuScheduler } from '../../src/engine/gpu-scheduler.js';

it('reports the responding engine, validated XE memory, queue and active jobs without inference calls', async () => {
  const gpu = new GpuScheduler({ image: async () => {}, text: async () => {} });
  gpu.setStudio(true);
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    const path = new URL(String(url)).pathname;
    if (new URL(String(url)).port === '8081') throw Error('Text intentionally stopped');
    if (path === '/v1/queue')
      return Response.json({
        running: { id: 'b', state: 'running' },
        pending: [{ id: 'c', state: 'queued' }],
      });
    if (path === '/health')
      return Response.json({ status: 'ok', sleeping: false, resident_bytes: 270 });
    throw Error('Unexpected engine operation');
  });
  const metrics = createEngineMetrics({
    textUrl: 'http://127.0.0.1:8081',
    xeUrl: 'http://127.0.0.1:8147',
    modes: new EngineModes(undefined, gpu),
    fetcher,
    jobs: () => [
      { id: 'a', source: 'agent', status: 'running', phase: 'Generating image', step: 3, steps: 6 },
    ],
  });
  const [a, b] = await Promise.all([metrics(), metrics()]);
  expect(a).toEqual(b);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(a).toMatchObject({
    textReady: false,
    imageReady: true,
    phase: 'image',
    imageQueue: { running: 1, pending: 1 },
    imageResidentBytes: 270,
    jobs: [{ step: 3, steps: 6 }, { id: 'b' }, { id: 'c' }],
  });
  await metrics();
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('treats intentionally stopped engines and invalid statistics as unavailable rather than zero usage', async () => {
  const metrics = createEngineMetrics({
    textUrl: 'http://127.0.0.1:8081',
    xeUrl: 'http://127.0.0.1:8147',
    modes: new EngineModes(
      undefined,
      new GpuScheduler({ image: async () => {}, text: async () => {} })
    ),
    jobs: () => [],
    fetcher: async () => Response.json({ system: { ram_free: -1 }, queue_running: 'invalid' }),
  });
  expect(await metrics()).toMatchObject({
    textReady: true,
    imageReady: false,
    imageMemory: null,
    imageQueue: null,
  });
});
