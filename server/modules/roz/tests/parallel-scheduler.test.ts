import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { closeConnection, getConnection, initializeDatabase, rozDb, userDb } from '@/modules/database/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'roz-parallel-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
const { rozService, queueDueChecks } = await import('../roz.service.js');
const { rozWorker } = await import('../roz-worker.js');
const { openRozSession, runRozChat } = await import('../roz-session.js');
const { providerModelsService, providerRuntimeService, sessionsService } = await import('@/modules/providers/index.js');
const { createSubmissionDispatcher } = await import('@/modules/session-control/index.js');
const execution = { provider: 'codex' as const, model: 'test-model', permissionMode: 'default', effort: '' };

let migrated: Awaited<ReturnType<typeof upgradeLegacyOwners>>;
let fixtureNumber = 0;
beforeEach(async () => {
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'fixture-' + ++fixtureNumber + '.db');
  await writeFile(process.env.DATABASE_PATH, '');
  assert.equal(getConnection().name, process.env.DATABASE_PATH);
  await initializeDatabase();
  migrated = await upgradeLegacyOwners();
});
afterEach(() => closeConnection());
after(async () => {
  await rm(root, { recursive: true, force: true });
});

function owner(name: string) {
  return Number(userDb.createUser(name, 'unused').id);
}

// Recreate the previous release's actual column/default, not just an old value in the new schema.
async function upgradeLegacyOwners() {
  const legacy = owner('legacy-default');
  const limited = owner('legacy-opt-in');
  const parallel = owner('legacy-parallel');
  const db = getConnection();
  db.exec(`ALTER TABLE roz_profiles DROP COLUMN max_concurrent_runs;
    ALTER TABLE roz_profiles ADD COLUMN max_concurrent_runs INTEGER NOT NULL DEFAULT 1`);
  db.prepare('INSERT INTO roz_profiles(owner, identity, daily_run_limit) VALUES (?, ?, 47)').run(legacy, 'keep');
  db.prepare('INSERT INTO roz_profiles(owner, identity, max_concurrent_runs) VALUES (?, ?, 4)').run(limited, 'limited');
  db.prepare('INSERT INTO roz_profiles(owner, identity) VALUES (?, ?)').run(parallel, 'parallel');
  await initializeDatabase();
  return { legacy, limited, parallel };
}

test('upgrade changes the old default only once and new accounts can opt in or remove a limit', async () => {
  const { legacy, limited } = migrated;
  assert.equal(rozService.settings(legacy).maxConcurrentRuns, 0);
  assert.equal(rozService.settings(legacy).dailyRunLimit, 47);
  assert.equal(rozService.settings(limited).maxConcurrentRuns, 4);
  const fresh = owner('fresh-settings');
  assert.equal(rozService.settings(fresh).maxConcurrentRuns, 0);
  rozDb.ensureWorkspace(fresh, 'fresh');
  assert.equal(rozService.settings(fresh).maxConcurrentRuns, 0);
  rozService.saveSettings(legacy, { maxConcurrentRuns: 1 });
  await initializeDatabase();
  assert.equal(rozService.saveSettings(legacy, { profile: 'edited' }).maxConcurrentRuns, 1);
  assert.equal(rozService.saveSettings(legacy, { maxConcurrentRuns: '13' }).maxConcurrentRuns, 13);
  assert.equal(rozService.saveSettings(legacy, { maxConcurrentRuns: 0 }).maxConcurrentRuns, 0);
  for (const invalid of [-1, 1.5, false, null, '']) {
    assert.throws(() => rozService.saveSettings(legacy, { maxConcurrentRuns: invalid }));
  }
});

test('claim rechecks account limits, daily quota and duplicate claims against the live database', () => {
  const id = owner('limited-claims');
  const args = { title: 'Task', requirement: 'work', criteria: 'done', requiresApproval: false };
  rozService.saveSettings(id, { maxConcurrentRuns: 1, dailyRunLimit: 2 });
  for (let i = 0; i < 3; i++) rozService.create(id, execution, args);
  const [first, second, third] = rozDb.listEligibleRuns();
  const claim = (run: typeof first) => rozDb.claimQueuedRun(run.id, run.input, 'fixture-token');
  assert.ok(claim(first));
  assert.equal(claim(first), false);
  assert.equal(claim(second), false);
  rozService.saveSettings(id, { maxConcurrentRuns: 0 });
  assert.ok(claim(second));
  assert.equal(claim(third), false);
});

