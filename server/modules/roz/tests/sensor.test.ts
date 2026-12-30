import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';

import { closeConnection, getConnection, initializeDatabase, rozDb, sessionsDb, userDb } from '@/modules/database/index.js';

process.env.DATABASE_PATH = ':memory:';
const { rozService, queueDueChecks } = await import('../roz.service.js');
const { registerRozWorkerWaker } = await import('../roz-wake.js');
const { reportResult } = await import('../roz-results.js');
const { drainSensors, cancelSensors, nextSensorTime, sensorSnapshotIntact } = await import('../roz-sensor.js');
const { runProbe, decodeProbe } = await import('../roz-sensor-probe.js');
const { executeTaskCommand } = await import('../roz-actions.js');
const { runRozChat } = await import('../roz-session.js');
const { handleRozMcpJsonRpc } = await import('../roz-mcp.js');
const { resolveActiveRozContext } = await import('@/modules/providers/index.js');
const { rozStrings } = await import('../roz-i18n.js');
let owner: number;
before(async () => {
  assert.equal(getConnection().name, ':memory:');
  await initializeDatabase();
});
after(() => closeConnection());
beforeEach(() => {
  owner = Number(userDb.createUser('fixture', 'unused').id);
});
afterEach(async () => {
  cancelSensors();
  await drainSensors();
  getConnection().prepare('DELETE FROM users WHERE id=?').run(owner);
});

function create() {
  return rozService.create(owner, { provider: 'pi', model: 'fixture', effort: '', permissionMode: 'default' }, {
    title: 'Sensor', requirement: 'Process only the batch', criteria: 'changes', requiresApproval: false,
    cron: '*/20 * * * *', timezone: 'UTC', cwd: process.env.HOME,
  }).id;
}
function change(id: string, fields: Record<string, unknown>) {
  return executeTaskCommand(owner, id, { requestId: randomUUID(), revision: rozService.task(owner, id).revision, ...fields });
}
const bind = (id: string, sensor: unknown) => change(id, { action: 'sensor', sensor });
function due(id: string) {
  getConnection().prepare('UPDATE roz_triggers SET next_fire_at=? WHERE task_id=?').run(Date.now() - 1, id);
}
function state(id: string) {
  return JSON.parse(getConnection().prepare('SELECT sensor_state FROM roz_triggers WHERE task_id=?').pluck().get(id) as string);
}

test('additive, idempotent migration preserves the ordinary schedule and adds no triggers', async () => {
  const id = create();
  const db = getConnection();
  const triggers = () => db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").pluck().all();
  const original = triggers();
  db.exec('DROP TABLE IF EXISTS roz_sensor_events');
  if (db.prepare("SELECT 1 FROM pragma_table_info('roz_triggers') WHERE name='sensor_state'").get())
    db.exec('ALTER TABLE roz_triggers DROP COLUMN sensor_state');
  await initializeDatabase();
  await initializeDatabase();
  assert.deepEqual(db.prepare("SELECT name FROM pragma_table_info('roz_sensor_events')").pluck().all(),
    ['trigger_id','event_key','run_id','created_at']);
  assert.deepEqual(triggers(), original);
  assert.equal(state(id), null);
  due(id);
  queueDueChecks();
  assert.equal(rozService.detail(owner, id).runCount, 1);
});

test('Web binding applies next tick and removes only sensor on detach', async () => {
  const id = create();
  const db = getConnection();
  db.exec(`UPDATE roz_triggers SET spec_json='{"other":1}'`);
  for (const sensor of [{command:[]}, {command:['']}, {command:['x'],cwd:'rel'}, {command:['x'],timeoutSec:301}])
    await assert.rejects(bind(id, sensor));
  await bind(id, { command: ['true'] });
  assert.deepEqual(state(id), { cursor:null, failures:0, alerted:false, lease:null, recent:[] });
  await bind(id, null);
  assert.equal(state(id), null);
  assert.deepEqual(JSON.parse(db.prepare('SELECT spec_json FROM roz_triggers').pluck().get() as string), { other:1 });
  assert.equal(rozService.detail(owner, id).runCount, 0);
});

