import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

// Auth and provider imports can open the database and resolve home directories.
const home = await mkdtemp(path.join(tmpdir(), 'roz-deletion-'));
process.env.HOME = home;
process.env.DATABASE_PATH = ':memory:';
const { closeConnection, getConnection, initializeDatabase, rozDb, sessionControlDb, sessionsDb, userDb } =
  await import('@/modules/database/index.js');
const { providerModelsService } = await import('@/modules/providers/index.js');
const { sessionControlService } = await import('@/modules/session-control/index.js');
const { queueDueChecks, rozService } = await import('../roz.service.js');
const { ensureRuntimeSession, openRozSession, runRozChat } = await import('../roz-session.js');
const { rozThreads } = await import('../roz-threads.service.js');
const { rozWorker } = await import('../roz-worker.js');
const { settle } = await import('../roz-results.js');

const execution = { provider: 'opencode' as const, model: 'fixture', permissionMode: 'default', effort: '' };
const args = { title: 'Cleanup', requirement: 'Check', criteria: 'Done', requiresApproval: false };
let owner: number;
beforeEach(async () => {
  assert.equal(getConnection().name, ':memory:');
  await initializeDatabase();
  owner = Number(userDb.createUser('owner', 'unused').id);
  const { workspacePath } = rozService.saveSettings(owner, execution);
  getConnection().prepare('UPDATE roz_profiles SET directory=? WHERE owner=?').run(workspacePath, owner);
  mock.method(providerModelsService, 'getProviderModels', async () => ({
    DEFAULT: execution.model, OPTIONS: [{ value: execution.model, label: 'Fixture' }],
  }));
});
afterEach(async () => {
  await rozWorker.close();
  mock.restoreAll();
  assert.deepEqual(getConnection().pragma('foreign_key_check'), []);
  closeConnection();
});
after(() => rm(home, { recursive: true, force: true }));

for (const scope of ['Main', 'Side Chat']) {
  test(`${scope} reopens after permanent deletion without rotating another thread`, async () => {
    const side = rozThreads.create(owner, { clientToken: 'side' }).id;
    const thread = scope === 'Main' ? null : side;
    const other = thread ? null : side;
    const sibling = await openRozSession(owner, other);
    const { sessionId } = await openRozSession(owner, thread);
    const latest = () => rozDb.findLatestRozSession(owner, '', 'executor', thread)!;
    const original = latest().id;
    assert.ok(sessionsDb.deleteSessionById(sessionId));
    assert.equal(latest().isCurrent, 0);
    assert.equal(rozDb.getRozSessionRuntimeId(original), '');
    // Side Chat also exercises recovery of an orphan left current by earlier releases.
    if (thread) getConnection().prepare('UPDATE roz_sessions SET is_current=1 WHERE id=?').run(original);
    const [fresh, retry] = await Promise.all([openRozSession(owner, thread), openRozSession(owner, thread)]);
    assert.notEqual(latest().id, original);
    assert.notEqual(fresh.sessionId, sessionId);
    assert.equal(retry.sessionId, fresh.sessionId);
    assert.equal((await openRozSession(owner, other)).sessionId, sibling.sessionId);
    let sent = false;
    await runRozChat(fresh.sessionId, owner, 'hello', { userId: owner, send() {} }, async () => { sent = true; });
    assert.ok(sent);
  });
}

test('a cron tick heals a historical orphan but direct replay of its original create still returns 410', async () => {
  const task = rozService.create(owner, execution, { ...args, cron: '30 9 * * *', timezone: 'Asia/Shanghai' });
  const tick = () => queueDueChecks(new Date(rozService.task(owner, task.id).nextCheck!));
  tick();
  const [first] = rozDb.listEligibleRuns();
  assert.ok(rozDb.claimQueuedRun(first.id, first.input, 'capability'));
  const id = first.rozSessionId;
  const runtime = await ensureRuntimeSession(owner, id);
  rozDb.setRunSession(first.id, runtime);
  settle(first, 'succeeded', '');
  assert.ok(sessionsDb.deleteSessionById(runtime));
  // Reproduce the old release: the FK cleared the session, but the binding stayed current.
  const db = getConnection();
  db.prepare('UPDATE roz_sessions SET is_current=1 WHERE id=? AND session_id IS NULL').run(id);
  assert.equal(rozDb.findLatestRozSession(owner, task.id)?.isCurrent, 1);
  const clientToken = 'roz.' + id;
  assert.deepEqual(JSON.parse(sessionControlDb.receipt(owner, 'create', clientToken)!.response),
    { sessionId: runtime, deleted: true });
  tick();
  const [next] = rozDb.listEligibleRuns();
  assert.notEqual(next.rozSessionId, id);
  assert.notEqual(await ensureRuntimeSession(owner, next.rozSessionId), runtime);
  assert.equal(db.prepare('SELECT roz_session_id FROM roz_runs WHERE id=?').pluck().get(first.id), id);
  await assert.rejects(sessionControlService.create(owner, {
    ...execution, effort: undefined, projectPath: rozDb.getRozSessionForEnsure(owner, id)!.directory,
    title: args.title, clientToken,
  }), { statusCode: 410, code: 'RESOURCE_DELETED' });
});

test('the worker rebinds an already queued task if deletion happens after scheduling', async () => {
  const task = rozService.create(owner, execution, args);
  const [queued] = rozDb.listEligibleRuns();
  const runtime = await ensureRuntimeSession(owner, queued.rozSessionId);
  assert.ok(sessionsDb.deleteSessionById(runtime));
  assert.equal(rozDb.findLatestRozSession(owner, task.id)?.isCurrent, 0);
  rozWorker.start();
  const deadline = Date.now() + 5000;
  const current = () => rozService.detail(owner, task.id).runs[0];
  while (!current().submission && !current().error && Date.now() < deadline) await delay(20);
  const run = current();
  assert.equal(run.id, queued.id);
  assert.ok(run.submission, run.error);
  assert.notEqual(run.session, runtime);
  const binding = rozDb.findLatestRozSession(owner, task.id)!;
  assert.notEqual(binding.id, queued.rozSessionId);
  assert.equal(rozDb.getRozSessionRuntimeId(binding.id), run.session);
});

test('an unallocated binding and a detached live receipt both retain their generation', async () => {
  const ensure = () => rozService.ensureRozSession(owner, '', execution);
  const id = ensure();
  assert.equal(ensure(), id);
  const runtime = await ensureRuntimeSession(owner, id);
  getConnection().prepare('UPDATE roz_sessions SET session_id=NULL WHERE id=?').run(id);
  assert.equal(ensure(), id);
  assert.equal(await ensureRuntimeSession(owner, id), runtime);
});
