import { personalAgentDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { AgentRun, AgentTaskEvent, ArchivedMainPage } from '@/shared/index.js';

import { AssistantError } from './agent-i18n.js';
import { assistantArtifactPath } from './agent-paths.js';
import { afterCommit } from './agent.service.js';

/** Worker and scoped task tools append to the owner's durable conversation. Used by `agent-mcp.ts` and `agent-results.ts`. */
export function recordTaskEvent(
  run: AgentRun,
  kind: AgentTaskEvent['kind'],
  body: string,
  reportKey: string | null = null,
) {
  const now = Date.now();
  if (kind === 'progress') {
    personalAgentDb.updateTaskSummary(run.owner, run.task, body, now);
    personalAgentDb.insertMessage(run.owner, run.task, 'system', body);
  }
  const eventId = personalAgentDb.insertTaskEventMessage(run, kind, body, now, reportKey);
  afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event', eventId }), run.owner));
  return eventId;
}

/** Sidebar snapshot: unlike opening the conversation, observing it must never allocate a session. */
export function mainPresence(owner: number) {
  const binding = personalAgentDb.findLatestAgentSession(owner, '');
  return {
    sessionId: binding ? personalAgentDb.getAgentSessionRuntimeId(binding.id) || null : null,
    latestId: personalAgentDb.latestIncomingEntryId(owner),
  };
}

/** The native chat fetches events in id order and can catch up after a disconnect. Used by `agent.routes.ts`. */
export function taskEvents(owner: number, after: number): AgentTaskEvent[] {
  const rows = personalAgentDb.listRawTaskEvents(owner, after);
  if (!rows.length) return [];
  const workspaceMoving = personalAgentDb.isWorkspaceMoving(owner);
  const entryIds = rows.map((row) => row.id);
  const artifactsByEntry = new Map<number, NonNullable<AgentTaskEvent['artifacts']>>();
  for (const artifact of personalAgentDb.listEventArtifactsForEntries(entryIds)) {
    if (artifact.timelineEntryId == null) continue;
    const list = artifactsByEntry.get(artifact.timelineEntryId) ?? [];
    list.push({
      id: artifact.id,
      title: artifact.title,
      path: !workspaceMoving && artifact.baseDirectory
        ? assistantArtifactPath(artifact.baseDirectory, artifact.task, artifact.version)
        : undefined,
    });
    artifactsByEntry.set(artifact.timelineEntryId, list);
  }
  const filesByEntry = new Map<number, NonNullable<AgentTaskEvent['files']>>();
  for (const file of personalAgentDb.listOutputFilesForEntries(entryIds)) {
    if (file.timelineEntryId == null) continue;
    const list = filesByEntry.get(file.timelineEntryId) ?? [];
    list.push({ path: file.path, change: file.change });
    filesByEntry.set(file.timelineEntryId, list);
  }
  return rows.map((row) => ({
    ...row,
    artifacts: ['question', 'delivery'].includes(row.kind) ? (artifactsByEntry.get(row.id) ?? []) : [],
    files: filesByEntry.get(row.id) ?? [],
  }));
}

/** Used by the assistant archive route. The mounted native session determines which generations are history. */
export function archivedMainTurns(owner: number, session: string, before: number, limit: number): ArchivedMainPage {
  const binding = personalAgentDb.findMainAgentSessionByRuntimeId(session, owner);
  if (!binding) throw new AssistantError('denied', 404);
  const rows = personalAgentDb.listArchivedMainTurns(owner, binding.generation, before, limit + 1);
  const turns = rows.slice(0, limit).reverse();
  return { turns, before: rows.length > limit ? turns[0].id : null };
}

/** Both new and resumed main threads receive recent task messages and outstanding questions. Used by `agent-session.ts` and `agent-worker.ts`. */
export function taskContext(owner: number) {
  return personalAgentDb.getTaskContext(owner);
}

/** Resolve a quoted conversation event against the authenticated owner's durable transcript. Used by `agent-mcp.ts`, `agent-session.ts`, and `agent-worker.ts`. */
export function referencedEvent(owner: number, request: string) {
  const id = /^\[[^\n]*?\]\(\/assistant#assistant-event-(\d+)\)/.exec(request)?.[1];
  if (!id) return undefined;
  return personalAgentDb.getReferencedEvent(owner, id);
}
