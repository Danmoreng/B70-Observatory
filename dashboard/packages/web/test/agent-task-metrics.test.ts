import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentTaskTelemetry } from '@observatory/contracts';
import AgentTaskMetrics from '../src/components/agent/AgentTaskMetrics.vue';
import { fetchAgentTaskTelemetry } from '../src/lib/api.js';
import { setLocale } from '../src/lib/i18n.js';
import { translations } from '../src/lib/translations.js';
vi.mock('../src/lib/api.js', () => ({ fetchAgentTaskTelemetry: vi.fn() }));
afterEach(() => {
  setLocale('en');
  vi.clearAllMocks();
});
const taskId = '11111111-1111-4111-8111-111111111111',
  runId = '22222222-2222-4222-8222-222222222222';
function telemetry(unique?: number | null): AgentTaskTelemetry {
  const totals = {
    requests: 30,
    completedRequests: 30,
    failedRequests: 0,
    usage: { inputTokens: 708489, outputTokens: 9970, cachedInputTokens: 663040 },
    uniqueInputTokens: unique,
    prefill: null,
    decode: null,
  };
  return {
    taskId,
    totals,
    runs: [
      { runId, totals: { ...totals, uniqueInputTokens: unique === undefined ? undefined : 1000 } },
    ],
  };
}
it('shows input content once, preserves output, and switches task/run scopes', async () => {
  vi.mocked(fetchAgentTaskTelemetry).mockResolvedValue(telemetry(34000));
  const w = mount(AgentTaskMetrics, {
    props: { taskId, runId, runtime: '4:29', active: false, scope: 'task' },
  });
  await flushPromises();
  expect(w.text()).toContain('34,000');
  expect(w.text()).toContain('9,970');
  expect(w.text()).not.toContain('708,489');
  expect(w.find('select').exists()).toBe(false);
  await w.setProps({ scope: 'run' });
  expect(w.text()).toContain('1,000');
  w.unmount();
});
it('labels processed input separately when new input is unavailable', async () => {
  vi.mocked(fetchAgentTaskTelemetry).mockResolvedValue(telemetry());
  setLocale('de');
  const w = mount(AgentTaskMetrics, { props: { taskId, runId, runtime: '4:29', active: false } });
  await flushPromises();
  expect(w.text()).toContain(translations.de['metrics.processedTokens']);
  expect(w.text()).toContain('708.489');
  expect(w.text()).not.toContain(translations.de['metrics.tokens']);
  expect(w.attributes('title')).toContain(translations.de['metrics.inputUnavailable']);
  w.unmount();
});

it('shows measured tool and GPU waits alongside runtime without a scope dropdown', async () => {
  const value = telemetry(1000);
  value.runs[0]!.totals.runtime = {
    wallMs: 100000,
    toolMs: 40000,
    modelMs: 30000,
    engineWaitMs: 20000,
    otherMs: 10000,
  };
  vi.mocked(fetchAgentTaskTelemetry).mockResolvedValue(value);
  const w = mount(AgentTaskMetrics, {
    props: { taskId, runId, runtime: '1:40', active: false, scope: 'run' },
  });
  await flushPromises();
  expect(w.find('.runtime-parts').text()).toContain('Tools 0:40');
  expect(w.find('.runtime-parts').text()).toContain('GPU wait 0:20');
  expect(w.find('select').exists()).toBe(false);
  expect(w.text()).not.toContain('Input once');
  w.unmount();
});

it('prefers measured prefill and keeps the unsplit value identifiable on older runs', async () => {
  const value = telemetry(1000);
  const old = { tokens: 100, durationMs: 200, tokensPerSecond: 500, samples: 2 };
  value.totals.prefill = old;
  value.runs[0]!.totals.prefill = old;
  value.totals.prefillWithoutVision = { ...old, durationMs: 100, tokensPerSecond: 1000 };
  value.totals.visionEncoding = { durationMs: 100, samples: 2 };
  value.totals.firstToken = { meanMs: 860, samples: 2 };
  vi.mocked(fetchAgentTaskTelemetry).mockResolvedValue(value);
  const w = mount(AgentTaskMetrics, {
    props: { taskId, runId, runtime: '1:40', active: false, scope: 'task' },
  });
  await flushPromises();
  expect(w.text()).toContain(translations.en['metrics.prefillClean']);
  expect(w.text()).toContain('1,000.0');
  expect(w.text()).toContain('0.10');
  expect(w.text()).toContain('0.86');
  await w.setProps({ scope: 'run' });
  expect(w.text()).toContain(translations.en['metrics.prefillLegacy']);
  w.unmount();
});
