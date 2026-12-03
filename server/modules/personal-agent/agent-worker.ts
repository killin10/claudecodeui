import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { getConnection } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService, submissionDispatcher } from '@/modules/session-control/index.js';
import type { NormalizedMessage } from '@/shared/types.js';
import type { AgentRun, AgentStatus } from '../../../shared/personal-agent.js';
import { agentService, bounded } from './agent.service.js';

const db = getConnection;
const busy = new Set<string>();
let timer: ReturnType<typeof setInterval> | undefined;

function eligible() {
  return db()
    .prepare(
      `SELECT r.* FROM agent_runs r LEFT JOIN agent_tasks t ON t.id=r.task
    WHERE r.state='active' OR (r.state='queued' AND (r.task='' OR t.status IN ('queued','running'))
      AND NOT EXISTS(SELECT 1 FROM agent_runs earlier WHERE earlier.owner=r.owner AND earlier.task=r.task
        AND earlier.rowid<r.rowid AND earlier.state IN ('active','queued')))
    ORDER BY r.rowid`,
    )
    .all() as AgentRun[];
}

function claim(run: AgentRun) {
  if (run.state === 'active') return;
  const latest = run.task ? agentService.detail(run.owner, run.task).artifacts.slice(0, 1) : [];
  run.input = JSON.stringify({ ...JSON.parse(run.input), latestArtifacts: latest });
  db()
    .prepare("UPDATE agent_runs SET state='active',input=?,capability=? WHERE id=? AND state='queued'")
    .run(run.input, run.task ? '' : randomBytes(32).toString('hex'), run.id);
  if (run.task) db().prepare("UPDATE agent_tasks SET status='running' WHERE id=?").run(run.task);
}

async function submit(run: AgentRun) {
  const binding = db()
    .prepare('SELECT directory,session FROM agent_bindings WHERE id=?')
    .get(run.binding) as { directory: string; session: string };
  if (!binding.session) {
    await mkdir(binding.directory, { recursive: true, mode: 0o700 });
    const created = await sessionControlService.create(run.owner, {
      provider: 'opencode',
      model: run.model || undefined,
      projectPath: binding.directory,
      title: run.task ? 'Assistant task' : 'My Assistant',
      permissionMode: 'default',
      clientToken: 'assistant.' + run.binding,
    });
    binding.session = created.sessionId;
    db().prepare('UPDATE agent_bindings SET session=? WHERE id=?').run(binding.session, run.binding);
  }
  run.session = binding.session;
  if (!timer) return;
  db().prepare('UPDATE agent_runs SET session=? WHERE id=?').run(run.session, run.id);
  // Enqueue and save the acknowledgement together. A stop received during create wins before enqueue.
  db().transaction(() => {
    if (run.task && agentService.task(run.owner, run.task).status === 'stopping') return;
    const ack = sessionControlService.enqueue(run.owner, run.session, run.input);
    db().prepare('UPDATE agent_runs SET submission=? WHERE id=?').run(ack.submissionId, run.id);
  })();
}

/** OpenCode emits cumulative snapshots per native part. Replace snapshots and preserve part order. */
export function assistantText(events: NormalizedMessage[]) {
  if (events.some((item) => item.kind === 'history_truncated'))
    throw new Error('Execution output was truncated.');
  const parts = new Map<string, string>();
  for (const item of events) {
    if (item.kind === 'text' && item.role === 'assistant' && !item.parentToolUseId)
      parts.set(item.id, item.content ?? '');
  }
  return bounded([...parts.values()].join('\n'), 'assistant output', 180000);
}

function archive(run: AgentRun, output: string): { status: AgentStatus; summary: string; question: string } {
  const result = JSON.parse(output.replace(/^\s*```(?:json)?\s*|\s*```\s*$/gi, ''));
  if (
    !['waiting', 'completed'].includes(result.outcome) ||
    !Array.isArray(result.artifacts) ||
    result.artifacts.length > 10
  ) {
    throw new Error('Invalid task result format.');
  }
  const summary = bounded(result.summary, 'summary', 8000);
  if (result.outcome === 'completed' && !result.artifacts.length)
    throw new Error('Completed result has no artifact.');
  const current = agentService.task(run.owner, run.task);
  const approved = current.approval === 0 && JSON.parse(run.input).task.approval === 0;
  const waiting = result.outcome === 'waiting' || !approved;
  const question = waiting ? bounded(result.question || '请确认草稿或补充修改意见。', 'question', 8000) : '';
  for (const entry of result.artifacts) {
    const title = bounded(entry.title, 'artifact title', 300);
    const body = bounded(entry.body, 'artifact', 120000);
    db()
      .prepare(
        `INSERT INTO agent_artifacts(id,task,run,version,title,body) SELECT ?,?,?,COALESCE(MAX(version),0)+1,?,?
      FROM agent_artifacts WHERE task=?`,
      )
      .run(randomUUID(), run.task, run.id, title, body, run.task);
  }
  return { status: waiting ? 'waiting' : 'completed', summary, question };
}

