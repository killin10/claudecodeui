import { CronExpressionParser } from 'cron-parser';

import { AUTOMATION_PERMISSION_MODES, enumField, fields, invalid, scheduleTiming, stringField } from '@/shared/index.js';
import type { ScheduleDefinition } from '@/shared/index.js';

/** Produces at most one catch-up occurrence even after a long outage. */
export function latestScheduleTime(definition: ScheduleDefinition, now: Date): string {
  if (definition.runAt) return definition.runAt;
  return CronExpressionParser.parse(definition.cron!, {
    currentDate: new Date(now.getTime() + 1),
    tz: definition.timezone,
  })
    .prev()
    .toISOString()!;
}

/** Validates task fields; update merges a complete prior definition before reaching this function. */
export function scheduleDefinition(input: unknown): ScheduleDefinition {
  const data = fields(input, [
    'name',
    'sessionId',
    'message',
    'cron',
    'runAt',
    'timezone',
    'misfirePolicy',
    'model',
    'permissionMode',
  ]);
  const name = stringField(data.name, 'name', true)!.trim();
  const message = stringField(data.message, 'message', true)!;
  if (name.length > 200 || message.length > 1000000)
    invalid('Name is limited to 200 characters and message to 1,000,000 characters.');
  return {
    name,
    message,
    sessionId: stringField(data.sessionId, 'sessionId', true)!,
    ...scheduleTiming(data),
    misfirePolicy: enumField(data.misfirePolicy, 'misfirePolicy', ['skip', 'latest'], 'skip'),
    model: data.model === null ? null : (stringField(data.model, 'model') ?? null),
    permissionMode:
      data.permissionMode === null || data.permissionMode === undefined
        ? null
        : enumField(
            data.permissionMode,
            'permissionMode',
            AUTOMATION_PERMISSION_MODES as readonly NonNullable<ScheduleDefinition['permissionMode']>[],
          ),
  };
}

/** Snapshot stored on each execution, independent of later edits. */
export function definitionOf(value: ScheduleDefinition): ScheduleDefinition {
  const { name, sessionId, message, cron, runAt, timezone, misfirePolicy, model, permissionMode } =
    value;
  return { name, sessionId, message, cron, runAt, timezone, misfirePolicy, model, permissionMode };
}
