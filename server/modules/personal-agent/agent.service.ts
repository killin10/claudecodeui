import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

import { nextScheduleTime, scheduleTiming } from '@/modules/schedules/index.js';
import { providerCapabilitiesService } from '@/modules/providers/index.js';
import { getConnection, personalAgentDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import {
  assistantProviders,
  type AgentDetail,
  type AgentExecution,
  type AgentMessage,
  type AgentSettings,
  type AgentTask,
} from '@/shared/index.js';

import type { AssistantTextKey } from '../../../shared/i18n/personal-agent/index.js';

import { AssistantError } from './agent-i18n.js';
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
  provider: 'opencode',
  permissionMode: 'default',
  effort: '',
  model: '',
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

function settings(owner: number): AgentSettings {
  const raw = personalAgentDb.getSettingsJson(owner);
  return { ...defaults, ...(raw && JSON.parse(raw)) };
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
    : baseInput;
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
  });
  return { run };
}

function setTracking(owner: number, id: string, cron: unknown, timezone: unknown) {
  const timing = scheduleTiming({ cron, timezone });
  const next = nextScheduleTime(timing, new Date());
  personalAgentDb.upsertTaskCronTrigger(owner, id, randomUUID(), timing.cron!, timing.timezone, Date.parse(next!));
}

/** The worker coalesces missed checks and enqueues a normal run under the original task. */
export function queueDueChecks(now = new Date()) {
  const due = personalAgentDb.listDueCheckTasks(now.getTime());
  for (const { triggerId, id, owner, cron, timezone, nextFireAt } of due) {
    runCommittedTransaction(() => {
      const current = task(owner, id);
      if (!nextFireAt || nextFireAt > now.getTime()) return;
      const timing = { cron, timezone, runAt: null };
      const next = nextScheduleTime(timing, now);
      if (!personalAgentDb.advanceTaskCheck(triggerId, id, Date.parse(next!), now.getTime(), nextFireAt)) return;
      const scheduledFor = new Date(nextFireAt).toISOString();
      schedule(owner, id, current, current.revision + 1,
        'Scheduled check. Review previous findings and report only material changes or a need for input.',
        '', scheduledFor, triggerId);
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
  const item = task(owner, id);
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
  return {
    files,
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
  ensureAgentSession,
  list,
  detail,
  task,
  replaceAgentSession(run: AgentExecution & { owner: number; task: string; agentSessionId: string }) {
    return runCommittedTransaction(() => {
      const fresh = ensureAgentSession(run.owner, run.task, run, true);
      personalAgentDb.reassignPendingRunsAgentSession(fresh, run.agentSessionId);
      return fresh;
    });
  },
  saveSettings(owner: number, input: Record<string, unknown>, parsedExecution?: AgentExecution) {
    const previous = settings(owner);
    const value = {
      ...(parsedExecution ?? parseExecution(input, previous)),
      instructions: bounded(input.instructions ?? previous.instructions, 'instructions', 8000, true),
      profile: bounded(input.profile ?? previous.profile, 'profile', 8000, true),
      memory: bounded(input.memory ?? previous.memory, 'memory', 16000, true),
    };
    personalAgentDb.saveSettingsJson(owner, JSON.stringify(value));
    return value;
  },
  create(owner: number, selection: AgentExecution, args: Record<string, unknown>, createdByRunId?: string | null) {
    return runCommittedTransaction(() => {
      const id = randomUUID();
      const title = bounded(args.title, 'title', 200);
      const requirement = bounded(args.requirement, 'requirement');
      const criteria = bounded(args.criteria, 'criteria', 8000);
      if (typeof args.requiresApproval !== 'boolean') invalid('requiresApproval');
      personalAgentDb.insertTask({
        id,
        owner,
        title,
        requirement,
        criteria,
        approval: Number(args.requiresApproval),
        model: selection.model,
        updated: Date.now(),
        provider: selection.provider,
        effort: selection.effort,
        permissionMode: selection.permissionMode,
        cwd: bounded(args.cwd, 'cwd', 4096, true),
        createdByRunId: createdByRunId ?? null,
      });
      if (args.cron !== undefined) setTracking(owner, id, args.cron, args.timezone);
      personalAgentDb.insertMessage(owner, '', 'assistant', '', id);
      personalAgentDb.insertMessage(owner, id, 'user', requirement);
      schedule(owner, id, selection, 1, requirement);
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
        if (!item.trackingCron || ['completed', 'stopped'].includes(item.status)) invalid('actionUnavailable', 409);
        setTracking(owner, id, input.cron, input.timezone);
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
          if (last?.state === 'succeeded' && last.protocol === 'tools') status = 'running';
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