test('a whole trigger page over its daily budget does not starve another owner', () => {
  const limited = owner('budget-limited');
  const ready = owner('ready-timer');
  const args = { title: 'reminder', requirement: 'check', criteria: 'done', requiresApproval: false };
  rozService.saveSettings(limited, { dailyRunLimit: 1 });
  rozService.create(limited, execution, args); // consumes today's enqueue budget
  // A fixed fixture day avoids crossing UTC midnight between creation and delivery.
  const now = Date.parse('2099-03-15T12:00:00Z');
  getConnection().prepare('UPDATE roz_runs SET created_at = ? WHERE owner = ?').run(new Date(now).toISOString(), limited);
  const reminder = (user: number, at: number) => rozService.create(user, execution, {
    ...args, runAt: new Date(at).toISOString(),
  });
  const blocked = Array.from({ length: 64 }, () => reminder(limited, now + 60_000));
  const later = reminder(ready, now + 61_000);
  queueDueChecks(new Date(now + 62_000));
  assert.equal(rozService.detail(ready, later.id).runs.length, 1);
  assert.ok(blocked.every(task => rozService.detail(limited, task.id).runs.length === 0));
});

test('worker and durable dispatcher enter independent executors while earlier turns are still held', async t => {
  const fresh = owner('parallel-default');
  const legacy = migrated.parallel;
  const started: string[] = [];
  const inputs: string[] = [];
  const topics = [{ topic: 'work', filename: 'work.md', summary: 'Current' }];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let resourceBusy = false;
  const dispatcher = createSubmissionDispatcher({
    ...providerRuntimeService,
    hasBackgroundWork: () => resourceBusy,
    run: async (_provider, _command, options) => {
      inputs.push(_command);
      started.push(String(options.sessionId));
      await gate;
    },
  });
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerModelsService, 'getProviderModels', async () => ({
    DEFAULT: execution.model, OPTIONS: [{ value: execution.model, label: 'Test' }],
  }));
  t.after(async () => {
    dispatcher.close();
    rozWorker.stopScheduling();
    release();
    await delay(10);
    await rozWorker.close();
  });
  const create = (id: number) => rozService.create(id, execution, {
    title: 'Independent task', requirement: 'wait at executor', criteria: 'released', requiresApproval: false,
  });
  const waitForEntries = async (count: number) => {
    const end = Date.now() + 4000;
    while (started.length < count && Date.now() < end) {
      await dispatcher.poll();
      await delay(15);
    }
    assert.equal(started.length, count, 'count runtime.run entries, not active database rows');
    assert.equal(new Set(started).size, count, 'distinct app sessions; no duplicate entry');
  };
  for (let i = 0; i < 17; i++) {
    create(fresh);
    create(legacy);
  }
  // Simulate pre-upgrade queued payloads, then edit the rules before the worker claims them.
  getConnection().prepare(`UPDATE roz_runs SET input=json_set(input,
    '$.memory','old private memory','$.memoryTopics',json_array('secret')) WHERE owner=?`).run(fresh);
  rozService.saveSettings(fresh, { instructions: 'current rules', profile: 'current profile', memory: 'new private memory' });
  const { rozContext } = await import('../roz-context-store.js');
  rozContext.update(fresh, 'memory', { topic: 'work', mode: 'replace', content: '# Current\nPrivate body', summary: 'add' });
  rozWorker.start();
  await waitForEntries(34);
  assert.equal(inputs.filter(raw => JSON.parse(raw).memoryTopics).length, 17);
  for (const raw of inputs) {
    assert.doesNotMatch(raw, /private memory|Private body|secret/);
    const input = JSON.parse(raw);
    assert.equal(input.memory, '');
    assert.deepEqual(input.memoryTopics, input.task.owner === fresh ? topics : undefined);
  }
  const claimed = getConnection().prepare('SELECT input FROM roz_runs WHERE owner=?').all(fresh) as { input: string }[];
  assert.equal(claimed.length, 17);
  for (const row of claimed) {
    const input = JSON.parse(row.input);
    assert.equal(input.instructions, 'current rules');
    assert.equal(input.profile, 'current profile');
    assert.equal(input.memory, '');
    assert.deepEqual(input.memoryTopics, topics);
  }
  resourceBusy = true;
  const later = create(fresh);
  const deadline = Date.now() + 4000;
  while (!rozService.detail(fresh, later.id).runs[0]?.submission && Date.now() < deadline) await delay(15);
  assert.ok(rozService.detail(fresh, later.id).runs[0]?.submission);
  await dispatcher.poll();
  assert.equal(started.length, 34);
  assert.equal(rozService.detail(fresh, later.id).task.displayStatus, 'queued');
  resourceBusy = false;
  await waitForEntries(35);
  assert.equal(rozService.detail(fresh, later.id).task.displayStatus, 'running');
  rozService.reply(fresh, later.id, { revision: rozService.task(fresh, later.id).revision, body: 'Follow up in order' });
  assert.ok(!rozDb.listEligibleRuns().some(run => run.task === later.id && run.state === 'queued'));
  rozService.saveSettings(fresh, execution);
  const main = await openRozSession(fresh);
  let replied = false;
  await runRozChat(main.sessionId, fresh, 'immediate question', { userId: fresh, send() {} }, async () => {
    replied = true;
  });
  assert.ok(replied);
  assert.equal(started.includes(main.sessionId), false);
  await dispatcher.poll();
  assert.equal(started.length, 35);
});
