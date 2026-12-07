import { randomBytes } from 'node:crypto';

import { getConnection, sessionsDb } from '@/modules/database/index.js';
import { maintainOpenCodeBackgroundHost, openCodeHistoryExists, providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService, submissionDispatcher } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import type { AgentRun } from '../../../shared/personal-agent.js';

import { processTaskDeletions } from './agent-deletion.js';
import { agentWorkspace } from './agent-workspace.js';
import { AssistantError, assistantStrings } from './agent-i18n.js';
import { ensureBindingSession } from './agent-session.js';
import { taskContext, referencedEvent } from './agent-events.js';
import { agentService, pruneOldCommands, queueDueChecks } from './agent.service.js';
import { assistantText, settle } from './agent-results.js';
import { registerAgentWorkerWaker } from './agent-wake.js';

const db = getConnection;
const busy = new Set<string>();
const ACTIVE_POLL_MS = 750;
const IDLE_SWEEP_MS = 60_000;
const COMMAND_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

let lastPruneAt = 0;
let running = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function eligible() {
  return db()
    .prepare(
      `SELECT r.* FROM agent_runs r LEFT JOIN agent_tasks t ON t.id=r.task
    WHERE (r.state='active' AND NOT EXISTS (SELECT 1 FROM sessions s
      WHERE s.session_id=r.session AND s.resume_after_restart=1)) OR (r.state='queued' AND (r.task='' OR t.status IN ('queued','running'))
      AND NOT EXISTS(SELECT 1 FROM agent_runs earlier WHERE earlier.owner=r.owner AND earlier.task=r.task
        AND earlier.rowid<r.rowid AND earlier.state IN ('active','queued')))
    ORDER BY r.rowid`,
    )
    .all() as AgentRun[];
}

function claim(run: AgentRun): boolean {
  if (run.state === 'active') return true;
  const context = JSON.parse(run.input);
  if (run.task) {
    context.reporting = 'tools';
    db().prepare("UPDATE agent_bindings SET reportToken=? WHERE id=? AND reportToken=''")
      .run(randomBytes(32).toString('hex'), run.binding);
    const current = agentService.task(run.owner, run.task);
    context.task.question = current.question;
    context.task.questionId = current.questionId;
    context.latestArtifacts = db()
      .prepare(
        `SELECT title,body,version FROM agent_artifacts WHERE run=(
      SELECT run FROM agent_artifacts WHERE task=? ORDER BY version DESC LIMIT 1) ORDER BY version`,
      )
      .all(run.task);
  } else {
    context.quotedEvent = referencedEvent(run.owner, context.request);
    context.taskUpdates = taskContext(run.owner);
    context.history = agentService
      .messages(run.owner)
      .filter((item) => item.role !== 'user' || item.id < run.revision)
      .slice(-16);
  }
  run.input = JSON.stringify(context);
  const updated = db()
    .prepare("UPDATE agent_runs SET state='active',input=?,capability=? WHERE id=? AND state='queued'")
    .run(run.input, randomBytes(32).toString('hex'), run.id);
  if (!updated.changes) return false;
  if (run.task) {
    db().prepare("UPDATE agent_tasks SET status='running' WHERE id=? AND status IN ('queued','running') AND deletion=0").run(run.task);
    queueMicrotask(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), run.owner));
  }
  return true;
}

async function submit(run: AgentRun) {
  if (run.input.length > 1000000) throw new AssistantError('inputLimit');
  const binding = db().prepare('SELECT session,legacyTools FROM agent_bindings WHERE id=?').get(run.binding) as {
    session: string;
    legacyTools: number;
  };
  if (binding.session) {
    const session = sessionsDb.getSessionById(binding.session);
    if (
      binding.legacyTools || !session ||
      session.isArchived ||
      (session.provider === 'opencode' &&
        session.provider_session_id &&
        !openCodeHistoryExists(session.provider_session_id))
    ) {
      agentService.replaceBinding(run);
      return;
    }
  }
  run.session = await ensureBindingSession(run.owner, run.binding);
  if (!running) return;
  db().prepare('UPDATE agent_runs SET session=? WHERE id=?').run(run.session, run.id);
  // Enqueue and save the acknowledgement together. A stop received during create wins before enqueue.
  db().transaction(() => {
    if (run.task && agentService.task(run.owner, run.task).status === 'stopping') return;
    sessionsDb.setSessionPermissionMode(run.session, run.permissionMode);
    const ack = sessionControlService.enqueue(run.owner, run.session, run.input, {
      model: run.model || undefined,
      effort: run.effort,
      permissionMode: run.permissionMode,
    });
    db().prepare('UPDATE agent_runs SET submission=? WHERE id=?').run(ack.submissionId, run.id);
  })();
}

async function quiescent({ session, provider }: AgentRun, stop: boolean) {
  if (!session) return true;
  const runningSessions = (await sessionsService.listRunningSessions()).find((item) => item.sessionId === session);
  if (!runningSessions) return true;
  if (stop) {
    for (const task of runningSessions.tasks ?? []) {
      if (!(await providerRuntimeService.stopBackgroundTask(provider, session, task.taskId)))
        throw new AssistantError('cancelUnverified');
    }
  }
  return false;
}

