import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentRunSnapshotSchema,
  SERVICE_NAME,
  type AgentRunSnapshot,
} from '@observatory/contracts';
import AgentCockpit from '../src/components/AgentCockpit.vue';
import { clearAgentCockpitCache } from '../src/composables/useAgentCockpit.js';
import { runStatusLabel } from '../src/lib/labels.js';
import { setLocale } from '../src/lib/i18n.js';
import { translations } from '../src/lib/translations.js';
import { fetchAgentTasks } from '../src/lib/api.js';

interface Subscriber {
  onSnapshot: (snapshot: AgentRunSnapshot) => void;
  onError: (cause: { code: string; message: string }) => void;
  onOpen: () => void;
}

const mockState = vi.hoisted(() => ({
  snapshot: undefined as AgentRunSnapshot | undefined,
  subscriber: undefined as Subscriber | undefined,
}));

vi.mock('../src/lib/api.js', () => ({
  HealthFetchError: class HealthFetchError extends Error {},
  fetchAgent: vi.fn(async () => mockState.snapshot),
  fetchAgentTasks: vi.fn(async () => ({ items: [], activeTaskIds: [] })),
  fetchAgentTask: vi.fn(async () => undefined),
  fetchAgentProjects: vi.fn(async () => []),
  fetchAgentRunTrace: vi.fn(async () => ({ items: [], hasMore: false })),
  collectAgentRunTrace: vi.fn(async () => []),
  fetchAgentRunResult: vi.fn(async () => undefined),
  deleteAgentTask: vi.fn(async () => true),
  startAgentRun: vi.fn(async () => mockState.snapshot),
  startAgentReview: vi.fn(async () => mockState.snapshot),
  startAgentCorrection: vi.fn(async () => mockState.snapshot),
  steerAgentRun: vi.fn(async () => mockState.snapshot),
  cancelAgentRun: vi.fn(async () => mockState.snapshot),
  continueAgentTask: vi.fn(async () => mockState.snapshot),
  queueFollowup: vi.fn(async () => ({ queued: true })),
  answerQuestion: vi.fn(async () => mockState.snapshot),
  acceptAgentRunResult: vi.fn(async () => true),
  mergeAgentRunResult: vi.fn(async () => true),
  startReleaseBuild: vi.fn(async () => ({ id: 'release' })),
  activateRelease: vi.fn(async () => ({ id: 'release' })),
  rollbackRelease: vi.fn(async () => ({ accepted: true })),
  subscribeAgent: vi.fn((subscriber: Subscriber) => {
    mockState.subscriber = subscriber;
    const initial = mockState.snapshot;
    queueMicrotask(() => subscriber.onOpen());
    if (initial !== undefined) {
      queueMicrotask(() => subscriber.onSnapshot(initial));
    }
    return vi.fn();
  }),
}));

afterEach(() => {
  setLocale('en');
  clearAgentCockpitCache();
  mockState.snapshot = undefined;
  mockState.subscriber = undefined;
  vi.mocked(fetchAgentTasks).mockResolvedValue({ items: [], activeTaskIds: [] });
});

async function mountCockpit(snapshot: AgentRunSnapshot): Promise<ReturnType<typeof mount>> {
  clearAgentCockpitCache();
  mockState.snapshot = snapshot;
  const wrapper = mount(AgentCockpit);
  await flushPromises();
  return wrapper;
}

