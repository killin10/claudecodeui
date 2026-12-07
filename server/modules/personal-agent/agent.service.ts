import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';

import { nextScheduleTime, scheduleTiming } from '@/modules/schedules/index.js';
import { providerCapabilitiesService } from '@/modules/providers/index.js';
import { getConnection, getDatabasePath } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import type { AssistantTextKey } from '../../../shared/i18n/personal-agent/index.js';
import { assistantProviders } from '../../../shared/personal-agent.js';
import type {
  AgentArtifact,
  AgentDetail,
  AgentExecution,
  AgentMessage,
  AgentSettings,
  AgentTask,
} from '../../../shared/personal-agent.js';

import { AssistantError } from './agent-i18n.js';
import { wakeAgentWorker } from './agent-wake.js';

const defaults: AgentSettings = {
  provider: 'opencode',
  permissionMode: 'default',
  effort: '',
  model: '',
  instructions: '',
  profile: '',
  memory: '',
};
const db = getConnection;

function notifyTasksChanged(owner: number) {
  queueMicrotask(() => broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_task_event' }), owner));
}

/** Retains the newest command receipts per owner so `agent_commands` stays bounded. Used by `agent-worker.ts` and tests. */
export function pruneOldCommands(keepPerOwner = 1000) {
  const owners = db().prepare('SELECT DISTINCT owner FROM agent_commands').all() as { owner: number }[];
  const stmt = db().prepare(`DELETE FROM agent_commands WHERE owner=? AND rowid NOT IN (
    SELECT rowid FROM agent_commands WHERE owner=? ORDER BY rowid DESC LIMIT ?
  )`);
  for (const { owner } of owners) {
    stmt.run(owner, owner, keepPerOwner);
  }
}

function invalid(key: AssistantTextKey, statusCode = 400): never {
  throw new AssistantError(key, statusCode);
}

/** Transport and tool schemas both enforce bounded plain text. */
export function bounded(value: unknown, name: string, max = 50000, optional = false): string {
  if (value == null && optional) return '';
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) {
    throw new AssistantError('invalidField', 400, { name, max });
  }
  return value.trim();
}

/** Routes and legacy model-only commands share the same executor selection rules. */
export function parseExecution(input: Record<string, unknown>, previous: AgentExecution): AgentExecution {
  const provider = input.provider ?? previous.provider;
  if (typeof provider !== 'string' || !Object.hasOwn(assistantProviders, provider))
    invalid('unsupported');
  const model = bounded(
    input.model ?? (provider === previous.provider ? previous.model : ''),
    'model',
    256,
    true,
  );
  const retained = provider === previous.provider && model === previous.model ? previous.effort : '';
  const executor = provider as AgentExecution['provider'];
  const mode = input.permissionMode ?? (provider === previous.provider ? previous.permissionMode : 'default');
  const { permissionModes } = providerCapabilitiesService.getProviderCapabilities(executor);
  if (typeof mode !== 'string' || !permissionModes.includes(mode)) invalid('invalidPermissionMode');
  return {
    provider: executor,
    permissionMode: mode,
    model,
    effort: bounded(input.effort ?? retained, 'effort', 80, true),
  };
}

/** Web commands and MCP calls share durable replay semantics within separate namespaces. */
export function command<T>(owner: number, key: string, args: unknown, apply: () => T): T {
  const fingerprint = createHash('sha256').update(JSON.stringify(args)).digest('hex');
  return db().transaction(() => {
    const prior = db()
      .prepare('SELECT fingerprint,result FROM agent_commands WHERE owner=? AND id=?')
      .get(owner, key) as { fingerprint: string; result: string } | undefined;
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        invalid('replayMismatch', 409);
      return JSON.parse(prior.result) as T;
    }
    const result = apply();
    db()
      .prepare('INSERT INTO agent_commands VALUES (?,?,?,?)')
      .run(owner, key, fingerprint, JSON.stringify(result));
    return result;
  })();
}

function settings(owner: number): AgentSettings {
  const row = db().prepare('SELECT settings FROM agent_settings WHERE owner=?').get(owner) as
    | { settings: string }
    | undefined;
  return { ...defaults, ...(row && JSON.parse(row.settings)) };
}

