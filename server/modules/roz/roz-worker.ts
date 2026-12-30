import { randomBytes } from 'node:crypto';

import { rozDb, sessionsDb } from '@/modules/database/index.js';
import {
  isProviderNativeHistoryAvailable,
  maintainRozBackgroundHosts,
  providerRuntimeService,
  providerTokenUsageService,
  sessionsService,
} from '@/modules/providers/index.js';
import { sessionControlService, submissionDispatcher, subscribeSubmissionTerminal } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { managedWorktrees } from '@/modules/worktrees/index.js';
import { rozProviders, type RozRun } from '@/shared/index.js';

import { recoverWorktrees, sweepWorktrees } from './roz-cleanup.js';
import { blockWorktree, memorySource, prepareWorktree, requireReadyWorktree } from './roz-worktree.js';
import { effectiveCwd } from './roz-paths.js';
import { readTaskHead } from './roz-task-diff.js';
import { readReviewGit } from './review-git.js';
import { rozDigestWorker } from './roz-digest-worker.js';
import { drainTaskDeletions, processTaskDeletions } from './roz-deletion.js';
import { rozContext } from './roz-context-store.js';
import { rozWorkspace } from './roz-workspace.js';
import { RozError, rozStrings } from './roz-i18n.js';
import { ensureRuntimeSession } from './roz-session.js';
import { mainTaskContext } from './roz-events.js';
import {
  afterCommit,
  rozService,
  isTaskRunInput,
  parseRozRunInput,
  pruneOldCommands,
  queueDueChecks,
  reconcileDependentTasks,
  runCommittedTransaction,
  serializeRozRunInput,
  type RozRunInput,
  type RozTaskRunInput,
} from './roz.service.js';
import { filterRetiredOutputs, rozOutputText, settle } from './roz-results.js';
import { runObservations } from './roz-run-stats.js';
import { extractRunUsage } from './roz-run-usage.js';
import { cancelSensors, drainSensors, nextSensorTime, sensorSnapshotIntact } from './roz-sensor.js';
import { registerRozWorkerWaker } from './roz-wake.js';

const busy = new Set<string>();
const inFlightRuns = new Set<Promise<void>>();
// Maps active submissionId -> runId so terminal transitions wake the worker immediately.
const watchedSubmissions = new Map<string, string>();
// Tracks runs whose submission hit a terminal state while `processRun` was still in-flight.
const terminalWokenRuns = new Set<string>();
// Limit new allocations per tick, never the number of outstanding tasks.
const CLAIM_BATCH_SIZE = 32;
const ACTIVE_POLL_MS = 750;
// Give an in-flight detached receipt a bounded window based on durable submission time.
const REPORT_GRACE_MS = 5_000;
const IDLE_SWEEP_MS = 60_000;
const COMMAND_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

let maintenance: Promise<void> | undefined;
let nextSweepAt = 0;

function maintainWorktrees(work: Promise<void>) {
  maintenance = work.catch(error => console.error('[Roz] Worktree maintenance failed', error))
    .finally(() => { maintenance = undefined; });
}

let lastPruneAt = 0;
let running = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let unsubscribeSubmissionTerminal: (() => void) | undefined;
let nextScheduledAt = Number.POSITIVE_INFINITY;

function eligible() {
  return rozDb.listEligibleRuns();
}

// Run in the claim or enqueue transaction. Session allocation in between is
// asynchronous: a reply there must not dispatch a stale approval either.
function skipStaleReview(run: RozRun, context: RozRunInput, state: 'queued' | 'active') {
  if (!isTaskRunInput(context) || (run.role !== 'reviewer' && !context.review && !context.refreshReview)) return false;
  const current = rozService.task(run.owner, run.task);
  if (current.worktree?.state === 'invalid') return false;
  // A new stage can supersede remediation even while its native session is being allocated.
  const changes = context.review?.action === 'request_changes';
  if (changes && current.reviewPolicy?.round && current.criteria === context.task.criteria) return false;
  if (!rozService.reviewConflict(run, current)) return false;
  if (rozDb.cancelPendingReviews(run.task, { id: run.id, state, includeChanges: changes })) {
    rozService.continueReview(run.owner, run.task);
    afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
  }
  return true;
}

