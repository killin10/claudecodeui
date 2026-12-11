import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

import { nextScheduleTime, scheduleTiming } from '@/modules/schedules/index.js';
import { providerCapabilitiesService } from '@/modules/providers/index.js';
import { getConnection, personalAgentDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import {
  assistantProviders,
  type AgentDetail,
  type AgentTaskSessionContext,
  type AgentExecution,
  type AgentMessage,
  type AgentSettings,
  type AgentTask,
} from '@/shared/index.js';

import { ASSISTANT_NAME_LIMIT, DEFAULT_AGENT_DIGEST } from '../../../shared/personal-agent.js';
import type { AssistantTextKey } from '../../../shared/i18n/personal-agent/index.js';

import { AssistantError, assistantStrings } from './agent-i18n.js';
import { assistantArtifactPath, assistantWorkspacesRoot } from './agent-paths.js';
import { wakeAgentWorker } from './agent-wake.js';

type AgentRunInputBase = {
  instructions: string;
  profile: string;
  memory: string;
  request: string;
  approvalQuestion?: string;
  scheduledFor?: string;
  history?: AgentMessage[];
  restartInstruction?: string;
};

/** Serialized input payload for a background task execution run. Used within `personal-agent`. */
export type AgentTaskRunInput = AgentRunInputBase & {
  task: AgentTask;
  reporting?: 'tools';
  latestArtifacts?: Array<{ title: string; body: string; version: number }>;
};

/** Serialized input payload for a main assistant conversation run. Used within `personal-agent`. */
export type AgentMainRunInput = AgentRunInputBase & {
  task?: undefined;
  assistantName?: string;
  interactive?: true;
  taskUpdates?: {
    recent: Array<{ taskId: string; run: string; role: string; body: string }>;
    questions: Array<{ taskId: string; title: string; questionId: string; question: string; revision: number }>;
  };
  quotedEvent?: { taskId: string; kind: string; reference: string; body: string };
};

/** Discriminated input JSON stored on `agent_runs.input` (task run vs main conversation run). Used within `personal-agent`. */
export type AgentRunInput = AgentTaskRunInput | AgentMainRunInput;

/** Type guard narrowing an `AgentRunInput` to a task-scoped run payload. Used by `agent-worker.ts` and `agent-results.ts`. */
export function isTaskRunInput(input: AgentRunInput): input is AgentTaskRunInput {
  return Boolean(input.task);
}

/** Serializes a typed `AgentRunInput` into the JSON stored on `agent_runs.input`. Used by `agent.service.ts`, `agent-session.ts`, and `agent-worker.ts`. */
export function serializeAgentRunInput(input: AgentRunInput): string {
  return JSON.stringify(input);
}

/** Parses and validates the persisted JSON stored on `agent_runs.input`. Used by `agent-worker.ts`, `agent-results.ts`, and `agent-mcp.ts`. */
export function parseAgentRunInput(raw: string): AgentRunInput {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AssistantError('invalidResult');
  }
  const record = parsed as Record<string, unknown>;
  return {
    instructions: typeof record.instructions === 'string' ? record.instructions : '',
    profile: typeof record.profile === 'string' ? record.profile : '',
    memory: typeof record.memory === 'string' ? record.memory : '',
    request: typeof record.request === 'string' ? record.request : '',
    ...(record as Partial<AgentRunInput>),
  } as AgentRunInput;
}

const defaults: AgentSettings = {
  name: '',
  provider: 'opencode',
  permissionMode: 'default',
  effort: '',
  model: '',
  taskExecution: null,
  instructions: '',
  profile: '',
  memory: '',
};
const db = getConnection;
let activeCommitEffects: Array<() => void> | null = null;

