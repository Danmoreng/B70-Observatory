import { z } from 'zod';
import {
  EngineMetricsSchema,
  type EngineMetrics,
  type ImageJobMetric,
} from '@observatory/contracts';
import type { EngineModes } from './mode-controller.js';
const bytes = z.number().finite().nonnegative();
const statsSchema = z.object({
  status: z.literal('ok'),
  resident_bytes: bytes,
  sleeping: z.boolean(),
});
const jobSchema = z.object({
  id: z.string().max(64),
  state: z.string().max(32),
  progress: z
    .object({
      phase: z.string().max(256),
      step: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
    .nullish(),
  elapsed_s: bytes.optional(),
});
const queueSchema = z.object({
  running: jobSchema.nullable(),
  pending: z.array(jobSchema).max(16),
});
export function createEngineMetrics(options: {
  textUrl: string;
  xeUrl: string;
  modes: EngineModes;
  jobs: () => ImageJobMetric[];
  agentJobs?: () => Set<string>;
  fetcher?: typeof fetch;
}) {
  let pending: Promise<EngineMetrics> | undefined,
    cached: EngineMetrics | undefined,
    at = 0;
  const fetcher = options.fetcher ?? fetch;
  async function get(origin: string, path: string) {
    try {
      const response = await fetcher(new URL(path, origin), {
        redirect: 'error',
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return undefined;
      }
      if (origin === options.textUrl) {
        await response.body?.cancel();
        return true;
      }
      const body = await response.text();
      if (body.length > 2 * 1024 * 1024) return undefined;
      return JSON.parse(body) as unknown;
    } catch {
      return undefined;
    }
  }
  return async () => {
    if (cached && Date.now() - at < 1000) return cached;
    if (pending) return pending;
    pending = (async () => {
      const [text, queue, stats] = await Promise.all([
        get(options.textUrl, '/health'),
        get(options.xeUrl, '/v1/queue'),
        get(options.xeUrl, '/health'),
      ]);
      const q = queueSchema.safeParse(queue),
        s = statsSchema.safeParse(stats);
      const active = new Set(['queued', 'running', 'cancelling', 'generated']);
      const rows = options.jobs();
      if (q.success) {
        const agentJobs = options.agentJobs?.();
        for (const job of [...(q.data.running ? [q.data.running] : []), ...q.data.pending]) {
          if (agentJobs?.has(job.id)) continue;
          rows.push({
            id: job.id,
            source: 'studio',
            status: job.state,
            phase: job.progress?.phase || job.state,
            ...(job.elapsed_s !== undefined ? { elapsedSeconds: job.elapsed_s } : {}),
            ...(job.progress?.total ? { step: job.progress.step, steps: job.progress.total } : {}),
          });
        }
      }
      const jobs = rows
        .sort(
          (a, b) =>
            Number(active.has(b.status)) - Number(active.has(a.status)) ||
            Date.parse(b.createdAt ?? '1970-01-01') - Date.parse(a.createdAt ?? '1970-01-01')
        )
        .slice(0, 20);
      cached = EngineMetricsSchema.parse({
        sampledAt: new Date().toISOString(),
        textReady: text === true,
        imageReady: q.success && s.success && !s.data.sleeping,
        ...options.modes.status().gpu,
        imageQueue: q.success
          ? { running: Number(!!q.data.running), pending: q.data.pending.length }
          : null,
        imageMemory: null,
        ...(s.success ? { imageResidentBytes: s.data.resident_bytes } : {}),
        jobs,
      });
      at = Date.now();
      return cached;
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