function refreshTaskInput(run: RozRun, context: RozTaskRunInput, current: RozTaskRunInput['task']) {
  context.reporting = 'tools';
  // A later reply may have changed the stage, or a retired reviewer refunded a round.
  // Preserve the queued request and its revision for stale-handoff checks.
  context.task.title = current.title;
  context.task.criteria = current.criteria;
  context.task.reviewPolicy = current.reviewPolicy;
  context.task.approval = current.approval;
  if (current.revision !== run.revision) {
    context.approvalQuestion = '';
    if (current.worktree) context.humanReviewReply = undefined;
  }
  context.task.question = current.question;
  context.task.questionId = current.questionId;
  // A handoff already contains its own artifacts; avoid duplicating large diffs.
  if (!context.review) context.latestArtifacts = rozDb.listLatestRunArtifacts(run.task);
}

function claim(run: RozRun): boolean {
  if (run.state === 'active') return true;
  // Main snapshots are refreshed in submit, including for recovered unsubmitted claims.
  if (!run.task) return rozDb.claimQueuedRun(run.id, run.input, randomBytes(32).toString('hex'));
  if (!sensorSnapshotIntact(run.id, run.input)) {
    if (rozDb.claimQueuedRun(run.id, run.input, '')) settle(run, 'interrupted', 'Sensor 快照不完整，请核对原运行。');
    return false;
  }
  const context = parseRozRunInput(run.input);
  if (skipStaleReview(run, context, 'queued')) return false;
  let reportingMode: string | null = null;
  const task = rozService.task(run.owner, run.task);
  if (isTaskRunInput(context)) {
    reportingMode = 'tools';
    if (!task.worktree) {
      context.memory = '';
      context.memoryTopics = undefined;
      try {
        Object.assign(context, rozContext.task(run.owner));
      } catch {
        // A missing/unsafe workspace must not abort the scheduler or dispatch stale rules.
        if (rozDb.claimQueuedRun(run.id, serializeRozRunInput(context), '')) {
          settle(run, 'failed', rozStrings(run.owner).workspacePath);
        }
        return false;
      }
      refreshTaskInput(run, context, task);
    }
  }
  // An isolated claim retains the original input until the enqueue ACK transaction.
  if (!task.worktree) run.input = serializeRozRunInput(context);
  if (!rozDb.claimQueuedRun(run.id, run.input, randomBytes(32).toString('hex'), reportingMode)) return false;
  if (reportingMode && run.role !== 'reviewer') rozDb.ensureRozSessionReportToken(run.rozSessionId, randomBytes(32).toString('hex'));
  rozDb.markTaskRunningIfQueued(run.task);
  afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
  return true;
}

