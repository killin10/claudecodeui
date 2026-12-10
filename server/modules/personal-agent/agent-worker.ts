import { randomBytes } from 'node:crypto';

import { personalAgentDb, sessionsDb } from '@/modules/database/index.js';
import {
  isProviderNativeHistoryAvailable,
  maintainAssistantBackgroundHosts,
  providerRuntimeService,
  providerTokenUsageService,
  sessionsService,
} from '@/modules/providers/index.js';
import { sessionControlService, submissionDispatcher, subscribeSubmissionTerminal } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { assistantProviders, type AgentRun } from '@/shared/index.js';

import { drainTaskDeletions, processTaskDeletions } from './agent-deletion.js';
import { agentWorkspace } from './agent-workspace.js';
import { AssistantError, assistantStrings } from './agent-i18n.js';
import { ensureRuntimeSession } from './agent-session.js';
import { taskContext, referencedEvent } from './agent-events.js';
import {
  afterCommit,
  agentService,
  isTaskRunInput,
  parseAgentRunInput,
  pruneOldCommands,
  queueDueChecks,
  runCommittedTransaction,
  serializeAgentRunInput,
} from './agent.service.js';
import { assistantText, settle } from './agent-results.js';
import { extractRunUsage } from './agent-run-usage.js';
import { registerAgentWorkerWaker } from './agent-wake.js';

const busy = new Set<string>();
const inFlightRuns = new Set<Promise<void>>();
// Maps active submissionId -> runId so terminal transitions wake the worker immediately.
const watchedSubmissions = new Map<string, string>();
// Tracks runs whose submission hit a terminal state while `processRun` was still in-flight.
const terminalWokenRuns = new Set<string>();
const MAX_CONCURRENT_RUNS = 8;
const ACTIVE_POLL_MS = 750;
const IDLE_SWEEP_MS = 60_000;
const COMMAND_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

let lastPruneAt = 0;
let running = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let unsubscribeSubmissionTerminal: (() => void) | undefined;
let nextScheduledAt = Number.POSITIVE_INFINITY;

function eligible() {
  return personalAgentDb.listEligibleRuns();
}

function claim(run: AgentRun): boolean {
  if (run.state === 'active') return true;
  const context = parseAgentRunInput(run.input);
  let reportingMode: string | null = null;
  if (run.task && isTaskRunInput(context)) {
    context.reporting = 'tools';
    reportingMode = 'tools';
    personalAgentDb.ensureAgentSessionReportToken(run.agentSessionId, randomBytes(32).toString('hex'));
    const current = agentService.task(run.owner, run.task);
    context.task.question = current.question;
    context.task.questionId = current.questionId;
    context.latestArtifacts = personalAgentDb.listLatestRunArtifacts(run.task);
  } else if (!isTaskRunInput(context)) {
    context.quotedEvent = referencedEvent(run.owner, context.request);
    context.taskUpdates = taskContext(run.owner);
    context.history = personalAgentDb
      .listMessages(run.owner, '', Number.MAX_SAFE_INTEGER, 200)
      .filter((item) => item.role !== 'user' || item.id < run.revision)
      .slice(-16);
  }
  run.input = serializeAgentRunInput(context);
  if (!personalAgentDb.claimQueuedRun(run.id, run.input, randomBytes(32).toString('hex'), reportingMode)) return false;
  if (run.task) {
    personalAgentDb.markTaskRunningIfQueued(run.task);
    afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
  }
  return true;
}

async function submit(run: AgentRun) {
  if (run.input.length > 1000000) throw new AssistantError('inputLimit');
  const agentSession = personalAgentDb.getAgentSessionRuntimeAndLegacy(run.agentSessionId);
  if (agentSession?.session) {
    const session = sessionsDb.getSessionById(agentSession.session);
    if (
      agentSession.legacyTools || !session ||
      session.isArchived ||
      !isProviderNativeHistoryAvailable(session.provider, session.provider_session_id)
    ) {
      agentService.replaceAgentSession(run);
      return;
    }
  }
  run.session = await ensureRuntimeSession(run.owner, run.agentSessionId);
  if (!running) return;
  personalAgentDb.setRunSession(run.id, run.session);
  // Enqueue and save the acknowledgement together. A stop received during create wins before enqueue.
  let submittedId: string | undefined;
  runCommittedTransaction(() => {
    if (run.task && agentService.task(run.owner, run.task).status === 'stopping') return;
    sessionsDb.setSessionPermissionMode(run.session, run.permissionMode);
    const ack = sessionControlService.enqueue(run.owner, run.session, run.input, {
      model: run.model || undefined,
      effort: run.effort,
      permissionMode: run.permissionMode,
      allowAssistant: true,
      ...(run.task ? { unattended: true } : {}),
    });
    personalAgentDb.setRunSubmission(run.id, ack.submissionId);
    submittedId = ack.submissionId;
  });
  if (submittedId && running) {
    watchedSubmissions.set(submittedId, run.id);
  }
}

