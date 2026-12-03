import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { after, before, test } from 'node:test';
import { closeConnection, getConnection, initializeDatabase } from '@/modules/database/index.js';
import { agentService, command } from '../agent.service.js';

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
