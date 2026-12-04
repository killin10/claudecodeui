import { getConnection } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import type { AgentRun, AgentTaskEvent } from '../../../shared/personal-agent.js';

/** Worker and scoped task tools append to the owner's durable conversation. */
export function recordTaskEvent(run: AgentRun, kind: string, body: string) {
  if (kind === 'progress') {
    getConnection().prepare('UPDATE agent_tasks SET summary=?,updated=? WHERE owner=? AND id=?')
      .run(body, Date.now(), run.owner, run.task);
    getConnection().prepare("INSERT INTO agent_messages(owner,task,role,body) VALUES (?,?,'system',?)")
      .run(run.owner, run.task, body);
  }
  const result = getConnection().prepare(`INSERT INTO agent_messages
    (owner,task,role,body,card,eventRun,eventTime) VALUES (?,'',?,?,?,?,?)`)
    .run(run.owner, kind, body, run.task, run.id, Date.now());
  // Let the surrounding synchronous SQLite transaction finish before readers refresh.
  queueMicrotask(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
  return Number(result.lastInsertRowid);
}

/** The native chat fetches events in id order and can catch up after a disconnect. */
export function taskEvents(owner: number, after: number) {
  const db = getConnection();
  const rows = db.prepare(`SELECT m.id,m.card AS task,t.title,m.role AS kind,m.body,m.eventTime AS time,m.eventRun AS run,r.provider,r.model
    FROM agent_messages m JOIN agent_tasks t ON t.id=m.card AND t.owner=m.owner
    LEFT JOIN agent_runs r ON r.owner=m.owner AND r.task=m.card AND r.id=
      CASE WHEN instr(m.eventRun,':')>0 THEN substr(m.eventRun,1,instr(m.eventRun,':')-1) ELSE m.eventRun END
    WHERE m.owner=? AND m.eventTime>0 AND m.id>? ORDER BY m.id LIMIT 100`).all(owner, after) as AgentTaskEvent[];
  const artifacts = db.prepare('SELECT id,title FROM agent_artifacts WHERE task=? AND run=? ORDER BY version');
  for (const row of rows) row.artifacts = ['question','delivery'].includes(row.kind)
    ? artifacts.all(row.task,row.run) as AgentTaskEvent['artifacts'] : [];
  return rows;
}

/** Both new and resumed main threads receive recent task messages and outstanding questions. */
export function taskContext(owner: number) {
  const db = getConnection();
  return {
    recent: db.prepare(`SELECT card AS taskId,eventRun AS run,role,body FROM agent_messages
      WHERE owner=? AND eventTime>0 ORDER BY id DESC LIMIT 16`).all(owner).reverse(),
    questions: db.prepare(`SELECT id AS taskId,title,questionId,question,revision FROM agent_tasks
      WHERE owner=? AND question<>'' AND status NOT IN ('completed','stopped','stopping') ORDER BY updated DESC`).all(owner),
  };
}

/** Resolve a quoted conversation event against the authenticated owner's durable transcript. */
export function referencedEvent(owner: number, request: string) {
  const id = /^\[[^\n]*?\]\(\/assistant#assistant-event-(\d+)\)/.exec(request)?.[1];
  if (!id) return undefined;
  return getConnection().prepare(`SELECT card AS taskId,role AS kind,eventRun AS reference,body
    FROM agent_messages WHERE id=? AND owner=? AND eventTime>0`).get(id, owner) as
    { taskId: string; kind: string; reference: string; body: string } | undefined;
}
