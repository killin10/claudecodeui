import { personalAgentDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { AgentRun, AgentTaskEvent } from '@/shared/index.js';

import { assistantArtifactPath } from './agent-paths.js';
import { afterCommit } from './agent.service.js';

/** Worker and scoped task tools append to the owner's durable conversation. Used by `agent-mcp.ts` and `agent-results.ts`. */
export function recordTaskEvent(run: AgentRun, kind: AgentTaskEvent['kind'], body: string) {
  const now = Date.now();
  if (kind === 'progress') {
    personalAgentDb.updateTaskSummary(run.owner, run.task, body, now);
    personalAgentDb.insertMessage(run.owner, run.task, 'system', body);
  }
  const eventId = personalAgentDb.insertTaskEventMessage(run, kind, body, now);
  afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
  return eventId;
}

/** The native chat fetches events in id order and can catch up after a disconnect. Used by `agent.routes.ts`. */
export function taskEvents(owner: number, after: number): AgentTaskEvent[] {
  const rows = personalAgentDb.listRawTaskEvents(owner, after);
  if (!rows.length) return [];
  const workspaceMoving = personalAgentDb.isWorkspaceMoving(owner);
  const taskIds = [...new Set(rows.map((row) => row.task))];
  const artifactsByRun = new Map<string, NonNullable<AgentTaskEvent['artifacts']>>();
  for (const artifact of personalAgentDb.listEventArtifactsForTasks(taskIds)) {
    const key = `${artifact.task}\0${artifact.run}`;
    const list = artifactsByRun.get(key) ?? [];
    list.push({
      id: artifact.id,
      title: artifact.title,
      path: !workspaceMoving && artifact.baseDirectory
        ? assistantArtifactPath(artifact.baseDirectory, artifact.task, artifact.version)
        : undefined,
    });
    artifactsByRun.set(key, list);
  }
  const filesByRun = new Map<string, NonNullable<AgentTaskEvent['files']>>();
  for (const file of personalAgentDb.listOutputFilesForTasks(taskIds)) {
    const key = `${file.task}\0${file.run}`;
    const list = filesByRun.get(key) ?? [];
    list.push({ path: file.path, change: file.change });
    filesByRun.set(key, list);
  }
  return rows.map((row) => {
    const key = `${row.task}\0${row.run}`;
    return {
      ...row,
      artifacts: ['question', 'delivery'].includes(row.kind) ? (artifactsByRun.get(key) ?? []) : [],
      files: filesByRun.get(key) ?? [],
    };
  });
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