function task(owner: number, id: string): AgentTask {
  const row = db().prepare('SELECT * FROM agent_tasks WHERE id=? AND owner=? AND deletion<>2').get(id, owner) as
    | AgentTask
    | undefined;
  return row ?? invalid('taskMissing', 404);
}

function messages(owner: number, id = '', before = Number.MAX_SAFE_INTEGER, limit = 200) {
  return (
    db()
      .prepare(
        'SELECT id,task,role,body,card FROM agent_messages WHERE owner=? AND task=? AND id<? ORDER BY id DESC LIMIT ?',
      )
      .all(owner, id, before, limit) as AgentMessage[]
  ).reverse();
}

function addMessage(owner: number, id: string, role: string, body: string, card = '') {
  return Number(
    db()
      .prepare('INSERT INTO agent_messages(owner,task,role,body,card) VALUES (?,?,?,?,?)')
      .run(owner, id, role, body, card).lastInsertRowid,
  );
}

function workspacePath(owner: number) {
  const row = db().prepare('SELECT directory FROM agent_workspaces WHERE owner=?').get(owner) as {directory: string} | undefined;
  return row?.directory ?? '';
}

function findLatestBinding(owner: number, id: string) {
  return db()
    .prepare(
      'SELECT id,provider,model,cwd,legacyTools FROM agent_bindings WHERE owner=? AND task=? ORDER BY rowid DESC LIMIT 1',
    )
    .get(owner, id) as (AgentExecution & { id: string; cwd: string; legacyTools: number }) | undefined;
}

function binding(owner: number, id: string, selection: AgentExecution, replace = false, directoryOverride?: string) {
  const cwd = directoryOverride ?? ((id && task(owner, id).cwd) || workspacePath(owner));
  const previous = findLatestBinding(owner, id);
  if (!replace && previous?.model === selection.model && previous.provider === selection.provider && previous.cwd === cwd && !previous.legacyTools)
    return previous.id;
  const key = randomUUID();
  const directory = path.join(path.dirname(getDatabasePath()), 'assistant-workspaces', key);
  db()
    .prepare(
      'INSERT INTO agent_bindings(id,owner,task,model,directory,provider,effort,permissionMode,cwd,reportToken) VALUES (?,?,?,?,?,?,?,?,?,?)',
    )
    .run(key, owner, id, selection.model, directory, selection.provider, selection.effort, selection.permissionMode, cwd, id ? randomBytes(32).toString('hex') : '');
  return key;
}

function schedule(
  owner: number,
  id: string,
  selection: AgentExecution,
  revision: number,
  body: string,
  approvalQuestion = '',
  scheduledFor?: string,
) {
  const run = randomUUID();
  const context = settings(owner);
  const input = JSON.stringify({
    instructions: context.instructions,
    profile: context.profile,
    memory: context.memory,
    request: body,
    approvalQuestion,
    scheduledFor,
    ...(id ? { task: task(owner, id) } : {}),
    history: messages(owner, id).slice(-16),
  });
  db()
    .prepare(
      'INSERT INTO agent_runs(id,owner,task,revision,model,input,binding,provider,effort,permissionMode) VALUES (?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      run,
      owner,
      id,
      revision,
      selection.model,
      input,
      binding(owner, id, selection),
      selection.provider,
      selection.effort,
      selection.permissionMode,
    );
  return { run };
}

function setTracking(owner: number, id: string, cron: unknown, timezone: unknown) {
  const timing = scheduleTiming({ cron, timezone });
  const next = nextScheduleTime(timing, new Date());
  db().prepare('UPDATE agent_tasks SET trackingCron=?,trackingZone=?,nextCheck=? WHERE id=? AND owner=?')
    .run(timing.cron, timing.timezone, Date.parse(next!), id, owner);
}

