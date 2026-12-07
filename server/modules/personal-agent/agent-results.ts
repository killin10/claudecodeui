import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { NormalizedMessage } from '@/shared/types.js';

import type { AgentRun, AgentStatus } from '../../../shared/personal-agent.js';

import { recordTaskEvent } from './agent-events.js';
import { AssistantError, assistantStrings } from './agent-i18n.js';
import { agentWorkspace } from './agent-workspace.js';
import { agentService, bounded } from './agent.service.js';

const db = getConnection;

/** OpenCode emits cumulative snapshots per native part. Replace snapshots and preserve part order. */
function assistantParts(events: NormalizedMessage[]) {
  const parts = new Map<string, string>();
  for (const item of events) {
    if (item.kind === 'text' && item.role === 'assistant' && !item.parentToolUseId)
      parts.set(item.id, item.content ?? '');
  }
  return [...parts.values()];
}

/** The worker requires complete, nonempty text before persisting a final answer. */
export function assistantText(events: NormalizedMessage[], taskResult = false) {
  if (events.some((item) => item.kind === 'history_truncated'))
    throw new AssistantError('truncated');
  const parts = assistantParts(events);
  // Tool-using turns can announce a file read before returning the structured deliverable.
  // Only the final native assistant part can supersede the combined output as a result.
  const final = parts.at(-1)?.trim();
  const output = taskResult && final ? final : parts.join('\n');
  return bounded(output, 'assistant output', 180000);
}

type ReportPayload = {
  outcome?: unknown;
  summary?: unknown;
  question?: unknown;
  approvalDecision?: unknown;
  artifacts?: unknown;
  files?: unknown;
};

function archive(run: AgentRun, result: ReportPayload): { status: AgentStatus; summary: string; question: string; savedArtifacts: Array<{ version: number; body: string }> } {
  if (
    !result || (result.outcome !== 'waiting' && result.outcome !== 'completed') ||
    !Array.isArray(result.artifacts) ||
    result.artifacts.length > 10
  ) {
    throw new AssistantError('invalidResult');
  }
  const summary = bounded(result.summary, 'summary', 8000);
  const current = agentService.task(run.owner, run.task);
  const input = JSON.parse(run.input);
  const approved =
    (current.approval === 0 && input.task.approval === 0) ||
    (Boolean(input.approvalQuestion) && result.approvalDecision === 'approved');
  const waiting = result.outcome === 'waiting' || !approved;
  const question = waiting ? bounded(result.question || assistantStrings(run.owner).reviewDraft, 'question', 8000) : '';
  const savedArtifacts: Array<{ version: number; body: string }> = [];
  for (const entry of result.artifacts) {
    const title = bounded(entry.title, 'artifact title', 300);
    const body = bounded(entry.body, 'artifact', 120000);
    const inserted = db()
      .prepare(
        `INSERT INTO agent_artifacts(id,task,run,version,title,body) SELECT ?,?,?,COALESCE(MAX(version),0)+1,?,?
      FROM agent_artifacts WHERE task=? RETURNING version`,
      )
      .get(randomUUID(), run.task, run.id, title, body, run.task) as { version: number };
    savedArtifacts.push({ version: inserted.version, body });
  }
  return { status: waiting ? 'waiting' : 'completed', summary, question, savedArtifacts };
}

/** Apply a model's explicit task report in the MCP command receipt transaction. */
export function reportResult(origin: AgentRun, reportId: string, result: Record<string, unknown>) {
  const run = { ...origin, id: origin.id + ':' + reportId };
  const { status, summary, question, savedArtifacts } = archive(run, result);
  if (result.files !== undefined) {
    if (!Array.isArray(result.files) || result.files.length > 100) throw new AssistantError('invalidResult');
    for (const file of result.files) {
      const location = bounded(file?.path, 'path', 4096);
      if (!path.isAbsolute(location) || !['created','modified'].includes(file.change))
        throw new AssistantError('invalidResult');
      db().prepare('INSERT OR REPLACE INTO agent_output_files VALUES (?,?,?,?)')
        .run(run.task, run.id, location, file.change);
    }
  }
  db().prepare('UPDATE agent_runs SET reported=1 WHERE id=?').run(origin.id);
  const queued = db().prepare("SELECT 1 FROM agent_runs WHERE task=? AND state='queued'").get(run.task);
  const paused = agentService.task(run.owner,run.task).status === 'paused';
  const next = paused && (queued || question) ? 'paused' : queued ? 'queued' : status;
  db().prepare('UPDATE agent_tasks SET status=?,question=?,questionId=?,summary=?,updated=?,revision=revision+1 WHERE id=?')
    .run(next, question, question ? run.id : '', summary, Date.now(), run.task);
  for (const artifact of savedArtifacts) {
    queueMicrotask(() => {
      void agentWorkspace.writeArtifact(run.owner, run.task, artifact.version, artifact.body).catch((error) => {
        console.warn('[Assistant] Could not write artifact file:', error);
      });
    });
  }
  if (queued && !question) return { eventId: recordTaskEvent(run, 'progress', summary), status: next };
  agentService.addMessage(run.owner, run.task, 'assistant', summary);
  const eventId = recordTaskEvent(run, question ? 'question' : 'delivery', question || summary);
  if (Array.isArray(result.files)) db().prepare('UPDATE agent_messages SET filesReported=1 WHERE id=?').run(eventId);
  return { eventId, status: next };
}

/** The worker reconciles each durable submission exactly once, including after a process restart. */
export function settle(run: AgentRun, state: string, output: string) {
  db().transaction(() => {
    const ok = state === 'succeeded';
    const ending = db().prepare("SELECT 1 FROM agent_runs WHERE id=? AND error='end_requested'").get(run.id);
    const changed = db()
      .prepare("UPDATE agent_runs SET state=?,capability='',error=? WHERE id=? AND state='active'")
      .run(state, ok ? '' : output, run.id);
    if (!changed.changes) return;
    if (!run.task) {
      agentService.addMessage(run.owner, '', ok ? 'assistant' : 'error', output);
      return;
    }
    const current = agentService.task(run.owner, run.task);
    if (current.deletion) {
      if (state === 'interrupted' || state === 'failed')
        db().prepare("UPDATE agent_tasks SET deletion=0,status='interrupted',summary=?,revision=revision+1 WHERE id=?").run(output, run.task);
      return;
    }
    const reported = db().prepare('SELECT reported FROM agent_runs WHERE id=?').get(run.id) as { reported: number };
    if (reported.reported && current.status !== 'stopping') return;
    let status: AgentStatus = state === 'interrupted' ? 'interrupted' : 'failed';
    const summary = output;
    const question = '';
    if (current.status === 'stopping') {
      status = state === 'interrupted' ? 'interrupted' : ending ? 'completed' : 'stopped';
    } else if (ok) {
      // Task runs report progress, questions, and deliverables via scoped MCP tools.
      return;
    }
    const queued = db().prepare("SELECT 1 FROM agent_runs WHERE task=? AND state='queued'").get(run.task);
    const outcome = status;
    if (queued && ok && current.status !== 'stopping') status = 'queued';
    if (current.status === 'paused') status = 'paused';
    db()
      .prepare(
        'UPDATE agent_tasks SET status=?,question=?,questionId=?,summary=?,updated=?,revision=revision+1 WHERE id=?',
      )
      .run(status, question, '', summary, Date.now(), run.task);
    if (['failed', 'interrupted'].includes(outcome)) recordTaskEvent(run, 'issue', summary);
    else queueMicrotask(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
    agentService.addMessage(run.owner, run.task, ok ? 'assistant' : 'system', summary);
  })();
}
