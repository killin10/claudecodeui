import { sessionControlDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { isAssistantReply, type NormalizedMessage, type SessionSubmission } from '@/shared/index.js';

const ACTIVE: SessionSubmission['state'][] = ['running', 'waiting-for-input'];
const TERMINAL_SUBMISSION_STATES = new Set<SessionSubmission['state']>(['succeeded', 'failed', 'cancelled']);
const terminalSubmissionListeners = new Set<(submissionId: string) => void>();

/**
 * Subscribes to terminal submission transitions (`succeeded`, `failed`, `cancelled`)
 * so background workers wake immediately instead of waiting on a poll interval.
 * Returns an unsubscribe callback. Consumed by Roz (`roz-worker.ts`) via `@/modules/session-control/index.js`.
 */
export function subscribeSubmissionTerminal(listener: (submissionId: string) => void): () => void {
  terminalSubmissionListeners.add(listener);
  return () => {
    terminalSubmissionListeners.delete(listener);
  };
}

/**
 * Moves a submission between states and, when the row actually changed, tells
 * open sockets which session's submission moved so schedules refresh without polling.
 * Terminal transitions also notify in-process subscribers immediately.
 * Used by the submission result tracker and the submission dispatcher.
 */
export function transitionSubmission(
  row: Pick<SessionSubmission, 'submissionId' | 'sessionId' | 'userId'>,
  from: SessionSubmission['state'][],
  state: SessionSubmission['state'],
  result: unknown = null,
  error: string | null = null,
): boolean {
  const changed = sessionControlDb.transition(row.submissionId, from, state, result, error);
  if (changed) {
    broadcastToConnectedClients(JSON.stringify({
      kind: 'session_submission_changed',
      sessionId: row.sessionId,
      submissionId: row.submissionId,
      state,
      timestamp: new Date().toISOString(),
    }), row.userId);
    if (TERMINAL_SUBMISSION_STATES.has(state)) {
      for (const listener of [...terminalSubmissionListeners]) {
        try {
          listener(row.submissionId);
        } catch (listenerError) {
          console.error('[SessionControl] Submission terminal listener failed', listenerError);
        }
      }
    }
  }
  return changed;
}

/**
 * Accumulates bounded final responses and translates provider events for the
 * submission dispatcher. With `recordResult: false` only state and error are
 * tracked and the stored result stays empty.
 */
export function createSubmissionResult(
  row: SessionSubmission,
  isCancelling: () => boolean,
  { recordResult = true, isRestartAborting }: { recordResult?: boolean; isRestartAborting?: () => boolean } = {},
) {
  const messages: NormalizedMessage[] = [];
  let terminal = false;
  let failure: string | null = null;
  let bytes = 0;
  let truncated = false;
  const pendingPermissions = new Set<string>();
  function recordText(event: NormalizedMessage) {
    if (truncated) {
      return;
    }
    // Providers that stream cumulative text snapshots under a stable row id replace the previous copy.
    const previous = messages.at(-1);
    const replace = Boolean(event.id && previous && previous.id === event.id);
    const snapshot = { ...event, sessionId: row.sessionId };
    bytes += Buffer.byteLength(JSON.stringify(snapshot));
    if (replace) bytes -= Buffer.byteLength(JSON.stringify(previous));
    if ((replace || messages.length < 1000) && bytes <= 4000000) {
      if (replace) messages[messages.length - 1] = snapshot;
      else messages.push(snapshot);
      return;
    }
    truncated = true;
    messages.push({
      id: 'result-truncated', kind: 'history_truncated', provider: event.provider,
      sessionId: row.sessionId, timestamp: new Date().toISOString(),
      content: 'Submission result exceeded 1000 messages or 4 MB; read session history for the full transcript.',
    });
  }
  // Shutdown may produce a provider complete, a rejection, or no frame at all.
  function settleProvider(state: 'succeeded' | 'failed' | 'cancelled', error: string | null) {
    if (terminal) return;
    terminal = true;
    if (isRestartAborting?.()) {
      transitionSubmission(row, ACTIVE, 'interrupted', messages, 'CloudCLI service restarted during execution.');
    } else {
      transitionSubmission(row, ACTIVE, state, messages, error);
    }
  }
  function complete(
    event: NormalizedMessage & { exitCode?: number; aborted?: boolean },
    fallbackError?: string | null,
  ) {
    if (event.kind !== 'complete') return;
    const state = event.aborted ? 'cancelled' : event.exitCode === 0 && !failure ? 'succeeded' : 'failed';
    settleProvider(state, failure ?? (state === 'failed' ? (fallbackError ?? 'Provider did not complete successfully.') : null));
  }
  function observe(raw: unknown) {
    const event = raw as NormalizedMessage & {
      exitCode?: number;
      aborted?: boolean;
    };
    if (!event || typeof event.kind !== 'string' || terminal) {
      return;
    }
    if (recordResult && isAssistantReply(event)) {
      recordText(event);
    }
    if (event.kind === 'error') {
      failure = event.content ?? event.text ?? 'Provider error';
    }
    if (event.kind === 'permission_request') {
      pendingPermissions.add(event.requestId ?? 'unknown');
      transitionSubmission(row, ACTIVE, 'waiting-for-input');
    }
    if (event.kind === 'permission_resolved' || event.kind === 'permission_cancelled') {
      pendingPermissions.delete(event.requestId ?? 'unknown');
      if (!pendingPermissions.size) {
        transitionSubmission(row, ACTIVE, 'running');
      }
    }
    if (event.kind !== 'complete' || isCancelling()) {
      return;
    }
    complete(event);
  }
  return {
    observe,
    cancel() {
      terminal = true;
      transitionSubmission(row, ACTIVE, 'cancelled', messages);
    },
    fail(error: string) {
      settleProvider('failed', error);
    },
    finish(result: {
      started: boolean;
      error: string | null;
      reason?: string;
    }, gatewayComplete?: NormalizedMessage) {
      if (gatewayComplete) {
        complete(gatewayComplete, result.error);
      }
      if (!result.started && (result.reason === 'busy' || result.reason === 'restarting')) {
        transitionSubmission(row, ACTIVE, 'queued');
      }
      else if (!terminal) {
        settleProvider('failed', result.error ?? 'Provider ended without a completion event.');
      }
    },
  };
}