/** The worker coalesces missed checks and enqueues a normal run under the original task. */
export function queueDueChecks(now = new Date()) {
  const due = db().prepare(`SELECT id,owner FROM agent_tasks t WHERE nextCheck>0 AND nextCheck<=?
    AND status='running' AND deletion=0 AND question='' AND NOT EXISTS (
      SELECT 1 FROM agent_runs r WHERE r.task=t.id AND r.state IN ('queued','active')
    ) ORDER BY nextCheck LIMIT 64`).all(now.getTime()) as { id: string; owner: number }[];
  for (const { id, owner } of due) {
    db().transaction(() => {
      const current = task(owner, id);
      if (!current.nextCheck || current.nextCheck > now.getTime()) return;
      const timing = { cron: current.trackingCron!, timezone: current.trackingZone!, runAt: null };
      const next = nextScheduleTime(timing, now);
      const updated = db().prepare(`UPDATE agent_tasks SET nextCheck=?,revision=revision+1,updated=? WHERE id=?
        AND nextCheck=? AND status='running' AND deletion=0`).run(Date.parse(next!), now.getTime(), id, current.nextCheck);
      if (!updated.changes) return;
      const scheduledFor = new Date(current.nextCheck).toISOString();
      schedule(owner, id, current, current.revision + 1,
        'Scheduled check. Review previous findings and report only material changes or a need for input.',
        '', scheduledFor);
    })();
  }
}