function settle(run: AgentRun, state: string, output: string) {
  db().transaction(() => {
    const ok = state === 'succeeded';
    const changed = db()
      .prepare("UPDATE agent_runs SET state=?,capability='',error=? WHERE id=? AND state='active'")
      .run(state, ok ? '' : output, run.id);
    if (!changed.changes) return;
    if (!run.task) {
      agentService.addMessage(run.owner, '', ok ? 'assistant' : 'error', output);
      return;
    }
    const current = agentService.task(run.owner, run.task);
    let status: AgentStatus = state === 'interrupted' ? 'interrupted' : 'failed';
    let summary = output;
    let question = '';
    if (current.status === 'stopping') {
      status =
        state === 'interrupted' ? 'interrupted' : run.error === 'end_requested' ? 'completed' : 'stopped';
    } else if (ok) {
      ({ status, summary, question } = archive(run, output));
    }
    const queued = db().prepare("SELECT 1 FROM agent_runs WHERE task=? AND state='queued'").get(run.task);
    if (queued && ok) {
      status = 'queued';
      question = '';
    }
    if (current.status === 'paused') status = 'paused';
    db()
      .prepare(
        'UPDATE agent_tasks SET status=?,question=?,summary=?,updated=?,revision=revision+1 WHERE id=?',
      )
      .run(status, question, summary, Date.now(), run.task);
    agentService.addMessage(run.owner, run.task, ok ? 'assistant' : 'system', summary);
  })();
}

async function quiescent(session: string, stop: boolean) {
  if (!session) return true;
  const running = (await sessionsService.listRunningSessions()).find((item) => item.sessionId === session);
  if (!running) return true;
  if (stop) {
    for (const task of running.tasks ?? []) {
      if (!(await providerRuntimeService.stopBackgroundTask('opencode', session, task.taskId)))
        throw new Error('Could not verify background cancellation.');
    }
  }
  return false;
}

async function processRun(run: AgentRun) {
  const stop = Boolean(run.task && agentService.task(run.owner, run.task).status === 'stopping');
  if (!run.submission) {
    if (stop) settle(run, 'cancelled', '已停止');
    else await submit(run);
    return;
  }
  const row = sessionControlService.submission(run.owner, run.session, run.submission);
  if (['queued', 'running', 'waiting-for-input'].includes(row.state)) {
    if (stop) await submissionDispatcher.cancel(run.owner, run.session, run.submission);
    return;
  }
  if (!(await quiescent(run.session, stop))) return;
  if (row.state === 'interrupted') settle(run, 'interrupted', row.error ?? '需要核实运行记录。');
  else if (stop) settle(run, 'cancelled', '已停止');
  else if (row.state === 'succeeded') settle(run, row.state, assistantText(row.result));
  else settle(run, row.state, row.error ?? row.state);
}

function tick() {
  for (const run of eligible()) {
    if (busy.has(run.id)) continue;
    db().transaction(() => claim(run))();
    busy.add(run.id);
    void processRun(run)
      .catch((error) => {
        const stopping = run.task && agentService.task(run.owner, run.task).status === 'stopping';
        settle(
          run,
          stopping ? 'interrupted' : 'failed',
          error instanceof Error ? error.message : 'Execution failed.',
        );
      })
      .finally(() => busy.delete(run.id));
  }
}

/** Composition root starts the scanner only after submission recovery and closes admission before shutdown. */
export const agentWorker = {
  start() {
    if (!timer) timer = setInterval(tick, 750);
    timer.unref();
  },
  close() {
    clearInterval(timer);
    timer = undefined;
  },
};
