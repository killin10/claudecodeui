import { rozDb, scheduledMessagesDb, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { cancelProviderRozAutomations, sessionsService } from '@/modules/providers/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import { cleanupReportClient } from './roz-report.js';
import { rozWorkspace } from './roz-workspace.js';
import { RozError } from './roz-i18n.js';
import { runCommittedTransaction } from './roz.service.js';

const processing = new Set<string>();
const inFlightDeletions = new Set<Promise<void>>();

async function removeTask(owner: number, id: string) {
  // Defer cleanly while a workspace relocation is in progress rather than cancelling automations and failing deletion.
  if (rozDb.isWorkspaceMoving(owner)) return;
  const runtimeSessions = rozDb.listTaskRuntimeSessions(owner, id);
  const running = await sessionsService.listRunningSessions();
  for (const session of runtimeSessions) {
    if (running.some(item => item.sessionId === session.session_id)) throw new RozError('cancelUnverified');
    if (sessionControlDb.pending(session.session_id) > 0) return;
  }
  for (const session of runtimeSessions) {
    await cancelProviderRozAutomations(session.provider, session.provider_session_id);
  }
  const threadId = rozDb.taskOrigin(owner,id);
  await rozWorkspace.preserveTaskArtifacts(owner, id);
  runCommittedTransaction(() => {
    for (const { session_id } of runtimeSessions) {
      if (sessionControlDb.pending(session_id) > 0)
        throw new RozError('waitStop');
      sessionsDb.updateSessionIsArchived(session_id, true);
      scheduledMessagesDb.cancelPendingForSession(session_id);
    }
    // Keep the identity for historical chat references and workspace artifact snapshots.
    rozDb.completeTaskDeletion(owner, id);
    rozDb.clearTaskRozSessionReportTokens(owner, id);
    rozDb.snapshotDeletedTaskEventMetadata(owner, id);
    rozDb.deleteTaskRuns(owner, id);
    rozDb.deleteTaskMessages(owner, id);
  });
  const reportKeys = new Set(
    runtimeSessions.flatMap(({ session_id, provider_session_id }) =>
      provider_session_id && provider_session_id !== session_id
        ? [session_id, provider_session_id]
        : [session_id],
    ),
  );
  await Promise.all([...reportKeys].map((key) => cleanupReportClient(key)));
  broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_deleted', task: id, threadId, taskId:id }), owner);
}

/** Called by `roz-worker.ts` after draining foreground submissions. The pending request survives restart. */
export async function processTaskDeletions() {
  const pending = rozDb.listPendingDeletionTasks();
  await Promise.all(pending.map(async ({ id, owner }) => {
    if (processing.has(id)) return;
    processing.add(id);
    const work = removeTask(owner, id)
      .catch((error) => {
        const message = error instanceof RozError ? error.messageFor(owner) : String(error);
        const eventId = runCommittedTransaction(() => {
          const now = Date.now();
          const event = rozDb.insertDeletionIssueMessage(owner, id, message, now);
          rozDb.failTaskDeletion(id, message, now);
          return event;
        });
        broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event', taskId:id, eventId, threadId:rozDb.eventThread(owner,eventId) }), owner);
      })
      .finally(() => {
        processing.delete(id);
        inFlightDeletions.delete(work);
      });
    inFlightDeletions.add(work);
    await work;
  }));
}

/** Waits for any in-flight task deletions to finish during shutdown. Used by `roz-worker.ts`. */
export async function drainTaskDeletions(): Promise<void> {
  await Promise.allSettled([...inFlightDeletions]);
}