/** Runs a synchronous SQLite transaction and flushes registered post-commit side effects only if it commits. Supports safe savepoint nesting. Used within `personal-agent`. */
export function runCommittedTransaction<T>(apply: () => T): T {
  const parentEffects = activeCommitEffects;
  const localEffects: Array<() => void> = [];
  activeCommitEffects = localEffects;
  let result: T;
  let committed = false;
  try {
    result = db().transaction(apply)();
    committed = true;
  } finally {
    activeCommitEffects = parentEffects;
  }
  if (committed) {
    if (parentEffects) {
      parentEffects.push(...localEffects);
    } else {
      for (const effect of localEffects) {
        effect();
      }
    }
  }
  return result;
}

/** Schedules a side effect to run only after the surrounding `runCommittedTransaction` commits (or immediately if outside one). Used within `personal-agent`. */
export function afterCommit(effect: () => void): void {
  if (activeCommitEffects) {
    activeCommitEffects.push(effect);
  } else {
    effect();
  }
}

function notifyTasksChanged(owner: number) {
  afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), owner));
}

/** Retains the newest command receipts per owner so `idempotency_receipts` stays bounded. Used by `agent-worker.ts` and tests. */
export function pruneOldCommands(keepPerOwner = 1000, maxAgeDays = 30, nowMs = Date.now()) {
  personalAgentDb.pruneOldCommands(keepPerOwner, maxAgeDays, nowMs);
}

function invalid(key: AssistantTextKey, statusCode = 400): never {
  throw new AssistantError(key, statusCode);
}

/** Transport and tool schemas both enforce bounded plain text. */
export function bounded(value: unknown, name: string, max = 50000, optional = false): string {
  if (value == null && optional) return '';
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) {
    throw new AssistantError('invalidField', 400, { name, max });
  }
  return value.trim();
}

/** Routes and legacy model-only commands share the same executor selection rules. */
export function parseExecution(input: Record<string, unknown>, previous: AgentExecution): AgentExecution {
  const provider = input.provider ?? previous.provider;
  if (typeof provider !== 'string' || !Object.hasOwn(assistantProviders, provider))
    invalid('unsupported');
  const model = bounded(
    input.model ?? (provider === previous.provider ? previous.model : ''),
    'model',
    256,
    true,
  );
  const retained = provider === previous.provider && model === previous.model ? previous.effort : '';
  const executor = provider as AgentExecution['provider'];
  const mode = input.permissionMode ?? (provider === previous.provider ? previous.permissionMode : 'default');
  const { permissionModes } = providerCapabilitiesService.getProviderCapabilities(executor);
  if (typeof mode !== 'string' || !permissionModes.includes(mode)) invalid('invalidPermissionMode');
  return {
    provider: executor,
    permissionMode: mode,
    model,
    effort: bounded(input.effort ?? retained, 'effort', 80, true),
  };
}

/** Parses optional task-level execution defaults (`null` resets to inheriting main conversation defaults, `undefined` preserves previous). Used by `agent.service.ts` and `agent-actions.ts`. */
export function parseOptionalTaskExecution(
  input: unknown,
  previous: AgentExecution | null,
  mainSelection: AgentExecution,
): AgentExecution | null {
  if (input === undefined) return previous ?? null;
  if (input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new AssistantError('invalidField', 400, { name: 'taskExecution', max: 1 });
  }
  return parseExecution(input as Record<string, unknown>, previous ?? mainSelection);
}

/** Web commands and MCP calls share durable replay semantics within separate namespaces. */
export function command<T>(owner: number, key: string, args: unknown, apply: () => T): T {
  const fingerprint = createHash('sha256').update(JSON.stringify(args)).digest('hex');
  return runCommittedTransaction(() => {
    const prior = personalAgentDb.getCommand(owner, key);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        invalid('replayMismatch', 409);
      return JSON.parse(prior.result) as T;
    }
    const result = apply();
    personalAgentDb.insertCommand(owner, key, fingerprint, JSON.stringify(result));
    return result;
  });
}

const PRIORITY_USER = 100;
const PRIORITY_DEADLINE_OR_ONCE = 80;
const PRIORITY_CRON = 50;

