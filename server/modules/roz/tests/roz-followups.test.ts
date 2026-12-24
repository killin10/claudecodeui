import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, afterEach, test } from 'node:test';

import express from 'express';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  rozDb,
  sessionsDb,
  sessionControlDb,
} from '@/modules/database/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'roz-followups-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
const { connectedClients } = await import('@/modules/websocket/index.js');
const { sessionControlService } = await import('@/modules/session-control/index.js');
const { rozService, runCommittedTransaction, parseRozRunInput } = await import('../roz.service.js');
const { reportResult } = await import('../roz-results.js');
const { mainTaskContext } = await import('../roz-events.js');
const { handleRozMcpJsonRpc: rpc, requiredRozTools } = await import('../roz-mcp.js');
const { followups } = await import('../roz-followups.service.js');
await initializeDatabase();
const db = getConnection();
assert.equal(db.name, process.env.DATABASE_PATH);
db.exec("INSERT INTO users(username,password_hash) VALUES ('one','unused'), ('two','unused')");
rozService.settings(1);
beforeEach(() => {
  delete process.env.ROZ_FOLLOWUPS_MODE;
  db.exec('SAVEPOINT fixture');
});
afterEach(() => {
  db.exec('ROLLBACK TO fixture; RELEASE fixture');
});
after(async () => {
  closeConnection();
  await rm(root, { recursive: true, force: true });
});

const day = 86400000;
const decision = { title: 'Worktree B', point: 'Clean up after acceptance?' };
const message = (body = 'Which one?') => ({
  requestId: randomUUID(),
  ...decision,
  anchor: { kind: 'main_message', ref: String(rozDb.insertMessage(1, '', 'user', body)) },
});
const change = (id: number, version: number, action: string) =>
  followups.change(1, id, { requestId: randomUUID(), version, action });
const selection = { model: 'test', provider: 'pi' as const, effort: '', permissionMode: 'default' };
function start(extra = {}) {
  const { id } = rozService.create(1, selection, {
    title: 'Design',
    requirement: 'Compare',
    criteria: 'Done',
    requiresApproval: false,
    ...extra,
  });
  const run = rozDb.listEligibleRuns().find((r) => r.task === id);
  assert.ok(run);
  const token = randomBytes(32).toString('hex');
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, token, 'tools'));
  rozDb.markTaskRunningIfQueued(id);
  return { ...run, state: 'active' as const, token };
}
function deliver(run = start(), candidate: unknown = decision) {
  return runCommittedTransaction(() =>
    reportResult(run, randomUUID(), {
      outcome: 'completed',
      summary: 'Delivered',
      artifacts: [],
      decision: candidate,
    }),
  );
}