const event = (eventKey: string, data = {}) => ({ type: 'ticket.changed', eventKey, data });
const noop = { v:1, status:'noop', cursor:{ page:1 }, reason:'quiet' };
const error = { v:1, status:'error', code:'OFFLINE' };
function config(output: unknown, delay = 0) {
  return {command:[process.execPath,'-e',`
    const q=JSON.parse(require('fs').readFileSync(0,'utf8'));
    if(q.v!==1 || q.maxEvents!==32 || !q.now.endsWith('Z') || !q.scheduledFor.endsWith('Z')) process.exit(1);
    const reply=${JSON.stringify(output)};
    setTimeout(()=>{console.log(JSON.stringify(reply));process.exitCode=reply.status==='error'?2:0},${delay});
  `]};
}
const batch = (...events: ReturnType<typeof event>[]) => ({ v:1, status:'change', cursor:{ page:2 }, events });
async function probe(id: string) {
  due(id);
  queueDueChecks();
  await drainSensors();
}
function mainChat() {
  const selection = { provider: 'opencode' as const, model: 'fixture', effort: '', permissionMode: 'default' };
  rozService.saveSettings(owner, selection);
  const binding = rozService.ensureRozSession(owner, '', selection);
  const { directory } = rozDb.getRozSessionForEnsure(owner, binding)!;
  const session = randomUUID();
  sessionsDb.createAppSession(session, selection.provider, directory);
  rozDb.attachRuntimeSession(binding, session);
  async function call(name: string, args: object, error?: string) {
    const { capability } = resolveActiveRozContext(directory, session)!;
    const { payload } = await handleRozMcpJsonRpc(capability, {
      id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    const result = payload!.result!;
    const value = (result.content as { text: string }[])[0].text;
    assert.equal(Boolean(result.isError), !!error, value);
    if (error) return assert.equal(value, error);
    return JSON.parse(value);
  }
  return (inspect: (callTool: typeof call) => Promise<void>) =>
    runRozChat(session, owner, 'Configure sensor', { userId: owner, send() {} }, () => inspect(call));
}

test('Main MCP creates a cron sensor atomically and rejects missing cron or invalid probes', async () => {
  const args = { title: 'Check', requirement: 'Scan', criteria: 'Changes', requiresApproval: false };
  const cron = '*/20 * * * *';
  const sensor = { ...config(noop), cwd: process.env.HOME!, timeoutSec: 5 };
  const turn = mainChat();
  await turn(async call => {
    for (const timing of [{}, { runAt: '2099-01-01T00:00:00Z' }])
      await call('create_task', { ...args, ...timing, sensor }, 'sensor requires cron.');
    for (const invalid of [null, { command: [] }, { ...sensor, cwd: 'relative' }, { ...sensor, shell: true }])
      await call('create_task', { ...args, cron, sensor: invalid }, rozStrings().badSubmission);
    for (const cwd of [path.join(sensor.cwd, randomUUID()), process.execPath])
      await call('create_task', { ...args, cron, sensor: { ...sensor, cwd } }, rozStrings().workspacePath);
    assert.equal(rozService.list(owner, {}, 0, 10).length, 0);
    assert.deepEqual(rozDb.sensorTriggers(owner, null), []);
    const input = { ...args, cron, sensor };
    const created = await call('create_task', input);
    assert.deepEqual(await call('create_task', input), created);
    assert.equal(created.sensorBound, true);
    assert.equal(created.revision, 1);
    assert.equal(rozService.detail(owner, created.id).runCount, 0);
    assert.deepEqual(JSON.parse(rozDb.sensorTriggers(owner, created.id)[0].spec).sensor, sensor);
    assert.deepEqual(state(created.id), { cursor: null, failures: 0, alerted: false, lease: null, recent: [] });
  });
});

test('Main MCP creates a Wait-Once sensor with an effective deadline and stable replay', async () => {
  const args = { title: 'Wait for CI', requirement: 'CI', criteria: 'Green', requiresApproval: false,
    cron: '*/5 * * * *', waitOnce: true, sensor: { ...config(noop), cwd: process.env.HOME! } };
  const turn = mainChat();
  await turn(async call => {
    const created = await call('create_task', args);
    assert.ok(created.waitOnce && created.sensorBound && created.deadline > Date.now());
    assert.deepEqual(await call('create_task', args), created);
    const detached = await call('manage_task', { taskId: created.id, revision: created.revision, action: 'sensor', sensor: null });
    assert.ok(detached.waitOnce && !detached.sensorBound && detached.deadline === created.deadline);
  });
});

test('Main MCP sensor edits check revisions, retain history and detach during a probe', async () => {
  const turn = mainChat();
  const id = create();
  const args = () => ({ action: 'sensor', taskId: id, revision: rozService.task(owner, id).revision });
  const bindArgs = { ...args(), sensor: config(noop) };
  await turn(async call => {
    await call('manage_task', args(), rozStrings().badSubmission);
    await call('manage_task', { ...bindArgs, action: 'pause' }, 'sensor requires action sensor.');
    await call('manage_task', { ...bindArgs, sensor: { command: ['true'], cwd: process.execPath } }, rozStrings().workspacePath);
    await call('manage_task', { ...bindArgs, revision: 0 }, rozStrings().taskChanged);
    const saved = await call('manage_task', bindArgs);
    assert.equal(saved.revision, bindArgs.revision + 1);
    assert.equal(saved.sensorBound, true);
    assert.deepEqual(await call('manage_task', bindArgs), saved);
    await call('manage_task', { ...bindArgs, sensor: null }, rozStrings().replayMismatch);
  });
  await probe(id);
  const before = state(id);
  assert.deepEqual(before.cursor, noop.cursor);
  assert.equal(before.recent.length, 1);
  const updated = { ...args(), sensor: config(error, 2000) };
  await turn(async call => {
    await call('manage_task', bindArgs, rozStrings().taskChanged);
    await call('manage_task', updated);
    assert.deepEqual(rozService.detail(owner, id).sensor?.config, updated.sensor);
    assert.deepEqual(state(id), before);
  });
  await turn(async call => {
    due(id);
    queueDueChecks();
    assert.ok(state(id).lease);
    await call('manage_task', { ...args(), sensor: config(noop) }, rozStrings().recurringBusy);
    await call('manage_task', { ...updated, sensor: null }, rozStrings().taskChanged);
    await call('manage_task', { ...args(), sensor: null });
  });
  await drainSensors();
  assert.equal(state(id), null);
  assert.equal(rozService.task(owner, id).sensorBound, undefined);
  assert.equal(JSON.parse(rozDb.sensorTriggers(owner, id)[0].spec).sensor, undefined);
});

function consume() {
  getConnection().exec("UPDATE roz_runs SET state='succeeded' WHERE state='queued'");
}
function runs() {
  return (getConnection().prepare('SELECT input FROM roz_runs ORDER BY seq').pluck().all() as string[])
    .map(raw => JSON.parse(raw).sensorBatch?.events);
}
function futureCron(id: string) {
  getConnection().prepare('UPDATE roz_triggers SET next_fire_at=?, last_fired_at=? WHERE task_id=?')
    .run(Date.now() + 600000, Date.now() - 60000, id);
  return rozDb.listTaskTriggers(id);
}

test('manual noop claims once after commit, updates history and cursor without waking or moving cron', async t => {
  const id = create();
  await bind(id, config(noop));
  const cron = futureCron(id);
  const revision = rozService.task(owner, id).revision;
  const request = { action: 'run_now', requestId: randomUUID(), revision };
  let wakes = 0;
  registerRozWorkerWaker(() => wakes++);
  t.after(() => registerRozWorkerWaker(null));
  const receipt = await executeTaskCommand(owner, id, request);
  assert.equal(receipt.revision, revision + 1);
  assert.ok(!('queuedRunId' in receipt));
  assert.equal(rozService.detail(owner, id).sensor?.probing, true);
  assert.equal(rozService.taskList(owner, '', 'all', 0, 10).items[0].sensorProbing, true);
  const lease = state(id).lease;
  assert.ok(lease);
  assert.deepEqual(await executeTaskCommand(owner, id, request), receipt);
  await assert.rejects(change(id, { action: 'run_now' }), { statusCode: 409, key: 'recurringBusy' });
  assert.deepEqual(state(id).lease, lease);
  await drainSensors();
  const detail = rozService.detail(owner, id);
  assert.equal(detail.task.revision, revision + 1);
  assert.equal(detail.sensor?.probing, false);
  assert.deepEqual(detail.sensor?.recent.map(check => check.status), ['noop']);
  assert.deepEqual(state(id).cursor, noop.cursor);
  assert.deepEqual(rozDb.listTaskTriggers(id), cron);
  assert.equal(detail.runCount, 0);
  assert.equal(wakes, 0);
});

test('manual change queues only fresh events with the probe time and shares cron deduplication', async t => {
  const id = create();
  const a = event('manual');
  await bind(id, config(batch(a, a)));
  const cron = futureCron(id);
  let wakes = 0;
  registerRozWorkerWaker(() => wakes++);
  t.after(() => registerRozWorkerWaker(null));
  const start = Date.now();
  await change(id, { action: 'run_now' });
  assert.deepEqual(runs(), []);
  await drainSensors();
  assert.deepEqual(runs(), [[a]]);
  const [run] = rozDb.listEligibleRuns();
  const scheduled = Date.parse(JSON.parse(run.input).scheduledFor);
  assert.ok(scheduled >= start && scheduled <= Date.now());
  assert.equal(state(id).recent[0].runId, run.id);
  assert.deepEqual(state(id).cursor, { page: 2 });
  assert.deepEqual(rozDb.listTaskTriggers(id), cron);
  assert.equal(wakes, 1);
  await assert.rejects(change(id, { action: 'run_now' }), { statusCode: 409, key: 'recurringBusy' });
  consume();
  await probe(id);
  assert.equal(state(id).recent[0].reason, 'all_duplicates');
  assert.deepEqual(runs(), [[a]]);
});

test('manual probes enforce pause, budget, lease and cron buffers before committing a revision', async () => {
  const id = create();
  await bind(id, config(noop));
  const reject = async (key: string) => {
    const revision = rozService.task(owner, id).revision;
    await assert.rejects(change(id, { action: 'run_now' }), { statusCode: 409, key });
    assert.equal(rozService.task(owner, id).revision, revision);
  };
  await change(id, { action: 'pause' });
  await reject('recurringPaused');
  await change(id, { action: 'resume' });
  rozService.saveSettings(owner, { paused: true });
  await reject('recurringPaused');
  rozService.saveSettings(owner, { paused: false });
  const db = getConnection();
  futureCron(id);
  db.prepare('UPDATE roz_triggers SET last_fired_at=? WHERE task_id=?').run(Date.now(), id);
  await reject('triggerConflict');
  futureCron(id);
  db.prepare('UPDATE roz_triggers SET next_fire_at=? WHERE task_id=?').run(Date.now() + 5000, id);
  await reject('triggerConflict');
  due(id);
  queueDueChecks();
  await reject('recurringBusy');
  await drainSensors();
  futureCron(id);
  const other = create();
  due(other);
  queueDueChecks();
  rozDb.saveGovernance(owner, { paused: false, dailyRunLimit: 1, maxConcurrentRuns: 0 });
  await reject('dailyLimitReached');
  assert.equal(state(id).lease, null);
});

test('manual probes respect persisted leases, share both scheduler slots and rearm skipped cron checks', async () => {
  const ids = [create(), create(), create()];
  for (const id of ids) {
    await bind(id, config(noop));
    futureCron(id);
  }
  const [first, second, third] = ids;
  const lease = { id: randomUUID(), until: new Date(Date.now() + 60000).toISOString() };
  getConnection().prepare('UPDATE roz_triggers SET sensor_state=? WHERE task_id=?')
    .run(JSON.stringify({ ...state(third), lease }), third);
  const reject = () => assert.rejects(change(third, { action: 'run_now' }), { statusCode: 409, key: 'recurringBusy' });
  await reject();
  assert.deepEqual(state(third).lease, lease);
  rozDb.releaseSensor(rozDb.sensorTriggers(owner, third)[0].id, lease.id);
  await change(first, { action: 'run_now' });
  await change(second, { action: 'run_now' });
  await reject();
  due(third);
  let ready: number | undefined;
  queueDueChecks(new Date(), () => { ready = nextSensorTime(); });
  assert.equal(state(third).lease, null);
  await drainSensors();
  assert.ok(ready && ready <= Date.now());
});

test('replacing the sensor during a manual probe cancels its result and keeps the new config', async () => {
  const id = create();
  await bind(id, config(batch(event('late')), 100));
  futureCron(id);
  await change(id, { action: 'run_now' });
  const replacement = config(noop);
  await bind(id, replacement);
  assert.equal(state(id).lease, null);
  await drainSensors();
  assert.deepEqual(rozService.detail(owner, id).sensor?.config, replacement);
  assert.deepEqual(state(id).recent, []);
  assert.equal(state(id).cursor, null);
  assert.deepEqual(runs(), []);
});

test('manual probes do not escape a rolled back command receipt', async t => {
  const id = create();
  await bind(id, config(batch(event('rollback'))));
  futureCron(id);
  const revision = rozService.task(owner, id).revision;
  t.mock.method(rozDb, 'insertCommand', () => { throw new Error('receipt failed'); });
  await assert.rejects(change(id, { action: 'run_now' }), /receipt failed/);
  assert.equal(rozService.detail(owner, id).sensor?.probing, false);
  assert.equal(rozService.task(owner, id).revision, revision);
  assert.equal(state(id).lease, null);
  assert.deepEqual(runs(), []);
});

test('empty checks are silent; unique batches commit once and conflicting keys reject all events', async t => {
  const id = create();
  await bind(id, config(noop));
  const logs: string[] = [];
  t.mock.method(console, 'info', (value: string) => logs.push(value));
  const initial = rozService.detail(owner,id);
  for(let i=0;i<100;i++) await probe(id);
  const after = rozService.detail(owner,id);
  assert.deepEqual(after.task.revision, initial.task.revision);
  assert.equal(after.task.updated, initial.task.updated);
  assert.deepEqual(after.messages, initial.messages);
  assert.equal(after.runCount, 0);
  assert.equal(logs.length,100);
  assert.ok(logs.every(log => JSON.parse(log).event === 'sensor.finished' && !/command|cursor|script/.test(log)));
  assert.equal(after.sensor?.recent.length, 20);
  assert.equal(after.sensor?.recent[0].reason, 'quiet');
  const a = event('A'), b = event('B',{x:2,y:1}), c = event('C');
  await bind(id, config(batch(a,a,b)));
  await probe(id);
  assert.deepEqual(runs(), [[a,b]]);
  await assert.rejects(bind(id,null), {statusCode:409});
  consume();
  await probe(id);
  assert.equal(state(id).recent[0].reason, 'all_duplicates');
  await bind(id, config(batch(event('B',{y:1,x:2}),c)));
  await probe(id);
  assert.deepEqual(runs(), [[a,b],[c]]);
  consume();
  await bind(id, config(batch(event('D'),event('A',{oops:1}))));
  await probe(id);
  assert.equal(state(id).recent[0].reason,'EVENT_KEY_CONFLICT');
  assert.equal(getConnection().prepare('SELECT COUNT(*) FROM roz_sensor_events').pluck().get(),3);
  assert.deepEqual(runs(), [[a,b],[c]]);
});
test('first failure alerts immediately once per outage, keeps cursor and follows cron', async () => {
  const id = create();
  const issues = () => getConnection().prepare("SELECT count(*) FROM roz_timeline_entries WHERE role='issue'").pluck().get();
  for(const count of [1,2]) {
    await bind(id,config(noop));
    await probe(id);
    assert.equal(state(id).alerted,false);
    await bind(id,config(error));
    for(let i=1;i<=4;i++) {
      await probe(id);
      assert.equal(issues(),count);
      assert.equal(state(id).alerted,true);
      assert.equal(state(id).failures,i);
      assert.equal(state(id).recent[0].reason,'OFFLINE');
      assert.deepEqual(state(id).cursor, noop.cursor);
      const fire = rozService.task(owner,id).nextCheck!;
      assert.ok(fire>Date.now() && fire-Date.now()<=1200000 && new Date(fire).getUTCMinutes()%20===0);
    }
  }
  assert.deepEqual(runs(),[]);
});

test('strict v1 rejects encoding, shape, byte, count, exit and content conflicts before accepting any data', () => {
  const parse = (value: unknown, code = 0) => decodeProbe(Buffer.from(JSON.stringify(value)),code);
  const e = event('A', { a: [1,2] });
  for (const value of [{...noop,v:2}, {...noop,x:1}, {...noop,cursor:null}, {...noop,reason:'a\nb'},
    {...noop,reason:'😀'.repeat(161)}, {...noop,cursor:{n:'字'.repeat(5500)}}, batch(),
    batch(...Array(33).fill(e)), batch(event('no spaces')), batch(event('A',{n:'字'.repeat(2800)})),
    batch({...e,type:'1'}), {...batch(e),events:[e,{...e,entityKey:'?'}]}, batch(e,{...e,data:[]}), error])
    assert.equal(parse(value).status, 'error');
  assert.equal(parse(batch(e,event('A',{a:[2,1]}))).reason,'EVENT_KEY_CONFLICT');
  assert.equal(parse({...error,cursor:{}},2).reason,'INVALID_ERROR');
  assert.equal(parse(error,2).reason,'OFFLINE');
  for (const code of [1,2,3]) assert.equal(parse(noop,code).status,'error');
  for (const bytes of [Buffer.from(''), Buffer.from([0xff]), Buffer.from('{}{}'),
    Buffer.from(JSON.stringify(noop).padEnd(131073))]) assert.equal(decodeProbe(bytes,0).status,'error');
  assert.equal(parse({...noop,reason:'😀'.repeat(160),cursor:{n:'a'.repeat(16376)}}).status,'noop');
  assert.equal(parse(batch(...Array(32).fill(e))).status,'change');
  assert.equal(parse(batch(event('a'.repeat(256),{n:'x'.repeat(8184)}))).status,'change');
});

test('admission separates normal cron, caps simultaneous probes, fences leases and rechecks the last budget slot', async () => {
  const ids = [create(), create(), create()];
  for (const id of ids) { await bind(id, config(batch(event('key')),100)); due(id); }
  const other = create();
  due(other);
  queueDueChecks();
  const leases = ids.map(id => state(id).lease?.id);
  assert.equal(leases.filter(Boolean).length, 2);
  assert.equal(rozService.detail(owner,other).runCount,1);
  assert.equal(nextSensorTime(),undefined);
  queueDueChecks();
  assert.deepEqual(ids.map(id => state(id).lease?.id),leases);
  rozDb.saveGovernance(owner, { paused:false, dailyRunLimit:2, maxConcurrentRuns:0 });
  await drainSensors();
  assert.equal(runs().length,2);
  assert.equal(ids.filter(id => state(id).cursor).length,1);
  assert.ok(nextSensorTime()! > Date.now());
  assert.equal(rozDb.findNextDueCheckTime(),rozService.task(owner,other).nextCheck);
  queueDueChecks();
  assert.ok(ids.every(id => !state(id).lease));
});

test('paused, waiting, queued, active and leased triggers stay out of the ordinary due loop', async () => {
  const id = create();
  await bind(id,config(batch(event('A'))));
  due(id);
  const db = getConnection();
  const blocked = () => {
    queueDueChecks();
    assert.equal(nextSensorTime(),undefined);
    assert.equal(rozDb.findNextDueCheckTime(),null);
    assert.equal(state(id).lease,null);
  };
  for (const status of ['paused','waiting']) {
    db.prepare('UPDATE roz_tasks SET status=?').run(status);
    blocked();
  }
  db.exec("UPDATE roz_tasks SET status='running'");
  const lease = {id: randomUUID(), until:new Date(Date.now()+50000).toISOString()};
  const set = (until: string) => db.prepare('UPDATE roz_triggers SET sensor_state=?')
    .run(JSON.stringify({...state(id), lease:{...lease,until}}));
  set(lease.until);
  queueDueChecks();
  assert.equal(nextSensorTime(),Date.parse(lease.until));
  set(new Date(0).toISOString());
  queueDueChecks();
  assert.notEqual(state(id).lease.id,lease.id);
  await drainSensors();
  due(id);
  blocked();
  db.exec("UPDATE roz_runs SET state='active'");
  blocked();
  assert.equal(runs().length,1);
});

for (const mode of ['manual', 'scheduled']) test(mode + ' cancellation discards late results and preserves replacement leases', async () => {
  for (const action of ['pause','sensor','update_requirement','reschedule','stop','delete','shutdown','replace']) {
    const id = create();
    await bind(id,config(batch(event('late')),100));
    if (mode === 'manual') {
      futureCron(id);
      await change(id, { action: 'run_now' });
    } else {
      due(id);
      queueDueChecks();
    }
    assert.ok(state(id).lease);
    if (action === 'shutdown') cancelSensors();
    else if (action === 'replace') getConnection().prepare(`UPDATE roz_triggers
      SET sensor_state=json_set(sensor_state,'$.lease.id','new') WHERE task_id=?`).run(id);
    else if (action === 'sensor') await bind(id,null);
    else if (action === 'update_requirement') await change(id,{action,requirement:'changed'});
    else if (action === 'reschedule') await change(id,{action,cron:'0 8 * * *',timezone:'UTC'});
    else await change(id,{action});
    if (action === 'pause') await change(id,{action:'resume'});
    await drainSensors();
    if (action === 'sensor') assert.equal(state(id),null);
    else {
      assert.equal(state(id).lease?.id,action === 'replace' ? 'new' : undefined);
      assert.deepEqual(state(id).recent,[]);
      assert.equal(state(id).failures,0);
    }
    if (['sensor','update_requirement','reschedule','pause'].includes(action))
      assert.ok(rozService.task(owner,id).nextCheck!>Date.now());
    getConnection().prepare('UPDATE roz_triggers SET enabled=0 WHERE task_id=?').run(id);
    assert.equal(runs().length,0);
  }
});

for (const point of ['addSensorEvent','advanceSensorTask','insertRun','finishSensor','insertTaskEventMessage','foreignKey'] as const) {
  test('whole transaction rolls back at ' + point, async t => {
    const id = create();
    const db = getConnection();
    await bind(id,config(point === 'insertTaskEventMessage' ? error : batch(event('single'))));
    const original = rozService.task(owner,id);
    let reached = false;
    if (point === 'foreignKey') {
      t.mock.method(rozDb,'insertRun',() => { reached = true; });
    } else {
      const write = rozDb[point];
      t.mock.method(rozDb,point,(...args: unknown[]) => {
        Reflect.apply(write, rozDb, args);
        reached = true;
        throw new Error('simulated storage failure');
      });
    }
    await probe(id);
    assert.ok(reached);
    assert.equal(db.inTransaction,false);
    assert.equal(rozService.task(owner,id).revision,original.revision);
    assert.deepEqual(runs(),[]);
    assert.equal(db.prepare('SELECT count(*) FROM roz_sensor_events').pluck().get(),0);
    assert.deepEqual(state(id).recent,[]);
    assert.equal(state(id).cursor,null);
    assert.equal(state(id).alerted,false);
    assert.equal(db.prepare("SELECT count(*) FROM roz_timeline_entries WHERE role='issue'").pluck().get(),0);
    assert.ok(rozService.task(owner,id).nextCheck! <= Date.now());
  });
}

test('a failed second page does not skip events; replay, restart, subscription and deletion keep their boundaries',async () => {
  const id = create();
  const script = (fail = false) => ({ command:[process.execPath,'-e',`
    const {cursor,maxEvents}=JSON.parse(require('fs').readFileSync(0,'utf8'));
    const offset=cursor?.offset??0;
    if(${fail}){console.log(JSON.stringify({v:1,status:'error',code:'INCOMPLETE'}));process.exitCode=2;}
    else {
      const events=Array.from({length:Math.min(maxEvents,40-offset)},(_,i)=>({eventKey:String(offset+i),type:'item',data:{}}));
      console.log(JSON.stringify({v:1,status:'change',cursor:{offset:offset+events.length},events}));
    }`] });
  await bind(id,script());
  await probe(id);
  const [run] = rozDb.listEligibleRuns();
  assert.ok(sensorSnapshotIntact(run.id,run.input));
  assert.ok(!sensorSnapshotIntact(run.id,'{}'));
  assert.equal(JSON.parse(run.input).task.sensorBound,true);
  assert.throws(() => reportResult(run,'fake',{outcome:'completed',summary:'done'}),/subscriptions/);
  assert.equal(rozService.task(owner,id).status,'running');
  consume();
  await bind(id,script(true));
  await probe(id);
  assert.equal(state(id).cursor.offset,32);
  await bind(id,script());
  await probe(id);
  assert.deepEqual(runs().map(page => page.length),[32,8]);
  consume();
  await bind(id,null);
  await bind(id,script());
  await probe(id);
  assert.equal(state(id).recent[0].reason,'all_duplicates');
  await change(id,{action:'stop'});
  assert.equal(rozService.detail(owner,id).sensor?.recent.length,1);
  await change(id,{action:'delete'});
  const db=getConnection();
  db.transaction(() => {
    rozDb.completeTaskDeletion(owner,id);
    rozDb.deleteTaskRuns(owner,id);
  })();
  assert.equal(db.prepare('SELECT count(*) FROM roz_sensor_events').pluck().get(),0);
  assert.equal(state(id),null);
  assert.deepEqual(db.pragma('foreign_key_check'),[]);
});

test('probe limits, spawn errors and timeout reclaim a TERM-resistant descendant', async t => {
  const cwd = mkdtempSync(path.join(process.env.HOME!, 'probe-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const run = (command: string[]) => runProbe({command,timeoutSec:1},cwd,new Date().toISOString(),null,new AbortController().signal);
  assert.equal((await run(['/not/a/probe'])).result.status,'error');
  for(const [stream,n] of [['stdout',131073],['stderr',8193]] as const) {
    const result = await run([process.execPath,'-e',`process.${stream}.write('x'.repeat(${n}));`]);
    assert.equal(result.result.reason,stream.toUpperCase()+'_LIMIT');
  }
  if (process.platform === 'win32') return;
  const child = "process.on('SIGTERM',()=>{}); require('fs').writeFileSync('child',String(process.pid));setInterval(()=>{},500);";
  const result = await run([process.execPath,'-e',`require('child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{stdio:'ignore'});`]);
  assert.equal(result.result.reason,'TIMEOUT');
  const pid = Number(readFileSync(path.join(cwd,'child'),'utf8'));
  await new Promise(resolve => setTimeout(resolve,100));
  assert.throws(() => process.kill(pid,0),{code:'ESRCH'});
});

test('unmodified branch_sensor module sees A, A, B, A with a new baseline after rebind', async t => {
  const cwd = mkdtempSync(path.join(process.env.HOME!, 'repo-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const git = (...args:string[]) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.org',...args],
    {cwd,encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  git('commit','--allow-empty','-qm','A');
  const a = git('rev-parse','HEAD');
  writeFileSync(path.join(cwd,'branch_sensor.py'),`import json, subprocess, sys, uuid

try:
    req = json.load(sys.stdin)
    if req["v"] != 1 or req["maxEvents"] < 1:
        raise ValueError()
    old = req["cursor"]
    head = subprocess.check_output(
        ["git", "rev-parse", "--verify", "refs/heads/main^{commit}"],
        text=True, timeout=10, shell=False
    ).strip()
    epoch = old["epoch"] if old is not None else uuid.uuid4().hex
    seq = old["seq"] if old is not None else 0
    if old is None or old["head"] == head:
        result = {"status": "noop", "reason": "baseline" if old is None else "unchanged"}
    else:
        seq += 1
        result = {"status": "change", "events": [{
            "eventKey": f"main:{epoch}:{seq}:{head}", "entityKey": "main",
            "type": "git.ref.changed", "data": {"before": old["head"], "after": head}
        }]}
    print(json.dumps({"v": 1, "cursor": {"epoch": epoch, "head": head, "seq": seq}, **result}))
except Exception:
    print(json.dumps({"v": 1, "status": "error", "code": "READ_FAILED"}))
    sys.exit(2)
`);
  const id = create();
  const sensor = {command:['python3','-m','branch_sensor'],cwd};
  await bind(id,sensor);
  for(const expected of [0,0]) {
    await probe(id);
    assert.equal(runs().length,expected);
    assert.equal(state(id).cursor.head,a);
  }
  const baseline = state(id).cursor;
  git('commit','--allow-empty','-qm','B');
  const b = git('rev-parse','HEAD');
  await probe(id);
  assert.equal(runs().length,1);
  const repeat = await runProbe(sensor,cwd,new Date().toISOString(),baseline,new AbortController().signal);
  assert.ok(repeat.result.status === 'change');
  assert.deepEqual(repeat.result.events,runs()[0]);
  consume();
  git('update-ref','refs/heads/main',a);
  await probe(id);
  assert.deepEqual(runs().map(page => page[0].data),[{before:a,after:b},{before:b,after:a}]);
  consume();
  await bind(id,null);
  await bind(id,sensor);
  await probe(id);
  assert.notEqual(state(id).cursor.epoch,baseline.epoch);
  git('update-ref','refs/heads/main',b);
  await probe(id);
  assert.equal(runs().length,3);
});

test('real session recovery preserves the original run, report association and batch; no history fails closed', async () => {
  const { sessionControlDb, sessionsDb, findActiveRozContext } = await import('@/modules/database/index.js');
  const { sessionControlService } = await import('@/modules/session-control/index.js');
  const { resumeRozRun } = await import('../roz-session.js');
  const db = getConnection();
  for (const mode of ['resume', 'no-history', 'missing-batch']) {
    const id = create();
    await bind(id,config(batch(event(mode))));
    await probe(id);
    const run = rozDb.listEligibleRuns().find(row => row.task === id)!;
    const session = randomUUID();
    const cwd = process.env.HOME!;
    sessionsDb.createAppSession(session, 'pi', cwd);
    sessionsDb.assignProviderSessionId(session, 'native-' + session);
    const original = sessionControlService.enqueue(owner,session,run.input);
    sessionControlDb.transition(original.submissionId,['queued'],'failed',null,'interrupted');
    db.prepare('UPDATE roz_sessions SET session_id=?,cwd=? WHERE id=?').run(session,cwd,run.rozSessionId);
    db.prepare(`UPDATE roz_runs SET session_id=?,submission_id=?,state='active',reporting_mode='tools' WHERE id=?`)
      .run(session,original.submissionId,run.id);
    if (mode === 'missing-batch') db.prepare("UPDATE roz_runs SET input=json_remove(input,'$.sensorBatch') WHERE id=?").run(run.id);
    resumeRozRun(session,'resume the original check',mode !== 'no-history');
    const detail = rozService.detail(owner,id);
    assert.equal(detail.runCount,1);
    assert.equal(detail.runs[0].id,run.id);
    assert.deepEqual(rozDb.sensorKeys(run.id),[mode]);
    if (mode !== 'resume') {
      assert.equal(detail.runs[0].state,'interrupted');
      assert.equal(detail.task.status,'interrupted');
      continue;
    }
    const submission = detail.runs[0].submission;
    assert.notEqual(submission,original.submissionId);
    sessionControlDb.transition(submission,['queued'],'running');
    for (const turnScoped of [true,false]) {
      const current = findActiveRozContext(cwd,session,submission,turnScoped);
      assert.ok(current?.context);
      const context = JSON.parse(current.context);
      assert.equal(context.restartInstruction,'resume the original check');
      assert.deepEqual(context.sensorBatch,JSON.parse(run.input).sensorBatch);
    }
  }
});

test('global pause cancels an in-flight probe, preserves history and resumes at the next cron point', async () => {
  const id = create();
  await bind(id, config(noop));
  await probe(id);
  await bind(id, config(error,100));
  due(id);
  queueDueChecks();
  assert.ok(state(id).lease);
  rozService.saveSettings(owner, { paused:true });
  assert.equal(state(id).lease,null);
  await drainSensors();
  assert.equal(nextSensorTime(),undefined);
  rozService.saveSettings(owner,{ paused:false });
  assert.ok(nextSensorTime()! > Date.now());
  assert.equal(state(id).recent.length,1);
  assert.equal(state(id).failures,0);
  assert.deepEqual(state(id).cursor,noop.cursor);
});