function settings(owner: number): AgentSettings {
  const raw = personalAgentDb.getSettingsJson(owner);
  const parsed = raw ? (JSON.parse(raw) as Partial<AgentSettings>) : undefined;
  const governance = personalAgentDb.getGovernance(owner);
  const taskExecution =
    parsed?.taskExecution && typeof parsed.taskExecution === 'object' && !Array.isArray(parsed.taskExecution)
      ? parsed.taskExecution
      : null;
  const name = typeof parsed?.name === 'string' ? parsed.name.trim() : '';
  return { ...defaults, ...parsed, name, digest: { ...DEFAULT_AGENT_DIGEST, ...parsed?.digest }, taskExecution, ...governance };
}

function displayName(owner: number, name = settings(owner).name): string {
  return name || assistantStrings(owner).title;
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : null;
  // At most two UTF-16 code units per code point; reject large inputs before allocating an array.
  if (name === null || name.length > 2 * ASSISTANT_NAME_LIMIT || Array.from(name).length > ASSISTANT_NAME_LIMIT) {
    throw new AssistantError('invalidField', 400, { name: 'name', max: ASSISTANT_NAME_LIMIT });
  }
  return name;
}

function parseGovernance(
  input: Record<string, unknown>,
  previous: AgentSettings,
): { paused: boolean; dailyRunLimit: number; maxConcurrentRuns: number } {
  const paused = input.paused === undefined ? Boolean(previous.paused) : input.paused;
  if (typeof paused !== 'boolean') {
    throw new AssistantError('invalidField', 400, { name: 'paused', max: 1 });
  }
  const dailyRunLimit =
    input.dailyRunLimit === undefined ? (previous.dailyRunLimit ?? 0) : Number(input.dailyRunLimit);
  if (!Number.isSafeInteger(dailyRunLimit) || dailyRunLimit < 0 || dailyRunLimit > 1000) {
    throw new AssistantError('invalidField', 400, { name: 'dailyRunLimit', max: 1000 });
  }
  const requested = input.maxConcurrentRuns === undefined ? (previous.maxConcurrentRuns ?? 0) : input.maxConcurrentRuns;
  // Accept numeric strings from older API clients, but never coerce null/false/blank to unlimited.
  const maxConcurrentRuns = typeof requested === 'string' && requested.trim() ? Number(requested) : requested;
  if (typeof maxConcurrentRuns !== 'number' || !Number.isSafeInteger(maxConcurrentRuns) || maxConcurrentRuns < 0) {
    throw new AssistantError('invalidField', 400, { name: 'maxConcurrentRuns', max: Number.MAX_SAFE_INTEGER });
  }
  return { paused, dailyRunLimit, maxConcurrentRuns };
}

function task(owner: number, id: string): AgentTask {
  return personalAgentDb.getTask(owner, id) ?? invalid('taskMissing', 404);
}

function ensureAgentSession(owner: number, id: string, selection: AgentExecution, replace = false, directoryOverride?: string) {
  const cwd = directoryOverride ?? ((id && task(owner, id).cwd) || personalAgentDb.getWorkspacePath(owner));
  const previous = personalAgentDb.findLatestAgentSession(owner, id);
  if (!replace && previous?.model === selection.model && previous.provider === selection.provider && previous.cwd === cwd && !previous.legacyTools)
    return previous.id;
  const key = randomUUID();
  const directory = path.join(assistantWorkspacesRoot(), key);
  personalAgentDb.insertAgentSession({
    id: key,
    owner,
    task: id,
    model: selection.model,
    directory,
    provider: selection.provider,
    effort: selection.effort,
    permissionMode: selection.permissionMode,
    cwd,
    reportToken: id ? randomBytes(32).toString('hex') : '',
  });
  return key;
}