test('receipts, owner isolation, same anchor, CAS, expiry and rollback notifications', (t) => {
  const frames: string[] = [];
  const client = { userId: 1, readyState: 1, send: (frame: string) => frames.push(frame) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  const input = message();
  assert.throws(() =>
    runCommittedTransaction(() => {
      followups.create(1, input);
      throw Error('rollback');
    }),
  );
  assert.equal(frames.length, 0);
  const first = followups.create(1, input);
  assert.deepEqual(followups.create(1, input), first);
  assert.throws(() => followups.create(1, { ...input, title: 'Changed' }), { statusCode: 409 });
  assert.equal(followups.create(1, { ...input, requestId: randomUUID() }).effect, 'existing');
  assert.equal(frames.length, 1);
  assert.equal(JSON.parse(frames[0]).kind, 'roz_followups_changed');
  assert.ok(!frames[0].includes(input.point));
  assert.throws(() => followups.create(2, input), { statusCode: 404 });
  assert.throws(() => followups.source(2, first.id), { statusCode: 404 });
  assert.throws(() => followups.change(2, first.id, { requestId: 'x', action: 'close', version: 1 }), {
    statusCode: 404,
  });
  change(first.id, 1, 'snooze');
  assert.throws(() => change(first.id, 1, 'close'), { statusCode: 409 });
  const item = followups.list(1).items[0];
  assert.equal(item.snoozedUntil, item.updatedAt + day);
  assert.equal(item.state, 'snoozed');
  assert.equal(mainTaskContext(1, '').workingMemory, undefined);
  db.prepare('UPDATE roz_followups SET snoozed_until=?').run(Date.now() - 1);
  assert.equal(followups.list(1).items[0].state, 'open');
  change(first.id, 2, 'close');
  assert.throws(() => followups.create(1, { ...input, requestId: randomUUID() }), { statusCode: 409 });
  change(first.id, 3, 'reopen');
  change(first.id, 4, 'snooze');
  change(first.id, 5, 'resume');
  change(first.id, 6, 'close');
  db.prepare('UPDATE roz_followups SET closed_at=?').run(Date.now() - 8 * day);
  followups.create(1, message());
  assert.equal(db.prepare('SELECT count(*) FROM roz_followups').pluck().get(), 1);
});

test('bounded untrusted data, hard capacity, stale suppression and legacy context stripping', () => {
  for (let n = 0; n < 20; n++) followups.create(1, { ...message(), title: '📕'.repeat(45), point: '中'.repeat(159) });
  assert.throws(() => followups.create(1, message()), { code: 'capacity' });
  const { workingMemory } = mainTaskContext(1, '');
  assert.ok(workingMemory?.length && workingMemory.length <= 3);
  const serialized = JSON.stringify({ workingMemory });
  assert.ok(Array.from(serialized).length <= 360 && Buffer.byteLength(serialized) <= 768);
  for (const i of workingMemory) assert.ok(Array.from(i.title).length <= 24 && Array.from(i.point).length <= 48);
  db.prepare('UPDATE roz_followups SET updated_at=?').run(Date.now() - 14 * day);
  assert.equal(mainTaskContext(1, '').workingMemory, undefined);
  assert.ok(!('workingMemory' in parseRozRunInput(JSON.stringify({ task: { id: 't' }, workingMemory }))));
  process.env.ROZ_FOLLOWUPS_MODE = 'off';
  assert.equal(followups.list(1).items.length, 0);
  assert.throws(() => followups.create(1, message()));
});

test('manual by default; automatic candidates require eligible final reports and never duplicate a title', () => {
  deliver();
  assert.equal(followups.list(1).mode, 'manual');
  assert.equal(followups.list(1).items.length, 0);
  process.env.ROZ_FOLLOWUPS_MODE = 'auto';
  for (const bad of [
    null,
    [],
    { ...decision, extra: true },
    { ...decision, title: 'Bearer secret' },
    { ...decision, point: 'x'.repeat(161) },
  ]) {
    assert.equal(deliver(start(), bad).status, 'completed');
  }
  assert.equal(deliver(start({ requiresApproval: true })).status, 'waiting');
  const stale = start();
  rozService.reply(1, stale.task, { body: 'Later', revision: stale.revision });
  deliver(stale);
  assert.equal(followups.list(1).items.length, 0);
  const run = start();
  const receipt = deliver(run);
  assert.equal(receipt.followupEffect, 'created');
  deliver(start(), { ...decision, title: 'WORKTREE  B' });
  assert.equal(followups.list(1).items.length, 1);
  const item = followups.list(1).items[0];
  assert.equal(item.source.href, '/roz#roz-event-' + receipt.eventId);
  assert.equal(mainTaskContext(1, '[B](' + item.source.href + ')').workingMemory, undefined);
  assert.equal(mainTaskContext(1, '').workingMemory?.length, 1);
  rozDb.markTaskDeleting(run.task, Date.now());
  assert.equal(followups.list(1).items[0].source.available, false);
  rozDb.completeTaskDeletion(1, run.task);
  assert.equal(followups.list(1).items[0].source.available, false);
  assert.throws(() => followups.source(1, item.id), { statusCode: 404 });
  assert.equal(mainTaskContext(1, '').workingMemory, undefined);
  for (let n = 0; n < 6; n++) followups.create(1, { ...message(), title: 'new ' + n });
  deliver(start(), { ...decision, title: 'Overflow' });
  assert.equal(followups.list(1).items.length, 7);
});

test('eligible executor only: reject triggers, stale revisions, review, late callbacks, and local constraint failure', () => {
  process.env.ROZ_FOLLOWUPS_MODE = 'auto';
  const run = start();
  const task = rozService.task(1, run.task);
  for (const invalid of [
    { revision: run.revision - 1 },
    { role: 'reviewer' as const },
    { state: 'succeeded' as const },
    { scheduledFor: '2026-12-12' },
  ]) {
    assert.equal(followups.capture({ ...run, ...invalid }, task, 1, decision), 'skipped');
  }
  for (const patch of [
    { question: 'Proceed?' },
    { questionId: 'pending' },
    { approval: 1 },
    { deletion: 1 },
    { trackingCron: '@daily' },
    { deadline: 123 },
  ]) {
    assert.equal(followups.capture(run, { ...task, ...patch }, 1, decision), 'skipped');
  }
  db.prepare("INSERT INTO roz_triggers (id,owner,task_id,kind,enabled) VALUES ('old',1,?,'once',0)").run(run.task);
  assert.equal(deliver(run).followupEffect, 'skipped');
  const conflict = start();
  const original = rozDb.insertFollowup;
  rozDb.insertFollowup = (...input) => {
    original(...input);
    throw Object.assign(Error('constraint'), { code: 'SQLITE_CONSTRAINT_UNIQUE' });
  };
  try {
    const result = deliver(conflict);
    assert.equal(result.followupEffect, 'skipped');
    assert.equal(result.status, 'completed');
    assert.equal(followups.list(1).items.length, 0);
    assert.equal(rozDb.listRawTaskEvents(1, 0).at(-1)?.id, result.eventId);
  } finally {
    rozDb.insertFollowup = original;
  }
});

test('duplicate and absent native text require selection; live main tools read only their owner and current binding', async () => {
  const session = 'main-session';
  const binding = rozService.ensureRozSession(1, '', selection);
  sessionsDb.createAppSession(session, selection.provider, root);
  sessionsDb.assignOwner(session, 1);
  db.prepare('UPDATE roz_sessions SET session_id=? WHERE id=?').run(session, binding);
  const native = (body: string) => {
    const input = message(body);
    const { submissionId } = sessionControlService.enqueue(1, session, body, { allowRoz: true });
    sessionControlDb.transition(submissionId, ['queued'], 'running');
    const capability = randomBytes(32).toString('hex');
    const id = randomUUID();
    rozDb.insertActiveMainRun({
      ...selection,
      id,
      owner: 1,
      revision: Number(input.anchor.ref),
      session,
      rozSessionId: binding,
      submission: submissionId,
      capability,
      input: '{}',
    });
    const answer = rozDb.insertMessage(1, '', 'assistant', 'Answer ' + id, '', id);
    return { id, input, submissionId, capability, answer };
  };
  const first = native('Repeated');
  const args = { role: 'user', body: 'Repeated', session };
  assert.equal(followups.resolve(1, args).exact, true);
  assert.throws(() => followups.resolve(2, args), { statusCode: 404 });
  assert.equal(followups.resolve(1, { ...args, body: 'Fragment' }).exact, false);
  assert.equal(
    followups.resolve(1, { ...args, role: 'assistant', body: 'Answer ' + first.id }).candidates[0].anchor.ref,
    String(first.answer),
  );
  const { id } = followups.create(1, first.input);
  const call = async (name: string, params = {}) =>
    (await rpc(first.capability, { id: 1, method: 'tools/call', params: { name, arguments: params } })).payload?.result;
  const response = await call('read_followup', { id });
  assert.ok(response?.content && JSON.stringify(response.content).includes('Repeated'));
  assert.ok((await call('list_followups'))?.content);
  assert.equal((await call('read_followup', { id, owner: 2 }))?.isError, true);
  assert.equal((await call('close_followup', { id }))?.isError, true);
  assert.equal(mainTaskContext(1, '[Test](/roz?followupSource=' + id + ')').workingMemory, undefined);
  rozDb.settleActiveRun(first.id, 'succeeded', '');
  sessionControlDb.transition(first.submissionId, ['running'], 'succeeded');
  native('Repeated');
  assert.equal(followups.resolve(1, args).exact, false);
  assert.equal(followups.resolve(1, args).candidates.length, 2);
  assert.equal(
    followups.resolve(1, { ...args, submissionId: first.submissionId }).candidates[0].anchor.ref,
    first.input.anchor.ref,
  );
  assert.equal((await rpc(first.capability, { id: 1, method: 'tools/list' })).status, 401);
});

test('single-segment routes and commands are not file paths in either capture mode', () => {
  const title = 'Sensor v1 与 /schedules 收敛';
  const point = '要不要收敛并下线 /schedules？';
  const manual = followups.create(1, { ...message(), title, point });
  assert.equal(followups.list(1).items.find((row) => row.id === manual.id)?.point, point);
  process.env.ROZ_FOLLOWUPS_MODE = 'auto';
  assert.equal(deliver(start(), { title: 'Discuss /btw', point: '在 /roz 里直接处理吗？' }).followupEffect, 'created');
  for (const path of [
    '/private/path',
    '~/secret',
    './config',
    '../private',
    'C:\\keys',
    'D:/secret',
    '\\\\host\\share',
  ]) {
    assert.throws(() => followups.create(1, { ...message(), title: 'Check ' + path }), { statusCode: 400 });
    assert.equal(deliver(start(), { title: 'Ignore', point: path }).followupEffect, 'skipped');
  }
  assert.equal(followups.list(1).items.length, 2);
});

test('short fresh items cap at three; snooze restore cannot extend beyond tomorrow', () => {
  const items = Array.from({ length: 5 }, () => followups.create(1, message()));
  const workingMemory = mainTaskContext(1, '').workingMemory;
  assert.equal(workingMemory?.length, 3);
  const { id } = items[0];
  change(id, 1, 'snooze');
  const until = followups.list(1).items.find((i) => i.id === id)?.snoozedUntil;
  change(id, 2, 'close');
  const request = { requestId: randomUUID(), version: 3, action: 'reopen', until };
  assert.throws(() => followups.change(1, id, { ...request, until: Date.now() + 2 * day }), { statusCode: 400 });
  followups.change(1, id, request);
  assert.equal(followups.list(1).items.find((i) => i.id === id)?.snoozedUntil, until);
  for (const value of [
    'token=ABC',
    'https://example.test',
    't\u0000est',
    'ghp_not_saved',
    '/private/path',
    'ok\nBAD',
  ]) {
    assert.throws(() => followups.create(1, { ...message(), point: value }), { statusCode: 400 });
  }
  assert.equal(
    db.prepare("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND tbl_name='roz_followups'").pluck().get(),
    0,
  );
});

test('REST rejects invalid owners, unsupported anchors and concurrent stale edits', async (t) => {
  const { rozRouter } = await import('../roz.routes.js');
  const app = express();
  app.use(
    express.json(),
    (req, _res, next) => {
      if (req.headers.owner) Object.assign(req, { user: { id: Number(req.headers.owner) } });
      next();
    },
    rozRouter(),
  );
  app.use(((err, _req, res, _next) =>
    res.status(err.statusCode ?? 500).json({ error: err.code })) as express.ErrorRequestHandler);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    server.close();
  });
  const call = (suffix = '', method = 'GET', body?: unknown, owner = '1') =>
    fetch('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/followups' + suffix, {
      method,
      headers: { owner, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await call('', 'GET', undefined, '')).status, 401);
  const input = message();
  assert.equal((await call('', 'POST', { ...input, anchor: { kind: 'main_message', ref: '01' } })).status, 400);
  assert.equal((await call('', 'POST', { ...input, owner: 2 })).status, 400);
  const { id } = (await (await call('', 'POST', input)).json()) as { id: number };
  assert.equal((await call('/' + id + '/source')).status, 200);
  assert.equal((await call('/' + id + '/source', 'GET', undefined, '2')).status, 404);
  const results = await Promise.all(
    ['snooze', 'close'].map((action) => call('/' + id, 'PATCH', { requestId: randomUUID(), version: 1, action })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
});

test('executor cannot enumerate or read arbitrary Follow-ups, including by guessing a valid id', async () => {
  const { id } = followups.create(1, message());
  const run = start();
  const session = run.rozSessionId;
  sessionsDb.createAppSession(session, run.provider, root);
  sessionsDb.assignOwner(session, 1);
  db.prepare('UPDATE roz_sessions SET session_id=? WHERE id=?').run(session, session);
  const { submissionId } = sessionControlService.enqueue(1, session, run.input, { allowRoz: true });
  sessionControlDb.transition(submissionId, ['queued'], 'running');
  rozDb.setRunSession(run.id, session);
  rozDb.setRunSubmission(run.id, submissionId);
  assert.ok(requiredRozTools('').includes('list_followups'));
  assert.ok(!requiredRozTools(run.task, true).includes('read_followup'));
  for (const name of ['read_followup', 'list_followups']) {
    const result = await rpc(run.token, {
      id: 1,
      method: 'tools/call',
      params: { name, arguments: name === 'read_followup' ? { id } : {} },
    });
    assert.equal(result.payload?.result?.isError, true);
  }
});
