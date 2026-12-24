import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { apiKeysDb, closeConnection, getConnection, initializeDatabase, projectsDb, sessionControlDb, sessionsDb, userDb, userPreferencesDb } from '@/modules/database/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import { createCompleteMessage, createNormalizedMessage, dispatchIdentity } from '@/shared/index.js';

import { sessionControlService } from '../session-control.service.js';
import { stopSessionsForRestart } from '../session-restart.service.js';
import { createSubmissionDispatcher } from '../session-submissions.service.js';
import { createSessionControlRouter } from '../session-control.routes.js';
import { subscribeSubmissionTerminal, transitionSubmission } from '../submission-result.js';

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'session-control-'));
  const old = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  closeConnection();
  await writeFile(process.env.DATABASE_PATH, '');
  await initializeDatabase();
  const userId = Number(userDb.createUser('test', 'hash').id);
  const models = providerModelsService.getProviderModels;
  const running = sessionsService.listRunningSessions;
  providerModelsService.getProviderModels = async () => ({ DEFAULT: 'test-model', OPTIONS: [{ value: 'test-model', label: 'Test', effort: { values: [{ value: 'high' }, { value: 'low' }] } }] });
  sessionsService.listRunningSessions = async () => chatRunRegistry.listRunningRuns();
  t.after(async () => {
    providerModelsService.getProviderModels = models;
    sessionsService.listRunningSessions = running;
    closeConnection();
    if (old === undefined) {
      delete process.env.DATABASE_PATH;
    }
    else {
      process.env.DATABASE_PATH = old;
    }
    await rm(root, { recursive: true, force: true });
  });
  const create = (extra = {}) => sessionControlService.create(userId, { provider: 'codex', projectPath: root, ...extra });
  return { root, userId, create };
}

test('session validation can still bind a legitimate native model hidden from pickers', async t => {
  const realCatalog = providerModelsService.getProviderModels;
  const { create } = await fixture(t);
  providerModelsService.getProviderModels = realCatalog;
  const native = (await realCatalog('codex')).BUILTIN_OPTIONS!;
  assert.ok(native.length > 1);
  const picker = await providerModelsService.setVisibleBuiltinModels('codex', [native[1].value]);
  assert.ok(!picker.OPTIONS.some(option => option.value === native[0].value));
  const { sessionId } = await create({ model: native[0].value });
  assert.equal(sessionsDb.getSessionById(sessionId)?.model, native[0].value);
  assert.equal(await providerModelsService.resolveResumeModel('codex', sessionId), native[0].value);
});

test('Antigravity automation runs for its owner and keeps its chat private', async t => {
  const { root, userId } = await fixture(t);
  projectsDb.createProjectPath(root);
  const owner = Number(userDb.createUser('second', 'hash').id);
  const { sessionId } = await sessionControlService.create(owner, { provider: 'antigravity', projectPath: root });
  assert.equal(sessionsDb.getSessionById(sessionId)?.user_id, owner);
  assert.deepEqual((await sessionControlService.list(userId, { provider: 'antigravity' })).items, []);
  await assert.rejects(sessionControlService.messages(userId, sessionId, {}), /not found/);
  await assert.rejects(sessionControlService.send(userId, sessionId, { message: 'hello' }), /not found/);
  const receipt = await sessionControlService.send(owner, sessionId, { message: 'hello' });
  const runtime = fakeRuntime();
  const dispatcher = createSubmissionDispatcher(fakeRuntime({
    run: (...args) => {
      assert.equal(dispatchIdentity.getStore(), receipt.submissionId);
      return runtime.run(...args);
    },
  }));
  await dispatchIdentity.run('unrelated-wakeup', () => dispatcher.poll());
  await eventually(() => sessionControlService.submission(owner, sessionId, receipt.submissionId).state === 'succeeded');
});

function fakeRuntime(overrides: Partial<ProviderRuntimeGateway> = {}): ProviderRuntimeGateway {
  return {
    hasRuntime: () => true,
    steer: async () => false,
    askSideQuestion: async () => ({ status: 'done', answer: 'test answer' }), hasBackgroundWork: () => false,
    getPendingApprovalsForSession: () => [], resolveToolApproval() { },
    abort: async () => true, stopBackgroundTask: async () => false,
    run: async (provider, content, options, writer) => {
      writer.send(createNormalizedMessage({ provider, sessionId: String(options.sessionId), kind: 'text', role: 'assistant', content: 'reply: ' + content }));
      writer.send(createCompleteMessage({ provider, sessionId: String(options.sessionId), exitCode: 0 }));
    }, ...overrides,
  };
}

async function eventually(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Condition did not become true');
}

test('create uses named settings, rejects bad models, and deduplicates even after permanent deletion', async (t) => {
  const { create, userId, root } = await fixture(t);
  await assert.rejects(create({ model: 'missing' }), /catalog/);
  await assert.rejects(create({ projectPath: 'relative' }), /absolute/);
  await assert.rejects(create({ effort: 'ultra' }), /does not support effort/);
  const a = await create({ clientToken: 'create-1', title: 'Full custom title stays intact', permissionMode: 'bypass-permissions' });
  assert.ok(a);
  const b = await create({ clientToken: 'create-1', title: 'Full custom title stays intact', permissionMode: 'bypass-permissions' });
  assert.deepEqual(b, a);
  assert.equal(a.permissionMode, 'bypass-permissions');
  await assert.rejects(create({ clientToken: 'create-1', title: 'different' }), /different input/);
  await sessionControlService.change(userId, a.sessionId, 'archive');
  await assert.rejects(sessionControlService.send(userId, a.sessionId, { message: 'hello' }), /Restore/);
  await sessionControlService.change(userId, a.sessionId, 'restore');
  await sessionControlService.change(userId, a.sessionId, 'delete');
  assert.equal(sessionsDb.getSessionById(a.sessionId), null);
  await assert.rejects(create({ clientToken: 'create-1', title: a.title, permissionMode: 'bypass-permissions' }), /permanently deleted/);
  assert.equal(sessionControlDb.receipt(userId, 'create', 'create-1')?.response.includes(a.title!), false);
  assert.equal((await sessionControlService.list(userId, { projectPath: root })).items.length, 0);
});

