import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { closeConnection, getConnection, initializeDatabase, personalAgentDb, userDb } from '@/modules/database/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'assistant-parallel-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
const { agentService, queueDueChecks } = await import('../agent.service.js');
const { agentWorker } = await import('../agent-worker.js');
const { openAssistantSession, runAssistantChat } = await import('../agent-session.js');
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
  db.exec(`ALTER TABLE agent_assistants DROP COLUMN max_concurrent_runs;
    ALTER TABLE agent_assistants ADD COLUMN max_concurrent_runs INTEGER NOT NULL DEFAULT 1`);
  db.prepare('INSERT INTO agent_assistants(owner, identity, daily_run_limit) VALUES (?, ?, 47)').run(legacy, 'keep');
  db.prepare('INSERT INTO agent_assistants(owner, identity, max_concurrent_runs) VALUES (?, ?, 4)').run(limited, 'limited');
  db.prepare('INSERT INTO agent_assistants(owner, identity) VALUES (?, ?)').run(parallel, 'parallel');
  await initializeDatabase();
  return { legacy, limited, parallel };
}

test('upgrade changes the old default only once and new accounts can opt in or remove a limit', async () => {
  const { legacy, limited } = migrated;
  assert.equal(agentService.settings(legacy).maxConcurrentRuns, 0);
  assert.equal(agentService.settings(legacy).dailyRunLimit, 47);
  assert.equal(agentService.settings(limited).maxConcurrentRuns, 4);
  const fresh = owner('fresh-settings');
  assert.equal(agentService.settings(fresh).maxConcurrentRuns, 0);
  personalAgentDb.ensureWorkspace(fresh, 'fresh');
  assert.equal(agentService.settings(fresh).maxConcurrentRuns, 0);
  agentService.saveSettings(legacy, { maxConcurrentRuns: 1 });
  await initializeDatabase();
  assert.equal(agentService.saveSettings(legacy, { profile: 'edited' }).maxConcurrentRuns, 1);
  assert.equal(agentService.saveSettings(legacy, { maxConcurrentRuns: '13' }).maxConcurrentRuns, 13);
  assert.equal(agentService.saveSettings(legacy, { maxConcurrentRuns: 0 }).maxConcurrentRuns, 0);
  for (const invalid of [-1, 1.5, false, null, '']) {
    assert.throws(() => agentService.saveSettings(legacy, { maxConcurrentRuns: invalid }));
  }
});

test('claim rechecks account limits, daily quota and duplicate claims against the live database', () => {
  const id = owner('limited-claims');
  const args = { title: 'Task', requirement: 'work', criteria: 'done', requiresApproval: false };
  agentService.saveSettings(id, { maxConcurrentRuns: 1, dailyRunLimit: 2 });
  for (let i = 0; i < 3; i++) agentService.create(id, execution, args);
  const [first, second, third] = personalAgentDb.listEligibleRuns();
  const claim = (run: typeof first) => personalAgentDb.claimQueuedRun(run.id, run.input, 'fixture-token');
  assert.ok(claim(first));
  assert.equal(claim(first), false);
  assert.equal(claim(second), false);
  agentService.saveSettings(id, { maxConcurrentRuns: 0 });
  assert.ok(claim(second));
  assert.equal(claim(third), false);
});

test('a whole trigger page over its daily budget does not starve another owner', () => {
  const limited = owner('budget-limited');
  const ready = owner('ready-timer');
  const args = { title: 'reminder', requirement: 'check', criteria: 'done', requiresApproval: false };
  agentService.saveSettings(limited, { dailyRunLimit: 1 });
  agentService.create(limited, execution, args); // consumes today's enqueue budget
  // A fixed fixture day avoids crossing UTC midnight between creation and delivery.
  const now = Date.parse('2099-03-15T12:00:00Z');
  getConnection().prepare('UPDATE agent_runs SET created_at = ? WHERE owner = ?').run(new Date(now).toISOString(), limited);
  const reminder = (user: number, at: number) => agentService.create(user, execution, {
    ...args, runAt: new Date(at).toISOString(),
  });
  const blocked = Array.from({ length: 64 }, () => reminder(limited, now + 60_000));
  const later = reminder(ready, now + 61_000);
  queueDueChecks(new Date(now + 62_000));
  assert.equal(agentService.detail(ready, later.id).runs.length, 1);
  assert.ok(blocked.every(task => agentService.detail(limited, task.id).runs.length === 0));
});

test('worker and durable dispatcher enter independent executors while earlier turns are still held', async t => {
  const fresh = owner('parallel-default');
  const legacy = migrated.parallel;
  const started: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let resourceBusy = false;
  const dispatcher = createSubmissionDispatcher({
    ...providerRuntimeService,
    hasBackgroundWork: () => resourceBusy,
    run: async (_provider, _command, options) => {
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
    agentWorker.stopScheduling();
    release();
    await delay(10);
    await agentWorker.close();
  });
  const create = (id: number) => agentService.create(id, execution, {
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
  agentWorker.start();
  await waitForEntries(34);
  resourceBusy = true;
  const later = create(fresh);
  const deadline = Date.now() + 4000;
  while (!agentService.detail(fresh, later.id).runs[0]?.submission && Date.now() < deadline) await delay(15);
  assert.ok(agentService.detail(fresh, later.id).runs[0]?.submission);
  await dispatcher.poll();
  assert.equal(started.length, 34);
  assert.equal(agentService.detail(fresh, later.id).task.displayStatus, 'queued');
  resourceBusy = false;
  await waitForEntries(35);
  assert.equal(agentService.detail(fresh, later.id).task.displayStatus, 'running');
  agentService.reply(fresh, later.id, { revision: agentService.task(fresh, later.id).revision, body: 'Follow up in order' });
  assert.ok(!personalAgentDb.listEligibleRuns().some(run => run.task === later.id && run.state === 'queued'));
  agentService.saveSettings(fresh, execution);
  const main = await openAssistantSession(fresh);
  let replied = false;
  await runAssistantChat(main.sessionId, fresh, 'immediate question', { userId: fresh, send() {} }, async () => {
    replied = true;
  });
  assert.ok(replied);
  assert.equal(started.includes(main.sessionId), false);
  await dispatcher.poll();
  assert.equal(started.length, 35);
});
