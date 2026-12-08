import { personalAgentDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import type { AgentRun } from '../../../shared/personal-agent.js';

/** Worker and scoped task tools append to the owner's durable conversation. */
export function recordTaskEvent(run: AgentRun, kind: string, body: string) {
  const now = Date.now();
  if (kind === 'progress') {
    personalAgentDb.updateTaskSummary(run.owner, run.task, body, now);
    personalAgentDb.insertMessage(run.owner, run.task, 'system', body);
  }
  const eventId = personalAgentDb.insertTaskEventMessage(run, kind, body, now);
  // Let the surrounding synchronous SQLite transaction finish before readers refresh.
  queueMicrotask(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
  return eventId;
}

/** The native chat fetches events in id order and can catch up after a disconnect. */
export function taskEvents(owner: number, after: number) {
  return personalAgentDb.listTaskEvents(owner, after);
}

/** Both new and resumed main threads receive recent task messages and outstanding questions. */
export function taskContext(owner: number) {
  return personalAgentDb.getTaskContext(owner);
}

/** Resolve a quoted conversation event against the authenticated owner's durable transcript. */
export function referencedEvent(owner: number, request: string) {
  const id = /^\[[^\n]*?\]\(\/assistant#assistant-event-(\d+)\)/.exec(request)?.[1];
  if (!id) return undefined;
  return personalAgentDb.getReferencedEvent(owner, id);
}
