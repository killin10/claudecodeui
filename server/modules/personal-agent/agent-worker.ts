import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';

import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { openCodeHistoryExists, providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService, submissionDispatcher } from '@/modules/session-control/index.js';

import type { AgentRun } from '../../../shared/personal-agent.js';

import { agentService } from './agent.service.js';
import { assistantText, settle } from './agent-results.js';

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
  const context = JSON.parse(run.input);
  if (run.task) {
    context.latestArtifacts = db()
      .prepare(
        `SELECT title,body,version FROM agent_artifacts WHERE run=(
      SELECT run FROM agent_artifacts WHERE task=? ORDER BY version DESC LIMIT 1) ORDER BY version`,
      )
      .all(run.task);
  } else {
    context.history = agentService
      .messages(run.owner)
      .filter((item) => item.role !== 'user' || item.id < run.revision)
      .slice(-16);
  }
  run.input = JSON.stringify(context);
  db()
    .prepare("UPDATE agent_runs SET state='active',input=?,capability=? WHERE id=? AND state='queued'")
    .run(run.input, run.task ? '' : randomBytes(32).toString('hex'), run.id);
  if (run.task) db().prepare("UPDATE agent_tasks SET status='running' WHERE id=?").run(run.task);
}

async function submit(run: AgentRun) {
  if (run.input.length > 1000000) throw new Error('本轮文本超过 100 万字符，请减少引用资料。');
  const binding = db()
    .prepare('SELECT directory,session FROM agent_bindings WHERE id=?')
    .get(run.binding) as { directory: string; session: string };
  if (binding.session) {
    const session = sessionsDb.getSessionById(binding.session);
    if (!session || (session.provider_session_id && !openCodeHistoryExists(session.provider_session_id))) {
      agentService.replaceBinding(run);
      return;
    }
  }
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