function schedule(
  owner: number,
  id: string,
  selection: AgentExecution,
  revision: number,
  body: string,
  approvalQuestion = '',
  scheduledFor?: string,
  triggerId: string | null = null,
  priority = PRIORITY_USER,
) {
  const run = randomUUID();
  const context = settings(owner);
  const history = personalAgentDb.listMessages(owner, id, Number.MAX_SAFE_INTEGER, 200).slice(-16);
  const baseInput: AgentRunInputBase = {
    instructions: context.instructions,
    profile: context.profile,
    memory: context.memory,
    request: body,
    approvalQuestion,
    scheduledFor,
    history,
  };
  const payload: AgentRunInput = id
    ? { ...baseInput, task: task(owner, id) }
    : { ...baseInput, assistantName: displayName(owner, context.name) };
  const input = serializeAgentRunInput(payload);
  personalAgentDb.insertRun({
    id: run,
    owner,
    task: id,
    revision,
    model: selection.model,
    input,
    agentSessionId: ensureAgentSession(owner, id, selection),
    provider: selection.provider,
    effort: selection.effort,
    permissionMode: selection.permissionMode,
    triggerId,
    scheduledFor: scheduledFor ?? null,
    priority,
  });
  return { run };
}

function setScheduleTrigger(
  owner: number,
  id: string,
  input: { cron?: unknown; runAt?: unknown; timezone?: unknown; reminderOnly?: unknown },
): 'cron' | 'once' {
  if (input.reminderOnly !== undefined && (typeof input.reminderOnly !== 'boolean' || !input.runAt)) {
    throw new AssistantError('invalidField',400,{name:'reminderOnly',max:1});
  }
  const timezone = input.timezone === undefined || input.timezone === '' ? 'UTC' : input.timezone;
  const timing = scheduleTiming({ cron: input.cron, runAt: input.runAt, timezone });
  const next = nextScheduleTime(timing, new Date());
  if (!next) invalid('invalidDate');
  if (timing.cron) {
    personalAgentDb.disableTaskTriggersByKind(owner, id, ['once']);
    personalAgentDb.upsertTaskTrigger({
      id: randomUUID(),
      owner,
      taskId: id,
      kind: 'cron',
      cron: timing.cron,
      timezone: timing.timezone,
      nextFireAt: Date.parse(next),
    });
    return 'cron';
  }
  personalAgentDb.disableTaskTriggersByKind(owner, id, ['cron']);
  personalAgentDb.upsertTaskTrigger({
    id: randomUUID(),
    owner,
    taskId: id,
    kind: 'once',
    specJson: input.reminderOnly === undefined ? undefined : JSON.stringify({reminderOnly:input.reminderOnly}),
    cron: null,
    timezone: timing.timezone,
    nextFireAt: Date.parse(next),
  });
  return 'once';
}

function setDeadlineTrigger(owner: number, id: string, deadline: unknown, timezone?: unknown) {
  if (deadline === '' || deadline === null) {
    personalAgentDb.disableTaskTriggersByKind(owner, id, ['deadline']);
    return;
  }
  const zone = timezone === undefined || timezone === '' ? 'UTC' : timezone;
  const timing = scheduleTiming({ runAt: deadline, timezone: zone });
  const next = nextScheduleTime(timing, new Date());
  if (!next) invalid('invalidDate');
  personalAgentDb.upsertTaskTrigger({
    id: randomUUID(),
    owner,
    taskId: id,
    kind: 'deadline',
    cron: null,
    timezone: timing.timezone,
    nextFireAt: Date.parse(next),
  });
}

