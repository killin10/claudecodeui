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
    (owner,task,role,body,card,eventRun,eventTime,eventProvider,eventModel) VALUES (?,'',?,?,?,?,?,?,?)`)
    .run(run.owner, kind, body, run.task, run.id, Date.now(), run.provider, run.model);
  // Let the surrounding synchronous SQLite transaction finish before readers refresh.
  queueMicrotask(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
  return Number(result.lastInsertRowid);
}

/** The native chat fetches events in id order and can catch up after a disconnect. */
export function taskEvents(owner: number, after: number) {
  const db = getConnection();
  const rows = db.prepare(`SELECT m.id,m.card AS task,t.title,(t.deletion=2) AS deleted,m.filesReported,m.role AS kind,m.body,m.eventTime AS time,m.eventRun AS run,coalesce(m.eventProvider,r.provider) AS provider,coalesce(m.eventModel,r.model) AS model
    FROM agent_messages m JOIN agent_tasks t ON t.id=m.card AND t.owner=m.owner
    LEFT JOIN agent_runs r ON r.owner=m.owner AND r.task=m.card AND r.id=
      CASE WHEN instr(m.eventRun,':')>0 THEN substr(m.eventRun,1,instr(m.eventRun,':')-1) ELSE m.eventRun END
    WHERE m.owner=? AND m.eventTime>0 AND m.id>? ORDER BY m.id LIMIT 100`).all(owner, after) as AgentTaskEvent[];
  const artifacts = db.prepare(`SELECT a.id,a.title,
    coalesce(nullif(w.directory,''), CASE WHEN t.deletion=2 THEN
      (SELECT directory FROM agent_bindings WHERE task=t.id ORDER BY rowid LIMIT 1) END)
      || '/.cloudcli-assistant/artifacts/' || a.task || '/' || a.version || '.md' AS path
    FROM agent_artifacts a JOIN agent_tasks t ON t.id=a.task LEFT JOIN agent_workspaces w ON w.owner=t.owner
    WHERE a.task=? AND a.run=? ORDER BY a.version`);
  for (const row of rows) row.artifacts = ['question','delivery'].includes(row.kind)
    ? artifacts.all(row.task,row.run) as AgentTaskEvent['artifacts'] : [];
  const files = db.prepare('SELECT path,change FROM agent_output_files WHERE task=? AND run=?');
  for (const row of rows) row.files = files.all(row.task, row.run) as AgentTaskEvent['files'];
  return rows;
}

/** Both new and resumed main threads receive recent task messages and outstanding questions. */
export function taskContext(owner: number) {
  const db = getConnection();
  return {
    recent: db.prepare(`SELECT card AS taskId,eventRun AS run,role,body FROM agent_messages
      WHERE owner=? AND eventTime>0 ORDER BY id DESC LIMIT 16`).all(owner).reverse(),
    questions: db.prepare(`SELECT id AS taskId,title,questionId,question,revision FROM agent_tasks
      WHERE owner=? AND deletion=0 AND question<>'' AND status NOT IN ('completed','stopped','stopping') ORDER BY updated DESC`).all(owner),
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
