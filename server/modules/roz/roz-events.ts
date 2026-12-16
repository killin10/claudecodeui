import { rozDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { RozRun, RozTaskEvent, RozArchivedMainPage } from '@/shared/index.js';

import { RozError } from './roz-i18n.js';
import { rozArtifactPath } from './roz-paths.js';
import { afterCommit } from './roz.service.js';

/** Worker and scoped task tools append to the owner's durable conversation. Used by `roz-mcp.ts` and `roz-results.ts`. */
export function recordTaskEvent(
  run: RozRun,
  kind: RozTaskEvent['kind'],
  body: string,
  reportKey: string | null = null,
) {
  const now = Date.now();
  if (kind === 'progress') {
    rozDb.updateTaskSummary(run.owner, run.task, body, now);
    rozDb.insertMessage(run.owner, run.task, 'system', body);
  }
  const eventId = rozDb.insertTaskEventMessage(run, kind, body, now, reportKey);
  afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event', eventId }), run.owner));
  return eventId;
}

/** Consolidation notifies the native transcript via its durable cursor, without scheduling a turn. */
export function recordContextNotice(owner: number, body: string) {
  const eventId = rozDb.insertContextNotice(owner, body);
  broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event', eventId }), owner);
}

/** Sidebar snapshot: unlike opening the conversation, observing it must never allocate a session. */
export function mainPresence(owner: number) {
  const binding = rozDb.findLatestRozSession(owner, '');
  return {
    sessionId: binding ? rozDb.getRozSessionRuntimeId(binding.id) || null : null,
    latestId: rozDb.latestIncomingEntryId(owner),
  };
}

/** The native chat fetches events in id order and can catch up after a disconnect. Used by `roz.routes.ts`. */
export function taskEvents(owner: number, after: number): RozTaskEvent[] {
  const rows = rozDb.listRawTaskEvents(owner, after);
  if (!rows.length) return [];
  const workspaceMoving = rozDb.isWorkspaceMoving(owner);
  const entryIds = rows.map((row) => row.id);
  const artifactsByEntry = new Map<number, NonNullable<RozTaskEvent['artifacts']>>();
  for (const artifact of rozDb.listEventArtifactsForEntries(entryIds)) {
    if (artifact.timelineEntryId == null) continue;
    const list = artifactsByEntry.get(artifact.timelineEntryId) ?? [];
    list.push({
      id: artifact.id,
      title: artifact.title,
      path: !workspaceMoving && artifact.baseDirectory
        ? rozArtifactPath(artifact.baseDirectory, artifact.task, artifact.version)
        : undefined,
    });
    artifactsByEntry.set(artifact.timelineEntryId, list);
  }
  const filesByEntry = new Map<number, NonNullable<RozTaskEvent['files']>>();
  for (const file of rozDb.listOutputFilesForEntries(entryIds)) {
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

/** Used by the Roz archive route. The mounted native session determines which generations are history. */
export function archivedMainTurns(owner: number, session: string, before: number, limit: number): RozArchivedMainPage {
  const binding = rozDb.findMainRozSessionByRuntimeId(session, owner);
  if (!binding) throw new RozError('denied', 404);
  const rows = rozDb.listArchivedMainTurns(owner, binding.generation, before, limit + 1);
  const turns = rows.slice(0, limit).reverse();
  return { turns, before: rows.length > limit ? turns[0].id : null };
}

/** Both new and resumed main threads receive recent task messages and outstanding questions. Used by `roz-session.ts` and `roz-worker.ts`. */
export function taskContext(owner: number) {
  return rozDb.getTaskContext(owner);
}

/** Resolve a quoted conversation event against the authenticated owner's durable transcript. Used by `roz-mcp.ts`, `roz-session.ts`, and `roz-worker.ts`. */
export function referencedEvent(owner: number, request: string) {
  const match = /^\[[^\n]*?\]\(\/(roz|assistant)(?:#\1-event-(\d+)|\/tasks\/([^)\s/#?]+)(?:[?#][^)\s]*)?)\)/.exec(request);
  if (!match) return undefined;
  if (match[2]) return rozDb.getReferencedEvent(owner, match[2]);
  // A task link identifies the task, not a particular question or run.
  const task = rozDb.getTask(owner, match[3]);
  return task && { taskId: task.id, kind: 'task', reference: task.id, body: task.title };
}