test('digest opt-out is atomic and only true changes the legacy create fingerprint', async t => {
  const {create,userId} = await fixture(t);
  const normal = await create({clientToken:'old'});
  assert.deepEqual(await create({clientToken:'old',digestExcluded:false}),normal);
  assert.equal((await sessionControlService.show(userId,normal.sessionId)).digestExcluded,false);
  await assert.rejects(create({clientToken:'old',digestExcluded:true}),/different input/);
  const hidden = await create({clientToken:'new',digestExcluded:true});
  assert.equal((await sessionControlService.show(userId,hidden.sessionId)).digestExcluded,true);
  await assert.rejects(create({digestExcluded:1}),/boolean/);
});

test('send validates effort against the model and binds it to the idempotency receipt', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create({ effort: 'high', clientToken: 'create-high' });
  await assert.rejects(create({ effort: 'low', clientToken: 'create-high' }), /different input/);
  const send = (effort: string) => sessionControlService.send(userId, session.sessionId, {
    message: 'review', effort, clientToken: 'send-low',
  });
  await assert.rejects(send('unknown'), /does not support effort/);
  const accepted = await send('low');
  assert.deepEqual(await send('low'), accepted);
  await assert.rejects(send('high'), /different input/);
  assert.equal(sessionControlDb.get(accepted.submissionId, userId)?.options.effort, 'low');
  assert.equal((await sessionControlService.show(userId, session.sessionId)).effort, 'high');
});

test('listing paginates within filters and rejects reuse with another filter', async (t) => {
  const { create, userId } = await fixture(t);
  await create({ title: 'needle one' });
  await create({ title: 'needle two' });
  await create({ title: 'unrelated' });
  const first = await sessionControlService.list(userId, { search: 'needle', maxItems: 1 });
  assert.equal(first.items.length, 1);
  assert.ok(first.nextToken);
  const second = await sessionControlService.list(userId, { search: 'needle', maxItems: 1, startingToken: first.nextToken });
  assert.equal(second.items.length, 1);
  assert.equal(second.nextToken, null);
  assert.notEqual(first.items[0].sessionId, second.items[0].sessionId);
  await assert.rejects(sessionControlService.list(userId, { search: 'different', startingToken: first.nextToken }), /Invalid starting-token/);
  const deadIndex = getConnection()
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'sessions_control_listing'")
    .get();
  assert.equal(deadIndex, undefined);
});

test('messages persist, execute once, return their own result and survive failed response retries', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  assert.ok(session);
  let calls = 0;
  const base = fakeRuntime();
  const dispatcher = createSubmissionDispatcher(fakeRuntime({ run: async (...args) => { calls++; return base.run(...args); } }));
  const row = await sessionControlService.send(userId, session.sessionId, { message: 'hello', clientToken: 'message-1' });
  assert.deepEqual(await sessionControlService.send(userId, session.sessionId, { message: 'hello', clientToken: 'message-1' }), row);
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(row.submissionId, userId)?.state === 'succeeded');
  await dispatcher.poll();
  const result = sessionControlService.submission(userId, session.sessionId, row.submissionId);
  assert.equal(calls, 1);
  assert.equal(result.result[0].content, 'reply: hello');
  assert.throws(() => sessionControlService.submission(userId + 1, session.sessionId, row.submissionId), /not found/);
});

test('a full page of resource-blocked submissions does not hide an independent session', async t => {
  const { create, userId } = await fixture(t);
  const blocked = await create();
  const ready = await create();
  const base = fakeRuntime();
  const entries: string[] = [];
  const dispatcher = createSubmissionDispatcher(fakeRuntime({
    hasBackgroundWork: id => id === blocked.sessionId,
    run: async (...args) => {
      entries.push(String(args[2].sessionId));
      return base.run(...args);
    },
  }));
  const head = Array.from({ length: 101 }, () => sessionControlService.enqueue(userId, blocked.sessionId, 'held'));
  const tail = sessionControlService.enqueue(userId, ready.sessionId, 'ready');
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(tail.submissionId, userId)?.state === 'succeeded');
  assert.deepEqual(entries, [ready.sessionId]);
  assert.ok(head.every(row => sessionControlDb.get(row.submissionId, userId)?.state === 'queued'));
  dispatcher.close();
});

test('queued cancellation and restart recovery do not replay active submissions', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  assert.ok(session);
  const dispatcher = createSubmissionDispatcher(fakeRuntime());
  const a = await sessionControlService.send(userId, session.sessionId, { message: 'a' });
  await assert.rejects(sessionControlService.change(userId, session.sessionId, 'archive'), /pending messages/);
  await dispatcher.cancel(userId, session.sessionId, a.submissionId);
  await dispatcher.poll();
  assert.equal(sessionControlDb.get(a.submissionId, userId)?.state, 'cancelled');
  const b = await sessionControlService.send(userId, session.sessionId, { message: 'b' });
  sessionControlDb.transition(b.submissionId, ['queued'], 'running');
  sessionControlDb.recover();
  await dispatcher.poll();
  assert.equal(sessionControlDb.get(b.submissionId, userId)?.state, 'interrupted');
});

