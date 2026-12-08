import { describe, expect, it } from 'vitest';
import {
  agentRunDeadline,
  assertMayStartAgentRun,
  assertMayStartWork,
  berlinMinutes,
  remainingWorkSeconds,
} from '../../src/durable/working-hours.js';

describe('PC-wide agent working hours', () => {
  it.each(['2026-10-22T20:44:00Z', '2026-12-22T21:44:00Z'])(
    'observes Berlin time in summer and winter: %s',
    (time) => {
      const before = new Date(time);
      expect(berlinMinutes(before)).toBe(22 * 60 + 44);
      expect(() => assertMayStartWork(before)).not.toThrow();
      expect(() => assertMayStartWork(new Date(before.getTime() + 60_000))).toThrow(/22:45/);
    }
  );
  it.each(['2026-10-22T20:54:29Z', '2026-12-22T21:54:29Z'])(
    'allows a late agent run until the checkpoint window: %s',
    (time) => {
      const before = new Date(time);
      expect(() => assertMayStartAgentRun(before)).not.toThrow();
      expect(() => assertMayStartAgentRun(new Date(before.getTime() + 1_000))).toThrow(/22:54:30/);
    }
  );
  it('reports the remaining time until the daily boundary', () => {
    expect(remainingWorkSeconds(new Date('2026-10-22T20:40:30Z'))).toBe(870);
    expect(remainingWorkSeconds(new Date('2026-10-22T08:00:00Z'))).toBe(12 * 3600 + 55 * 60);
    expect(remainingWorkSeconds(new Date('2026-10-22T20:56:00Z'))).toBe(1);
  });

  it.each([
    [30, [15, 24, 27]],
    [60, [30, 48, 54]],
    [120, [60, 96, 108]],
    [180, [90, 144, 162]],
  ] as const)('plans a %s-minute budget with proportional reminders', (duration, milestones) => {
    const started = new Date('2026-11-30T13:00:00Z');
    const plan = agentRunDeadline(started, duration);
    expect(plan.daily).toBe(false);
    expect((plan.pauseAt - started.getTime()) / 60_000).toBe(duration);
    expect(plan.reminders.map(({ at }) => (at - started.getTime()) / 60_000)).toEqual(milestones);
  });

  it('uses the shortened budget before the daily cutoff', () => {
    const plan = agentRunDeadline(new Date('2026-11-30T21:34:30Z'), 180);
    expect(plan.daily).toBe(true);
    expect(new Date(plan.closureAt).toISOString()).toBe('2026-11-30T21:45:00.000Z');
    expect(new Date(plan.pauseAt).toISOString()).toBe('2026-11-30T21:54:30.000Z');
    expect(new Date(plan.sandboxEndsAt).toISOString()).toBe('2026-11-30T21:55:00.000Z');
    expect(plan.reminders.map(({ at }) => new Date(at).toISOString())).toEqual([
      '2026-11-30T21:44:30.000Z',
      '2026-11-30T21:50:30.000Z',
      '2026-11-30T21:52:30.000Z',
    ]);
  });
});
