import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { closeConnection, getConnection, initializeDatabase, rozDb, userDb } from '@/modules/database/index.js';

process.env.DATABASE_PATH = ':memory:';
const { executeTaskCommand } = await import('../roz-actions.js');
const { recordTaskEvent, taskEvents } = await import('../roz-events.js');
const { reportResult, settle } = await import('../roz-results.js');
const { drainSensors, cancelSensors, sensorSnapshotIntact } = await import('../roz-sensor.js');
const { queueDueChecks, rozService } = await import('../roz.service.js');
let owner: number;
before(async () => {
  assert.equal(getConnection().name, ':memory:');
  await initializeDatabase();
});
after(closeConnection);
beforeEach(() => { owner = Number(userDb.createUser('wait', 'unused').id); });
afterEach(async () => {
  cancelSensors();
  await drainSensors();
  getConnection().prepare('DELETE FROM users WHERE id=?').run(owner);
});

const cron = '0 0 * * *';
const timezone = 'Asia/Shanghai';
const future = () => new Date(Date.now() + 7200000).toISOString();
function create(fields: Record<string, unknown> = {}) {
  return rozService.create(owner, { provider: 'pi', model: 'fixture', permissionMode: 'default', effort: '' }, {
    title: 'Wait', requirement: 'Watch CI', criteria: 'Green', requiresApproval: false,
    cron, timezone, waitOnce: true, cwd: process.env.HOME, ...fields,
  });
}
const task = (id: string) => rozService.task(owner, id);
const change = (id: string, action: string, fields = {}) => executeTaskCommand(owner, id,
  { revision: task(id).revision, requestId: randomUUID(), action, ...fields });
function tick(id: string, kind: 'cron' | 'deadline') {
  getConnection().prepare('UPDATE roz_triggers SET next_fire_at=? WHERE task_id=? AND enabled=1 AND kind=?')
    .run(Date.now() - 1, id, kind);
  queueDueChecks();
}
function claim(id: string) {
  const run = rozDb.listEligibleRuns().find(row => row.task === id);
  assert.ok(run && rozDb.claimQueuedRun(run.id, run.input, randomUUID(), 'tools'));
  return run;
}
function deliver(run: ReturnType<typeof claim>) {
  reportResult(run, randomUUID(), { outcome: 'completed', summary: 'Done', artifacts: [] });
  settle(run, 'succeeded', '');
}
function stopped(id: string) {
  assert.ok(rozDb.listTaskTriggers(id).every(row => !row.enabled && !row.nextFireAt));
}
const noop = { v: 1, status: 'noop', cursor: { page: 1 }, reason: 'quiet' };
const match = { v: 1, status: 'change', cursor: { page: 2 }, events: [{ type: 'ci', eventKey: 'green', data: {} }] };
const sensor = (output: object, delay = 0) => ({ command: [process.execPath, '-e',
  `setTimeout(()=>{console.log(JSON.stringify(${JSON.stringify(output)}));process.exitCode=${'code' in output ? 2 : 0}},${delay})`] });

test('Wait-Once requires cron and a bounded window, with a default of seven days', async () => {
  for (const fields of [{ cron: undefined }, { waitOnce: 'true' }, { runAt: future() }, { dependsOn: [] },
    { worktree: true }, { deadline: '' }, { deadline: null }]) assert.throws(() => create(fields), { statusCode: 400 });
  const start = Date.now();
  const item = create();
  assert.equal(item.waitOnce, true);
  assert.ok(item.deadline! >= start + 7 * 86400000 && item.deadline! <= Date.now() + 7 * 86400000);
  for (const fields of [{ deadline: '' }, { deadline: null }, { runAt: future() }])
    await assert.rejects(change(item.id, 'reschedule', fields), { statusCode: 409 });
  await change(item.id, 'stop');
  assert.equal(task(item.id).waitOutcome, 'cancelled');
  await assert.rejects(change(item.id, 'reschedule', { deadline: future() }), { statusCode: 409 });
});