test('background work blocks queued sends and active cancellation does not abort a newer run', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  assert.ok(session);
  let release!: () => void;
  let background = true;
  let aborts = 0;
  const dispatcher = createSubmissionDispatcher(fakeRuntime({ hasBackgroundWork: () => background, run: async () => new Promise<void>((resolve) => { release = resolve; }), abort: async () => { aborts++; release(); return true; } }));
  const a = await sessionControlService.send(userId, session.sessionId, { message: 'a' });
  await dispatcher.poll();
  assert.equal(sessionControlDb.get(a.submissionId, userId)?.state, 'queued');
  background = false;
  await dispatcher.poll();
  assert.equal(sessionControlDb.get(a.submissionId, userId)?.state, 'running');
  await dispatcher.cancel(userId, session.sessionId, a.submissionId);
  assert.equal(aborts, 1);
  assert.equal(sessionControlDb.get(a.submissionId, userId)?.state, 'cancelled');
  await eventually(() => !chatRunRegistry.isProcessing(session.sessionId));
  await dispatcher.cancel(userId, session.sessionId, a.submissionId);
  assert.equal(aborts, 1);
});

test('shutdown wins over provider completion and preserves buffered submission output', async t => {
  const { create, userId } = await fixture(t);
  t.after(() => chatRunRegistry.clearAll());
  const { sessionId } = await create();
  const { submissionId } = sessionControlService.enqueue(userId, sessionId, 'work');
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => { stop = resolve; });
  const runtime = fakeRuntime({
    run: async (provider, _content, _options, writer) => {
      writer.send(createNormalizedMessage({ provider, sessionId, kind: 'text', role: 'assistant', content: 'partial' }));
      writer.send({ kind: 'permission_request', requestId: 'p' });
      await stopped;
      writer.send(createCompleteMessage({ provider, sessionId, exitCode: 1, aborted: true }));
    },
    abort: async () => { stop(); return true; },
  });
  const dispatcher = createSubmissionDispatcher(runtime);
  t.after(() => dispatcher.close());
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(submissionId, userId)?.state === 'waiting-for-input');
  await stopSessionsForRestart(runtime);
  await eventually(() => !chatRunRegistry.isProcessing(sessionId));
  const row = sessionControlDb.get(submissionId, userId)!;
  assert.equal(row.state, 'interrupted');
  assert.match(row.error!, /restart/i);
  assert.equal(row.result[0].content, 'partial');
});

test('silent runtime exit is failed, and a provider error followed by exit 0 stays failed', async (t) => {
  const { create, userId } = await fixture(t);
  for (const withError of [false, true]) {
    const session = await create();
    assert.ok(session);
    const dispatcher = createSubmissionDispatcher(fakeRuntime({ run: async (provider, _content, _options, writer) => {
        if (withError) {
          writer.send(createNormalizedMessage({ provider, kind: 'error', content: 'broken' }));
          writer.send(createCompleteMessage({ provider, exitCode: 0 }));
        }
      } }));
    const row = await sessionControlService.send(userId, session.sessionId, { message: 'hello' });
    await dispatcher.poll();
    await eventually(() => sessionControlDb.get(row.submissionId, userId)?.state === 'failed');
  }
});

test('real CLI talks to authenticated HTTP API without bootstrapping server environment', async (t) => {
  const { create, userId, root } = await fixture(t);
  const session = await create();
  assert.ok(session);
  const key = apiKeysDb.createApiKey(userId, 'fixture').apiKey;
  const dispatcher = createSubmissionDispatcher(fakeRuntime());
  const app = express().use('/api/session-control/v1', createSessionControlRouter(dispatcher));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const endpoint = `http://127.0.0.1:${address.port}`;
  const unauth = await fetch(endpoint + '/api/session-control/v1/sessions');
  assert.equal(unauth.status, 401);
  const sessionsUrl = endpoint + '/api/session-control/v1/sessions';
  const postJson = (body: string, apiKey: string) => fetch(sessionsUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey }, body,
  });
  assert.equal((await postJson('{', '')).status, 401);
  assert.equal((await postJson('{', key)).status, 400);
  assert.equal((await postJson(JSON.stringify('x'.repeat(6 * 1024 * 1024)), key)).status, 413);
  const largeMessage = await fetch(sessionsUrl + '/missing/messages', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ message: '中'.repeat(1000000) }),
  });
  assert.equal(largeMessage.status, 404);
  const call = (args: string[]) => new Promise<{
    code: number | null;
    out: string;
    err: string;
  }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'server/modules/cli/cli.ts', 'session', ...args, '--endpoint', endpoint], {
      env: { ...process.env, HOME: root, CLOUDCLI_API_KEY: key },
    });
    let out = '', err = '';
    child.stdout.on('data', (chunk) => out += chunk);
    child.stderr.on('data', (chunk) => err += chunk);
    child.on('close', (code) => resolve({ code, out, err }));
  });
  const listed = await call(['list', '--max-items', '1', '--query', 'items[0].sessionId', '--output', 'tsv']);
  assert.equal(listed.code, 0, listed.err);
  assert.equal(listed.out.trim(), session.sessionId);
  assert.equal(listed.err, '');
  const bad = await call(['show', session.sessionId]);
  assert.equal(bad.code, 2);
  assert.equal(bad.out, '');
  const created = await call(['create', '--provider', 'opencode', '--project-path', root, '--effort', 'high']);
  assert.equal(created.code, 0, created.err);
  assert.equal(JSON.parse(created.out).effort, 'high');
  await writeFile(path.join(root, 'message.txt'), 'hello');
  const sent = await call(['send', '--session-id', session.sessionId, '--message-file', path.join(root, 'message.txt'), '--client-token', 'http-send', '--effort', 'low']);
  assert.equal(sent.code, 0, sent.err);
  const submissionId = JSON.parse(sent.out).submissionId;
  const waited = await call(['submission', 'wait', '--session-id', session.sessionId, '--submission-id', submissionId, '--timeout-seconds', '2']);
  assert.equal(waited.code, 0, waited.err);
  assert.equal(JSON.parse(waited.out).options.effort, 'low');
  assert.equal(JSON.parse(waited.out).result[0].content, 'reply: hello');
  const archived = await call(['archive', '--session-id', session.sessionId]);
  assert.equal(archived.code, 0, archived.err);
  const deleted = await call(['delete', '--session-id', session.sessionId, '--permanent']);
  assert.equal(deleted.code, 0, deleted.err);
  const missing = await call(['show', '--session-id', session.sessionId]);
  assert.equal(missing.code, 3);
  assert.equal(missing.out, '');
});