/** The worker evaluates unified triggers (deadline, once, cron, heartbeat), enforces budgets/pauses, and coalesces downtime. */
export function queueDueChecks(now = new Date()) {
  const nowMs = now.getTime();
  const dayStartIso = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const due = personalAgentDb.listDueTriggers(nowMs, dayStartIso);
  for (const item of due) {
    runCommittedTransaction(() => {
      if (item.kind === 'heartbeat') {
        const nextIso = item.cron
          ? nextScheduleTime({ cron: item.cron, timezone: item.timezone, runAt: null }, now)
          : null;
        const hasAttention = personalAgentDb.hasOwnerAttentionItems(item.owner, nowMs);
        const advanced = personalAgentDb.advanceTrigger({
          triggerId: item.triggerId,
          taskId: null,
          nextFireAt: nextIso ? Date.parse(nextIso) : 0,
          nowMs,
          expectedFireAt: item.nextFireAt,
          disable: !nextIso,
          markSucceeded: true,
        });
        if (advanced && hasAttention) {
          afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), item.owner));
        }
        return;
      }

      if (!item.taskId) return;
      const current = task(item.owner, item.taskId);
      const overDailyLimit =
        item.dailyRunLimit > 0 && personalAgentDb.countTaskRunsSince(item.owner, dayStartIso) >= item.dailyRunLimit;

      if (item.kind === 'deadline') {
        const advanced = personalAgentDb.advanceTrigger({
          triggerId: item.triggerId,
          taskId: item.taskId,
          nextFireAt: 0,
          nowMs,
          expectedFireAt: item.nextFireAt,
          disable: true,
          markSucceeded: true,
        });
        if (!advanced) return;
        const hasPendingOrActive =
          personalAgentDb.hasRunInState({ task: item.taskId, state: 'active' })
          || personalAgentDb.hasRunInState({ task: item.taskId, state: 'queued' });
        const blockedFromModelRun =
          Boolean(item.ownerPaused)
          || overDailyLimit
          || current.status === 'paused'
          || current.status === 'waiting'
          || hasPendingOrActive;
        if (blockedFromModelRun) {
          const prompt = `Deadline reached for "${current.title}". Reply with updated instructions, reschedule, or stop this task.`;
          const eventId = personalAgentDb.insertTaskEventMessage(
            {
              id: '',
              owner: item.owner,
              task: item.taskId,
              revision: current.revision + 1,
              model: current.model,
              provider: current.provider,
              effort: current.effort,
              permissionMode: current.permissionMode,
              input: '',
              agentSessionId: '',
              state: 'succeeded',
              session: '',
              submission: '',
              error: '',
            },
            'question',
            prompt,
            nowMs,
            `deadline:${item.triggerId}`,
          );
          if (!current.question) {
            personalAgentDb.createInteraction({
              id: randomUUID(),
              owner: item.owner,
              taskId: item.taskId,
              runId: null,
              timelineEntryId: eventId,
              kind: 'question',
              prompt,
            });
          }
          afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event', eventId }), item.owner));
          return;
        }
        const scheduledFor = new Date(item.nextFireAt).toISOString();
        schedule(
          item.owner,
          item.taskId,
          current,
          current.revision + 1,
          'Task deadline reached. Finalize and deliver the result now, or ask the user whether to extend or stop.',
          '',
          scheduledFor,
          item.triggerId,
          PRIORITY_DEADLINE_OR_ONCE,
        );
        notifyTasksChanged(item.owner);
        return;
      }

      if (overDailyLimit) return;

      if (item.kind === 'once') {
        const advanced = personalAgentDb.advanceTrigger({
          triggerId: item.triggerId,
          taskId: item.taskId,
          nextFireAt: 0,
          nowMs,
          expectedFireAt: item.nextFireAt,
          disable: true,
        });
        if (!advanced) return;
        const scheduledFor = new Date(item.nextFireAt).toISOString();
        schedule(
          item.owner,
          item.taskId,
          current,
          current.revision + 1,
          'Scheduled reminder reached. Complete the requested action and deliver the result to the user.',
          '',
          scheduledFor,
          item.triggerId,
          PRIORITY_DEADLINE_OR_ONCE,
        );
        notifyTasksChanged(item.owner);
        return;
      }

      if (item.kind === 'cron' && item.cron) {
        const timing = { cron: item.cron, timezone: item.timezone, runAt: null };
        const next = nextScheduleTime(timing, now);
        if (!next) return;
        const advanced = personalAgentDb.advanceTrigger({
          triggerId: item.triggerId,
          taskId: item.taskId,
          nextFireAt: Date.parse(next),
          nowMs,
          expectedFireAt: item.nextFireAt,
        });
        if (!advanced) return;
        const scheduledFor = new Date(item.nextFireAt).toISOString();
        const priority = current.deadline ? PRIORITY_DEADLINE_OR_ONCE : PRIORITY_CRON;
        schedule(
          item.owner,
          item.taskId,
          current,
          current.revision + 1,
          'Scheduled check. Review previous findings and report only material changes or a need for input.',
          '',
          scheduledFor,
          item.triggerId,
          priority,
        );
      }
    });
  }
}

