import { personalAgentDb, scheduledMessagesDb, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { cancelProviderAssistantAutomations, sessionsService } from '@/modules/providers/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import { cleanupReportClient } from './agent-report.js';
import { agentWorkspace } from './agent-workspace.js';
import { AssistantError } from './agent-i18n.js';
import { runCommittedTransaction } from './agent.service.js';

const processing = new Set<string>();
const inFlightDeletions = new Set<Promise<void>>();

async function removeTask(owner: number, id: string) {
  // Defer cleanly while a workspace relocation is in progress rather than cancelling automations and failing deletion.
  if (personalAgentDb.isWorkspaceMoving(owner)) return;
  const runtimeSessions = personalAgentDb.listTaskRuntimeSessions(owner, id);
  const running = await sessionsService.listRunningSessions();
  for (const session of runtimeSessions) {
    if (running.some(item => item.sessionId === session.session_id)) throw new AssistantError('cancelUnverified');
    if (sessionControlDb.pending(session.session_id) > 0) return;
  }
  for (const session of runtimeSessions) {
    await cancelProviderAssistantAutomations(session.provider, session.provider_session_id);
  }
  await agentWorkspace.preserveTaskArtifacts(owner, id);
  runCommittedTransaction(() => {
    for (const { session_id } of runtimeSessions) {
      if (sessionControlDb.pending(session_id) > 0)
        throw new AssistantError('waitStop');
      sessionsDb.updateSessionIsArchived(session_id, true);
      scheduledMessagesDb.cancelPendingForSession(session_id);
    }
    // Keep the identity for historical chat references and workspace artifact snapshots.
    personalAgentDb.completeTaskDeletion(owner, id);
    personalAgentDb.clearTaskAgentSessionReportTokens(owner, id);
    personalAgentDb.snapshotDeletedTaskEventMetadata(owner, id);
    personalAgentDb.deleteTaskRuns(owner, id);
    personalAgentDb.deleteTaskMessages(owner, id);
  });
  const reportKeys = new Set(
    runtimeSessions.flatMap(({ session_id, provider_session_id }) =>
      provider_session_id && provider_session_id !== session_id
        ? [session_id, provider_session_id]
        : [session_id],
    ),
  );
  await Promise.all([...reportKeys].map((key) => cleanupReportClient(key)));
  broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_deleted', task: id }), owner);
}

/** Called by `agent-worker.ts` after draining foreground submissions. The pending request survives restart. */
export async function processTaskDeletions() {
  const pending = personalAgentDb.listPendingDeletionTasks();
  await Promise.all(pending.map(async ({ id, owner }) => {
    if (processing.has(id)) return;
    processing.add(id);
    const work = removeTask(owner, id)
      .catch((error) => {
        const message = error instanceof AssistantError ? error.messageFor(owner) : String(error);
        runCommittedTransaction(() => {
          const now = Date.now();
          personalAgentDb.insertDeletionIssueMessage(owner, id, message, now);
          personalAgentDb.failTaskDeletion(id, message, now);
        });
        broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), owner);
      })
      .finally(() => {
        processing.delete(id);
        inFlightDeletions.delete(work);
      });
    inFlightDeletions.add(work);
    await work;
  }));
}

/** Waits for any in-flight task deletions to finish during shutdown. Used by `agent-worker.ts`. */
export async function drainTaskDeletions(): Promise<void> {
  await Promise.allSettled([...inFlightDeletions]);
}