test('mutation reservations prevent a new UI run from starting during native deletion', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  assert.ok(session);
  const original = sessionsService.deleteOrArchiveSessionById;
  sessionsService.deleteOrArchiveSessionById = async (...args) => {
    assert.equal(chatRunRegistry.startRun({ appSessionId: session.sessionId, provider: 'codex', providerSessionId: null, connection: null, userId }), null);
    return original(...args);
  };
  try {
    await sessionControlService.change(userId, session.sessionId, 'delete');
  }
  finally {
    sessionsService.deleteOrArchiveSessionById = original;
  }
  assert.equal(chatRunRegistry.isMutationReserved(session.sessionId), false);
});

test('queue preserves FIFO order for multiple submissions and snapshots permission mode and effort', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create({ permissionMode: 'bypass-permissions', effort: 'high' });
  assert.ok(session);
  const order: string[] = [];
  const base = fakeRuntime();
  const dispatcher = createSubmissionDispatcher(fakeRuntime({ run: async (...args) => {
      order.push(args[1]);
      assert.equal(args[2].permissionMode, 'bypassPermissions');
      assert.equal(args[2].effort, 'high');
      return base.run(...args);
    } }));
  const a = await sessionControlService.send(userId, session.sessionId, { message: 'first' });
  const b = await sessionControlService.send(userId, session.sessionId, { message: 'second' });
  sessionsDb.setSessionPermissionMode(session.sessionId, 'default');
  sessionsDb.setSessionEffort(session.sessionId, 'low');
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(a.submissionId, userId)?.state === 'succeeded');
  await dispatcher.poll();
  await eventually(async () => { await dispatcher.poll(); return sessionControlDb.get(b.submissionId, userId)?.state === 'succeeded'; });
  assert.deepEqual(order, ['first', 'second']);
  assert.equal(sessionsDb.getPermissionMode(session.sessionId), 'default');
});

test('overlapping approval requests stay waiting until all have resolved', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  let respond!: () => void;
  const dispatcher = createSubmissionDispatcher(fakeRuntime({ run: async (provider, _text, _options, writer) => {
    writer.send(createNormalizedMessage({ provider, kind: 'permission_request', requestId: 'one' }));
    writer.send(createNormalizedMessage({ provider, kind: 'permission_request', requestId: 'two' }));
    writer.send(createNormalizedMessage({ provider, kind: 'permission_resolved', requestId: 'one' }));
    await new Promise<void>((resolve) => { respond = resolve; });
    writer.send(createNormalizedMessage({ provider, kind: 'permission_resolved', requestId: 'two' }));
    writer.send(createCompleteMessage({ provider, exitCode: 0 }));
  } }));
  const row = await sessionControlService.send(userId, session.sessionId, { message: 'ask' });
  await dispatcher.poll();
  assert.equal(sessionControlDb.get(row.submissionId, userId)?.state, 'waiting-for-input');
  respond();
  await eventually(() => sessionControlDb.get(row.submissionId, userId)?.state === 'succeeded');
});


test('temporary submission overrides execute without changing session defaults', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create({ permissionMode: 'default' });
  sessionsDb.setSessionEffort(session.sessionId, 'high');
  const base = fakeRuntime();
  const dispatcher = createSubmissionDispatcher(fakeRuntime({ run: async (...args) => {
    assert.equal(args[2].permissionMode, 'plan');
    assert.equal(args[2].model, 'temporary-model');
    assert.equal(args[2].effort, undefined);
    return base.run(...args);
  } }));
  const submission = sessionControlService.enqueue(userId, session.sessionId, 'temporary run', {
    permissionMode: 'plan', model: 'temporary-model',
  });
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(submission.submissionId, userId)?.state === 'succeeded');
  const saved = sessionsDb.getSessionById(session.sessionId)!;
  assert.equal(saved.permission_mode, 'default');
  assert.equal(saved.model, 'test-model');
  assert.equal(saved.effort, 'high');
  const next = sessionControlService.enqueue(userId, session.sessionId, 'inherit');
  assert.deepEqual(sessionControlDb.get(next.submissionId, userId)?.options, {
    permissionMode: 'default', model: 'test-model', effort: 'high',
  });
});

test('create inherits saved opencodeDefaultMode and antigravityDefaultMode preferences', async (t) => {
  const { create, userId } = await fixture(t);
  userPreferencesDb.savePreferences(userId, {
    opencodeDefaultMode: 'acceptEdits',
    antigravityDefaultMode: 'auto',
  });
  const opencodeSession = await create({ provider: 'opencode' });
  const antigravitySession = await create({ provider: 'antigravity' });
  assert.equal(opencodeSession.permissionMode, 'accept-edits');
  assert.equal(antigravitySession.permissionMode, 'auto');
});