describe('Tasks page availability wording', () => {
  it('distinguishes a configuration-disabled agent and shows no live/health claim (EN)', async () => {
    const disabled = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: false,
      status: 'disabled',
      sequence: 0,
      pendingSteering: 0,
      reason: 'legacy or unexplained reason',
      timeline: [],
    });
    const wrapper = await mountCockpit(disabled);
    expect(wrapper.find('.cockpit-disabled h3').text()).toBe('Agent execution disabled');
    expect(wrapper.find('.cockpit-disabled p').text()).toContain(
      'disabled in the server configuration'
    );
    expect(wrapper.text()).not.toContain('safety');
    expect(wrapper.text()).not.toContain('No runner is running');
    expect(wrapper.text()).toContain('This dashboard is not connected to a runner.');
    expect(wrapper.get('.cockpit-heading .live-chip').text()).toBe('Agent disabled');
    expect(wrapper.text()).not.toContain('Agent live');
    wrapper.unmount();
  });

  it('distinguishes an unreachable configured runner and does not trust the open stream (EN)', async () => {
    const unreachable = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: false,
      status: 'unreachable',
      sequence: 0,
      pendingSteering: 0,
      reason: 'The configured isolated runner is unreachable.',
      timeline: [],
    });
    const wrapper = await mountCockpit(unreachable);
    expect(wrapper.find('.cockpit-disabled h3').text()).toBe('Agent runner unreachable');
    expect(wrapper.find('.cockpit-disabled p').text()).toContain(
      'An open event stream does not mean the runner is healthy'
    );
    expect(wrapper.get('.cockpit-heading .live-chip').text()).toBe('Runner unreachable');
    expect(wrapper.text()).not.toContain('Agent live');
    wrapper.unmount();
  });

  it('renders the German wording for both conditions', async () => {
    setLocale('de');
    const disabled = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: false,
      status: 'disabled',
      sequence: 0,
      pendingSteering: 0,
      timeline: [],
    });
    const wrapper = await mountCockpit(disabled);
    expect(wrapper.find('.cockpit-disabled h3').text()).toBe(translations.de['agent.disabled']);
    expect(wrapper.find('.cockpit-disabled p').text()).toBe(translations.de['agent.disabledText']);
    expect(wrapper.get('.cockpit-heading .live-chip').text()).toBe(
      translations.de['agent.chipDisabled']
    );

    mockState.subscriber?.onSnapshot(
      AgentRunSnapshotSchema.parse({
        service: SERVICE_NAME,
        enabled: false,
        status: 'unreachable',
        sequence: 1,
        pendingSteering: 0,
        timeline: [],
      })
    );
    await nextTick();
    expect(wrapper.find('.cockpit-disabled h3').text()).toBe(translations.de['agent.unreachable']);
    expect(wrapper.find('.cockpit-disabled p').text()).toBe(
      translations.de['agent.unreachableText']
    );
    expect(wrapper.get('.cockpit-heading .live-chip').text()).toBe(
      translations.de['agent.chipUnreachable']
    );
    wrapper.unmount();
  });

  it('keeps "Agent live" for a healthy connected runner', async () => {
    const idle = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: true,
      status: 'idle',
      sequence: 0,
      pendingSteering: 0,
      timeline: [],
    });
    const wrapper = await mountCockpit(idle);
    expect(wrapper.get('.cockpit-heading .live-chip').text()).toBe('Agent live');
    expect(wrapper.find('.cockpit-disabled').exists()).toBe(false);
    wrapper.unmount();
  });

  it('does not claim a live runner before receiving its first snapshot', async () => {
    clearAgentCockpitCache();
    mockState.snapshot = undefined;
    const wrapper = mount(AgentCockpit);
    await flushPromises();
    expect(wrapper.get('.cockpit-heading .live-chip').text()).toBe('Agent connecting …');
    expect(wrapper.text()).not.toContain('Agent live');
    wrapper.unmount();
  });

  const storedTaskSummary = {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Existing stored task',
    projectId: '22222222-2222-4222-8222-222222222222',
    projectName: 'Stored project',
    status: 'open' as const,
    version: 1,
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
    latestRun: {
      id: '33333333-3333-4333-8333-333333333333',
      taskId: '11111111-1111-4111-8111-111111111111',
      turnId: '44444444-4444-4444-8444-444444444444',
      status: 'completed' as const,
      version: 1,
      profileId: 'default',
      baseRevision: 'a'.repeat(40),
      checkStatus: 'not_run' as const,
      createdAt: '2026-11-30T10:00:00.000Z',
    },
  };

  it('keeps task metadata visible and read-only when the runner is disabled (EN)', async () => {
    vi.mocked(fetchAgentTasks).mockResolvedValue({
      items: [storedTaskSummary],
      activeTaskIds: [],
    });
    const disabled = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: false,
      status: 'disabled',
      sequence: 0,
      pendingSteering: 0,
      timeline: [],
    });
    const wrapper = await mountCockpit(disabled);
    expect(wrapper.find('.cockpit-disabled h3').text()).toBe('Agent execution disabled');
    expect(wrapper.find('.cockpit-disabled').text()).toContain(
      'Task metadata below remains readable'
    );
    // Metadata stays visible and usable...
    expect(wrapper.find('.task-table-row').exists()).toBe(true);
    expect(wrapper.find('.task-load-error').exists()).toBe(false);
    // ...but the runner-dependent start action is disabled with its reason.
    const newTask = wrapper.find('.task-overview-actions .primary-button');
    expect(newTask.attributes('disabled')).toBeDefined();
    expect(wrapper.find('.overview-disabled-reason').text()).toContain(
      'Start and write actions are disabled'
    );
    expect(wrapper.text()).not.toContain('Agent live');
    wrapper.unmount();
  });

  it('shows an honest load-error state instead of "no tasks" when metadata cannot be loaded (EN)', async () => {
    vi.mocked(fetchAgentTasks).mockRejectedValue(new Error('service unavailable'));
    const unreachable = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: false,
      status: 'unreachable',
      sequence: 0,
      pendingSteering: 0,
      reason: 'The configured isolated runner is unreachable.',
      timeline: [],
    });
    const wrapper = await mountCockpit(unreachable);
    expect(wrapper.find('.task-load-error').exists()).toBe(true);
    expect(wrapper.find('.task-load-error').text()).toContain('Task metadata could not be loaded');
    expect(wrapper.find('.task-load-error').text()).toContain('Reconnect');
    expect(wrapper.find('.task-load-error').text()).toContain('Reload');
    expect(wrapper.text()).not.toContain('No stored tasks yet.');
    // The reload action re-triggers the load.
    vi.mocked(fetchAgentTasks).mockResolvedValue({ items: [], activeTaskIds: [] });
    await wrapper.find('.task-load-error .text-button').trigger('click');
    await flushPromises();
    expect(vi.mocked(fetchAgentTasks)).toHaveBeenCalled();
    wrapper.unmount();
  });

  it('renders the new messages in German', async () => {
    setLocale('de');
    vi.mocked(fetchAgentTasks).mockResolvedValue({
      items: [storedTaskSummary],
      activeTaskIds: [],
    });
    const disabled = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: false,
      status: 'disabled',
      sequence: 0,
      pendingSteering: 0,
      timeline: [],
    });
    const wrapper = await mountCockpit(disabled);
    expect(wrapper.find('.cockpit-disabled-next').text()).toBe(
      translations.de['agent.disabledNext']
    );
    expect(wrapper.find('.overview-disabled-reason').text()).toBe(
      translations.de['agent.actionsDisabled']
    );
    expect(wrapper.find('.task-table-row').exists()).toBe(true);
    wrapper.unmount();
  });

  it('does not surface a stale load failure after a newer list load succeeds', async () => {
    let rejectFirst: (cause: unknown) => void = () => {};
    const first = new Promise((_, reject) => {
      rejectFirst = reject;
    });
    vi.mocked(fetchAgentTasks)
      .mockImplementationOnce(() => first as never)
      .mockResolvedValue({ items: [], activeTaskIds: [] });
    const unreachable = AgentRunSnapshotSchema.parse({
      service: SERVICE_NAME,
      enabled: false,
      status: 'unreachable',
      sequence: 0,
      pendingSteering: 0,
      reason: 'The configured isolated runner is unreachable.',
      timeline: [],
    });
    const wrapper = await mountCockpit(unreachable);
    await flushPromises();
    // The stale first request fails late, after the newer successful load.
    rejectFirst(new Error('stale failure'));
    await flushPromises();
    // The newer success must win: no load-error panel is shown.
    expect(wrapper.find('.task-load-error').exists()).toBe(false);
    expect(wrapper.find('.task-browser').exists()).toBe(true);
    wrapper.unmount();
  });

  it('maps the new snapshot status to a dedicated label', () => {
    expect(runStatusLabel(undefined, 'unreachable')).toBe('Runner unreachable');
    expect(runStatusLabel(undefined, 'disabled')).toBe('Execution disabled');
    setLocale('de');
    expect(runStatusLabel(undefined, 'unreachable')).toBe(
      translations.de['label.runnerUnreachable']
    );
    expect(runStatusLabel(undefined, 'disabled')).toBe(translations.de['label.executionDisabled']);
  });
});
