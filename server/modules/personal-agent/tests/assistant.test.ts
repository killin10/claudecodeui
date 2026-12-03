import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';

import { closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';

import { agentService, command } from '../agent.service.js';
import { settle } from '../agent-results.js';
import { agentResources } from '../agent-resources.js';
import type { AgentRun } from '../../../../shared/personal-agent.js';

let root: string;
before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'cloudcli-agent-db-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  await initializeDatabase();
  getConnection().prepare("INSERT INTO users(username,password_hash) VALUES ('test','unused')").run();
});
after(async () => {
  closeConnection();
  await rm(root, { recursive: true, force: true });
});

test('replay returns one task and only the owner can read or revise it', () => {
  const args = { title: 'Draft', requirement: 'Write', criteria: 'Deliver text', requiresApproval: true };
  const create = () => command(1, 'create', args, () => agentService.create(1, 'model-a', args));
  const first = create();
  assert.deepEqual(create(), first);
  assert.throws(
    () => command(1, 'create', { ...args, title: 'Conflict' }, () => null),
    /different arguments/,
  );
  assert.throws(() => agentService.detail(2, first.id), /not found/);
  const reply = { revision: first.revision, body: 'Keep it short' };
  command(1, 'reply', reply, () => agentService.reply(1, first.id, reply));
  assert.throws(
    () => command(1, 'other-device', reply, () => agentService.reply(1, first.id, reply)),
    /Task changed/,
  );
  assert.equal(agentService.detail(1, first.id).runs.length, 2);
  const bindings = getConnection()
    .prepare('SELECT DISTINCT binding FROM agent_runs WHERE task=?')
    .all(first.id);
  assert.equal(bindings.length, 1);
  const task = agentService.task(1, first.id);
  agentService.change(1, first.id, { action: 'model', model: 'model-b', revision: task.revision });
  agentService.reply(1, first.id, { revision: task.revision + 1, body: 'Next model' });
  assert.equal(
    getConnection().prepare('SELECT DISTINCT binding FROM agent_runs WHERE task=?').all(first.id).length,
    2,
  );
});
test('stopping a queued task cancels its turns and prohibits later replies', () => {
  const task = agentService.create(1, 'a', {
    title: 'Stop',
    requirement: 'Text',
    criteria: 'Done',
    requiresApproval: false,
  });
  agentService.change(1, task.id, { action: 'stop', revision: 1 });
  const result = agentService.detail(1, task.id);
  assert.equal(result.task.status, 'stopped');
  assert.equal(result.runs[0].state, 'cancelled');
  assert.throws(() => agentService.reply(1, task.id, { revision: 2, body: 'again' }), /closed/);
});

test('an in-flight supplement survives duplicate reconciliation and provider handoff', () => {
  const source = agentResources.add(1, 'Reference', 'Original source body');
  const task = agentService.create(1, 'A', {
    title: 'Revisions',
    requirement: 'Deliver a label',
    criteria: 'Text',
    requiresApproval: true,
    resourceIds: [source.id],
  });
  const active = getConnection()
    .prepare("UPDATE agent_runs SET state='active' WHERE task=? RETURNING *")
    .get(task.id) as AgentRun;
  const changed = agentService.change(1, task.id, { action: 'model', revision: 1, model: 'B' });
  agentService.reply(1, task.id, { revision: changed.revision, body: 'Include the updated location' });
  const output = JSON.stringify({
    outcome: 'completed',
    summary: 'Draft ready',
    artifacts: [{ title: 'Draft', body: 'Original draft' }],
  });
  settle(active, 'succeeded', output);
  settle(active, 'succeeded', output);
  const saved = agentService.detail(1, task.id);
  assert.equal(saved.artifacts.length, 1);
  assert.equal(saved.runs.length, 2);
  assert.equal(saved.task.status, 'queued');
  const next = getConnection()
    .prepare("SELECT model,input FROM agent_runs WHERE task=? AND state='queued'")
    .get(task.id) as AgentRun;
  assert.equal(next.model, 'B');
  assert.deepEqual(JSON.parse(next.input).resources, [{ ...source, body: 'Original source body' }]);
  assert.throws(() => agentResources.snapshot(2, '', [source.id]), /not found/);
});

test('a late foreground result honors end, while unverified cancellation stays interrupted', () => {
  for (const [state, expected] of [
    ['succeeded', 'completed'],
    ['interrupted', 'interrupted'],
  ]) {
    const task = agentService.create(1, 'A', {
      title: 'End',
      requirement: 'Write',
      criteria: 'Draft',
      requiresApproval: false,
    });
    const run = getConnection()
      .prepare("UPDATE agent_runs SET state='active' WHERE task=? RETURNING *")
      .get(task.id) as AgentRun;
    agentService.change(1, task.id, { action: 'end', revision: 1 });
    settle(run, state, 'Stopped');
    const result = agentService.detail(1, task.id);
    assert.equal(result.task.status, expected);
    assert.equal(result.artifacts.length, 0);
  }
});