async function quiescent({ session, provider }: AgentRun, stop: boolean) {
  if (!session) return true;
  const runningSessions = (await sessionsService.listRunningSessions()).find((item) => item.sessionId === session);
  if (!runningSessions) return true;
  if (stop) {
    for (const task of runningSessions.tasks ?? []) {
      if (!(await providerRuntimeService.stopBackgroundTask(provider, session, task.taskId)))
        throw new AssistantError('cancelUnverified');
    }
  }
  return false;
}

async function processRun(run: AgentRun) {
  const stop = Boolean(run.task && agentService.task(run.owner, run.task).status === 'stopping');
  if (!run.submission) {
    if (stop) settle(run, 'cancelled', assistantStrings(run.owner).stopped);
    else await submit(run);
    return;
  }
  const row = sessionControlService.submission(run.owner, run.session, run.submission);
  if (['queued', 'running', 'waiting-for-input'].includes(row.state)) {
    if (running) watchedSubmissions.set(run.submission, run.id);
    if (stop) await submissionDispatcher.cancel(run.owner, run.session, run.submission);
    return;
  }
  watchedSubmissions.delete(run.submission);
  if (!(await quiescent(run, stop))) return;
  const usage = run.session
    ? extractRunUsage(await providerTokenUsageService.getSessionTokenUsage(run.session).catch(() => null))
    : undefined;
  if (row.state === 'interrupted') settle(run, 'interrupted', row.error ?? assistantStrings(run.owner).reviewRun, usage);
  else if (stop) settle(run, 'cancelled', assistantStrings(run.owner).stopped, usage);
  else if (row.state === 'succeeded') {
    const parsedInput = run.task ? parseAgentRunInput(run.input) : undefined;
    const usesToolReporting = Boolean(parsedInput && isTaskRunInput(parsedInput) && parsedInput.reporting === 'tools');
    settle(run, 'succeeded', usesToolReporting ? '' : assistantText(row.result, Boolean(run.task)), usage);
  } else {
    const terminalState: AgentRun['state'] = row.state === 'cancelled' ? 'cancelled' : 'failed';
    settle(run, terminalState, row.error ?? assistantStrings(run.owner)[terminalState], usage);
  }
}

function nextScheduleDelayMs(): number {
  if (busy.size > 0) return ACTIVE_POLL_MS;
  if (personalAgentDb.hasAnyOpenWork()) return ACTIVE_POLL_MS;

  const nextCheck = personalAgentDb.findNextDueCheckTime();
  if (nextCheck) {
    return Math.min(IDLE_SWEEP_MS, Math.max(ACTIVE_POLL_MS, nextCheck - Date.now()));
  }
  return IDLE_SWEEP_MS;
}

function scheduleNext(delayMs: number, force = false) {
  if (!running) return;
  const targetAt = Date.now() + delayMs;
  if (!force && timer && nextScheduledAt <= targetAt) {
    return;
  }
  if (timer) clearTimeout(timer);
  nextScheduledAt = targetAt;
  timer = setTimeout(() => {
    timer = undefined;
    nextScheduledAt = Number.POSITIVE_INFINITY;
    tick();
  }, delayMs);
  timer.unref();
}

