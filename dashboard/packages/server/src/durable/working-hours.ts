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
    throw new Error(
      'Ab 22:45 Uhr werden keine neuen Agentenarbeiten gestartet. Bitte morgen fortsetzen.'
    );
}

function dailyDeadline(now: Date): number {
  // At 18:00 UTC the Berlin date and the evening UTC offset are unambiguous,
  // even on the Sundays when the offset changes in the morning.
  const date = berlinWorkday(now);
  const evening = new Date(date + 'T18:00:00.000Z');
  return evening.getTime() + (22 * 60 + 55 - berlinMinutes(evening)) * 60_000;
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
  const dailyPauseAt = dailyEnd - 30_000;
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
  50: 'Du hast 50 Prozent deiner verfügbaren Laufzeit verbraucht. Prüfe den Fortschritt und plane die verbleibende Zeit.',
  80: 'Du hast 80 Prozent deiner verfügbaren Laufzeit verbraucht. Konzentriere dich auf die wichtigsten offenen Schritte, die nötigen Prüfungen und den Abschluss.',
  90: 'Du hast 90 Prozent deiner verfügbaren Laufzeit verbraucht. Beginne keine neue Arbeit mehr. Sichere den aktuellen Stand und gib deine Abschlussmeldung aus.',
} as const;