async function submit(run: RozRun) {
  if (run.task && !sensorSnapshotIntact(run.id, run.input)) {
    settle(run, 'interrupted', 'Sensor 快照不完整，请核对原运行。');
    return;
  }
  const context = run.task ? parseRozRunInput(run.input) : undefined;
  let task = run.task ? rozService.task(run.owner, run.task) : undefined;
  let baseSha: string | undefined;
  if (task?.worktree) {
    try {
      if (!context || !isTaskRunInput(context)) throw new Error('Worktree 缺少任务输入。');
      const ready = await prepareWorktree(run, task);
      const current = rozService.task(run.owner, run.task);
      if (!running || current.deletion || current.status === 'stopping') return;
      if (JSON.stringify(current.worktree) !== JSON.stringify(ready)) throw new Error('Worktree 记录已改变。');
      if (runCommittedTransaction(() => skipStaleReview(run, context, 'active'))) return;
      task = current;
      refreshTaskInput(run, context, current);
      context.task.cwd = effectiveCwd(current);
      context.task.worktree = ready;
      baseSha = ready.baseSha;
    } catch (error) {
      blockWorktree(run, error);
      return;
    }
  }
  if (context) {
    // An active run recovered before enqueue may predate the queue filter.
    const binding = rozDb.getRozSessionForEnsure(run.owner, run.rozSessionId);
    const cwd = binding?.directory;
    if (run.role === 'reviewer' && isTaskRunInput(context)) {
      if (task?.worktree && cwd !== context.task.cwd) {
        blockWorktree(run, new Error('Worktree 评审目录已改变。'));
        return;
      }
      if (!cwd) throw new RozError('denied');
      context.reviewGit = await readReviewGit(cwd, baseSha);
    }
    const source = binding?.task === run.task ? memorySource(task, context.task, cwd) : undefined;
    run.input = rozContext.refreshTask(run.owner, context, source, run.role);
  } else {
    // A recovered, unsubmitted claim may have been rebound to a fresh main session.
    const main = parseRozRunInput(run.input);
    if (isTaskRunInput(main)) throw new RozError('invalidResult');
    delete main.workingMemory;
    Object.assign(main, mainTaskContext(run.owner, main.request, run.rozSessionId));
    main.history = rozDb
      .listMessages(run.owner, '', Number.MAX_SAFE_INTEGER, 200, rozDb.bindingThread(run.owner,run.rozSessionId))
      .filter((item) => item.role !== 'user' || item.id < run.revision)
      .slice(-16);
    run.input = serializeRozRunInput(main);
  }
  if (run.input.length > rozContext.inputLimit) throw new RozError('inputLimit');
  const rozSession = rozDb.getRozSessionRuntimeAndLegacy(run.rozSessionId);
  // Deletion can follow scheduling. Rebind unsubmitted runs, reusing a compatible successor if present.
  if (!rozSession?.session && rozDb.hasDeletedRozRuntime(run.rozSessionId)) {
    rozService.replaceRozSession(run, false);
    return;
  }
  if (rozSession?.session) {
    const session = sessionsDb.getSessionById(rozSession.session);
    if (
      rozSession.legacyTools || !session ||
      // Codex binds dynamic tools at thread/start, not thread/resume.
      (run.provider === 'codex' && run.role === 'executor' && context?.task &&
        rozDb.executorReviewToolsChanged(run.rozSessionId, Boolean(context.task.reviewPolicy?.enabled))) ||
      session.isArchived ||
      !isProviderNativeHistoryAvailable(session.provider, session.provider_session_id)
    ) {
      rozService.replaceRozSession(run);
      return;
    }
  }
  try {
    run.session = await ensureRuntimeSession(run.owner, run.rozSessionId);
  } catch (error) {
    // A missing checkout must preserve the run. Ordinary model/provider errors still use settle.
    if (task?.worktree) {
      try {
        const cwd = rozDb.getRozSessionForEnsure(run.owner, run.rozSessionId)?.directory ?? '';
        requireReadyWorktree(rozService.task(run.owner, run.task), cwd);
      } catch (invalid) {
        blockWorktree(run, invalid);
        return;
      }
    }
    throw error;
  }
  if (task?.worktree) {
    try {
      const current = rozService.task(run.owner, run.task);
      const cwd = sessionsDb.getSessionById(run.session)?.project_path ?? '';
      await managedWorktrees.verify(requireReadyWorktree(current, cwd));
    } catch (error) {
      blockWorktree(run, error);
      return;
    }
  }
  const gitBaseSha = task && run.role !== 'reviewer' && !task.gitBaseSha ? await readTaskHead(task) : undefined;
  if (!running) return;
  rozDb.setRunSession(run.id, run.session);
  // Claim notification can arrive before native session allocation. Enable the
  // owner's live-session links now, without waiting for the first progress report.
  if (run.task) broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner);
  // Enqueue and save the acknowledgement together. A stop received during create wins before enqueue.
  let submittedId: string | undefined;
  runCommittedTransaction(() => {
    if (run.task) {
      const current = rozService.task(run.owner, run.task);
      if (current.deletion || current.status === 'stopping') return;
      if (task?.worktree && (!rozDb.ownsWorktreeClaim(run)
        || JSON.stringify(current.worktree) !== JSON.stringify(context?.task?.worktree)
        || rozDb.getRozSessionForEnsure(run.owner, run.rozSessionId)?.directory !== effectiveCwd(current))) {
        blockWorktree(run, new Error('Worktree 投递前记录已改变。'));
        return;
      }
    }
    if (context && skipStaleReview(run, context, 'active')) return;
    if (context?.task && context.upstreamTasks?.length) {
      filterRetiredOutputs(context);
      run.input = serializeRozRunInput(context);
    }
    const threadId = run.task ? rozDb.taskOrigin(run.owner,run.task) : rozDb.bindingThread(run.owner,run.rozSessionId);
    if (threadId) rozDb.checkSideSlot(run.owner,threadId,!!run.task,run.id);
    sessionsDb.setSessionPermissionMode(run.session, run.permissionMode);
    if (gitBaseSha) rozDb.recordTaskCommit(run.owner, run.task, 'base', gitBaseSha);
    const ack = sessionControlService.enqueue(run.owner, run.session, run.input, {
      model: run.model || undefined,
      effort: run.effort,
      permissionMode: run.permissionMode,
      allowRoz: true,
      ...(run.task ? { unattended: true } : {}),
    });
    rozDb.setRunSubmission(run.id, ack.submissionId, run.input);
    submittedId = ack.submissionId;
    if (run.task) afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
  });
  if (submittedId && running) {
    watchedSubmissions.set(submittedId, run.id);
    submissionDispatcher.wake();
  }
}

