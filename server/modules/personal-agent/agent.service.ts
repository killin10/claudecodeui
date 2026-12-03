import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import { getConnection, getDatabasePath } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import type {
  AgentArtifact,
  AgentDetail,
  AgentMessage,
  AgentSettings,
  AgentTask,
} from '../../../shared/personal-agent.js';
import { agentResources } from './agent-resources.js';

const defaults: AgentSettings = { model: '', instructions: '', profile: '', memory: '' };
const db = getConnection;

function invalid(message: string, statusCode = 400): never {
  throw new AppError(message, { statusCode, code: 'AGENT_' + statusCode });
}

/** Transport and tool schemas both enforce bounded plain text. */
export function bounded(value: unknown, name: string, max = 50000, optional = false): string {
  if (value == null && optional) return '';
  if (typeof value !== 'string' || value.length > max || (!optional && !value.trim())) {
    invalid('Invalid ' + name + ' (maximum ' + max + ' characters).');
  }
  return value.trim();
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
        invalid('Request already accepted with different arguments.', 409);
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
  return row ? JSON.parse(row.settings) : { ...defaults };
}

function task(owner: number, id: string): AgentTask {
  const row = db().prepare('SELECT * FROM agent_tasks WHERE id=? AND owner=?').get(id, owner) as
    | AgentTask
    | undefined;
  return row ?? invalid('Task not found.', 404);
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

function binding(owner: number, id: string, model: string, replace = false) {
  const previous = db()
    .prepare(
      'SELECT binding AS id,model FROM agent_runs WHERE owner=? AND task=? ORDER BY rowid DESC LIMIT 1',
    )
    .get(owner, id) as { id: string; model: string } | undefined;
  if (!replace && previous?.model === model) return previous.id;
  const key = randomUUID();
  const directory = path.join(path.dirname(getDatabasePath()), 'assistant-workspaces', key);
  db()
    .prepare('INSERT INTO agent_bindings(id,owner,task,model,directory) VALUES (?,?,?,?,?)')
    .run(key, owner, id, model, directory);
  return key;
}

function schedule(
  owner: number,
  id: string,
  model: string,
  revision: number,
  body: string,
  resources: unknown = [],
  approvalQuestion = '',
) {
  const run = randomUUID();
  const context = settings(owner);
  const input = JSON.stringify({
    instructions: context.instructions,
    profile: context.profile,
    memory: context.memory,
    request: body,
    approvalQuestion,
    resources: agentResources.snapshot(owner, id, resources),
    ...(id ? { task: task(owner, id) } : {}),
    history: messages(owner, id).slice(-16),
  });
  db()
    .prepare('INSERT INTO agent_runs(id,owner,task,revision,model,input,binding) VALUES (?,?,?,?,?,?,?)')
    .run(run, owner, id, revision, model, input, binding(owner, id, model));
  return { run };
}

function list(owner: number, filters: Record<string, unknown> = {}, offset = 0, limit = 200) {
  const query = bounded(filters.query, 'query', 200, true);
  const status = bounded(filters.status, 'status', 32, true);
  const timestamp = (key: string, fallback: number) => {
    if (!filters[key]) return fallback;
    const value = Date.parse(bounded(filters[key], key, 48));
    return Number.isFinite(value) ? value : invalid('Invalid ' + key);
  };
  return db()
    .prepare(
      `SELECT * FROM agent_tasks WHERE owner=? AND instr(lower(title),lower(?))>0 AND (?='' OR status=?)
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
  const runs = db()
    .prepare(
      'SELECT id,state,model,revision,session,submission,error FROM agent_runs WHERE owner=? AND task=? ORDER BY rowid DESC',
    )
    .all(owner, id) as AgentDetail['runs'];
  return { task: item, messages: messages(owner, id), artifacts, runs };
}

function checkRevision(owner: number, id: string, revision: unknown) {
  const item = task(owner, id);
  if (item.revision !== revision) invalid('Task changed. Review the latest version and send again.', 409);
  return item;
}

/** Used by authenticated HTTP routes, MCP handlers and the dispatcher. Mutations run in a command transaction. */
export const agentService = {
  settings,
  messages,
  list,
  detail,
  task,
  addMessage,
  conversation(owner: number) {
    const pending = Boolean(
      db()
        .prepare(
          "SELECT 1 FROM agent_runs WHERE owner=? AND task='' AND state IN ('queued','active') LIMIT 1",
        )
        .get(owner),
    );
    return { messages: messages(owner), pending };
  },
  replaceBinding(run: { owner: number; task: string; model: string; binding: string }) {
    return db().transaction(() => {
      const fresh = binding(run.owner, run.task, run.model, true);
      db()
        .prepare(
          "UPDATE agent_runs SET binding=?,session='' WHERE binding=? AND submission='' AND state IN ('queued','active')",
        )
        .run(fresh, run.binding);
      return fresh;
    })();
  },
  saveSettings(owner: number, input: Record<string, unknown>) {
    const value = {
      model: bounded(input.model, 'model', 256, true),
      instructions: bounded(input.instructions, 'instructions', 8000, true),
      profile: bounded(input.profile, 'profile', 8000, true),
      memory: bounded(input.memory, 'memory', 16000, true),
    };
    db().prepare('INSERT OR REPLACE INTO agent_settings VALUES (?,?)').run(owner, JSON.stringify(value));
    return value;
  },
  message(owner: number, body: string, model: string, resources?: unknown) {
    const message = addMessage(owner, '', 'user', body);
    return { message, ...schedule(owner, '', model, message, body, resources) };
  },
  create(owner: number, model: string, args: Record<string, unknown>) {
    const id = randomUUID();
    const title = bounded(args.title, 'title', 200);
    const requirement = bounded(args.requirement, 'requirement');
    const criteria = bounded(args.criteria, 'criteria', 8000);
    if (typeof args.requiresApproval !== 'boolean') invalid('Specify requiresApproval.');
    db()
      .prepare(
        `INSERT INTO agent_tasks(id,owner,title,requirement,criteria,approval,model,updated) VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(id, owner, title, requirement, criteria, Number(args.requiresApproval), model, Date.now());
    addMessage(owner, '', 'assistant', '', id);
    addMessage(owner, id, 'user', requirement);
    schedule(owner, id, model, 1, requirement, args.resourceIds);
    return task(owner, id);
  },
  reply(owner: number, id: string, input: Record<string, unknown>) {
    const item = checkRevision(owner, id, input.revision);
    if (['completed', 'stopped', 'stopping'].includes(item.status))
      invalid('Task is closed or stopping.', 409);
    if (input.questionId && input.questionId !== item.question)
      invalid('This question has already been handled.', 409);
    const body = bounded(input.body, 'body');
    const pendingDraft =
      item.question && db().prepare('SELECT 1 FROM agent_artifacts WHERE task=? LIMIT 1').get(id);
    if (input.approve === true) {
      if (!pendingDraft || !item.approval) invalid('There is no pending draft to approve.', 409);
      db().prepare('UPDATE agent_tasks SET approval=0 WHERE id=?').run(id);
    }
    addMessage(owner, id, 'user', body);
    const status = ['paused', 'running'].includes(item.status) ? item.status : 'queued';
    db()
      .prepare(`UPDATE agent_tasks SET revision=revision+1, status=?, question='', updated=? WHERE id=?`)
      .run(status, Date.now(), id);
    return schedule(
      owner,
      id,
      item.model,
      item.revision + 1,
      body,
      input.resourceIds,
      pendingDraft ? item.question : '',
    );
  },
  change(owner: number, id: string, input: Record<string, unknown>) {
    const item = checkRevision(owner, id, input.revision);
    if (item.status === 'stopping') invalid('Wait for the active run to stop.', 409);
    const action = input.action;
    if (action === 'model') {
      const model = bounded(input.model, 'model', 256);
      db()
        .prepare('UPDATE agent_tasks SET model=?,revision=revision+1,updated=? WHERE id=?')
        .run(model, Date.now(), id);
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
        if (last.state !== 'succeeded') status = last.state === 'interrupted' ? 'interrupted' : 'failed';
      }
    } else if ((action === 'stop' || action === 'end') && item.status !== 'completed') {
      db().prepare("UPDATE agent_runs SET state='cancelled' WHERE task=? AND state='queued'").run(id);
      status = active ? 'stopping' : action === 'end' ? 'completed' : 'stopped';
      if (active && action === 'end')
        db().prepare("UPDATE agent_runs SET error='end_requested' WHERE task=? AND state='active'").run(id);
    } else return invalid('Action unavailable for the current task state.', 409);
    db()
      .prepare('UPDATE agent_tasks SET status=?,revision=revision+1,updated=? WHERE id=?')
      .run(status, Date.now(), id);
    return task(owner, id);
  },
};