test('quiet polling leaves the schedule intact and a last in-flight check wins over expiry', async () => {
  const { id } = create();
  getConnection().prepare("UPDATE roz_triggers SET next_fire_at=? WHERE kind='cron'").run(Date.now() + 3600000);
  const plan = rozDb.listTaskTriggers(id);
  await change(id, 'run_now');
  const manual = claim(id);
  assert.match(JSON.parse(manual.input).request, /deliver_result/);
  settle(manual, 'succeeded', '');
  assert.deepEqual(rozDb.listTaskTriggers(id), plan);
  tick(id, 'cron');
  settle(claim(id), 'failed', 'unavailable');
  assert.equal(task(id).status, 'running');
  tick(id, 'cron');
  tick(id, 'deadline');
  assert.ok(task(id).deadline);
  const run = claim(id);
  queueDueChecks();
  assert.ok((rozDb.findNextDueCheckTime() ?? Infinity) > Date.now());
  deliver(run);
  stopped(id);
  assert.equal(task(id).waitOutcome, 'matched');
  assert.equal(taskEvents(owner, 0).at(-1)?.waitOutcome, 'matched');
});

test('expiry never replaces a pending draft or wakes a second executor', () => {
  const { id } = create({ requiresApproval: true });
  tick(id, 'cron');
  deliver(claim(id));
  const question = task(id).questionId;
  assert.ok(question);
  tick(id, 'deadline');
  assert.equal(task(id).questionId, question);
  assert.ok(task(id).deadline && !task(id).waitOutcome);
  assert.equal(taskEvents(owner, 0).length, 1);
  assert.equal(rozDb.findNextDueCheckTime(), null);
});

test('Sensor retries preserve cursor, manual hit locks both timers and queues one recoverable batch', async () => {
  const { id } = create({ sensor: sensor(noop) });
  tick(id, 'cron');
  await drainSensors();
  await change(id, 'sensor', { sensor: sensor({ v: 1, status: 'error', code: 'TIMEOUT' }) });
  tick(id, 'cron');
  await drainSensors();
  const state = JSON.parse(rozDb.sensorTriggers(owner, id)[0].state!);
  assert.deepEqual(state.cursor, { page: 1 });
  assert.equal(state.failures, 1);
  assert.ok(task(id).deadline && task(id).trackingCron && !task(id).waitOutcome);
  await change(id, 'sensor', { sensor: sensor(match) });
  getConnection().prepare("UPDATE roz_triggers SET next_fire_at=? WHERE kind='cron'").run(Date.now() + 3600000);
  await change(id, 'run_now');
  await drainSensors();
  stopped(id);
  assert.equal(task(id).waitOutcome, 'matched');
  queueDueChecks(new Date(Date.now() + 8 * 86400000));
  assert.equal(rozService.detail(owner, id).runCount, 1);
  const run = claim(id);
  assert.ok(sensorSnapshotIntact(run.id, run.input));
  assert.deepEqual(JSON.parse(run.input).sensorBatch.events, match.events);
  assert.equal(getConnection().prepare('SELECT priority FROM roz_runs WHERE id=?').pluck().get(run.id), 80);
  deliver(run);
  assert.equal(task(id).status, 'completed');
  await assert.rejects(change(id, 'reschedule', { deadline: future() }), { statusCode: 409 });
});

for (const source of ['cron', 'deadline'] as const) for (const progress of [true, false]) {
  test(`${source} final turn cannot exit ${progress ? 'with only progress' : 'silently'}`, async () => {
    const { id } = create({ sensor: sensor(match) });
    tick(id, source);
    await drainSensors();
    const run = claim(id);
    if (progress) recordTaskEvent(run, 'progress', 'started');
    settle(run, 'succeeded', '');
    assert.equal(task(id).status, 'failed');
    assert.match(task(id).summary, /ROZ_MISSING_REPORT/);
    stopped(id);
  });
}

test('a failed enqueue rolls back the dedup key, cursor and both stop decisions together', async t => {
  const { id } = create({ sensor: sensor(match) });
  const finish = t.mock.method(rozDb, 'finishSensor');
  const insert = t.mock.method(rozDb, 'insertRun', () => { throw new Error('failed enqueue'); });
  tick(id, 'cron');
  await drainSensors();
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(insert.mock.callCount(), 1);
  assert.ok(task(id).trackingCron && task(id).deadline && !task(id).waitOutcome);
  const [row] = rozDb.sensorTriggers(owner, id);
  assert.equal(JSON.parse(row.state!).cursor, null);
  assert.equal(rozDb.sensorEvent(row.id, 'green'), undefined);
});

test('a late probe cannot win after expiry even if the scheduler wake is delayed', async () => {
  const { id } = create({ sensor: sensor(match, 50) });
  tick(id, 'cron');
  assert.ok(rozService.detail(owner, id).sensor?.probing);
  getConnection().prepare("UPDATE roz_triggers SET next_fire_at=? WHERE task_id=? AND kind='deadline'").run(Date.now() - 1, id);
  await drainSensors();
  queueDueChecks();
  assert.equal(task(id).waitOutcome, 'timed_out');
  assert.equal(rozService.detail(owner, id).runCount, 1);
  assert.equal(rozDb.sensorKeys(claim(id).id).length, 0);
});

