import { setImmediate as yieldToRequests } from 'node:timers/promises';

import { rozSession, sessionControlDb, sessionsDb, sessionDraftsDb } from '@/modules/database/index.js';
import { dispatchIdentity, invalid } from '@/shared/index.js';
import type { SessionSubmission } from '@/shared/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { broadcastToConnectedClients, chatRunRegistry, onRunSettled, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';

import { sessionControlService } from './session-control.service.js';
import { createSubmissionResult, transitionSubmission } from './submission-result.js';

const ACTIVE: SessionSubmission['state'][] = ['running', 'waiting-for-input'];
const PRUNE_HISTORY_INTERVAL_MS = 5 * 60 * 1000;

/** Durable submission dispatcher, instantiated once by the server composition root (or with a fake runtime in tests). */
export function createSubmissionDispatcher(runtime: ProviderRuntimeGateway) {
  const owned = new Map<string, NonNullable<ReturnType<typeof chatRunRegistry.getRun>>>();
  const trackers = new Map<string, ReturnType<typeof createSubmissionResult>>();
  const executing = new Set<string>();
  // Preserve the existing protection for non-Roz CLI/scheduled submissions.
  const ordinaryExecuting = new Set<string>();
  const cancellations = new Map<string, Promise<boolean>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeSettled: (() => void) | undefined;
  let polling = false;
  let closed = false;
  let lastPruneAt = 0;
  function pruneHistoryIfDue(nowMs = Date.now()): void {
    if (nowMs - lastPruneAt < PRUNE_HISTORY_INTERVAL_MS && nowMs >= lastPruneAt) {
      return;
    }
    lastPruneAt = nowMs;
    try {
      sessionControlDb.pruneOldReceipts();
      sessionControlDb.pruneSettledSubmissions();
    } catch (error) {
      console.error('[SessionControl] History prune failed', error);
    }
  }
  async function execute(row: SessionSubmission): Promise<void> {
    // `recordResult` is a submission setting, not a provider option.
    const { recordResult, ...providerOptions } = row.options;
    const resultTracker = createSubmissionResult(row, () => cancellations.has(row.submissionId), {
      recordResult: recordResult !== false,
      isRestartAborting: () => chatRunRegistry.isRestartAborting(owned.get(row.submissionId)),
    });
    trackers.set(row.submissionId, resultTracker);
    const observedRuntime: ProviderRuntimeGateway = {
      ...runtime,
      run: (provider, command, options, writer) => {
        const run = chatRunRegistry.getRun(row.sessionId);
        if (run) {
          owned.set(row.submissionId, run);
        }
        return dispatchIdentity.run(row.submissionId, () => runtime.run(provider, command, options, {
          ...writer,
          userId: writer.userId,
          isWebSocketWriter: writer.isWebSocketWriter,
          setSessionId: writer.setSessionId?.bind(writer),
          send: (event) => { writer.send(event); resultTracker.observe(event); },
        }));
      },
    };
    try {
      const result = await runDetachedChatTurn({ sessionId: row.sessionId, userId: row.userId, content: row.content, options: providerOptions }, { runtime: observedRuntime });
      const pending = cancellations.get(row.submissionId);
      const cancelled = pending ? await pending.catch(() => false) : false;
      const run = owned.get(row.submissionId);
      if (cancelled) {
        if (run) {
          chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
        }
        resultTracker.cancel();
        return;
      }
      if (run && !chatRunRegistry.isRestartAborting(run)) {
        // dispatchRun skips its safety-net complete while userCancelling is set;
        // if cancellation then fails or rejects, settle any still-running run here.
        chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
      }
      const gatewayComplete = chatRunRegistry.findCompleteEvent(run);
      resultTracker.finish(result, gatewayComplete);
    } catch (error) {
      resultTracker.fail(error instanceof Error ? error.message : String(error));
    } finally {
      owned.delete(row.submissionId);
      trackers.delete(row.submissionId);
      ordinaryExecuting.delete(row.sessionId);
      executing.delete(row.sessionId);
    }
  }
  function dispatchIfReady(row: SessionSubmission): void {
    if (executing.has(row.sessionId) || chatRunRegistry.isMutationReserved(row.sessionId)
      || chatRunRegistry.isProcessing(row.sessionId) || runtime.hasBackgroundWork(row.sessionId)) return;
    const ordinary = !rozSession(row.sessionId);
    if (ordinary && ordinaryExecuting.size >= 8) return;
    if (sessionDraftsDb.listQueuedMessages(row.sessionId).length) return;
    const session = sessionsDb.getSessionById(row.sessionId);
    if (!session || session.isArchived) {
      transitionSubmission(row, ['queued'], 'failed', null, 'Session was deleted or archived before execution.');
      return;
    }
    if (!transitionSubmission(row, ['queued'], 'running')) return;
    if (!ordinary && row.options.unattended) {
      broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), row.userId);
    }
    executing.add(row.sessionId);
    if (ordinary) ordinaryExecuting.add(row.sessionId);
    void execute(row).catch((error) => console.error('[SessionControl] Execution persistence failed', error));
  }
  async function poll(): Promise<void> {
    if (closed || polling || !chatRunRegistry.isAcceptingRuns()) {
      return;
    }
    polling = true;
    try {
      const tail = sessionControlDb.queuedTail();
      if (!tail) return;
      const busy = new Set((await sessionsService.listRunningSessions()).map((row) => row.sessionId));
      // Walk a finite snapshot boundary. Blocked heads neither hide later sessions
      // nor let their own follow-ups jump the queue during a yield.
      let cursor: SessionSubmission | undefined;
      for (;;) {
        const page = sessionControlDb.queued(cursor, tail);
        if (!page.length) return;
        for (const row of page) {
          if (closed || !chatRunRegistry.isAcceptingRuns()) return;
          if (busy.has(row.sessionId)) continue;
          busy.add(row.sessionId);
          dispatchIfReady(row);
        }
        cursor = page[page.length - 1];
        if (cursor.submissionId === tail.submissionId) return;
        await yieldToRequests();
      }
    } finally {
      polling = false;
    }
  }
  return {
    poll,
    /** Triggers an immediate poll when started (or forced by an explicit send request). */
    wake(force = false) {
      if ((force || timer) && !closed) {
        void poll().catch((error) => console.error('[SessionControl] Dispatch failed', error));
      }
    },
    start() {
      if (timer) {
        return;
      }
      closed = false;
      sessionControlDb.recover();
      pruneHistoryIfDue();
      const tick = () => {
        if (!polling && executing.size === 0) {
          pruneHistoryIfDue();
        }
        void poll().catch((error) => console.error('[SessionControl] Dispatch failed', error));
      };
      unsubscribeSettled = onRunSettled(() => { tick(); });
      // Event-driven wakeup handles app-owned turn completion immediately; keep a
      // slower safety sweep to detect external CLI completions without hammering lsof.
      timer = setInterval(tick, 3000);
      timer.unref();
      tick();
    },
    close() {
      closed = true;
      unsubscribeSettled?.();
      unsubscribeSettled = undefined;
      clearInterval(timer);
      timer = undefined;
    },
    async cancel(userId: number, sessionId: string, submissionId: string) {
      const row = sessionControlService.submission(userId, sessionId, submissionId);
      if (row.state === 'queued') {
        transitionSubmission(row, ['queued'], 'cancelled');
      }
      if (ACTIVE.includes(row.state)) {
        const run = owned.get(submissionId);
        if (!run || run !== chatRunRegistry.getRun(sessionId) || run.status !== 'running') {
          invalid('This submission no longer owns an active run.', 'RUN_NOT_OWNED', 409);
        }
        let pending = cancellations.get(submissionId);
        if (!pending) {
          const attempt = chatRunRegistry
            .withUserCancellation(run, async () => {
              const aborted = await Promise.resolve().then(() => runtime.abort(run.provider, sessionId));
              if (aborted) {
                // Settle run and submission before `userCancelling` resets and `cancellations` clears,
                // so a provider unwinding across microtasks cannot race into `dispatchRun`'s exitCode=1 safety net.
                chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
                const tracker = trackers.get(submissionId);
                if (tracker) {
                  tracker.cancel();
                } else {
                  transitionSubmission(row, ACTIVE, 'cancelled');
                }
              }
              return aborted;
            })
            .finally(() => {
              if (cancellations.get(submissionId) === attempt) {
                cancellations.delete(submissionId);
              }
            });
          cancellations.set(submissionId, attempt);
          pending = attempt;
        }
        const aborted = await pending;
        if (!aborted) {
          invalid('Provider did not acknowledge cancellation.', 'CANCEL_FAILED', 409);
        }
      }
      return sessionControlService.submission(userId, sessionId, submissionId);
    },
  };
}