test('listing orders and paginates mixed SQLite CURRENT_TIMESTAMP and ISO-8601 timestamps chronologically', async (t) => {
  const { create, userId } = await fixture(t);
  const newestSqlite = await create({ title: 'newest-sqlite' });
  const middleIso = await create({ title: 'middle-iso' });
  const tiedSqlite = await create({ title: 'tied-sqlite' });
  const tiedIso = await create({ title: 'tied-iso' });
  const oldestIso = await create({ title: 'oldest-iso' });

  const db = getConnection();
  db.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE session_id = ?')
    .run('2026-04-10 12:00:00', '2026-04-10 12:00:00', newestSqlite.sessionId);
  db.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE session_id = ?')
    .run('2026-04-10T11:30:00.000Z', '2026-04-10T11:30:00.000Z', middleIso.sessionId);
  db.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE session_id = ?')
    .run('2026-04-10 11:00:00', '2026-04-10 11:00:00', tiedSqlite.sessionId);
  db.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE session_id = ?')
    .run('2026-04-10T11:00:00.000Z', '2026-04-10T11:00:00.000Z', tiedIso.sessionId);
  db.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE session_id = ?')
    .run('2026-04-10T10:00:00.000Z', '2026-04-10T10:00:00.000Z', oldestIso.sessionId);

  const expectedTied = [tiedSqlite.sessionId, tiedIso.sessionId].sort((a, b) => (a < b ? 1 : -1));
  const expectedOrder = [newestSqlite.sessionId, middleIso.sessionId, ...expectedTied, oldestIso.sessionId];

  const collected: Array<{ sessionId: string; createdAt: string; updatedAt: string }> = [];
  let token: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await sessionControlService.list(userId, { maxItems: 2, ...(token ? { startingToken: token } : {}) });
    collected.push(...page.items.map((item) => ({
      sessionId: item.sessionId,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })));
    if (!page.nextToken) break;
    token = page.nextToken;
  }

  assert.deepEqual(collected.map((item) => item.sessionId), expectedOrder);
  for (const item of collected) {
    assert.match(item.createdAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.match(item.updatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  }
});

test('active submission cancellation preserves buffered assistant messages', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  let release!: () => void;
  const dispatcher = createSubmissionDispatcher(fakeRuntime({
    run: async (provider, _content, options, writer) => {
      writer.send(createNormalizedMessage({
        provider,
        sessionId: String(options.sessionId),
        kind: 'text',
        role: 'assistant',
        content: 'partial answer before cancel',
      }));
      await new Promise<void>((resolve) => { release = resolve; });
    },
    abort: async () => {
      release();
      return true;
    },
  }));

  const queued = await sessionControlService.send(userId, session.sessionId, { message: 'start' });
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(queued.submissionId, userId)?.state === 'running');

  const cancelled = await dispatcher.cancel(userId, session.sessionId, queued.submissionId);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.result.length, 1);
  assert.equal(cancelled.result[0]?.content, 'partial answer before cancel');
  await eventually(() => !chatRunRegistry.isProcessing(session.sessionId));
  assert.equal(sessionControlDb.get(queued.submissionId, userId)?.result[0]?.content, 'partial answer before cancel');
});

test('listing paginates cleanly across legacy sessions with NULL updated_at and created_at', async (t) => {
  const { create, userId } = await fixture(t);
  const recent = await create({ title: 'recent-session' });
  const legacyA = await create({ title: 'legacy-a' });
  const legacyB = await create({ title: 'legacy-b' });
  const legacyC = await create({ title: 'legacy-c' });

  const db = getConnection();
  db.prepare('UPDATE sessions SET created_at = ?, updated_at = ? WHERE session_id = ?')
    .run('2026-04-10T12:00:00.000Z', '2026-04-10T12:00:00.000Z', recent.sessionId);
  for (const row of [legacyA, legacyB, legacyC]) {
    db.prepare('UPDATE sessions SET created_at = NULL, updated_at = NULL WHERE session_id = ?')
      .run(row.sessionId);
  }

  const expectedLegacyOrder = [legacyA.sessionId, legacyB.sessionId, legacyC.sessionId].sort((a, b) => (a < b ? 1 : -1));
  const expectedOrder = [recent.sessionId, ...expectedLegacyOrder];

  const collected: string[] = [];
  let token: string | undefined;
  for (let i = 0; i < 10; i++) {
    const page = await sessionControlService.list(userId, { maxItems: 1, ...(token ? { startingToken: token } : {}) });
    collected.push(...page.items.map((item) => item.sessionId));
    if (!page.nextToken) break;
    token = page.nextToken;
  }

  assert.deepEqual(collected, expectedOrder);
});