function list(owner: number, filters: Record<string, unknown> = {}, offset = 0, limit = 200) {
  const query = bounded(filters.query, 'query', 200, true);
  const status = bounded(filters.status, 'status', 32, true);
  const timestamp = (key: string, fallback: number) => {
    if (!filters[key]) return fallback;
    const value = Date.parse(bounded(filters[key], key, 48));
    return Number.isFinite(value) ? value : invalid('invalidDate');
  };
  return db()
    .prepare(
      `SELECT t.*,
        (SELECT m.id FROM agent_messages m WHERE m.owner=t.owner AND m.card=t.id AND m.role='question'
          AND m.eventRun=t.questionId ORDER BY m.id DESC LIMIT 1) AS questionEvent,
        (SELECT a.id FROM agent_artifacts a WHERE a.task=t.id ORDER BY a.version DESC LIMIT 1) AS latestArtifact,
        (SELECT f.path FROM agent_output_files f WHERE f.task=t.id ORDER BY f.rowid DESC LIMIT 1) AS latestFile
        FROM agent_tasks t WHERE owner=? AND deletion<>2 AND instr(lower(title),lower(?))>0 AND (?='' OR status=?)
      AND updated BETWEEN ? AND ? ORDER BY updated DESC,rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(
      owner,
      query,
      status,
      status,
      timestamp('since', 0),
      timestamp('until', Number.MAX_SAFE_INTEGER),
      limit,
      offset,
    ) as AgentTask[];
}

function detail(owner: number, id: string): AgentDetail {
  const item = task(owner, id);
  const artifacts = db()
    .prepare('SELECT id,version,title,body FROM agent_artifacts WHERE task=? ORDER BY version DESC')
    .all(id) as AgentArtifact[];
  const directory = workspacePath(owner);
  if (directory) {
    for (const artifact of artifacts) artifact.path = path.join(directory, '.cloudcli-assistant', 'artifacts', id, artifact.version + '.md');
  }
  const runs = db()
    .prepare(
      "SELECT id,state,provider,model,effort,permissionMode,revision,session,submission,error,json_extract(input,'$.scheduledFor') AS scheduledFor FROM agent_runs WHERE owner=? AND task=? ORDER BY rowid DESC",
    )
    .all(owner, id) as AgentDetail['runs'];
  const event = db().prepare(`SELECT id FROM agent_messages WHERE owner=? AND card=? AND eventTime>0
    ORDER BY (role='question' AND eventRun=?) DESC,id DESC LIMIT 1`).get(owner, id, item.questionId) as { id: number } | undefined;
  // Progress and delivery already have task-local summaries. Questions are posted to the main conversation.
  const questions = db().prepare(`SELECT id,task,role,body,card FROM agent_messages
    WHERE owner=? AND card=? AND role='question' AND eventTime>0 ORDER BY id DESC LIMIT 200`)
    .all(owner, id) as AgentMessage[];
  const files = db().prepare('SELECT path,change FROM agent_output_files WHERE task=? ORDER BY rowid DESC').all(id) as AgentDetail['files'];
  return { files, conversationEvent: event?.id, task: item, messages: messages(owner, id), questions, artifacts, runs };
}

function checkRevision(owner: number, id: string, revision: unknown) {
  const item = task(owner, id);
  if (item.revision !== revision) invalid('taskChanged', 409);
  return item;
}

/** Used by authenticated HTTP routes, MCP handlers and the dispatcher. Mutations run in a command transaction. */
export const agentService = {
  settings,
  moving(owner: number) {
    return Boolean(db().prepare("SELECT 1 FROM agent_workspaces WHERE owner=? AND target<>''").get(owner));
  },
  workspacePath,
  findLatestBinding,
  binding,
  messages,
  list,
  detail,
  task,
  addMessage,
  replaceBinding(run: AgentExecution & { owner: number; task: string; binding: string }) {
    return db().transaction(() => {
      const fresh = binding(run.owner, run.task, run, true);
      db()
        .prepare(
          "UPDATE agent_runs SET binding=?,session='' WHERE binding=? AND submission='' AND state IN ('queued','active')",
        )
        .run(fresh, run.binding);
      return fresh;
    })();
  },
  saveSettings(owner: number, input: Record<string, unknown>) {
    const previous = settings(owner);
    const value = {
      ...parseExecution(input, previous),
      instructions: bounded(input.instructions ?? previous.instructions, 'instructions', 8000, true),
      profile: bounded(input.profile ?? previous.profile, 'profile', 8000, true),
      memory: bounded(input.memory ?? previous.memory, 'memory', 16000, true),
    };
    db().prepare('INSERT OR REPLACE INTO agent_settings VALUES (?,?)').run(owner, JSON.stringify(value));
    return value;
  },
  message(owner: number, body: string, selection: AgentExecution) {
    const message = addMessage(owner, '', 'user', body);
    const result = { message, ...schedule(owner, '', selection, message, body) };
    wakeAgentWorker();
    return result;
  },
  create(owner: number, selection: AgentExecution, args: Record<string, unknown>) {
    const id = randomUUID();
    const title = bounded(args.title, 'title', 200);
    const requirement = bounded(args.requirement, 'requirement');
    const criteria = bounded(args.criteria, 'criteria', 8000);
    if (typeof args.requiresApproval !== 'boolean') invalid('requiresApproval');
    db()
      .prepare(
        `INSERT INTO agent_tasks(id,owner,title,requirement,criteria,approval,model,updated,provider,effort,permissionMode,cwd) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        owner,
        title,
        requirement,
        criteria,
        Number(args.requiresApproval),
        selection.model,
        Date.now(),
        selection.provider,
        selection.effort,
        selection.permissionMode,
        bounded(args.cwd, 'cwd', 4096, true),
      );
    if (args.cron !== undefined) setTracking(owner, id, args.cron, args.timezone);
    addMessage(owner, '', 'assistant', '', id);
    addMessage(owner, id, 'user', requirement);
    schedule(owner, id, selection, 1, requirement);
    notifyTasksChanged(owner);
    wakeAgentWorker();
    return task(owner, id);
  },
  reply(owner: number, id: string, input: Record<string, unknown>) {
    const item = checkRevision(owner, id, input.revision);
    if (item.deletion || item.status === 'stopping' || (item.status === 'stopped' && input.reopen !== true))
      invalid('taskClosed', 409);
    if (input.questionId && input.questionId !== item.questionId)
      invalid('alreadyAnswered', 409);
    const body = bounded(input.body, 'body');
    if (input.approve === true) {
      if (!input.questionId || !item.question || !item.approval) invalid('noDraft', 409);
      db().prepare('UPDATE agent_tasks SET approval=0 WHERE id=?').run(id);
    }
    addMessage(owner, id, 'user', body);
    const status = ['paused', 'running'].includes(item.status) ? item.status : 'queued';
    db()
      .prepare(`UPDATE agent_tasks SET revision=revision+1, status=?, question=?, questionId=?, updated=? WHERE id=?`)
      .run(status, input.questionId ? '' : item.question, input.questionId ? '' : item.questionId, Date.now(), id);
    notifyTasksChanged(owner);
    const result = schedule(
      owner,
      id,
      item,
      item.revision + 1,
      body,
      input.questionId ? item.question : '',
    );
    wakeAgentWorker();
    return result;
  },
  change(owner: number, id: string, input: Record<string, unknown>) {
    const item = checkRevision(owner, id, input.revision);
    if (input.action === 'delete') {
      db().prepare("UPDATE agent_runs SET state='cancelled' WHERE task=? AND state='queued'").run(id);
      db().prepare("UPDATE agent_tasks SET deletion=1,status='stopping',revision=revision+1,updated=? WHERE id=?")
        .run(Date.now(), id);
      notifyTasksChanged(owner);
      wakeAgentWorker();
      return task(owner, id);
    }
    if (item.deletion || item.status === 'stopping') invalid('waitStop', 409);
    const action = input.action;
    if (action === 'reschedule') {
      if (!item.trackingCron || ['completed','stopped'].includes(item.status)) invalid('actionUnavailable', 409);
      setTracking(owner, id, input.cron, input.timezone);
      db().prepare('UPDATE agent_tasks SET revision=revision+1,updated=? WHERE id=?').run(Date.now(), id);
      notifyTasksChanged(owner);
      return task(owner, id);
    }
    if (action === 'directory') {
      db().prepare('UPDATE agent_tasks SET cwd=?,revision=revision+1,updated=? WHERE id=?')
        .run(bounded(input.cwd, 'cwd', 4096, true), Date.now(), id);
      notifyTasksChanged(owner);
      return task(owner, id);
    }
    if (action === 'model' || action === 'execution') {
      const { provider, model, effort, permissionMode } = parseExecution(input, item);
      db()
        .prepare(
          'UPDATE agent_tasks SET provider=?,model=?,effort=?,permissionMode=?,revision=revision+1,updated=? WHERE id=?',
        )
        .run(provider, model, effort, permissionMode, Date.now(), id);
      notifyTasksChanged(owner);
      return task(owner, id);
    }
    const active = db().prepare("SELECT id FROM agent_runs WHERE task=? AND state='active'").get(id);
    let status: AgentTask['status'];
    if (action === 'pause' && ['running', 'queued', 'waiting'].includes(item.status)) status = 'paused';
    else if (action === 'resume' && item.status === 'paused') {
      const pending = db().prepare("SELECT id FROM agent_runs WHERE task=? AND state='queued'").get(id);
      status = active ? 'running' : pending ? 'queued' : item.question ? 'waiting' : 'completed';
      if (status === 'completed') {
        const last = db()
          .prepare('SELECT state FROM agent_runs WHERE task=? ORDER BY rowid DESC LIMIT 1')
          .get(id) as { state: string };
        const reporting = db().prepare("SELECT json_extract(input,'$.reporting') AS protocol FROM agent_runs WHERE task=? ORDER BY rowid DESC LIMIT 1").get(id) as { protocol: string };
        if (last.state === 'succeeded' && reporting.protocol === 'tools') status = 'running';
        if (last.state !== 'succeeded') status = last.state === 'interrupted' ? 'interrupted' : 'failed';
      }
    } else if ((action === 'stop' || action === 'end') && item.status !== 'completed') {
      db().prepare("UPDATE agent_runs SET state='cancelled' WHERE task=? AND state='queued'").run(id);
      db().prepare("UPDATE agent_tasks SET question='',questionId='' WHERE id=?").run(id);
      status = active ? 'stopping' : action === 'end' ? 'completed' : 'stopped';
      if (active && action === 'end')
        db().prepare("UPDATE agent_runs SET error='end_requested' WHERE task=? AND state='active'").run(id);
    } else return invalid('actionUnavailable', 409);
    db()
      .prepare('UPDATE agent_tasks SET status=?,revision=revision+1,updated=? WHERE id=?')
      .run(status, Date.now(), id);
    notifyTasksChanged(owner);
    wakeAgentWorker();
    return task(owner, id);
  },
};
