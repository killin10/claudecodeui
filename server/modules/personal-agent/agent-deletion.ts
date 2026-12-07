import { getConnection, scheduledMessagesDb, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { cancelProviderAssistantAutomations, sessionsService } from '@/modules/providers/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import { cleanupReportClient } from './agent-report.js';
import { agentWorkspace } from './agent-workspace.js';
import { AssistantError } from './agent-i18n.js';

const processing = new Set<string>();

async function removeTask(owner: number, id: string) {
  const db = getConnection();
  const bindings = db.prepare(`SELECT DISTINCT s.session_id,s.provider,s.provider_session_id FROM agent_bindings b
    JOIN sessions s ON s.session_id=b.session WHERE b.owner=? AND b.task=?`).all(owner, id) as
    { session_id: string; provider: string; provider_session_id: string | null }[];
  const running = await sessionsService.listRunningSessions();
  for (const session of bindings) {
    if (running.some(item => item.sessionId === session.session_id)) throw new AssistantError('cancelUnverified');
    await cancelProviderAssistantAutomations(session.provider, session.provider_session_id);
  }
  await agentWorkspace.preserveTaskArtifacts(owner, id);
  db.transaction(() => {
    for (const { session_id } of bindings) {
      if (sessionControlDb.pending(session_id) > 0)
        throw new AssistantError('waitStop');
      sessionsDb.updateSessionIsArchived(session_id, true);
      scheduledMessagesDb.cancelPendingForSession(session_id);
    }
    // Keep the identity for historical chat references and workspace artifact snapshots.
    db.prepare(`UPDATE agent_tasks SET deletion=2,status='stopped',requirement='',criteria='',summary='',
      question='',questionId='',revision=revision+1 WHERE owner=? AND id=? AND deletion=1`).run(owner, id);
    db.prepare("UPDATE agent_bindings SET reportToken='' WHERE owner=? AND task=?").run(owner, id);
    db.prepare(`UPDATE agent_messages AS m SET (eventProvider,eventModel)=(
      SELECT provider,model FROM agent_runs WHERE task=m.card AND id=CASE WHEN instr(m.eventRun,':')>0
      THEN substr(m.eventRun,1,instr(m.eventRun,':')-1) ELSE m.eventRun END)
      WHERE owner=? AND card=? AND eventTime>0 AND eventProvider IS NULL`).run(owner, id);
    db.prepare('DELETE FROM agent_runs WHERE owner=? AND task=?').run(owner, id);
    db.prepare('DELETE FROM agent_messages WHERE owner=? AND task=?').run(owner, id);
  })();
  const reportKeys = new Set(
    bindings.flatMap(({ session_id, provider_session_id }) =>
      provider_session_id && provider_session_id !== session_id
        ? [session_id, provider_session_id]
        : [session_id],
    ),
  );
  await Promise.all([...reportKeys].map((key) => cleanupReportClient(key)));
  broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_deleted', task: id }), owner);
}

/** Called after the worker has drained foreground submissions. The pending request survives restart. */
export async function processTaskDeletions() {
  const db = getConnection();
  const pending = db.prepare(`SELECT id,owner FROM agent_tasks t WHERE deletion=1
    AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE task=t.id AND state='active')`).all() as { id: string; owner: number }[];
  await Promise.all(pending.map(async ({ id, owner }) => {
    if (processing.has(id)) return;
    processing.add(id);
    try {
      await removeTask(owner, id);
    } catch (error) {
      const message = error instanceof AssistantError ? error.messageFor(owner) : String(error);
      db.transaction(() => {
        db.prepare("INSERT INTO agent_messages(owner,task,role,body,card,eventTime) VALUES (?,'','issue',?,?,?)")
          .run(owner, message, id, Date.now());
        db.prepare("UPDATE agent_tasks SET deletion=0,status='interrupted',summary=?,updated=?,revision=revision+1 WHERE id=?")
          .run(message, Date.now(), id);
      })();
      broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), owner);
    } finally {
      processing.delete(id);
    }
  }));
}