async function processRun(run: AgentRun) {
  const stop = Boolean(run.task && agentService.task(run.owner, run.task).status === 'stopping');
  if (!run.submission) {
    if (stop) settle(run, 'cancelled', assistantStrings(run.owner).stopped);
    else await submit(run);
    return;
  }
  const row = sessionControlService.submission(run.owner, run.session, run.submission);
  if (['queued', 'running', 'waiting-for-input'].includes(row.state)) {
    if (stop) await submissionDispatcher.cancel(run.owner, run.session, run.submission);
    return;
  }
  if (!(await quiescent(run, stop))) return;
  if (row.state === 'interrupted') settle(run, 'interrupted', row.error ?? assistantStrings(run.owner).reviewRun);
  else if (stop) settle(run, 'cancelled', assistantStrings(run.owner).stopped);
  else if (row.state === 'succeeded') settle(run, row.state, run.task && JSON.parse(run.input).reporting === 'tools' ? '' : assistantText(row.result, Boolean(run.task)));
  else {
    const fallback = row.state === 'cancelled' ? 'cancelled' : 'failed';
    settle(run, row.state, row.error ?? assistantStrings(run.owner)[fallback]);
  }
}

function nextScheduleDelayMs(): number {
  if (busy.size > 0) return ACTIVE_POLL_MS;
  const conn = db();
  const hasWork = conn
    .prepare(
      `SELECT 1 WHERE
        EXISTS (SELECT 1 FROM agent_runs WHERE state IN ('active','queued'))
        OR EXISTS (SELECT 1 FROM agent_tasks WHERE deletion=1)
        OR EXISTS (SELECT 1 FROM agent_workspaces WHERE error='' AND target<>'')`,
    )
    .get();
  if (hasWork) return ACTIVE_POLL_MS;

  const due = conn
    .prepare(
      `SELECT MIN(nextCheck) AS nextCheck FROM agent_tasks
       WHERE nextCheck>0 AND status='running' AND deletion=0 AND question=''`,
    )
    .get() as { nextCheck: number | null } | undefined;
  if (due?.nextCheck) {
    return Math.min(IDLE_SWEEP_MS, Math.max(ACTIVE_POLL_MS, due.nextCheck - Date.now()));
  }
  return IDLE_SWEEP_MS;
}

function scheduleNext(delayMs: number) {
  if (!running) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    tick();
  }, delayMs);
  timer.unref();
}

function tick() {
  if (!running) return;
  const now = Date.now();
  if (now - lastPruneAt >= COMMAND_PRUNE_INTERVAL_MS) {
    lastPruneAt = now;
    try {
      pruneOldCommands();
    } catch (error) {
      console.error('[Assistant] Could not prune old command receipts', error);
    }
  }
  try {
    queueDueChecks();
  } catch (error) {
    console.error('[Assistant] Could not enqueue scheduled checks', error);
  }
  agentWorkspace.tick();
  void processTaskDeletions();
  const background = db().prepare(`SELECT 1 FROM agent_tasks t WHERE t.status='running' AND EXISTS (
    SELECT 1 FROM agent_runs r WHERE r.task=t.id AND r.provider='opencode' AND r.state='succeeded'
    AND json_extract(r.input,'$.reporting')='tools' AND r.rowid=(SELECT max(rowid) FROM agent_runs WHERE task=t.id)) LIMIT 1`).get();
  maintainOpenCodeBackgroundHost(Boolean(background));
  for (const run of eligible()) {
    if (run.state === 'queued' && agentService.moving(run.owner)) continue;
    if (busy.has(run.id)) continue;
    if (!db().transaction(() => claim(run))()) continue;
    busy.add(run.id);
    void processRun(run)
      .catch((error) => {
        const stopping = run.task && agentService.task(run.owner, run.task).status === 'stopping';
        settle(
          run,
          stopping ? 'interrupted' : 'failed',
          error instanceof AssistantError ? error.messageFor(run.owner) :
            error instanceof Error ? error.message : assistantStrings(run.owner).failed,
        );
      })
      .finally(() => {
        busy.delete(run.id);
        if (running) scheduleNext(ACTIVE_POLL_MS);
      });
  }
  scheduleNext(nextScheduleDelayMs());
}

/** Composition root starts the scanner only after submission recovery and closes admission before shutdown. */
export const agentWorker = {
  start() {
    if (running) return;
    running = true;
    lastPruneAt = Date.now();
    try {
      pruneOldCommands();
    } catch (error) {
      console.error('[Assistant] Could not prune old command receipts', error);
    }
    registerAgentWorkerWaker(() => scheduleNext(10));
    scheduleNext(10);
  },
  close() {
    running = false;
    registerAgentWorkerWaker(null);
    maintainOpenCodeBackgroundHost(false, true);
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  },
};
