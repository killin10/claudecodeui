import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, afterEach, test } from 'node:test';

import express from 'express';

import {
  findActiveRozContext,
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
const { resetDigestRuntimeState } = await import('../roz-digest.service.js');
await initializeDatabase();
const db = getConnection();
assert.equal(db.name, process.env.DATABASE_PATH);
db.exec("INSERT INTO users(username,password_hash) VALUES ('one','unused'), ('two','unused')");
rozService.settings(1);
beforeEach(() => {
  delete process.env.ROZ_FOLLOWUPS_MODE;
  resetDigestRuntimeState();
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

const refined = { title: '多工作区并行开发与合入顺序', point: '任务同时完成时，确认两个分支应该按什么顺序合入。' };
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function deferredDraft() {
  let resolve!: (output: string) => void;
  const promise = new Promise<string>(done => { resolve = done; });
  return { promise, resolve };
}

function configureDigest(enabled = true, model = 'light') {
  rozDb.saveSettingsJson(1, JSON.stringify({ digest: { enabled, model, provider: 'pi' } }));
}

test('one-click capture returns before the draft and only refines a new committed item once', async (t) => {
  configureDigest();
  const frames: string[] = [];
  const client = { userId: 1, readyState: 1, send: (frame: string) => frames.push(frame) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  message('Older question');
  message('Which branch goes first? Bearer private-value');
  rozDb.insertMessage(2, '', 'user', 'Other owner');
  const ref = String(rozDb.insertMessage(1, '', 'assistant', 'Actual answer\npassword=hidden\n' + '文'.repeat(12000) + 'tail'));
  message('Newer question');
  const input = { ...decision, requestId: randomUUID(), anchor: { kind: 'main_message', ref }, refine: true };
  const pending = deferredDraft();
  const draft = t.mock.fn(async (_settings: { model: string }, _prompt: string) => pending.promise);
  const io = { draft, timeoutMs: 2000 };
  assert.throws(() => runCommittedTransaction(() => {
    followups.create(1, input, io);
    throw Error('rollback');
  }), /rollback/);
  const ack = followups.create(1, input, io);
  assert.deepEqual(followups.create(1, input, io), ack);
  assert.equal(followups.create(1, { ...input, requestId: randomUUID() }, io).effect, 'existing');
  assert.equal(followups.list(1).items[0].refining, true);
  assert.equal(draft.mock.callCount(), 0);
  assert.equal(frames.length, 1);
  await tick();
  assert.equal(draft.mock.callCount(), 1);
  const [settings, prompt] = draft.mock.calls[0].arguments;
  assert.equal(settings.model, 'light');
  assert.match(prompt, /Which branch goes first/);
  assert.match(prompt, /Actual answer/);
  assert.doesNotMatch(prompt, /private-value|hidden|tail|Other owner|Older question|Newer question/);
  assert.ok(prompt.length < 10000);
  pending.resolve(JSON.stringify(refined));
  await tick();
  const row = followups.list(1).items[0];
  assert.equal(row.title, refined.title);
  assert.equal(row.point, refined.point);
  assert.equal(row.version, 2);
  assert.ok(!row.refining);
  assert.equal(frames.length, 2);
  assert.equal(JSON.parse(frames[1]).version, 2);
  assert.ok(!frames[1].includes(refined.title));
});

test('ordinary Basic terminology is safe in web, edit and MCP text, unlike credentials', () => {
  const { id } = followups.create(1, { ...message(), title: 'Basic auth setup', point: 'Check basic config' });
  followups.change(1, id, {
    requestId: randomUUID(), version: 1, action: 'edit', title: 'Basic layout', point: 'Review basic config',
  });
  assert.equal(followups.list(1).items[0].title, 'Basic layout');
  assert.equal(followups.createTool(1, { title: 'Basic auth setup' }).status, 'created');
  for (const point of ['cookie=private', 'Authorization: Basic abc', 'Basic dTpw', 'Basic dXNlcjpwYXNzd29yZA==']) {
    assert.throws(() => followups.create(1, { ...message(), point }), { code: 'invalid_followup' });
  }
});

test('a single JSON fence is accepted without stripping surrounding commentary or hiding unsafe content', async () => {
  configureDigest();
  const json = JSON.stringify(refined);
  for (const [output, valid] of [
    ['```json\n' + json + '\n```', true],
    ['  ```\r\n' + json + '\r\n```  ', true],
    ['Here you go:\n```json\n' + json + '\n```', false],
    ['```json\n' + JSON.stringify({ ...refined, point: 'cookie=private' }) + '\n```', false],
  ] as const) {
    const { id } = followups.create(1, { ...message(), refine: true }, { draft: async () => output, timeoutMs: 2000 });
    await tick();
    const row = followups.list(1).items.find(i => i.id === id)!;
    assert.equal(row.title, valid ? refined.title : decision.title);
    assert.equal(row.version, valid ? 2 : 1);
    assert.ok(!row.refining);
  }
});

test('the prompt targets 10–24 characters but concise Chinese and longer English topics are valid', async () => {
  configureDigest();
  for (const title of ['工作区清理策略', 'Parallel worktree merge order', 'Basic auth setup']) {
    const { id } = followups.create(1, { ...message(), refine: true }, {
      draft: async () => JSON.stringify({ title, point: refined.point }), timeoutMs: 2000,
    });
    await tick();
    assert.equal(followups.list(1).items.find(i => i.id === id)?.title, title);
  }
});

test('delivery uses its task question, never an unrelated main turn or explicit creation', async (t) => {
  const run = start();
  configureDigest();
  rozDb.insertMessage(1, run.task, 'user', 'Latest task question');
  message('Main question');
  const ref = String(rozDb.insertTaskEventMessage(run, 'delivery', 'Task answer', Date.now()));
  const draft = t.mock.fn(async (_settings: unknown, _prompt: string) => JSON.stringify(refined));
  const io = { draft, timeoutMs: 2000 };
  followups.createTool(1, { title: 'Explicit MCP', question: 'Explicit point' });
  followups.create(1, message('Manually reviewed'), io);
  followups.create(1, { ...decision, requestId: randomUUID(), anchor: { kind: 'task_delivery', ref }, refine: true }, io);
  await tick();
  assert.equal(draft.mock.callCount(), 1);
  const prompt = draft.mock.calls[0].arguments[1];
  assert.match(prompt, /Latest task question/);
  assert.match(prompt, /Task answer/);
  assert.doesNotMatch(prompt, /Main question|Manually reviewed/);
  assert.deepEqual(followups.list(1).items.map(i => i.title).sort(), ['Explicit MCP', decision.title, refined.title].sort());
});

test('a manual edit, snooze or close wins over a late draft, including after reopening', async () => {
  configureDigest();
  for (const action of ['edit', 'snooze', 'close']) {
    const pending = deferredDraft();
    const input = { ...message(), refine: true };
    const { id } = followups.create(1, input, { draft: () => pending.promise, timeoutMs: 2000 });
    await tick();
    followups.change(1, id, {
      action, requestId: randomUUID(), version: 1,
      ...(action === 'edit' && { title: 'Human', point: 'Keep this' }),
    });
    if (action === 'close') change(id, 2, 'reopen');
    pending.resolve(JSON.stringify(refined));
    await tick();
    const row = followups.list(1).items.find(i => i.id === id)!;
    assert.equal(row.version, action === 'close' ? 3 : 2);
    assert.equal(row.title, action === 'edit' ? 'Human' : decision.title);
    assert.equal(row.point, action === 'edit' ? 'Keep this' : decision.point);
    assert.ok(!row.refining);
    assert.equal(followups.create(1, { ...input, requestId: randomUUID() }).effect, 'existing');
    assert.ok(!followups.list(1).items.find(i => i.id === id)?.refining);
  }
});

test('refinement uses the auxiliary model even when summaries are off and ignores their changes', async () => {
  const auxiliary = { provider:'pi', model:'new/light', effort:'medium' };
  const configure = (enabled: boolean) => rozDb.saveSettingsJson(1, JSON.stringify({
    digest:{ enabled, model:'legacy' }, auxiliary,
  }));
  configure(false);
  followups.create(1, { ...message(), refine:true }, {
    draft: async selection => {
      assert.deepEqual(selection, auxiliary);
      configure(true);
      return JSON.stringify(refined);
    }, timeoutMs:2000,
  });
  await tick();
  assert.equal(followups.list(1).items[0].title, refined.title);
});

test('unconfigured, failed, invalid, unsafe and timed-out drafts leave no pending state or data change', async () => {
  let calls = 0;
  for (const auxiliary of [{provider:'pi', model:''}, {provider:'codex', model:'light'}]) {
    rozDb.saveSettingsJson(1, JSON.stringify({ digest:{ enabled:true, model:'old' }, auxiliary }));
    followups.create(1, { ...message(), refine: true }, { draft: async () => { calls++; return ''; }, timeoutMs: 100 });
    await tick();
    assert.equal(calls, 0);
  }
  configureDigest();
  for (const output of [null, 'not json', { ...refined, other: 1 }, { ...refined, point: 'cookie=private' }, { ...refined, title: '文'.repeat(49) },
    { ...refined, point: 'token=abc' }, { ...refined, point: 'sk-private' }, { ...refined, point: 'x '.repeat(100) }]) {
    followups.create(1, { ...message(), refine: true }, {
      draft: async () => {
        calls++;
        if (!output) throw Error('offline');
        return typeof output === 'string' ? output : JSON.stringify(output);
      },
      timeoutMs: 2000,
    });
    await tick();
  }
  assert.equal(calls, 8);
  const late = deferredDraft();
  let signal: AbortSignal | undefined;
  followups.create(1, { ...message(), refine: true }, {
    draft: (_settings, _prompt, abort) => { signal = abort; return late.promise; }, timeoutMs: 1,
  });
  await tick();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(signal?.aborted);
  assert.ok(followups.list(1).items.every(i => !i.refining && i.version === 1));
  late.resolve(JSON.stringify(refined));
  await tick();
  assert.ok(followups.list(1).items.every(i => i.title === decision.title && i.point === decision.point));
});

test('REST edit is owner-scoped, validated, idempotent and preserves snooze', async () => {
  const { id } = followups.create(1, message());
  change(id, 1, 'snooze');
  const before = followups.list(1).items[0];
  const input = { ...refined, version: 2, requestId: randomUUID(), action: 'edit' };
  for (const bad of [{ title: ' ' }, { point: '' }, { title: '📘'.repeat(49) }, { point: '中'.repeat(161) },
    { point: 'Bearer private' }, { title: '/private/file?token=hidden' }, { until: Date.now() }, { requestId: '' }])
    await assert.rejects(followups.write(1, { ...input, ...bad }, id), { statusCode: 400 });
  await assert.rejects(followups.write(2, input, id), { statusCode: 404 });
  const ack = await followups.write(1, input, id);
  assert.equal(ack.version, 3);
  assert.deepEqual(await followups.write(1, input, id), ack);
  await assert.rejects(followups.write(1, { ...input, title: 'Different' }, id), { code: 'replayMismatch' });
  await assert.rejects(followups.write(1, { ...input, requestId: randomUUID() }, id), { code: 'stale_version' });
  const row = followups.list(1).items[0];
  assert.equal(row.title, refined.title);
  assert.equal(row.point, refined.point);
  assert.equal(row.snoozedUntil, before.snoozedUntil);
  assert.ok(row.updatedAt >= before.updatedAt);
  change(id, 3, 'close');
  await assert.rejects(followups.write(1, { ...input, requestId: randomUUID(), version: 4 }, id), { statusCode: 409 });
});

test('manual input checks owner and canonical links before deduplication; deletion leaves only safe context', () => {
  const { task } = start();
  sessionsDb.createAppSession('chat-1', 'pi', root);
  sessionsDb.assignOwner('chat-1', 1);
  sessionsDb.createAppSession('unowned', 'pi', root);
  const add = (title: string, sourceRef?: unknown, owner = 1) =>
    followups.createTool(owner, { title, sourceRef });
  const pure = add('  Ｐlan    A ');
  assert.equal(add('plan a').id, pure.id);
  assert.equal(add('plan a', undefined, 2).status, 'created');
  assert.equal(followups.list(1).items[0].anchor.kind, 'manual');
  assert.equal(followups.list(1).items[0].source.href, null);
  assert.equal(mainTaskContext(1, '').workingMemory?.[0].id, pure.id);
  for (const bad of ['https://evil/session/chat-1', '//evil', 'javascript:alert(1)', '/session/../chat-1',
    '/session/chat-1?x', '/session/%2fchat-1', '/roz/tasks/chat-1', 'missing', 'unowned', null, {}]) {
    assert.throws(() => add('plan a', bad), { code: 'invalid_source' });
  }
  for (const ref of [task, '/session/chat-1']) {
    assert.throws(() => add('foreign', ref, 2), { code: 'invalid_source' });
  }
  const linked = add('Review', '/roz/tasks/' + task);
  assert.equal(add('Other', task).id, linked.id);
  const chat = add('Check', 'chat-1');
  assert.equal(add('Again', '/session/chat-1').id, chat.id);
  assert.equal(followups.list(1).items.find(i => i.id === chat.id)?.source.href, '/session/chat-1');
  assert.equal(followups.source(1, linked.id).href, '/roz/tasks/' + task);
  assert.deepEqual(followups.readTool(1, 'list_followups', {}), followups.list(1).items);
  for (const { id } of [pure, linked, chat]) {
    const read = followups.readTool(1, 'read_followup', { id });
    assert.equal('excerpt' in read, id !== pure.id);
    assert.throws(() => followups.readTool(2, 'read_followup', { id }), { statusCode: 404 });
  }
  for (const { id } of [pure, linked, chat]) {
    change(id, 1, 'snooze');
    change(id, 2, 'resume');
    change(id, 3, 'close');
    change(id, 4, 'reopen');
  }
  rozDb.markTaskDeleting(task, Date.now());
  const deleted = followups.list(1).items.find(i => i.id === linked.id)!;
  assert.equal(deleted.source.href, null);
  assert.equal(deleted.source.excerpt, 'Design');
  assert.deepEqual(followups.readTool(1, 'read_followup', { id: linked.id }), deleted);
  assert.throws(() => add('Again', task), { code: 'invalid_source' });
  assert.throws(() => followups.source(1, linked.id), { statusCode: 404 });
});

test('MCP can replace closed task and session anchors without reviving old content or consuming unrelated undo', () => {
  const { task } = start();
  sessionsDb.createAppSession('chat-2', 'pi', root);
  sessionsDb.assignOwner('chat-2', 1);
  const live = followups.createTool(1, { title: 'Other' });
  for (const sourceRef of ['/roz/tasks/' + task, '/session/chat-2']) {
    const old = followups.createTool(1, { sourceRef, title: 'Old', question: 'Before?' });
    change(old.id, 1, 'close');
    const closed = rozDb.followupState(1, old.id);
    assert.ok(closed?.closed_at);
    assert.equal(followups.createTool(1, { sourceRef, title: 'OTHER' }).id, live.id);
    assert.deepEqual(rozDb.followupState(1, old.id), closed);
    const input = { sourceRef, title: 'New ' + old.source.kind, question: 'After?' };
    assert.throws(() => runCommittedTransaction(() => {
      followups.createTool(1, input);
      throw Error('rollback');
    }), /rollback/);
    assert.deepEqual(rozDb.followupState(1, old.id), closed);
    const next = followups.createTool(1, input);
    assert.equal(next.status, 'created');
    assert.notEqual(next.id, old.id);
    assert.equal(next.source.href, sourceRef);
    assert.equal(next.title, input.title);
    assert.equal(followups.list(1).items.find(i => i.id === next.id)?.point, input.question);
    assert.equal(rozDb.followupState(1, old.id), undefined);
    assert.throws(() => change(old.id, 2, 'reopen'), { statusCode: 404 });
    assert.equal(followups.createTool(1, input).id, next.id);
  }
});

test('a full list rejects source recreation without invalidating the previous close receipt', () => {
  const sourceRef = '/roz/tasks/' + start().task;
  const old = followups.createTool(1, { sourceRef, title: 'Old' });
  change(old.id, 1, 'close');
  const closed = rozDb.followupState(1, old.id);
  const live = Array.from({ length: 20 }, (_, n) => followups.createTool(1, { title: String(n) }));
  assert.throws(() => followups.createTool(1, { sourceRef, title: 'New' }), { code: 'capacity' });
  assert.deepEqual(rozDb.followupState(1, old.id), closed);
  change(live[0].id, 1, 'close');
  change(old.id, 2, 'reopen');
  assert.equal(followups.list(1).items.find(i => i.id === old.id)?.title, 'Old');
});

test('MCP retries, normalized titles and limits include snoozed items; only new items broadcast', (t) => {
  const frames: string[] = [];
  const client = { userId: 1, readyState: 1, send: (frame: string) => frames.push(frame) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  const input = { title: '  One  ', question: ' Why? ' };
  const ack = followups.createTool(1, input);
  assert.deepEqual(followups.createTool(1, input), { ...ack, status: 'existing' });
  assert.equal(frames.length, 1);
  assert.equal(JSON.parse(frames[0]).kind, 'roz_followups_changed');
  assert.equal(followups.list(1).items[0].point, 'Why?');
  assert.equal(ack.title, 'One');
  change(ack.id, 1, 'snooze');
  for (const bad of [{ title: ' ' }, { title: '📕'.repeat(49) }, { question: '中'.repeat(161) }, { question: 'token=abc' }])
    assert.throws(() => followups.createTool(1, { ...input, ...bad }), { code: 'invalid_followup' });
  for (let n = 1; n < 20; n++) followups.createTool(1, { title: String(n) });
  assert.equal(followups.createTool(1, { title: 'ONE' }).status, 'existing');
  assert.throws(() => followups.createTool(1, { title: 'Extra' }), { code: 'capacity' });
});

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
    const cwd = rozDb.getRozSessionForEnsure(1, binding)!.directory;
    return { id, input, submissionId, capability: findActiveRozContext(cwd, session, submissionId)!.capability, answer };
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
  assert.deepEqual(followups.source(1, id).native, { session, role: 'user', unique: true, truncated: false });
  assert.throws(() => followups.source(2, id), { statusCode: 404 });
  const answer = followups.create(1, { ...first.input, requestId: randomUUID(),
    anchor: { kind: 'main_message', ref: String(first.answer) } });
  assert.deepEqual(followups.source(1, answer.id).native, { session, role: 'assistant', unique: true, truncated: false });
  change(answer.id, 1, 'close');
  const call = async (name: string, params = {}) =>
    (await rpc(first.capability, { id: 1, method: 'tools/call', params: { name, arguments: params } })).payload?.result;
  const response = await call('read_followup', { id });
  assert.ok(response?.content && JSON.stringify(response.content).includes('Repeated'));
  assert.ok((await call('list_followups'))?.content);
  assert.equal((await call('read_followup', { id, owner: 2 }))?.isError, true);
  assert.equal((await call('close_followup', { id }))?.isError, true);
  assert.equal(mainTaskContext(1, '[Test](/roz?followupSource=' + id + ')').workingMemory, undefined);
  const tools = (await rpc(first.capability, { id: 1, method: 'tools/list' })).payload?.result?.tools as {name:string}[];
  assert.deepEqual(tools.map(t => t.name), requiredRozTools(''));
  assert.equal(tools.length, 17);
  assert.deepEqual(tools.filter(t => t.name.includes('followup')).map(t => t.name).sort(),
    ['create_followup', 'list_followups', 'read_followup']);
  const add = (args: object) => call('create_followup', args);
  const { task } = start();
  const sourceRef = '/roz/tasks/' + task;
  const result = async (args: object) => {
    const reply = await add(args);
    assert.ok(reply && !reply.isError);
    return JSON.parse((reply.content as { text: string }[])[0].text);
  };
  const linked = await result({ title: 'Check', question: 'Ship?', sourceRef });
  assert.equal(linked.status, 'created');
  assert.equal(linked.source.href, sourceRef);
  assert.equal(linked.title, 'Check');
  const same = await result({ title: 'Other', sourceRef: task });
  assert.equal(same.status, 'existing');
  assert.equal(same.id, linked.id);
  assert.equal((await result({ title: 'CHECK' })).id, linked.id);
  assert.equal((await result({ title: 'No link' })).source.href, null);
  for (const extra of [{ owner: 2 }, { sourceRef: 'https://evil' }, { action: 'close' }, { title: '' }])
    assert.equal((await add({ title: 'Skip', ...extra }))?.isError, true);
  process.env.ROZ_FOLLOWUPS_MODE = 'off';
  assert.equal((await add({ title: 'Off' }))?.isError, true);
  const disabled = (await rpc(first.capability, { id: 1, method: 'tools/list' })).payload!.result!.tools as { name: string }[];
  assert.deepEqual(disabled.map(t => t.name), requiredRozTools(''));
  assert.equal(disabled.length, 14);
  const { rozInstructions } = await import('../roz-report.js');
  assert.doesNotMatch(rozInstructions(''), /create_followup/);
  assert.ok(!disabled.some(t => t.name.includes('followup')));
  delete process.env.ROZ_FOLLOWUPS_MODE;
  assert.equal(followups.list(1).items.length, 3);
  for (const patch of ["kind='heartbeat'", "scheduled_for='2026-12-23'"]) {
    db.prepare('UPDATE roz_runs SET ' + patch + ' WHERE id=?').run(first.id);
    assert.equal((await rpc(first.capability, { id: 1, method: 'tools/list' })).status, 401);
    assert.equal(await add({ title: 'Denied' }), undefined);
    assert.equal(followups.list(1).items.length, 3);
    db.prepare("UPDATE roz_runs SET kind='main', scheduled_for=NULL WHERE id=?").run(first.id);
  }
  rozDb.settleActiveRun(first.id, 'succeeded', '');
  sessionControlDb.transition(first.submissionId, ['running'], 'succeeded');
  message('Unbound turn');
  const second = native('Repeated');
  assert.equal(rozDb.followupQuestion(1, Number(first.input.anchor.ref), null), undefined);
  assert.equal(rozDb.followupQuestion(1, first.answer, null), 'Repeated');
  assert.equal(rozDb.followupQuestion(1, Number(second.input.anchor.ref), null), 'Repeated');
  assert.equal(followups.source(1, id).native?.unique, false);
  const common = '文'.repeat(4100);
  db.prepare('UPDATE roz_timeline_entries SET body=? WHERE owner=1 AND role=\'user\' AND body=?').run(common + 'A', 'Repeated');
  db.prepare('UPDATE roz_timeline_entries SET body=? WHERE id=?').run(common + 'B', first.input.anchor.ref);
  const long = followups.source(1, id);
  assert.equal(long.native?.truncated, true);
  assert.equal(long.native?.unique, false);
  assert.equal(followups.resolve(1, args).exact, false);
  assert.equal(followups.resolve(1, args).candidates.length, 2);
  assert.equal(
    followups.resolve(1, { ...args, submissionId: first.submissionId }).candidates[0].anchor.ref,
    first.input.anchor.ref,
  );
  assert.equal((await rpc(first.capability, { id: 1, method: 'tools/list' })).status, 401);
});

test('source keeps Markdown table rows beyond the old preview boundary', () => {
  const body = '文'.repeat(575) + '\n\n### Results\n\n| A | B |\n|---|---|\n| 1 | 2 |';
  const { id } = followups.create(1, message(body));
  assert.equal(followups.source(1, id).excerpt, body);
});

test('legacy source exposes only a clipped, redacted excerpt without a native binding', () => {
  const { id } = followups.create(1, message('Bearer do-not-return\npassword=do-not-return\n' + '中'.repeat(4200)));
  const row = followups.source(1, id);
  assert.equal(row.native, undefined);
  assert.equal(Array.from(row.excerpt).length, 4096);
  assert.ok(row.excerpt.startsWith('[REDACTED]'));
  assert.doesNotMatch(JSON.stringify(row), /do-not-return/);
  assert.equal(row.href, '/roz?followupSource=' + id);
});

test('technical references survive capture and source previews mask just credentials before clipping', () => {
  const title = 'Basic auth /api/health Bearer 鉴权';
  const point = 'https://work.test/t/24 ' + 'a'.repeat(40) + ' ' + 'b'.repeat(64);
  const body = point + '\npassword="hidden word" /tmp/log ?token=hidden&ok=1 Cookie: id=hidden; sid=hidden 结束';
  const { id } = followups.create(1, { ...message(body), title, point });
  assert.partialDeepStrictEqual(followups.list(1).items[0], { title, point });
  const { excerpt } = followups.source(1, id);
  assert.ok(excerpt.startsWith(point));
  assert.match(excerpt, /\/tmp\/log .*&ok=1 .*结束/);
  assert.doesNotMatch(excerpt, /hidden|\bword\b/);
  process.env.ROZ_FOLLOWUPS_MODE = 'auto';
  assert.equal(deliver(start(), { title: 'Check C:\\repo\\file', point }).followupEffect, 'created');
  for (const value of ['https://work.test/?sig=hidden', 'Cookie: id=hidden', 'Bearer private', 'ck_hidden']) {
    assert.throws(() => followups.create(1, { ...message(), title: value }), { statusCode: 400 });
    assert.equal(deliver(start(), { title: 'Ignore', point: value }).followupEffect, 'skipped');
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
    'https://example.test?key=private',
    't\u0000est',
    'ghp_not_saved',
    '/private/path?signature=private',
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
  const manual = { requestId: randomUUID(), title: 'Via REST' };
  assert.equal((await call('', 'POST', manual)).status, 400);
  assert.equal((await call('', 'POST', { ...manual, sourceRef: '/session/chat-1' })).status, 400);
  const input = message();
  assert.equal((await call('', 'POST', { ...input, anchor: { kind: 'main_message', ref: '01' } })).status, 400);
  assert.equal((await call('', 'POST', { ...input, owner: 2 })).status, 400);
  const { id } = (await (await call('', 'POST', input)).json()) as { id: number };
  assert.equal((await call('/' + id + '/source')).status, 200);
  assert.equal((await call('/' + id + '/source', 'GET', undefined, '2')).status, 404);
  const results = await Promise.all(
    ['edit', 'close'].map((action) => call('/' + id, 'PATCH', {
      requestId: randomUUID(), version: 1, action, ...(action === 'edit' && refined),
    })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
});

test('live executor can read owner Follow-ups but cannot create them', async () => {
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
  const cwd = rozDb.getRozSessionForEnsure(1, run.rozSessionId)!.directory;
  run.token = findActiveRozContext(cwd, session, submissionId)!.capability;
  const { rozInstructions } = await import('../roz-report.js');
  assert.match(rozInstructions(''), /create_followup.*this turn/);
  assert.doesNotMatch(rozInstructions(run.task), /create_followup/);
  assert.ok(requiredRozTools('').includes('list_followups'));
  assert.ok(requiredRozTools('').includes('create_followup'));
  assert.ok(!requiredRozTools(run.task).includes('create_followup'));
  assert.ok(!requiredRozTools(run.task, true).includes('create_followup'));
  const listed = await rpc(run.token, { id: 1, method: 'tools/list' });
  assert.match(JSON.stringify(listed.payload?.result), /list_followups/);
  assert.ok(!requiredRozTools(run.task, true).includes('read_followup'));
  for (const name of ['read_followup', 'list_followups', 'create_followup']) {
    const result = await rpc(run.token, {
      id: 1,
      method: 'tools/call',
      params: { name, arguments: name === 'read_followup' ? { id } : name === 'create_followup' ? { title: 'Forbidden' } : {} },
    });
    if (name === 'create_followup') assert.equal(result.payload?.result?.isError, true);
    else {
      assert.ok(!result.payload?.result?.isError);
      assert.match(JSON.stringify(result.payload?.result), /main_message/);
    }
  }
});
