import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { IMAGE_SIZES, type ImageInput } from './image-contract.js';
import { IMAGE_MONITOR_RESTART, type RenderTask } from './comfy-images.js';
import { createImagePreview } from '../durable/image-assets.js';

export function xeRequest(input: ImageInput, seed: number) {
  const { width, height } = IMAGE_SIZES[input.sizeId];
  const base = {
    model: 'ideogram',
    seed: String(seed),
    width,
    height,
    steps: 12,
    sampler: 'euler',
    scheduler: 'ideogram4',
    cfg: 1,
  };
  const { prompt, layout } = input;
  const studio = {
    ...base,
    prompt,
    mode: 'generate',
    precision: 'speed',
    referenceIds: [],
    structured: !!layout,
  };
  if (!layout) return { ...base, mode: 'speed', prompt, studio };
  const style = layout.style ?? (layout.photo ? 'photo' : 'art_style');
  const structured = {
    width,
    height,
    high_level_description: prompt,
    ...layout,
    style,
    elements: layout.elements ?? [],
  };
  const editable = {
    indent: 2,
    photo: '',
    art_style: '',
    lighting: '',
    aesthetics: '',
    medium: '',
    background: '',
    color_palette: [],
    ...structured,
    elements: structured.elements.map((r) => ({ text: '', color_palette: [], ...r })),
  };
  return { ...base, mode: 'speed', structured, studio: { ...studio, layout: editable } };
}
export const xeId = z.string().regex(/^[a-f0-9]{32}$/);
const status = z.object({
  state: z.enum([
    'queued',
    'running',
    'cancelling',
    'finalizing',
    'complete',
    'failed',
    'cancelled',
  ]),
  error: z.string().optional(),
  progress: z
    .object({
      phase: z.string(),
      step: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
    .nullish(),
});

export class XeImages {
  constructor(
    readonly origin: string,
    private readonly fetcher: typeof fetch = fetch
  ) {}
  async request(path: string, body?: unknown, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(60000);
    return this.fetcher(new URL(path, this.origin), {
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
    });
  }
  async wait(id: string, signal: AbortSignal, progress?: RenderTask['progress']) {
    const path = '/v1/images/' + xeId.parse(id);
    for (;;) {
      signal.throwIfAborted();
      const response = await this.request(path, undefined, signal);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('XE Imagen job unavailable.');
      }
      const job = status.parse(await response.json());
      if (job.state === 'complete') return;
      if (job.state === 'failed' || job.state === 'cancelled')
        throw new Error(job.error || 'XE Imagen job ' + job.state);
      const p = job.progress;
      if (p?.total && p.step <= p.total) progress?.('Generating image', p.step, p.total);
      else
        progress?.(
          job.state === 'queued' ? 'Waiting in image queue' : p?.phase || 'Generating image'
        );
      await delay(350, undefined, { signal });
    }
  }
  async render(
    task: RenderTask,
    signal: AbortSignal
  ): Promise<{ original: Buffer; preview: Buffer }> {
    signal.throwIfAborted();
    let id = task.promptId;
    if (!task.submitted) {
      // Persist intent first. Never resubmit an ambiguous POST on recovery.
      task.submittedAs(undefined);
      const res = await this.request('/v1/images', xeRequest(task.input, task.seed));
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error('XE Imagen rejected the request (HTTP ' + res.status + ').');
      }
      id = z.object({ id: xeId }).parse(await res.json()).id;
      task.submittedAs(id);
    }
    if (!id) throw new Error('Unconfirmed image submission. Check Gallery before retrying.');
    xeId.parse(id);
    try {
      await this.wait(id, signal, task.progress);
    } catch (error) {
      if (signal.aborted && signal.reason !== IMAGE_MONITOR_RESTART) {
        const cancel = await this.request('/v1/images/' + id + '/cancel', {});
        await cancel.body?.cancel();
      }
      throw error;
    }
    const original = await this.request('/v1/images/' + id + '.png', undefined, signal);
    if (!original.ok) {
      await original.body?.cancel();
      throw new Error('XE Imagen PNG unavailable.');
    }
    const data = Buffer.from(await original.arrayBuffer());
    task.progress('Creating preview');
    return { original: data, preview: (await createImagePreview(data)).data };
  }
}
