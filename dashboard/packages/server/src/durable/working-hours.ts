import {
  DEFAULT_AGENT_RUN_DURATION_MINUTES,
  type AgentRunDurationMinutes,
} from '@observatory/contracts';

const berlinClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Berlin',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const berlinCalendar = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' });

/** One PC-wide daily boundary, including DST; independent of the server's TZ. */
export function berlinMinutes(now = new Date()): number {
  const parts = berlinClock.formatToParts(now);
  return (
    Number(parts.find((p) => p.type === 'hour')?.value) * 60 +
    Number(parts.find((p) => p.type === 'minute')?.value)
  );
}

export function berlinWorkday(now: Date): string {
  return berlinCalendar.format(now);
}

export function assertMayStartWork(now = new Date()): void {
  if (berlinMinutes(now) >= 22 * 60 + 45)
    throw new Error('Agent work cannot start at or after 22:45. Please continue tomorrow.');
}

function dailyDeadline(now: Date): number {
  // At 18:00 UTC the Berlin date and the evening UTC offset are unambiguous,
  // even on the Sundays when the offset changes in the morning.
  const date = berlinWorkday(now);
  const evening = new Date(date + 'T18:00:00.000Z');
  return evening.getTime() + (22 * 60 + 55 - berlinMinutes(evening)) * 60_000;
}

const CHECKPOINT_GRACE_MS = 30_000;

export function mayStartAgentRun(now = new Date()): boolean {
  return now.getTime() < dailyDeadline(now) - CHECKPOINT_GRACE_MS;
}

export function assertMayStartAgentRun(now = new Date()): void {
  if (!mayStartAgentRun(now))
    throw new Error('Agent runs cannot start during the daily checkpoint window from 22:54:30.');
}

export function secondsUntil(at: number, now = Date.now()): number {
  return Math.max(1, Math.ceil((at - now) / 1000));
}

export function remainingWorkSeconds(now = new Date()): number {
  return secondsUntil(dailyDeadline(now), now.getTime());
}

export function agentRunDeadline(
  started: Date,
  durationMinutes: AgentRunDurationMinutes = DEFAULT_AGENT_RUN_DURATION_MINUTES
) {
  const startedAt = started.getTime();
  const dailyEnd = dailyDeadline(started);
  // Leave the Durable manager time to checkpoint before the sandbox is shut down.
  const dailyPauseAt = dailyEnd - CHECKPOINT_GRACE_MS;
  const budgetEnd = startedAt + durationMinutes * 60_000;
  const pauseAt = Math.min(budgetEnd, dailyPauseAt);
  return {
    startedAt,
    pauseAt,
    sandboxEndsAt: Math.min(dailyEnd, budgetEnd + 30_000),
    daily: dailyPauseAt <= budgetEnd,
    closureAt: dailyEnd - 10 * 60_000,
    reminders: ([50, 80, 90] as const).map((percent) => ({
      percent,
      at: Math.round(startedAt + (pauseAt - startedAt) * (percent / 100)),
    })),
  };
}

export const RUN_TIME_REMINDERS = {
  50: 'You have used 50 percent of your available runtime. Review your progress and plan the remaining time.',
  80: 'You have used 80 percent of your available runtime. Focus on the most important remaining steps, the necessary checks, and wrapping up.',
  90: 'You have used 90 percent of your available runtime. Start no new work. Save your progress and report the final status.',
} as const;
