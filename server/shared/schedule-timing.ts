import { CronExpressionParser } from 'cron-parser';

import { invalid, stringField } from './fork-utils.js';

//----------------- ROZ AND SCHEDULES TIMING ------------
function zone(value: unknown): string {
  const timezone = stringField(value, 'timezone', true)!;
  if (timezone.length > 100) invalid('timezone is too long.');
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone }).format();
  } catch {
    invalid('timezone must be an IANA time zone, for example Asia/Shanghai.');
  }
  return timezone;
}

function timestamp(value: unknown): string {
  const text = stringField(value, 'runAt', true)!;
  if (
    !/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(text) ||
    !Number.isFinite(Date.parse(text))
  ) {
    invalid('runAt must be an ISO timestamp with an explicit offset.');
  }
  const datePart = text.slice(0, 10);
  if (new Date(datePart + 'T00:00:00Z').toISOString().slice(0, 10) !== datePart) {
    invalid('runAt contains an invalid calendar date.');
  }
  return new Date(text).toISOString();
}

/** Roz and Schedules use normalized UTC instants. Return the first occurrence strictly after the cursor, or null for an expired one-shot. */
export function nextScheduleTime(
  definition: { cron: string | null; runAt: string | null; timezone: string },
  after: Date,
): string | null {
  if (definition.runAt) return definition.runAt > after.toISOString() ? definition.runAt : null;
  try {
    return CronExpressionParser.parse(definition.cron!, {
      currentDate: after,
      tz: definition.timezone,
    })
      .next()
      .toISOString();
  } catch (error) {
    invalid(`Invalid cron expression: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Roz and Schedules require a zone and exactly one offset timestamp or five-field numeric cron. Reject macros and parser extensions before scheduling. */
export function scheduleTiming(input: Record<string, unknown>) {
  const timezone = zone(input.timezone);
  const cron =
    input.cron === null || input.cron === undefined
      ? null
      : stringField(input.cron, 'cron', true)!.trim();
  const runAt = input.runAt === null || input.runAt === undefined ? null : timestamp(input.runAt);
  if (Boolean(cron) === Boolean(runAt)) invalid('Specify exactly one of cron or runAt.');
  if (
    cron &&
    (cron.length > 256 || cron.split(/\s+/).length !== 5 || !/^[\d*,/\s-]+$/.test(cron))
  ) {
    invalid('cron must contain five numeric fields: minute hour day-of-month month day-of-week.');
  }
  const timing = { cron, runAt, timezone };
  nextScheduleTime(timing, new Date());
  return timing;
}