test('natural completion racing with an unacknowledged cancel finishes as succeeded', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  let releaseRun!: () => void;
  let releaseAbort!: () => void;
  let markAbortEntered!: () => void;
  const abortEntered = new Promise<void>((resolve) => { markAbortEntered = resolve; });

  const dispatcher = createSubmissionDispatcher(fakeRuntime({
    run: async (provider, _content, options, writer) => {
      await new Promise<void>((resolve) => { releaseRun = resolve; });
      writer.send(createNormalizedMessage({
        provider,
        sessionId: String(options.sessionId),
        kind: 'text',
        role: 'assistant',
        content: 'completed before abort',
      }));
      writer.send(createCompleteMessage({
        provider,
        sessionId: String(options.sessionId),
        exitCode: 0,
      }));
    },
    abort: async () => {
      markAbortEntered();
      await new Promise<void>((resolve) => { releaseAbort = resolve; });
      return false;
    },
  }));

  const queued = await sessionControlService.send(userId, session.sessionId, { message: 'finish quickly' });
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(queued.submissionId, userId)?.state === 'running');

  const cancelling = dispatcher.cancel(userId, session.sessionId, queued.submissionId);
  await abortEntered;
  // Turn completes naturally while cancellation is still awaiting provider acknowledgement.
  releaseRun();
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseAbort();

  await assert.rejects(cancelling, /did not acknowledge cancellation/);
  await eventually(() => sessionControlDb.get(queued.submissionId, userId)?.state === 'succeeded');
  const final = sessionControlService.submission(userId, session.sessionId, queued.submissionId);
  assert.equal(final.state, 'succeeded');
  assert.equal(final.result[0]?.content, 'completed before abort');
  assert.equal(chatRunRegistry.isProcessing(session.sessionId), false);
});

test('silent exit during failed or rejected cancel does not strand the run in chatRunRegistry', async (t) => {
  const { create, userId } = await fixture(t);
  for (const mode of ['false', 'reject'] as const) {
    const session = await create();
    let releaseRun!: () => void;
    let releaseAbort!: () => void;
    let markAbortEntered!: () => void;
    const abortEntered = new Promise<void>((resolve) => { markAbortEntered = resolve; });
    let runCount = 0;

    const dispatcher = createSubmissionDispatcher(fakeRuntime({
      run: async (provider, content, options, writer) => {
        runCount++;
        if (runCount === 1) {
          await new Promise<void>((resolve) => { releaseRun = resolve; });
          // Exit without emitting a `complete` event while `userCancelling` is set.
          return;
        }
        writer.send(createNormalizedMessage({
          provider,
          sessionId: String(options.sessionId),
          kind: 'text',
          role: 'assistant',
          content: 'recovered: ' + content,
        }));
        writer.send(createCompleteMessage({
          provider,
          sessionId: String(options.sessionId),
          exitCode: 0,
        }));
      },
      abort: async () => {
        markAbortEntered();
        await new Promise<void>((resolve) => { releaseAbort = resolve; });
        if (mode === 'reject') {
          throw new Error('abort transport failure');
        }
        return false;
      },
    }));

    const first = await sessionControlService.send(userId, session.sessionId, { message: 'first' });
    await dispatcher.poll();
    await eventually(() => sessionControlDb.get(first.submissionId, userId)?.state === 'running');

    const cancelling = dispatcher.cancel(userId, session.sessionId, first.submissionId);
    await abortEntered;
    releaseRun();
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseAbort();

    await assert.rejects(cancelling, mode === 'reject' ? /abort transport failure/ : /did not acknowledge cancellation/);
    await eventually(() => sessionControlDb.get(first.submissionId, userId)?.state === 'failed');
    assert.equal(chatRunRegistry.isProcessing(session.sessionId), false);

    const second = await sessionControlService.send(userId, session.sessionId, { message: 'second' });
    await dispatcher.poll();
    await eventually(() => sessionControlDb.get(second.submissionId, userId)?.state === 'succeeded');
    const result = sessionControlService.submission(userId, session.sessionId, second.submissionId);
    assert.equal(result.result[0]?.content, 'recovered: second');
  }
});

test('acknowledged cancel settles as cancelled across microtask unwind depths without racing into failed', async (t) => {
  const { create, userId } = await fixture(t);
  for (let depth = 0; depth <= 8; depth++) {
    const session = await create();
    let releaseRun!: () => void;

    const dispatcher = createSubmissionDispatcher(fakeRuntime({
      run: async (provider, _content, options, writer) => {
        writer.send(createNormalizedMessage({
          provider,
          sessionId: String(options.sessionId),
          kind: 'text',
          role: 'assistant',
          content: `partial-${depth}`,
        }));
        await new Promise<void>((resolve) => { releaseRun = resolve; });
        for (let step = 0; step < depth; step++) {
          await Promise.resolve();
        }
      },
      abort: async () => {
        releaseRun();
        return true;
      },
    }));

    const queued = await sessionControlService.send(userId, session.sessionId, { message: `cancel-${depth}` });
    await dispatcher.poll();
    await eventually(() => sessionControlDb.get(queued.submissionId, userId)?.state === 'running');

    const cancelled = await dispatcher.cancel(userId, session.sessionId, queued.submissionId);
    assert.equal(cancelled.state, 'cancelled', `expected cancelled at microtask depth ${depth}`);
    assert.equal(cancelled.result[0]?.content, `partial-${depth}`);

    await eventually(() => !chatRunRegistry.isProcessing(session.sessionId));
    const settled = sessionControlService.submission(userId, session.sessionId, queued.submissionId);
    assert.equal(settled.state, 'cancelled', `settled state drifted at microtask depth ${depth}`);
    assert.equal(settled.error, null);
  }
});

