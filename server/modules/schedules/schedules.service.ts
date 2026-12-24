import { randomUUID } from 'node:crypto';

import {
  rozSession,
  getConnection,
  schedulesDb,
  sessionsDb,
} from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { peekReceipt, runWithReceipt, sessionControlService, submissionDispatcher } from '@/modules/session-control/index.js';
import { broadcastSchedulesChanged, broadcastSessionRemoved, broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import {
  AppError,
  cursor,
  fields,
  invalid,
  isOwnerScopedProvider,
  nextScheduleTime,
  pageSize,
  readCursor,
  scheduleTiming,
} from '@/shared/index.js';
import type { Schedule, ScheduleRun } from '@/shared/index.js';

import {
  definitionOf,
  latestScheduleTime,
  scheduleDefinition,
} from './schedule-timing.js';

/**
 * Tells every open socket that a schedule or one of its runs changed, so the
 * schedules page and the sidebar indicator refresh instead of polling. Ids only;
 * clients read the detail through their own authenticated requests. Called after
 * the owning transaction commits, never inside it.
 */
function announce(userId: number, task: Pick<Schedule, 'scheduleId' | 'sessionId'>): void {
  broadcastSchedulesChanged(userId, task);
}

function owned(userId: number, id: string, includeDeleted = false): Schedule {
  const task = schedulesDb.get(id);
  if (!task || task.userId !== userId || (task.deleted && !includeDeleted))
    invalid('Schedule not found.', 'SCHEDULE_NOT_FOUND', 404);
  return task;
}

// Top-level identifiers let the existing replay and permanent-deletion guards track the new target.
type Rotation = {
  scheduleId: string;
  sessionId: string;
  previousSessionId: string;
  previousSessionArchived: boolean;
  schedule: Schedule;
};

function activeSession(userId: number, id: string) {
  const session = sessionsDb.getSessionById(id);
  if (!session || session.isArchived || !sessionsDb.canAccessSession(id, userId) || rozSession(id))
    invalid('Target session is missing or archived.', 'SESSION_UNAVAILABLE', 409);
  if (chatRunRegistry.isMutationReserved(id))
    invalid('Target session is being modified.', 'SESSION_BUSY', 409);
  return session;
}
function save(task: Schedule, changes: Partial<Schedule>, now = new Date()): Schedule {
  const updated = {
    ...task,
    ...changes,
    revision: task.revision + 1,
    updatedAt: now.toISOString(),
  };
  schedulesDb.save(updated);
  return updated;
}
function revision(input: unknown, task: Schedule) {
  if (!Number.isSafeInteger(input) || input !== task.revision)
    invalid('Schedule changed; reload and retry with its revision.', 'REVISION_CONFLICT', 409);
}
function validateScheduleReplay(result: unknown) {
  const record = result as { scheduleId?: string; deleted?: boolean };
  if (record.deleted || !record.scheduleId)
    invalid('Schedule or session was deleted.', 'RESOURCE_DELETED', 410);
  const current = schedulesDb.get(record.scheduleId);
  if (!current || current.deleted)
    invalid('Schedule or session was deleted.', 'RESOURCE_DELETED', 410);
}

function receipt<T>(
  userId: number,
  operation: string,
  token: unknown,
  input: unknown,
  perform: () => T,
): T {
  return runWithReceipt({
    userId,
    operation,
    token,
    input,
    execute: perform,
    transactional: false,
    validateReplay: validateScheduleReplay,
  });
}
function record(
  task: Schedule,
  when: string,
  source: ScheduleRun['source'],
  reason: string | null,
  now: Date,
): ScheduleRun {
  const run: ScheduleRun = {
    runId: randomUUID(),
    scheduleId: task.scheduleId,
    sessionId: task.sessionId,
    scheduledFor: when,
    source,
    state: reason ? 'skipped' : 'queued',
    reason,
    submissionId: null,
    createdAt: now.toISOString(),
    snapshot: definitionOf(task),
  };
  if (!reason) {
    const submission = sessionControlService.enqueue(
      task.userId,
      task.sessionId,
      task.message,
      { model: task.model, permissionMode: task.permissionMode, recordResult: false },
    );
    run.submissionId = submission.submissionId;
  }
  schedulesDb.addRun(run, source === 'scheduled' ? when : run.runId);
  return run;
}

/** API and scheduler share task ownership, edits, trigger transactions and submission lifecycle. */
export const schedulesService = {
  list(userId: number, raw: unknown) {
    const input = fields(raw, ['maxItems', 'startingToken']);
    const scope = `schedules:${userId}`;
    const position = readCursor(input.startingToken, scope);
    if (position && (position.length !== 1 || typeof position[0] !== 'string'))
      invalid('Invalid startingToken.');
    const limit = pageSize(input.maxItems);
    const rows = schedulesDb.list(userId, String(position?.[0] ?? ''), limit + 1);
    return {
      items: rows.slice(0, limit),
      nextToken: rows.length > limit ? cursor(scope, [rows[limit - 1].scheduleId]) : null,
    };
  },
  show: owned,
  preview(raw: unknown, now = new Date()) {
    const timing = scheduleTiming(fields(raw, ['cron', 'runAt', 'timezone']));
    const times: string[] = [];
    let after = now;
    for (let i = 0; i < 5; i++) {
      const next = nextScheduleTime(timing, after);
      if (!next) break;
      times.push(next);
      after = new Date(next);
    }
    return { ...timing, times };
  },
  async create(userId: number, raw: unknown) {
    const {
      clientToken,
      enabled = true,
      ...data
    } = fields(raw, [
      'name',
      'sessionId',
      'message',
      'cron',
      'runAt',
      'timezone',
      'misfirePolicy',
      'model',
      'permissionMode',
      'enabled',
      'clientToken',
    ]);
    if (typeof enabled !== 'boolean') invalid('enabled must be boolean.');
    const definition = scheduleDefinition(data);
    const request = { ...definition, enabled };
    // Retry receipts before probing the target: an acknowledged create remains acknowledged after it runs.
    const replayed = peekReceipt<Schedule>({
      userId,
      operation: 'schedule.create',
      token: clientToken,
      input: request,
      validateReplay: validateScheduleReplay,
    });
    if (replayed) {
      return replayed;
    }
    await sessionControlService.validateOverrides(
      userId,
      definition.sessionId,
      definition.model,
      definition.permissionMode,
    );
    const created = getConnection().transaction(() =>
      receipt(userId, 'schedule.create', clientToken, request, () => {
        activeSession(userId, definition.sessionId);
        const now = new Date();
        const nextRunAt = nextScheduleTime(definition, now);
        if (!nextRunAt) invalid('runAt must be in the future.');
        const task: Schedule = {
          ...definition,
          scheduleId: randomUUID(),
          userId,
          enabled,
          deleted: false,
          revision: 1,
          nextRunAt: enabled ? nextRunAt : null,
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
        };
        schedulesDb.save(task);
        return task;
      }),
    )();
    announce(userId, created);
    return created;
  },
  async update(userId: number, id: string, raw: unknown) {
    const { revision: expected, ...changes } = fields(raw, [
      'revision',
      'sessionId',
      'name',
      'message',
      'cron',
      'runAt',
      'timezone',
      'misfirePolicy',
      'model',
      'permissionMode',
    ]);
    const before = owned(userId, id);
    revision(expected, before);
    const definition = scheduleDefinition({ ...definitionOf(before), ...changes });
    await sessionControlService.validateOverrides(
      userId,
      definition.sessionId,
      definition.model,
      definition.permissionMode,
    );
    const updated = getConnection().transaction(() => {
      const current = owned(userId, id);
      revision(expected, current);
      activeSession(userId, definition.sessionId);
      const timingChanged =
        definition.cron !== current.cron ||
        definition.runAt !== current.runAt ||
        definition.timezone !== current.timezone;
      const nextRunAt = timingChanged
        ? nextScheduleTime(definition, new Date())
        : current.nextRunAt;
      if (current.enabled && !nextRunAt) invalid('runAt must be in the future.');
      save(current, { ...definition, nextRunAt: current.enabled ? nextRunAt : null });
      // Re-read the join so the response describes the new provider, project and title.
      return owned(userId, id);
    })();
    if (before.sessionId !== updated.sessionId) announce(userId, before);
    announce(userId, updated);
    return updated;
  },
  async rotateSession(userId: number, id: string, raw: unknown): Promise<Rotation> {
    const { revision: expected, archivePrevious = true, clientToken } =
      fields(raw, ['revision', 'archivePrevious', 'clientToken']);
    if (typeof archivePrevious !== 'boolean') invalid('archivePrevious must be boolean.');
    const operation = 'schedule.rotate-session';
    const input = { scheduleId: id, revision: expected, archivePrevious };
    const replay = peekReceipt<Rotation>({
      userId, operation, token: clientToken, input, validateReplay: validateScheduleReplay,
    });
    if (replay) return replay;

    const before = owned(userId, id);
    revision(expected, before);
    const previousSessionId = before.sessionId;
    const previous = activeSession(userId, previousSessionId);
    const createSession = await sessionControlService.prepareEmptySessionCopy(userId, previousSessionId);

    let changed = false;
    const commit = getConnection().transaction(() =>
      receipt(userId, operation, clientToken, input, () => {
        const current = owned(userId, id);
        revision(expected, current);
        if (current.sessionId !== previousSessionId)
          invalid('Schedule target changed. Reload and retry.', 'REVISION_CONFLICT', 409);
        if (archivePrevious) {
          // withIdleSession holds the mutation reservation. Even paused tasks may resume later.
          if (schedulesDb.listForSession(previousSessionId).some(task => task.scheduleId !== id))
            invalid('Another schedule targets this session. Retry without archiving it.', 'SESSION_SHARED', 409);
        } else {
          activeSession(userId, previousSessionId);
        }
        const sessionId = createSession();
        activeSession(userId, sessionId);
        // schedules_archive pauses every enabled task still pointing to the old session.
        save(current, { sessionId });
        if (archivePrevious) sessionsDb.updateSessionIsArchived(previousSessionId, true);
        changed = true;
        return {
          scheduleId: id, sessionId, previousSessionId, previousSessionArchived: archivePrevious,
          schedule: owned(userId, id),
        };
      }),
    );
    const result = archivePrevious
      ? await sessionControlService.withIdleSession(previousSessionId, () => commit.immediate())
      : commit.immediate();
    if (changed) {
      announce(userId, before);
      announce(userId, result.schedule);
      if (archivePrevious) {
        await providerRuntimeService.closeSession(previous.provider, previousSessionId);
        broadcastSessionRemoved(previousSessionId, previous.project_path,
          isOwnerScopedProvider(previous.provider) ? userId : undefined);
      }
      void broadcastSessionUpserted(result.sessionId).catch(error => console.error('[Schedules] Broadcast failed', error));
    }
    return result;
  },
  change(userId: number, id: string, action: 'pause' | 'resume' | 'delete') {
    const changed = getConnection().transaction(() => {
      const task = owned(userId, id, action === 'delete');
      if (action === 'resume') {
        if (task.enabled) return task;
        activeSession(userId, task.sessionId);
        const nextRunAt = nextScheduleTime(task, new Date());
        if (!nextRunAt) invalid('Update the one-time runAt before resuming.');
        return save(task, { enabled: true, nextRunAt });
      }
      return save(task, {
        enabled: false,
        nextRunAt: null,
        deleted: action === 'delete' || task.deleted,
      });
    })();
    announce(userId, changed);
    return changed;
  },
  run(userId: number, id: string, raw: unknown = {}) {
    const input = fields(raw, ['clientToken']);
    const run = getConnection().transaction(() =>
      receipt(userId, 'schedule.run', input.clientToken, { scheduleId: id }, () => {
        const task = owned(userId, id);
        activeSession(userId, task.sessionId);
        if (schedulesDb.pending(id))
          invalid('The previous execution has not finished.', 'SCHEDULE_BUSY', 409);
        const now = new Date();
        return record(task, now.toISOString(), 'manual', null, now);
      }),
    )();
    announce(userId, run);
    submissionDispatcher.wake();
    return run;
  },
  runs(userId: number, id: string, raw: unknown) {
    owned(userId, id, true);
    const input = fields(raw, ['maxItems', 'startingToken']);
    const scope = `schedule-runs:${userId}:${id}`;
    const position = readCursor(input.startingToken, scope);
    if (position && (position.length !== 2 || !position.every((v) => typeof v === 'string')))
      invalid('Invalid startingToken.');
    const limit = pageSize(input.maxItems);
    const rows = schedulesDb.runs(id, position as [string, string] | null, limit + 1);
    const last = rows[limit - 1];
    return {
      items: rows.slice(0, limit),
      nextToken: rows.length > limit ? cursor(scope, [last.createdAt, last.runId]) : null,
    };
  },
  execution(userId: number, id: string, runId: string) {
    owned(userId, id, true);
    const run = schedulesDb.run(runId);
    if (!run || run.scheduleId !== id) invalid('Execution not found.', 'RUN_NOT_FOUND', 404);
    // State and failure reason already come from the linked submission; the output is in the session.
    return run;
  },
  async cancel(userId: number, id: string, runId: string) {
    const run = this.execution(userId, id, runId);
    if (run.submissionId)
      await submissionDispatcher.cancel(userId, run.sessionId, run.submissionId);
    announce(userId, run);
    return this.execution(userId, id, runId);
  },
};

const PRUNE_RUNS_INTERVAL_MS = 5 * 60 * 1000;

/** Called by the server timer and deterministic tests. Each task's progression and enqueue commit atomically. */
export function dispatchSchedules(now = new Date(), options: { prune?: boolean } = {}): number {
  let count = 0;
  for (const candidate of schedulesDb.due(now.toISOString())) {
    try {
      const outcome = getConnection().transaction(() => dispatchOne(candidate.scheduleId, now))();
      count += outcome.dispatched;
      // After the commit, so a rolled-back trigger never announces a change nobody can see.
      if (outcome.changed) announce(candidate.userId, candidate);
    } catch (error) {
      console.error('[Schedules] Dispatch failed', { scheduleId: candidate.scheduleId, error });
    }
  }
  if (count > 0) {
    submissionDispatcher.wake();
  }
  // `schedulesDb.addRun()` already prunes per schedule on every newly recorded run; only run
  // a global sweep on idle polls (when requested) to trim runs that finished asynchronously.
  if (count === 0 && options.prune !== false) {
    schedulesDb.pruneRuns();
  }
  return count;
}
function dispatchOne(id: string, now: Date): { dispatched: number; changed: boolean } {
  const task = schedulesDb.get(id);
  if (!task?.enabled || task.deleted || !task.nextRunAt || task.nextRunAt > now.toISOString())
    return { dispatched: 0, changed: false };
  if (chatRunRegistry.isMutationReserved(task.sessionId)) return { dispatched: 0, changed: false };
  const session = sessionsDb.getSessionById(task.sessionId);
  if (!session || session.isArchived || !sessionsDb.canAccessSession(task.sessionId, task.userId) || rozSession(task.sessionId)) {
    save(task, { enabled: false, nextRunAt: null }, now);
    return { dispatched: 0, changed: true };
  }
  const late = now.getTime() - Date.parse(task.nextRunAt) >= 60000;
  const when =
    late && task.misfirePolicy === 'latest' ? latestScheduleTime(task, now) : task.nextRunAt;
  const reason =
    late && task.misfirePolicy === 'skip'
      ? `Missed occurrence(s) between ${task.nextRunAt} and ${now.toISOString()}.`
      : schedulesDb.pending(id)
        ? 'Previous execution is still queued, running or waiting for input.'
        : null;
  let dispatched = 0;
  try {
    record(task, when, 'scheduled', reason, now);
    if (!reason) dispatched = 1;
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    const run: ScheduleRun = {
      runId: randomUUID(),
      scheduleId: id,
      sessionId: task.sessionId,
      scheduledFor: when,
      source: 'scheduled',
      state: 'failed',
      reason: error.message,
      submissionId: null,
      createdAt: now.toISOString(),
      snapshot: definitionOf(task),
    };
    schedulesDb.addRun(run, when);
  }
  const nextRunAt = nextScheduleTime(task, now);
  save(task, { nextRunAt, enabled: Boolean(nextRunAt) }, now);
  return { dispatched, changed: true };
}

let scheduleDispatcherTimer: ReturnType<typeof setInterval> | undefined;

/** Server startup owns the timer; scheduling only enqueues, so model execution cannot block it. */
export function startScheduleDispatcher() {
  if (scheduleDispatcherTimer) return;
  let lastPruneAt = 0;
  const poll = () => {
    try {
      const now = new Date();
      const nowMs = now.getTime();
      const shouldPrune = nowMs - lastPruneAt >= PRUNE_RUNS_INTERVAL_MS || nowMs < lastPruneAt;
      dispatchSchedules(now, { prune: shouldPrune });
      if (shouldPrune) lastPruneAt = nowMs;
    } catch (error) {
      console.error('[Schedules] Poll failed', error);
    }
  };
  scheduleDispatcherTimer = setInterval(poll, 5000);
  scheduleDispatcherTimer.unref();
  poll();
}

/** Server shutdown releases the timer; persisted triggers survive restart. */
export function closeScheduleDispatcher() {
  clearInterval(scheduleDispatcherTimer);
  scheduleDispatcherTimer = undefined;
}
