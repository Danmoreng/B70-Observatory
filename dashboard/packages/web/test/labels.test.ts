import { afterEach, describe, expect, it } from 'vitest';
import { setLocale } from '../src/lib/i18n.js';
import { runStatusLabel, taskStatusView, timelineTitle } from '../src/lib/labels.js';
import { translations } from '../src/lib/translations.js';

describe('timelineTitle', () => {
  afterEach(() => setLocale('en'));

  it.each([
    ['task', 'Task', 'agent.task'],
    ['task', 'Your message', 'agent.yourMessage'],
    ['notice', 'Your comment · delivered', 'agent.commentDelivered'],
    ['retry', 'Retry', 'agent.retryTitle'],
    ['compaction', 'Compacting context', 'agent.compactingTitle'],
    ['compaction', 'Context compacted', 'agent.compactedTitle'],
    ['compaction', 'Context compaction failed', 'agent.compactionFailedTitle'],
    ['notice', 'Memory · initial context used', 'agent.memoryContextTitle'],
    ['notice', 'Image not saved', 'agent.imageNotSavedTitle'],
  ] as const)(
    'localizes the %s heading "%s" and its stored German equivalent',
    (kind, title, key) => {
      expect(timelineTitle({ kind, title })).toBe(translations.en[key]);
      expect(timelineTitle({ kind, title: translations.de[key] })).toBe(translations.en[key]);
      setLocale('de');
      expect(timelineTitle({ kind, title })).toBe(translations.de[key]);
    }
  );

  it('preserves authored titles across locales', () => {
    setLocale('de');
    expect(timelineTitle({ kind: 'task', title: 'My important task' })).toBe('My important task');
    expect(timelineTitle({ kind: 'assistant', title: 'Context compacted' })).toBe(
      'Context compacted'
    );
  });
});

describe('runStatusLabel', () => {
  it.each([
    ['queued', 'Waiting'],
    ['starting', 'Starting Pi'],
    ['running', 'Agent is working'],
    ['completed', 'Finished · unverified'],
    ['yielded', 'Waiting for input'],
    ['failed', 'Run failed'],
    ['cancelled', 'Cancelled'],
    ['interrupted', 'Interrupted'],
  ])('renders the durable %s state without needing a live snapshot', (status, label) => {
    expect(runStatusLabel(status, undefined)).toBe(label);
  });
});

describe('taskStatusView', () => {
  it('renders a saved pause as paused instead of failed', () => {
    expect(runStatusLabel('interrupted', 'paused')).toBe('Paused');
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'interrupted',
        snapshotStatus: 'paused',
        hasResult: false,
        hasOpenQuestion: false,
      }).label
    ).toBe('Paused');
  });
  afterEach(() => {
    setLocale('en');
  });

  it('says working while the selected run is active, regardless of results', () => {
    for (const runStatus of ['starting', 'running'] as const) {
      expect(
        taskStatusView({ taskStatus: 'open', runStatus, hasResult: false, hasOpenQuestion: false })
      ).toEqual({
        label: 'Working',
        action: 'Steer the run or queue the next step below.',
      });
    }
  });

  it('shows queued work as waiting without suggesting live steering', () => {
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'queued',
        hasResult: false,
        hasOpenQuestion: false,
      })
    ).toEqual({ label: 'Waiting' });
    expect(runStatusLabel(undefined, 'queued')).toBe('Waiting');
    setLocale('de');
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'queued',
        hasResult: false,
        hasOpenQuestion: false,
      }).label
    ).toBe(translations.de['label.waiting']);
  });

  it('flags an open question over any other terminal state', () => {
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'yielded',
        hasResult: true,
        hasOpenQuestion: true,
      })
    ).toEqual({
      label: 'Needs your answer',
      action: 'Answer the open question below.',
    });
  });

  it('asks for a review once a result exists, and to continue without one', () => {
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'completed',
        hasResult: true,
        hasOpenQuestion: false,
      })
    ).toEqual({
      label: 'For review',
      action: 'Review the changes in the Changes tab.',
    });
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'completed',
        hasResult: false,
        hasOpenQuestion: false,
      })
    ).toEqual({
      label: 'Finished · unverified',
      action: 'Continue below with the next step.',
    });
  });

  it('keeps failure states honest and archived tasks quiet', () => {
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'failed',
        hasResult: false,
        hasOpenQuestion: false,
      }).label
    ).toBe('Run failed');
    expect(
      taskStatusView({
        taskStatus: 'archived',
        runStatus: 'completed',
        hasResult: true,
        hasOpenQuestion: false,
      })
    ).toEqual({
      label: 'Archived',
    });
  });

  it('mirrors the compact states in German', () => {
    setLocale('de');
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'running',
        hasResult: false,
        hasOpenQuestion: false,
      })
    ).toEqual({
      label: translations.de['agent.state.working'],
      action: translations.de['agent.nextAction.steer'],
    });
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'yielded',
        hasResult: true,
        hasOpenQuestion: true,
      }).label
    ).toBe(translations.de['agent.state.needsAnswer']);
    expect(
      taskStatusView({
        taskStatus: 'open',
        runStatus: 'completed',
        hasResult: true,
        hasOpenQuestion: false,
      }).label
    ).toBe(translations.de['agent.state.forReview']);
  });
});