test('queued() uses session_submissions_queue without temp sort and history pruning preserves Roz receipts and referenced rows', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  const db = getConnection();

  const plan = db
    .prepare("EXPLAIN QUERY PLAN SELECT * FROM session_submissions WHERE state='queued' ORDER BY created_at, id LIMIT 100")
    .all() as Array<{ detail: string }>;
  assert.ok(plan.some((step) => step.detail.includes('session_submissions_queue')));
  assert.ok(!plan.some((step) => step.detail.includes('USE TEMP B-TREE FOR ORDER BY')));

  // Receipts: preserve Roz create receipts while pruning expired and excess ordinary receipts.
  sessionControlDb.saveReceipt(userId, 'create', 'roz.bind-1', 'fp-a', { sessionId: session.sessionId, title: 'Roz' });
  sessionControlDb.saveReceipt(userId, 'send', 'tok-expired', 'fp-0', { sessionId: session.sessionId, submissionId: 's0' });
  sessionControlDb.saveReceipt(userId, 'send', 'tok-1', 'fp-1', { sessionId: session.sessionId, submissionId: 's1' });
  sessionControlDb.saveReceipt(userId, 'send', 'tok-2', 'fp-2', { sessionId: session.sessionId, submissionId: 's2' });
  sessionControlDb.saveReceipt(userId, 'send', 'tok-3', 'fp-3', { sessionId: session.sessionId, submissionId: 's3' });
  db.prepare("UPDATE idempotency_receipts SET created_at = '2020-01-01T00:00:00.000Z' WHERE token IN ('roz.bind-1', 'tok-expired')").run();
  db.prepare("UPDATE idempotency_receipts SET created_at = '2026-06-01T00:00:01.000Z' WHERE token = 'tok-1'").run();
  db.prepare("UPDATE idempotency_receipts SET created_at = '2026-06-01T00:00:02.000Z' WHERE token = 'tok-2'").run();
  db.prepare("UPDATE idempotency_receipts SET created_at = '2026-06-01T00:00:03.000Z' WHERE token = 'tok-3'").run();
  const storedReceipt = db
    .prepare("SELECT session_id, created_at FROM idempotency_receipts WHERE token = 'tok-2'")
    .get() as { session_id: string | null; created_at: string };
  assert.equal(storedReceipt.session_id, session.sessionId);
  assert.equal(storedReceipt.created_at, '2026-06-01T00:00:02.000Z');
  assert.equal(sessionControlDb.pruneOldReceipts(2, 30, Date.parse('2026-06-02T00:00:00.000Z')), 2);
  assert.ok(sessionControlDb.receipt(userId, 'create', 'roz.bind-1'));
  assert.equal(sessionControlDb.receipt(userId, 'send', 'tok-expired'), undefined);
  assert.equal(sessionControlDb.receipt(userId, 'send', 'tok-1'), undefined);
  assert.ok(sessionControlDb.receipt(userId, 'send', 'tok-2'));
  assert.ok(sessionControlDb.receipt(userId, 'send', 'tok-3'));

  // Submissions: keep active, schedule-linked, agent-linked, and newest `keep` settled rows.
  const activeSub = sessionControlService.enqueue(userId, session.sessionId, 'still queued');
  const scheduleSub = sessionControlService.enqueue(userId, session.sessionId, 'schedule linked');
  const agentSub = sessionControlService.enqueue(userId, session.sessionId, 'agent linked');
  const oldSettled = sessionControlService.enqueue(userId, session.sessionId, 'old settled');
  const newSettled = sessionControlService.enqueue(userId, session.sessionId, 'new settled');

  for (const sub of [scheduleSub, agentSub, oldSettled, newSettled]) {
    sessionControlDb.transition(sub.submissionId, ['queued'], 'succeeded');
  }
  db.prepare("UPDATE session_submissions SET updated_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(oldSettled.submissionId);
  db.prepare("UPDATE session_submissions SET updated_at = '2026-01-02T00:00:00.000Z' WHERE id = ?").run(newSettled.submissionId);

  db.prepare(
    `INSERT INTO schedules(id, user_id, session_id, name, message, cron, run_at, timezone, misfire_policy, model, permission_mode, enabled, deleted, revision, next_run_at, created_at, updated_at)
     VALUES ('sched-1', ?, ?, 'Test', 'hello', '0 * * * *', NULL, 'UTC', 'skip', NULL, NULL, 1, 0, 1, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
  ).run(userId, session.sessionId);
  db.prepare(
    `INSERT INTO schedule_runs(id, schedule_id, session_id, occurrence_key, scheduled_for, source, state, reason, submission_id, snapshot, created_at)
     VALUES ('run-1', 'sched-1', ?, 'k1', '2026-01-01T00:00:00.000Z', 'manual', 'queued', NULL, ?, '{}', '2026-01-01T00:00:00.000Z')`,
  ).run(session.sessionId, scheduleSub.submissionId);
  db.prepare(
    `INSERT INTO roz_sessions(id, owner, task_id, model, directory, session_id) VALUES ('bind-1', ?, NULL, 'm', '/tmp/bind-1', ?)`,
  ).run(userId, session.sessionId);
  db.prepare(
    `INSERT INTO roz_runs(id, seq, owner, kind, task_id, revision, model, input, roz_session_id, state, session_id, submission_id)
     VALUES ('arun-1', 1, ?, 'main', NULL, 1, 'm', '{}', 'bind-1', 'succeeded', ?, ?)`,
  ).run(userId, session.sessionId, agentSub.submissionId);

  assert.equal(sessionControlDb.pruneSettledSubmissions(1), 1);
  assert.ok(sessionControlDb.get(activeSub.submissionId, userId));
  assert.ok(sessionControlDb.get(scheduleSub.submissionId, userId));
  assert.ok(sessionControlDb.get(agentSub.submissionId, userId));
  assert.equal(sessionControlDb.get(oldSettled.submissionId, userId), null);
  assert.ok(sessionControlDb.get(newSettled.submissionId, userId));
});

test('submission results ignore compaction headers and summaries', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  const dispatcher = createSubmissionDispatcher(fakeRuntime({
    run: async (provider, _content, options, writer) => {
      const sessionId = String(options.sessionId);
      writer.send(createNormalizedMessage({
        provider, sessionId, id: 'compact-1', kind: 'text', role: 'assistant',
        compact: { phase: 'done' }, content: 'Context compacted',
      }));
      writer.send(createNormalizedMessage({
        provider,
        sessionId,
        id: 'compact-1:summary',
        kind: 'text',
        role: 'assistant',
        content: 'Internal compaction summary',
        isCompactSummary: true,
      }));
      writer.send(createNormalizedMessage({
        provider,
        sessionId,
        id: 'assistant-1',
        kind: 'text',
        role: 'assistant',
        content: 'Real assistant reply',
      }));
      writer.send(createCompleteMessage({ provider, sessionId, exitCode: 0 }));
    },
  }));

  const receipt = await sessionControlService.send(userId, session.sessionId, { message: 'hello' });
  await dispatcher.poll();
  await eventually(() => sessionControlDb.get(receipt.submissionId, userId)?.state === 'succeeded');
  const settled = sessionControlService.submission(userId, session.sessionId, receipt.submissionId);
  assert.equal(settled.result.length, 1);
  assert.equal(settled.result[0]?.content, 'Real assistant reply');
});

test('validateModel allows empty/null CLI defaults for allowsCliDefault providers while preserving legacy sentinels', async (t) => {
  const { root: workspace } = await fixture(t);

  // Stub providerModelsService.getProviderModels so no external CLI binary is required.
  t.mock.method(providerModelsService, 'getProviderModels', async (provider: string) => {
    if (provider === 'pi') {
      return {
        DEFAULT: 'pi-default',
        OPTIONS: [
          { value: 'pi-default', label: 'Pi CLI default', isCliDefault: true, effort: { values: [{ value: 'high' }] } },
          { value: 'openai/gpt-5', label: 'GPT-5', effort: { values: [{ value: 'high' }] } },
        ],
      };
    }
    if (provider === 'antigravity') {
      // Simulate CUSTOM_MODELS_ONLY hiding the acp-default option from OPTIONS.
      return {
        DEFAULT: 'neon',
        OPTIONS: [
          { value: 'neon', label: 'Neon', isCustom: true, effort: { values: [{ value: 'high' }] } },
        ],
      };
    }
    return {
      DEFAULT: 'sonnet',
      OPTIONS: [{ value: 'sonnet', label: 'Sonnet' }],
    };
  });

  // Pi: empty string and null resolve cleanly to the CLI-default option and validate effort.
  assert.equal(await sessionControlService.validateModel('pi', workspace, '', 'high'), 'pi-default');
  assert.equal(await sessionControlService.validateModel('pi', workspace, null, 'high'), 'pi-default');
  assert.equal(await sessionControlService.validateModel('pi', workspace, 'pi-default', 'high'), 'pi-default');
  await assert.rejects(
    () => sessionControlService.validateModel('pi', workspace, '', 'unsupported'),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_EFFORT',
  );

  // Antigravity: even when custom-models-only hides acp-default, empty/null and legacy acp-default remain valid.
  assert.equal(await sessionControlService.validateModel('antigravity', workspace, ''), '');
  assert.equal(await sessionControlService.validateModel('antigravity', workspace, null), '');
  assert.equal(await sessionControlService.validateModel('antigravity', workspace, 'acp-default'), 'acp-default');

  // Claude (allowsCliDefault not set): empty string is still rejected.
  await assert.rejects(
    () => sessionControlService.validateModel('claude', workspace, ''),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_MODEL',
  );
});

test('subscribeSubmissionTerminal notifies only on terminal state changes and supports clean unsubscribe', async (t) => {
  const { create, userId } = await fixture(t);
  const session = await create();
  const observed: string[] = [];
  const unsubscribe = subscribeSubmissionTerminal((submissionId) => {
    observed.push(submissionId);
  });
  const unsubscribeThrowing = subscribeSubmissionTerminal(() => {
    throw new Error('subscriber failure must be isolated');
  });
  t.after(() => {
    unsubscribe();
    unsubscribeThrowing();
  });

  const subSucceeded = { ...sessionControlService.enqueue(userId, session.sessionId, 'ok'), userId };
  const subFailed = { ...sessionControlService.enqueue(userId, session.sessionId, 'fail'), userId };
  const subCancelled = { ...sessionControlService.enqueue(userId, session.sessionId, 'cancel'), userId };

  // Non-terminal transitions must not fire.
  assert.equal(transitionSubmission(subSucceeded, ['queued'], 'running'), true);
  assert.equal(transitionSubmission(subSucceeded, ['running'], 'waiting-for-input'), true);
  assert.equal(transitionSubmission(subSucceeded, ['waiting-for-input'], 'running'), true);
  assert.deepEqual(observed, []);

  // Terminal transitions fire once each; duplicate no-op transitions do not fire again.
  assert.equal(transitionSubmission(subSucceeded, ['running'], 'succeeded'), true);
  assert.equal(transitionSubmission(subSucceeded, ['running'], 'succeeded'), false);
  assert.equal(transitionSubmission(subFailed, ['queued'], 'failed', null, 'boom'), true);
  assert.equal(transitionSubmission(subCancelled, ['queued'], 'cancelled'), true);
  assert.deepEqual(observed, [
    subSucceeded.submissionId,
    subFailed.submissionId,
    subCancelled.submissionId,
  ]);

  // After unsubscribe, subsequent terminal transitions are ignored.
  unsubscribe();
  const subAfter = { ...sessionControlService.enqueue(userId, session.sessionId, 'after'), userId };
  assert.equal(transitionSubmission(subAfter, ['queued'], 'succeeded'), true);
  assert.equal(observed.length, 3);
});