function list(owner: number, filters: Record<string, unknown> = {}, offset = 0, limit = 200) {
  const query = bounded(filters.query, 'query', 200, true);
  const status = bounded(filters.status, 'status', 32, true);
  const timestamp = (key: string, fallback: number) => {
    if (!filters[key]) return fallback;
    const value = Date.parse(bounded(filters[key], key, 48));
    return Number.isFinite(value) ? value : invalid('invalidDate');
  };
  return personalAgentDb.listTasks(
    owner,
    query,
    status,
    timestamp('since', 0),
    timestamp('until', Number.MAX_SAFE_INTEGER),
    limit,
    offset,
  );
}

function detail(owner: number, id: string): AgentDetail {
  const item = personalAgentDb.getTaskForDisplay(owner, id) ?? invalid('taskMissing', 404);
  const artifacts = personalAgentDb.listTaskArtifacts(id);
  // While a workspace move is in progress, newly-reported artifacts are materialized
  // into the target directory during migration; omit paths until the move settles.
  const directory = personalAgentDb.isWorkspaceMoving(owner) ? '' : personalAgentDb.getWorkspacePath(owner);
  if (directory) {
    for (const artifact of artifacts) artifact.path = assistantArtifactPath(directory, id, artifact.version);
  }
  const runs = personalAgentDb.listTaskRuns(owner, id);
  const conversationEvent = personalAgentDb.getLatestTaskConversationEventId(owner, id, item.questionId);
  // Progress and delivery already have task-local summaries. Questions are posted to the main conversation.
  const questions = personalAgentDb.listTaskQuestions(owner, id);
  const files = personalAgentDb.listTaskOutputFiles(id);
  const triggers = personalAgentDb.listTaskTriggers(id);
  return {
    files,
    triggers,
    conversationEvent,
    task: item,
    messages: personalAgentDb.listMessages(owner, id, Number.MAX_SAFE_INTEGER, 200),
    questions,
    artifacts,
    runs,
  };
}

function checkRevision(owner: number, id: string, revision: unknown) {
  const item = task(owner, id);
  if (item.revision !== revision) invalid('taskChanged', 409);
  return item;
}