test('expiry revokes an in-flight lease and direct timeout delivery keeps the timeout outcome', async () => {
  const { id } = create({ sensor: sensor(match, 5000) });
  tick(id, 'cron');
  assert.ok(rozService.detail(owner, id).sensor?.probing);
  tick(id, 'deadline');
  await drainSensors();
  stopped(id);
  assert.deepEqual(rozService.detail(owner, id).sensor?.recent, []);
  deliver(claim(id));
  assert.equal(task(id).waitOutcome, 'timed_out');
  await assert.rejects(change(id, 'reschedule', { deadline: future() }), { statusCode: 409 });
});

test('blocked expiry enters NeedsInput and re-arms the original Sensor with the same cursor and timezone', async () => {
  const { id } = create({ sensor: sensor(noop) });
  tick(id, 'cron');
  await drainSensors();
  await change(id, 'pause');
  const [row] = rozDb.sensorTriggers(owner, id);
  tick(id, 'deadline');
  stopped(id);
  assert.equal(task(id).status, 'waiting');
  assert.equal(rozDb.needsInput(owner)[0].taskId, id);
  const event = () => taskEvents(owner, 0)[0];
  const revision = task(id).revision;
  assert.deepEqual(event().waitTimeoutActions, { revision, timezone });
  await assert.rejects(change(id, 'reschedule', { cron }), { statusCode: 409 });
  await change(id, 'reschedule', { deadline: future(), cron: '*/10 * * * *' });
  assert.equal(task(id).status, 'running');
  assert.ok(!task(id).waitOutcome && task(id).deadline);
  assert.equal(event().interaction?.status, 'answered');
  assert.equal(event().waitTimeoutActions, undefined);
  assert.equal(rozDb.needsInput(owner).length, 0);
  const [updated] = rozDb.sensorTriggers(owner, id);
  assert.equal(updated.id, row.id);
  assert.equal(updated.timezone, timezone);
  assert.equal(updated.state, row.state);
  assert.equal(updated.cron, '*/10 * * * *');
  await assert.rejects(change(id, 'stop', { revision }), { statusCode: 409 });
});

test('after an unreported miss the overdue deadline is picked up exactly once', () => {
  const { id } = create();
  tick(id, 'cron');
  const run = claim(id);
  tick(id, 'deadline');
  assert.ok(task(id).trackingCron);
  settle(run, 'succeeded', '');
  queueDueChecks();
  queueDueChecks();
  assert.equal(rozService.detail(owner, id).runCount, 2);
  assert.equal(task(id).waitOutcome, 'timed_out');
  stopped(id);
});

test('a draft on the timeout report still needs human approval, not an extension command', async () => {
  const { id } = create({ requiresApproval: true });
  tick(id, 'deadline');
  deliver(claim(id));
  const question = taskEvents(owner, 0)[0];
  assert.equal(question.form?.purpose, 'draft');
  assert.equal(question.waitTimeoutActions, undefined);
  assert.ok(rozService.detail(owner, id).waitDecisionBlocked);
  await assert.rejects(change(id, 'reschedule', { deadline: future() }), { statusCode: 409 });
  assert.equal(rozDb.needsInput(owner)[0].kind, 'draft');
});

test('executor timeout question requires an idle run and exposes commands only for the current question', async () => {
  const { id } = create();
  tick(id, 'deadline');
  const run = claim(id);
  reportResult(run, 'timeout', { outcome: 'waiting', summary: 'Expired', question: 'Continue?', artifacts: [] });
  await assert.rejects(change(id, 'reschedule', { deadline: future() }), { statusCode: 409 });
  settle(run, 'succeeded', '');
  assert.ok(taskEvents(owner, 0)[0].waitTimeoutActions);
  await change(id, 'stop');
  stopped(id);
  assert.equal(task(id).status, 'stopped');
  assert.equal(taskEvents(owner, 0)[0].waitTimeoutActions, undefined);
  await change(id, 'reschedule', { deadline: future() });
  assert.equal(task(id).trackingCron, cron);
  assert.equal(rozDb.listTaskTriggers(id).filter(row => row.kind === 'cron').length, 1);
});