function tick() {
  if (!running) return;
  const now = Date.now();
  if (now - lastPruneAt >= COMMAND_PRUNE_INTERVAL_MS) {
    lastPruneAt = now;
    try {
      pruneOldCommands();
    } catch (error) {
      console.error('[Assistant] Could not prune old command receipts', error);
    }
  }
  try {
    queueDueChecks();
  } catch (error) {
    console.error('[Assistant] Could not enqueue scheduled checks', error);
  }
  agentWorkspace.tick();
  void processTaskDeletions().catch((error) => {
    console.error('[Assistant] Could not process task deletions', error);
  });
  const activeReportingProviders = new Set(
    Object.keys(assistantProviders).filter((provider) =>
      personalAgentDb.hasActiveToolReportingTaskForProvider(provider),
    ),
  );
  maintainAssistantBackgroundHosts(activeReportingProviders);
  const activeTaskCountByOwner = new Map<number, number>();
  const governanceCache = new Map<number, { maxConcurrentRuns: number }>();
  const eligibleRuns = eligible();
  for (const run of eligibleRuns) {
    if (run.state === 'active' && run.task) {
      activeTaskCountByOwner.set(run.owner, (activeTaskCountByOwner.get(run.owner) ?? 0) + 1);
    }
  }
  for (const run of eligibleRuns) {
    if (busy.size >= MAX_CONCURRENT_RUNS) break;
    if (run.state === 'queued' && personalAgentDb.isWorkspaceMoving(run.owner)) continue;
    if (busy.has(run.id)) continue;
    if (run.state === 'queued' && run.task) {
      let gov = governanceCache.get(run.owner);
      if (!gov) {
        gov = personalAgentDb.getGovernance(run.owner);
        governanceCache.set(run.owner, gov);
      }
      const currentOwnerActive = activeTaskCountByOwner.get(run.owner) ?? 0;
      if (currentOwnerActive >= gov.maxConcurrentRuns) continue;
    }
    const wasQueued = run.state === 'queued';
    if (!runCommittedTransaction(() => claim(run))) continue;
    if (wasQueued && run.task) {
      activeTaskCountByOwner.set(run.owner, (activeTaskCountByOwner.get(run.owner) ?? 0) + 1);
    }
    busy.add(run.id);
    const work = processRun(run)
      .catch((error) => {
        const stopping = Boolean(run.task && personalAgentDb.getTask(run.owner, run.task)?.status === 'stopping');
        settle(
          run,
          stopping ? 'interrupted' : 'failed',
          error instanceof AssistantError ? error.messageFor(run.owner) :
            error instanceof Error ? error.message : assistantStrings(run.owner).failed,
        );
      })
      .finally(() => {
        busy.delete(run.id);
        inFlightRuns.delete(work);
        const wokeWhileBusy = terminalWokenRuns.delete(run.id);
        if (running) scheduleNext(wokeWhileBusy ? 0 : ACTIVE_POLL_MS, wokeWhileBusy);
      });
    inFlightRuns.add(work);
  }
  scheduleNext(nextScheduleDelayMs(), true);
}

/** Composition root starts the scanner only after submission recovery and drains in-flight work before shutdown. */
export const agentWorker = {
  start() {
    if (running) return;
    running = true;
    lastPruneAt = Date.now();
    try {
      pruneOldCommands();
    } catch (error) {
      console.error('[Assistant] Could not prune old command receipts', error);
    }
    registerAgentWorkerWaker(() => scheduleNext(10));
    unsubscribeSubmissionTerminal?.();
    unsubscribeSubmissionTerminal = subscribeSubmissionTerminal((submissionId) => {
      if (!running) return;
      const runId = watchedSubmissions.get(submissionId);
      if (!runId) return;
      watchedSubmissions.delete(submissionId);
      if (busy.has(runId)) {
        terminalWokenRuns.add(runId);
        return;
      }
      scheduleNext(0);
    });
    scheduleNext(10, true);
  },
  stopScheduling(): void {
    running = false;
    registerAgentWorkerWaker(null);
    unsubscribeSubmissionTerminal?.();
    unsubscribeSubmissionTerminal = undefined;
    watchedSubmissions.clear();
    terminalWokenRuns.clear();
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    nextScheduledAt = Number.POSITIVE_INFINITY;
  },
  async close(): Promise<void> {
    agentWorker.stopScheduling();
    try {
      maintainAssistantBackgroundHosts(new Set(), true);
    } catch (error) {
      console.error('[Assistant] Could not stop assistant background hosts', error);
    }
    await Promise.allSettled([
      ...inFlightRuns,
      drainTaskDeletions(),
      agentWorkspace.drain(),
    ]);
  },
};