/** Used by authenticated HTTP routes, MCP handlers and the dispatcher. Mutations run atomically with post-commit side effects. */
export const agentService = {
  settings,
  displayName,
  ensureAgentSession,
  list,
  detail,
  taskSession(owner: number, session: string): AgentTaskSessionContext {
    const run = personalAgentDb.findTaskSessionRun(owner, session) ?? invalid('taskMissing', 404);
    const item = personalAgentDb.getTaskForDisplay(owner, run.taskId) ?? invalid('taskMissing', 404);
    const conversationEvent = personalAgentDb.getLatestTaskConversationEventId(owner, item.id, item.questionId) ?? null;
    return {
      ...run, taskTitle: item.title, status: item.status, displayStatus: item.displayStatus ?? item.status,
      revision: item.revision, conversationEvent, questionEvent: item.questionEvent ?? null,
    };
  },
  task,
  replaceAgentSession(run: AgentExecution & { owner: number; task: string; agentSessionId: string }) {
    return runCommittedTransaction(() => {
      const fresh = ensureAgentSession(run.owner, run.task, run, true);
      personalAgentDb.reassignPendingRunsAgentSession(fresh, run.agentSessionId);
      return fresh;
    });
  },
  saveSettings(
    owner: number,
    input: Record<string, unknown>,
    parsedExecution?: AgentExecution,
    parsedTaskExecution?: AgentExecution | null,
    digest?: AgentSettings['digest'],
  ) {
    const previous = settings(owner);
    const governance = parseGovernance(input, previous);
    const mainExecution = parsedExecution ?? parseExecution(input, previous);
    const taskExecution =
      parsedTaskExecution !== undefined
        ? parsedTaskExecution
        : parseOptionalTaskExecution(input.taskExecution, previous.taskExecution ?? null, mainExecution);
    const persisted = {
      ...mainExecution,
      name: input.name === undefined ? previous.name : parseName(input.name),
      taskExecution,
      digest: digest ?? previous.digest,
      instructions: bounded(input.instructions ?? previous.instructions, 'instructions', 8000, true),
      profile: bounded(input.profile ?? previous.profile, 'profile', 8000, true),
      memory: bounded(input.memory ?? previous.memory, 'memory', 16000, true),
    };
    runCommittedTransaction(() => {
      personalAgentDb.saveSettingsJson(owner, JSON.stringify(persisted));
      personalAgentDb.saveGovernance(owner, governance);
      afterCommit(() => wakeAgentWorker());
    });
    return { ...persisted, ...governance };
  },
  create(owner: number, selection: AgentExecution, args: Record<string, unknown>, createdByRunId?: string | null) {
    return runCommittedTransaction(() => {
      const id = randomUUID();
      const title = bounded(args.title, 'title', 200);
      const requirement = bounded(args.requirement, 'requirement');
      const criteria = bounded(args.criteria, 'criteria', 8000);
      if (typeof args.requiresApproval !== 'boolean') invalid('requiresApproval');
      const hasSchedule = args.cron !== undefined || args.runAt !== undefined;
      const isOneShotReminder = args.runAt !== undefined && args.cron === undefined;
      personalAgentDb.insertTask({
        id,
        owner,
        title,
        requirement,
        criteria,
        approval: Number(args.requiresApproval),
        model: selection.model,
        status: isOneShotReminder ? 'running' : 'queued',
        updated: Date.now(),
        provider: selection.provider,
        effort: selection.effort,
        permissionMode: selection.permissionMode,
        cwd: bounded(args.cwd, 'cwd', 4096, true),
        createdByRunId: createdByRunId ?? null,
      });
      if (hasSchedule) {
        setScheduleTrigger(owner, id, { cron: args.cron, runAt: args.runAt, timezone: args.timezone, reminderOnly: args.reminderOnly });
      }
      if (args.deadline !== undefined && args.deadline !== '') {
        setDeadlineTrigger(owner, id, args.deadline, args.timezone);
      }
      personalAgentDb.insertMessage(owner, '', 'assistant', '', id);
      personalAgentDb.insertMessage(owner, id, 'user', requirement);
      if (!isOneShotReminder) {
        schedule(
          owner,
          id,
          selection,
          1,
          requirement,
          '',
          undefined,
          null,
          args.deadline ? PRIORITY_DEADLINE_OR_ONCE : PRIORITY_USER,
        );
      }
      notifyTasksChanged(owner);
      afterCommit(() => wakeAgentWorker());
      return task(owner, id);
    });
  },
  reply(owner: number, id: string, input: Record<string, unknown>) {
    return runCommittedTransaction(() => {
      const item = checkRevision(owner, id, input.revision);
      if (item.deletion || item.status === 'stopping' || (item.status === 'stopped' && input.reopen !== true))
        invalid('taskClosed', 409);
      if (input.questionId && input.questionId !== item.questionId)
        invalid('alreadyAnswered', 409);
      const body = bounded(input.body, 'body');
      if (input.approve === true) {
        if (!input.questionId || !item.question || !item.approval) invalid('noDraft', 409);
        personalAgentDb.clearTaskApproval(id);
      }
      if (input.questionId) {
        personalAgentDb.resolveInteraction(
          String(input.questionId),
          input.approve === true ? 'approved' : 'answered',
          JSON.stringify({ body, approved: input.approve === true }),
        );
      }
      personalAgentDb.insertMessage(owner, id, 'user', body);
      const status = ['paused', 'running'].includes(item.status) ? item.status : 'queued';
      personalAgentDb.updateTaskAfterReply(id, status, Date.now());
      notifyTasksChanged(owner);
      const result = schedule(
        owner,
        id,
        item,
        item.revision + 1,
        body,
        input.questionId ? item.question : '',
      );
      afterCommit(() => wakeAgentWorker());
      return result;
    });
  },
  change(owner: number, id: string, input: Record<string, unknown>, parsedExecution?: AgentExecution) {
    return runCommittedTransaction(() => {
      const item = checkRevision(owner, id, input.revision);
      if (input.action === 'delete') {
        personalAgentDb.cancelQueuedTaskRuns(id);
        personalAgentDb.markTaskDeleting(id, Date.now());
        notifyTasksChanged(owner);
        afterCommit(() => wakeAgentWorker());
        return task(owner, id);
      }
      if (item.deletion || item.status === 'stopping') invalid('waitStop', 409);
      const action = input.action;
      if (action === 'reschedule') {
        const hasUpdate = input.cron !== undefined || input.runAt !== undefined || input.deadline !== undefined;
        if (!hasUpdate || ['completed', 'stopped'].includes(item.status)) invalid('actionUnavailable', 409);
        if (input.cron !== undefined || input.runAt !== undefined) {
          setScheduleTrigger(owner, id, { cron: input.cron, runAt: input.runAt, timezone: input.timezone });
        }
        if (input.deadline !== undefined) {
          setDeadlineTrigger(owner, id, input.deadline, input.timezone);
        }
        personalAgentDb.bumpTaskRevision(id, Date.now());
        notifyTasksChanged(owner);
        afterCommit(() => wakeAgentWorker());
        return task(owner, id);
      }
      if (action === 'directory') {
        personalAgentDb.updateTaskCwd(id, bounded(input.cwd, 'cwd', 4096, true), Date.now());
        notifyTasksChanged(owner);
        return task(owner, id);
      }
      if (action === 'model' || action === 'execution') {
        const execution = parsedExecution ?? parseExecution(input, item);
        personalAgentDb.updateTaskExecution(id, execution, Date.now());
        notifyTasksChanged(owner);
        return task(owner, id);
      }
      const active = personalAgentDb.hasRunInState({ task: id, state: 'active' });
      let status: AgentTask['status'];
      if (action === 'pause' && ['running', 'queued', 'waiting'].includes(item.status)) status = 'paused';
      else if (action === 'resume' && item.status === 'paused') {
        const pending = personalAgentDb.hasRunInState({ task: id, state: 'queued' });
        status = active ? 'running' : pending ? 'queued' : item.question ? 'waiting' : 'completed';
        if (status === 'completed') {
          const last = personalAgentDb.getLatestTaskRunStateAndProtocol(id);
          if (item.nextCheck) status = 'running';
          else if (last?.state === 'succeeded' && last.protocol === 'tools') status = 'running';
          else if (last && last.state !== 'succeeded') status = last.state === 'interrupted' ? 'interrupted' : 'failed';
        }
      } else if ((action === 'stop' || action === 'end') && item.status !== 'completed') {
        personalAgentDb.cancelQueuedTaskRuns(id);
        personalAgentDb.clearTaskQuestion(id);
        status = active ? 'stopping' : action === 'end' ? 'completed' : 'stopped';
        if (active && action === 'end')
          personalAgentDb.markActiveTaskRunEndRequested(id);
      } else return invalid('actionUnavailable', 409);
      personalAgentDb.updateTaskStatus(id, status, Date.now());
      notifyTasksChanged(owner);
      afterCommit(() => wakeAgentWorker());
      return task(owner, id);
    });
  },
};
