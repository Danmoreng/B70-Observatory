/**
 * Series definitions for the metric charts. `label` holds a translation key
 * (resolved via `t()` at render time) so the legend follows the UI locale.
 */
import type {
  MetricsHistoryResponse,
  SystemSnapshot,
  VllmTelemetryPayload,
} from '@observatory/contracts';
import type { TranslationKey } from './translations.js';

export type TimePoint = [number, number | null];
export const SERIES = [
  {
    key: 'vllm.requests-running',
    label: 'Running',
    labelKey: 'series.requestsRunning' satisfies TranslationKey,
    unit: 'count',
    color: '#14b8a6',
    group: 'requests',
  },
  {
    key: 'vllm.requests-waiting',
    label: 'Queued',
    labelKey: 'series.requestsWaiting' satisfies TranslationKey,
    unit: 'count',
    color: '#f59e0b',
    group: 'requests',
    dashed: true,
  },
  {
    key: 'vllm.generation-tokens-per-second',
    label: 'Decode',
    unit: 'tokens_per_second',
    color: '#14b8a6',
    group: 'tokens',
    axis: 'right',
  },
  {
    key: 'vllm.generation-tokens-per-second-per-request',
    label: 'Decode/Req.',
    unit: 'tokens_per_second',
    color: '#f59e0b',
    group: 'tokens',
    axis: 'right',
    dashed: true,
  },
  {
    key: 'vllm.prefill-compute-tokens-per-second',
    label: 'Prefill',
    unit: 'tokens_per_second',
    color: '#38bdf8',
    group: 'tokens',
    axis: 'left',
  },
  { key: 'gpu.utilization-percent', label: 'GPU', unit: 'percent', color: '#14b8a6', group: 'gpu' },
  {
    key: 'gpu.power-watts',
    label: 'Power draw',
    labelKey: 'series.power' satisfies TranslationKey,
    unit: 'watts',
    color: '#f59e0b',
    group: 'gpu',
  },
  {
    key: 'system.cpu-utilization-percent',
    label: 'CPU',
    unit: 'percent',
    color: '#38bdf8',
    group: 'host',
  },
  {
    key: 'system.memory-usage-percent',
    label: 'RAM',
    unit: 'percent',
    color: '#a78bfa',
    group: 'host',
    dashed: true,
  },
  {
    key: 'vllm.prefix-cache-hit-rate',
    label: 'Prefix-Cache',
    unit: 'ratio',
    color: '#14b8a6',
    group: 'cache',
  },
  {
    key: 'vllm.mtp-acceptance-rate',
    label: 'MTP',
    unit: 'ratio',
    color: '#a78bfa',
    group: 'cache',
  },
] as const;
export type SeriesKey = (typeof SERIES)[number]['key'];
/** Time range presets; labels are translation keys resolved via `t()`. */
export const RANGES = [
  { label: 'range.15m' satisfies TranslationKey, minutes: 15, bucket: 5 },
  { label: 'range.1h' satisfies TranslationKey, minutes: 60, bucket: 15 },
  { label: 'range.24h' satisfies TranslationKey, minutes: 1440, bucket: 120 },
] as const;

export function vllmValues(
  payload: VllmTelemetryPayload
): Partial<Record<SeriesKey, number | undefined>> {
  return {
    'vllm.requests-running': payload.requests?.running,
    'vllm.requests-waiting': payload.requests?.waiting,
    'vllm.generation-tokens-per-second': payload.tokens?.generationTokensPerSecond,
    'vllm.generation-tokens-per-second-per-request':
      payload.tokens?.generationTokensPerSecondPerRequest,
    'vllm.prefill-compute-tokens-per-second': payload.tokens?.promptTokensPerSecond,
    'vllm.prefix-cache-hit-rate': payload.prefixCache?.hitRate,
    'vllm.mtp-acceptance-rate': payload.mtp?.acceptanceRate,
  };
}
export function systemValues(
  payload: SystemSnapshot
): Partial<Record<SeriesKey, number | undefined>> {
  return {
    'gpu.utilization-percent': payload.gpu.available
      ? payload.gpu.values.utilizationPercent
      : undefined,
    'gpu.power-watts': payload.gpu.available ? payload.gpu.values.powerWatts : undefined,
    'system.cpu-utilization-percent': payload.cpu?.utilizationPercent,
    'system.memory-usage-percent': payload.memory?.usagePercent,
  };
}

/** One bounded, sorted buffer per source series. Null is a real discontinuity. */
export function appendPoint(points: TimePoint[], point: TimePoint): TimePoint[] {
  const byTime = new Map(points);
  byTime.set(point[0], point[1]);
  return [...byTime].sort((a, b) => a[0] - b[0]).slice(-1800);
}

/** Never interpolate missing buckets; live measurements keep their actual timestamps. */
export function mergePoints(
  history: MetricsHistoryResponse | undefined,
  live: TimePoint[],
  from: number,
  to: number,
  bucketSeconds: number,
  aggregate: 'avg' | 'max' = 'avg'
): TimePoint[] {
  const width = bucketSeconds * 1000;
  const buckets = new Map(history?.buckets.map((b) => [Date.parse(b.atUtc), b[aggregate]]) ?? []);
  const liveBuckets = new Map<number, TimePoint[]>();
  for (const point of live) {
    if (point[0] < from || point[0] > to) continue;
    const bucket = Math.floor(point[0] / width) * width;
    liveBuckets.set(bucket, [...(liveBuckets.get(bucket) ?? []), point]);
  }
  const result: TimePoint[] = [];
  for (let time = Math.floor(from / width) * width; time <= to; time += width) {
    const exact = liveBuckets.get(time);
    const stored = buckets.get(time);
    const start = Math.max(time, from);
    if (!exact?.length) result.push(stored === undefined ? [time, null] : [start, stored]);
    else if (
      aggregate === 'max' &&
      stored !== undefined &&
      !exact.some(([, value]) => value !== null && value >= stored)
    ) {
      // On reconnect, the latest live value can be the idle sample that followed a burst.
      result.push([start, stored], ...exact.filter(([at]) => at > start));
    } else result.push(...exact);
  }
  return result;
}