async function quiescent({ session, provider }: RozRun, stop: boolean) {
  if (!session) return true;
  const runningSessions = (await sessionsService.listRunningSessions()).find((item) => item.sessionId === session);
  if (!runningSessions) return true;
  if (stop) {
    for (const task of runningSessions.tasks ?? []) {
      if (!(await providerRuntimeService.stopBackgroundTask(provider, session, task.taskId)))
        throw new RozError('cancelUnverified');
    }
  }
  return false;
}

async function processRun(run: RozRun) {
  const task = run.task && rozService.task(run.owner, run.task);
  const stop = Boolean(task && (task.deletion || task.status === 'stopping'));
  if (!run.submission) {
    if (stop) settle(run, 'cancelled', rozStrings(run.owner).stopped);
    else await submit(run);
    return;
  }
  const row = sessionControlService.submission(run.owner, run.session, run.submission);
  if (['queued', 'running', 'waiting-for-input'].includes(row.state)) {
    if (running) watchedSubmissions.set(run.submission, run.id);
    if (run.role === 'reviewer' && run.error === 'superseded') {
      // Never free the slot on a failed abort: the submission may still be running.
      await submissionDispatcher.cancel(run.owner, run.session, run.submission).catch(() => {});
    } else if (stop) await submissionDispatcher.cancel(run.owner, run.session, run.submission);
    return;
  }
  watchedSubmissions.delete(run.submission);
  try {
    if (!(await quiescent(run, stop || (run.role === 'reviewer' && run.error === 'superseded')))) return;
  } catch (error) {
    const side = task ? task.originThreadId : rozDb.bindingThread(run.owner,run.rozSessionId);
    if (!side) throw error;
    // A failed probe is not proof that the retained host exited. Keep the active reservation.
    console.warn('[Roz] Side Chat still awaiting provider cleanup',run.id,error);
    return;
  }
  if (!stop && run.task && row.state === 'succeeded' && Date.now() - Date.parse(row.updatedAt) < REPORT_GRACE_MS
    && rozDb.needsExecutorReport(run.id)) return;
  // A delivery pins its own endpoint. Do not drift if another task commits before this provider exits.
  if (task && run.role !== 'reviewer' && (task.status !== 'completed' || !task.gitHeadSha)) {
    const gitHeadSha = await readTaskHead(task);
    if (gitHeadSha) rozDb.recordTaskCommit(run.owner, run.task, 'head', gitHeadSha);
  }
  const snapshot = run.session && await providerTokenUsageService.getSessionTokenUsage(run.session).catch(() => null);
  // Recheck AFTER the async lookup: another turn may already own the session
  // snapshot. In that case leave the earlier run's observed token_budget alone.
  const usage = snapshot && rozDb.isLatestSessionRun(run.session, run.id)
    ? extractRunUsage(snapshot) : undefined;
  if (row.state === 'interrupted') settle(run, 'interrupted', row.error ?? (run.role === 'reviewer' ? '' : rozStrings(run.owner).reviewRun), usage);
  else if (stop) settle(run, 'cancelled', rozStrings(run.owner).stopped, usage);
  else if (row.state === 'succeeded') {
    // A reviewer's text is diagnostic only. Settlement checks the durable verdict first.
    if (run.role === 'reviewer') return settle(run, 'succeeded', '', usage, row.result);
    const parsedInput = run.task ? parseRozRunInput(run.input) : undefined;
    const usesToolReporting = Boolean(parsedInput && isTaskRunInput(parsedInput) && parsedInput.reporting === 'tools');
    settle(run, 'succeeded', usesToolReporting ? '' : rozOutputText(row.result, Boolean(run.task)), usage);
  } else {
    const terminalState: RozRun['state'] = row.state === 'cancelled' ? 'cancelled' : 'failed';
    settle(run, terminalState, row.error ?? (run.role === 'reviewer' ? '' : rozStrings(run.owner)[terminalState]), usage);
  }
}

function nextScheduleDelayMs(): number {
  if (busy.size > 0) return ACTIVE_POLL_MS;
  if (rozDb.hasAnyOpenWork()) return ACTIVE_POLL_MS;

  const nextCheck = Math.min(rozDb.findNextDueCheckTime() ?? Infinity, nextSensorTime() ?? Infinity);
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
  if (!maintenance && now >= nextSweepAt) {
    nextSweepAt = now + 3600_000;
    maintainWorktrees(sweepWorktrees());
  }
  if (now - lastPruneAt >= COMMAND_PRUNE_INTERVAL_MS) {
    lastPruneAt = now;
    try {
      pruneOldCommands();
    } catch (error) {
      console.error('[Roz] Could not prune old command receipts', error);
    }
  }
  try {
    queueDueChecks(new Date(), () => {
      if (running) scheduleNext(nextScheduleDelayMs());
    });
  } catch (error) {
    console.error('[Roz] Could not enqueue scheduled checks', error);
  }
  rozWorkspace.tick();
  void processTaskDeletions().catch((error) => {
    console.error('[Roz] Could not process task deletions', error);
  });
  const activeReportingProviders = new Set(
    Object.keys(rozProviders).filter((provider) =>
      rozDb.hasActiveToolReportingTaskForProvider(provider),
    ),
  );
  maintainRozBackgroundHosts(activeReportingProviders);
  let claimed = 0;
  const runs = eligible();
  runObservations.sweep(runs);
  for (const run of runs) {
    if (run.state === 'queued' && claimed >= CLAIM_BATCH_SIZE) continue;
    if (busy.has(run.id)) continue;
    if (!runCommittedTransaction(() => claim(run))) continue;
    if (run.state === 'queued') claimed++;
    busy.add(run.id);
    const work = processRun(run)
      .catch((error) => {
        const stopping = Boolean(run.task && rozDb.getTask(run.owner, run.task)?.status === 'stopping');
        settle(
          run,
          stopping ? 'interrupted' : 'failed',
          error instanceof RozError ? error.messageFor(run.owner) :
            error instanceof Error ? error.message : rozStrings(run.owner).failed,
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
export const rozWorker = {
  start() {
    if (running) return;
    runCommittedTransaction(() => reconcileDependentTasks());
    running = true;
    // A recovered removing operation is reconciled, never replayed at startup.
    nextSweepAt = Date.now() + 3600_000;
    if (!maintenance) maintainWorktrees(recoverWorktrees());
    rozDigestWorker.start();
    lastPruneAt = Date.now();
    try {
      pruneOldCommands();
    } catch (error) {
      console.error('[Roz] Could not prune old command receipts', error);
    }
    registerRozWorkerWaker(() => scheduleNext(10));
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
    cancelSensors();
    rozDigestWorker.stop();
    registerRozWorkerWaker(null);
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
    rozWorker.stopScheduling();
    try {
      maintainRozBackgroundHosts(new Set(), true);
    } catch (error) {
      console.error('[Roz] Could not stop Roz background hosts', error);
    }
    await Promise.allSettled([
      ...inFlightRuns,
      maintenance,
      drainSensors(),
      rozDigestWorker.drain(),
      drainTaskDeletions(),
      rozWorkspace.drain(),
    ]);
  },
};
