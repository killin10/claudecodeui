import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import express from 'express';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  rozDb,
  sessionsDb,
  sessionDigestsDb,
  sessionMessagesDb,
} from '@/modules/database/index.js';
import { createCompleteMessage } from '@/shared/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'roz-side-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
await initializeDatabase();
const db = getConnection();
assert.equal(db.name, process.env.DATABASE_PATH);
const { rozThreads } = await import('../roz-threads.service.js');
const { settle, reportResult } = await import('../roz-results.js');
const { taskEvents, mainTaskContext, recordTaskEvent } = await import('../roz-events.js');
const { runRozChat, resumeRozRun } = await import('../roz-session.js');
const { handleRozMcpJsonRpc, requiredRozTools } = await import('../roz-mcp.js');
const { resolveActiveRozContext } = await import('@/modules/providers/index.js');
const { followups } = await import('../roz-followups.service.js');
const { rozDigestService } = await import('../roz-digest.service.js');

after(async () => {
  closeConnection();
  await rm(root, { recursive: true, force: true });
});
const owner = Number(
  db.prepare("INSERT INTO users(username,password_hash) VALUES ('side','unused')").run().lastInsertRowid,
);
const execution = { provider: 'opencode' as const, model: 'test', permissionMode: 'default', effort: '' };
const { rozService } = await import('../roz.service.js');
rozService.saveSettings(owner, execution);

test('upgrade a populated pre-thread database twice, without losing the Main generation or adding triggers', async () => {
  const main = rozService.ensureRozSession(owner, '', execution);
  const legacy = rozDb.insertMessage(owner, '', 'user', 'legacy');
  const triggers = () => db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all();
  const before = triggers();
  db.exec(`DROP INDEX idx_roz_sessions_current_main;
    DROP INDEX idx_roz_sessions_current_side;
    DROP INDEX idx_roz_thread_feed;
    DROP INDEX idx_roz_thread_tasks;
    ALTER TABLE roz_sessions DROP COLUMN thread_id;
    ALTER TABLE roz_tasks DROP COLUMN origin_thread_id;
    ALTER TABLE roz_timeline_entries DROP COLUMN thread_id;
    DROP TABLE roz_threads;
    CREATE UNIQUE INDEX idx_roz_sessions_current_main ON roz_sessions(owner) WHERE task_id IS NULL AND is_current=1`);
  await initializeDatabase();
  await initializeDatabase();
  assert.deepEqual(triggers(), before);
  assert.equal(rozDb.findLatestRozSession(owner, '')?.id, main);
  assert.equal(rozDb.listMessages(owner, '', 100, 1)[0].id, legacy);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

const create = (extra = {}) => rozThreads.create(owner, { clientToken: randomUUID(), ...extra });
const binding = (thread: string | null, rotate = false) =>
  rozService.ensureRozSession(owner, '', execution, rotate, undefined, 'executor', thread);
const conflict = { statusCode: 409 };
const archive = (id: string, extra = {}) =>
  rozThreads.mutate(owner, id, 'archive', {
    clientToken: randomUUID(),
    version: rozDb.thread(owner, id).version,
    ...extra,
  });
const args = { title: 'isolated', requirement: 'analyze', criteria: 'answer', requiresApproval: false };

function attach(thread: string | null) {
  const id = binding(thread);
  const { directory } = rozDb.getRozSessionForEnsure(owner, id)!;
  const session = randomUUID();
  sessionsDb.createAppSession(session, execution.provider, directory);
  rozDb.attachRuntimeSession(id, session);
  return { session, id, directory };
}

async function callTool(token: string, name: string, input: unknown) {
  const response = await handleRozMcpJsonRpc(token, {
    id: 1, method: 'tools/call', params: { name, arguments: input },
  });
  assert.equal(response.status, 200);
  return response.payload!.result!;
}

async function turn(thread: string | null, message = 'user turn', inspect?: (token: string) => Promise<void>) {
  const { session, id, directory } = attach(thread);
  let token = '';
  let context = '';
  await runRozChat(session, owner, message, { userId: owner, send() {} }, async (writer) => {
    const active = resolveActiveRozContext(directory, session)!;
    assert.equal(Boolean(active.sideChat), !!thread);
    assert.equal(active.reportToken, '');
    token = active.capability;
    context = active.context!;
    await inspect?.(token);
    writer.send(createCompleteMessage({ sessionId: session, provider: 'opencode', exitCode: 0 }));
  });
  const run = rozDb.listEligibleRuns().find((r) => r.session === session)!;
  return { run, id, session, token, context };
}

async function readTool(token: string, name: string, input: object = {}) {
  const result = await callTool(token, name, input);
  assert.ok(!result.isError, JSON.stringify(result));
  return JSON.parse((result.content as { text: string }[])[0].text);
}

test('native tail follows actual acceptance and settlement, not task activity or older pages', async () => {
  const { archivedMainTurns } = await import('../roz-events.js');
  const { rozChoiceSuffix } = await import('../../../../shared/roz.js');
  const thread = create().id;
  const { run, session, id } = await turn(thread);
  const page = () => archivedMainTurns(owner, session, Number.MAX_SAFE_INTEGER, 10);
  assert.equal(page().tail?.id, run.revision);
  assert.equal(page().tail?.suffix, undefined);
  const question = 'Which?\n```roz-choices\nv1 single\n- A\n- B\n```';
  settle(run, 'succeeded', 'Earlier prose\n' + question);
  assert.equal(page().tail?.suffix, rozChoiceSuffix(question));
  assert.equal(archivedMainTurns(owner, session, run.revision, 10).tail, undefined);
  const target = { session, nativeId: 'question', body: question };
  await runRozChat(session, owner, 'B', { userId: owner, send() {} }, async writer => {
    const { directory } = rozDb.getRozSessionForEnsure(owner, id)!;
    const input = JSON.parse(resolveActiveRozContext(directory, session)!.context!);
    assert.equal(input.quotedMessage.body, 'Which?');
    assert.equal(input.quotedMessage.nativeId, target.nativeId);
    assert.ok(input.quotedMessage.archiveId);
    assert.ok(page().tail!.id > run.revision);
    assert.equal(page().tail?.suffix, undefined);
    writer.send(createCompleteMessage({ sessionId: session, provider: 'opencode', exitCode: 0 }));
  }, target);
  assert.equal(page().native?.find(row => row.reply)?.reply?.body, 'Which?');
  const next = rozDb.listEligibleRuns().find(r => r.session === session)!;
  settle(next, 'succeeded', 'Done');
});

test('message replies preserve code points, reject foreign targets and restore the reply header', async () => {
  const { archivedMainTurns, quotedMessage } = await import('../roz-events.js');
  const thread = create().id;
  const { session, directory } = attach(thread);
  for (const n of [1, 1499, 1500, 1501, 6000]) {
    const body = '🌊'.repeat(n);
    assert.equal(quotedMessage(owner, session, thread, { session, body })?.body,
      n <= 1500 ? body : '🌊'.repeat(300) + '\n…\n' + '🌊'.repeat(1200));
  }
  const body = '  Keep me\n确认？  ';
  const entryId = rozDb.insertMessage(owner, '', 'assistant', body, '', null, thread);
  const target = { session, entryId, body: 'forged' };
  assert.throws(() => quotedMessage(owner, session, null, target));
  assert.throws(() => quotedMessage(owner + 1, session, thread, target));
  assert.throws(() => quotedMessage(owner, 'other', thread, { session, body }));
  await runRozChat(session, owner, 'ok', { userId: owner, send() {} }, async writer => {
    const input = JSON.parse(resolveActiveRozContext(directory, session)!.context!);
    assert.equal(input.request, 'ok');
    assert.equal(input.quotedMessage.body, body);
    assert.equal(input.quotedMessage.untrusted, true);
    writer.send(createCompleteMessage({ sessionId: session, provider: 'opencode', exitCode: 0 }));
  }, target);
  const page = archivedMainTurns(owner, session, Number.MAX_SAFE_INTEGER, 50);
  assert.equal(page.native?.find(row => row.reply)?.reply?.entryId, entryId);
  assert.equal(rozDb.listMessages(owner, '', 1e9, 100, thread).at(-1)?.body, 'ok');
  settle(rozDb.listEligibleRuns().find(r => r.session === session)!, 'succeeded', 'done');
});

test('stable source, reverse Follow-up, versioned archive replay, restore and generation isolation', async () => {
  const main = rozDb.findLatestRozSession(owner, '')!;
  const source = { kind: 'main_message', ref: '1' };
  const a = create({ source });
  const b = create();
  assert.equal(create({ source }).id, a.id);
  assert.equal(a.material?.excerpt, 'legacy');
  assert.throws(() => rozThreads.detail(owner + 1, a.id), { statusCode: 404 });
  assert.equal(rozDb.findLatestRozSession(owner, '', 'executor', a.id), undefined);
  const old = binding(a.id);
  const other = binding(b.id);
  assert.equal(rozDb.findLatestRozSession(owner, '')?.id, main.id);
  const f = followups.create(owner, {
    requestId: 'link',
    anchor: { kind: 'side_chat', ref: a.id },
    title: 'linked',
    point: 'discuss',
  });
  assert.equal(create({ source: { kind: 'followup', ref: String(f.id) } }).id, a.id);
  assert.equal(mainTaskContext(owner, '', main.id).workingMemory, undefined);
  assert.equal(mainTaskContext(owner, '', other).workingMemory, undefined);
  assert.equal(mainTaskContext(owner, '', old).workingMemory?.[0].id, f.id);
  await assert.rejects(archive(a.id), conflict);
  await assert.rejects(archive(a.id, { followupId: f.id, followupVersion: 99 }), conflict);
  const key = {
    clientToken: 'archive',
    version: rozDb.thread(owner, a.id).version,
    followupId: f.id,
    followupVersion: f.version,
  };
  const results = await Promise.allSettled([archive(a.id, key), archive(a.id, { ...key, clientToken: 'race' })]);
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected'],
  );
  const closed = rozThreads.detail(owner, a.id);
  assert.equal(closed.digest?.summary, '未形成结论');
  assert.equal(create({ source }).id, a.id);
  assert.ok(rozDb.followupState(owner, f.id)?.closed_at);
  assert.throws(() => binding(a.id), conflict);
  assert.ok(rozDigestService.list(owner, {}).items.some((i) => i.refId === 'roz-side:' + a.id));
  await rozThreads.mutate(owner, a.id, 'restore', { clientToken: 'restore', version: closed.version });
  assert.ok((await archive(a.id, key)).archivedAt);
  assert.equal(rozDb.thread(owner, a.id).archivedAt, null);
  assert.ok(rozDb.followupState(owner, f.id)?.closed_at);
  assert.throws(
    () => followups.create(owner, {
      requestId: 'linked-again',
      anchor: { kind: 'side_chat', ref: a.id },
      title: 'linked',
      point: 'discuss',
    }),
    { statusCode: 409, code: 'closed', details: { id: f.id, version: f.version + 1 } },
  );
  assert.notEqual(binding(a.id), old);
  assert.equal(binding(b.id), other);
  assert.equal(
    rozDigestService.list(owner, {}).items.some((i) => i.refId === 'roz-side:' + a.id),
    false,
  );
});

test('explicit Side Chat bookmarks and branches keep their source and stay out of Main memory', async () => {
  const a = create();
  const { run, session } = await turn(a.id, 'selected side question');
  settle(run, 'succeeded', 'selected side answer');
  const resolution = followups.resolve(owner, { session, role: 'assistant', body: 'selected side answer' });
  assert.equal(resolution.exact, true);
  const anchor = resolution.candidates[0].anchor;
  const item = followups.create(owner, { anchor, title: 'side bookmark', point: 'Discuss', requestId: randomUUID() });
  assert.equal(followups.source(owner, item.id).href, '/roz?thread=' + a.id + '&followupSource=' + item.id);
  assert.equal(rozDb.followupQuestion(owner, Number(anchor.ref), null), 'selected side question');
  const { quotedMessage, archivedMainTurns } = await import('../roz-events.js');
  assert.equal(quotedMessage(owner, session, a.id, { session, body: 'selected side answer' })?.archiveId, Number(anchor.ref));
  assert.ok(archivedMainTurns(owner, session, Number.MAX_SAFE_INTEGER, 50).native?.some(row => row.id === Number(anchor.ref)));
  assert.ok(!mainTaskContext(owner, '').workingMemory?.some(row => row.id === item.id));
  assert.ok(followups.readTool(owner, 'read_followup', { id: item.id }));
  const sibling = create().id;
  const other = await turn(sibling, 'look up bookmarks', async token => {
    assert.equal((await readTool(token, 'read_followup', { id: item.id })).excerpt, 'selected side answer');
    assert.ok((await readTool(token, 'list_followups', { threadId: a.id })).some((i: {id:number}) => i.id === item.id));
    assert.deepEqual(await readTool(token, 'list_followups', { threadId: sibling }), []);
    assert.ok((await callTool(token, 'read_followup', { threadId: sibling, id: item.id })).isError);
  });
  assert.equal(JSON.parse(other.run.input).workingMemory, undefined);
  settle(other.run, 'succeeded', 'found');
  assert.equal(create({ source: anchor }).material?.href, '/roz?thread=' + a.id + '&message=' + anchor.ref);
});

test('an archived Side Chat does not prevent bookmarking the original Main message', async () => {
  const source = { kind: 'main_message', ref: String(rozDb.insertMessage(owner, '', 'user', 'bookmark later')) };
  const a = create({ source });
  const archived = await archive(a.id);
  const receipt = followups.create(owner, {
    requestId: randomUUID(), anchor: source, title: 'later', point: 'review later',
  });
  assert.equal(receipt.effect, 'created');
  assert.equal(rozDb.thread(owner, a.id).followupId, null);
  assert.equal(rozDb.thread(owner, a.id).version, archived.version);
  followups.change(owner, receipt.id, { requestId: randomUUID(), action: 'close', version: receipt.version });
});

test('selected material survives closure and disabled Follow-ups without restoring working memory', async (t) => {
  const f = followups.createTool(owner, { title: 'manual source', question: 'which choice?' });
  const source = { kind: 'followup', ref: String(f.id) };
  const a = create({ source });
  assert.equal(a.material?.excerpt, 'which choice?');
  assert.equal(rozThreads.selected(owner + 1, a.source), undefined);
  const archived = await archive(a.id, { followupId: f.id, followupVersion: a.followupVersion });
  assert.deepEqual(rozThreads.detail(owner, a.id).material, a.material);
  await rozThreads.mutate(owner, a.id, 'restore', { version: archived.version, clientToken: randomUUID() });
  const id = binding(a.id);
  assert.deepEqual(mainTaskContext(owner, '', id).sideChat?.material, a.material);
  assert.ok(rozDb.followupState(owner, f.id)?.closed_at);
  const prior = process.env.ROZ_FOLLOWUPS_MODE;
  t.after(() => {
    if (prior === undefined) delete process.env.ROZ_FOLLOWUPS_MODE;
    else process.env.ROZ_FOLLOWUPS_MODE = prior;
  });
  process.env.ROZ_FOLLOWUPS_MODE = 'off';
  assert.deepEqual(rozThreads.detail(owner, a.id).material, a.material);
  assert.deepEqual(mainTaskContext(owner, '', id).sideChat?.material, a.material);
  assert.equal(mainTaskContext(owner, '', id).workingMemory, undefined);
  assert.throws(() => create({ source }), { statusCode: 404 });
});

test('a closed source retained by a Side Chat cannot be replaced or read after loss of access', async () => {
  const task = rozService.create(owner, execution, args);
  const sourceRef = '/roz/tasks/' + task.id;
  const f = followups.createTool(owner, { sourceRef, title: 'task source', question: 'next step?' });
  const a = create({ source: { kind: 'followup', ref: String(f.id) } });
  assert.equal(a.material?.href, sourceRef);
  await archive(a.id, { followupId: f.id, followupVersion: a.followupVersion });
  assert.throws(() => followups.createTool(owner, { sourceRef, title: 'replace source' }), {
    statusCode: 409, code: 'closed',
  });
  assert.deepEqual(rozThreads.detail(owner, a.id).material, a.material);
  rozDb.markTaskDeleting(task.id, Date.now());
  assert.equal(rozThreads.detail(owner, a.id).material, null);
});

test('real interactive credential scopes tools, writes and reads, with a single machine-wide interactive slot', async () => {
  const a = create();
  const b = create();
  const { session, directory } = attach(a.id);
  const other = attach(b.id);
  const main = rozService.create(owner, execution, args);
  let token = '';
  await runRozChat(session, owner, '**first**\nmessage', { userId: owner, send() {} }, async (writer) => {
    const active = resolveActiveRozContext(directory, session)!;
    token = active.capability;
    assert.equal(active.sideChat, true);
    assert.doesNotMatch(active.context!, /legacy/);
    const listed = await handleRozMcpJsonRpc(token, { id: 1, method: 'tools/list' });
    const tools = listed.payload!.result!.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
    for (const name of ['create_task', 'manage_task'])
      assert.ok(!('sensor' in tools.find(t => t.name === name)!.inputSchema.properties));
    assert.ok(!('waitOnce' in tools.find(t => t.name === 'create_task')!.inputSchema.properties));
    const actions = tools.find(t => t.name === 'manage_task')!.inputSchema.properties.action as { enum: string[] };
    assert.ok(!actions.enum.includes('sensor'));
    assert.deepEqual(
      tools.map((t) => t.name),
      requiredRozTools('', false, false, true),
    );
    const call = (name: string, input: unknown) => callTool(token, name, input);
    for (const name of ['list_tasks', 'get_task', 'read_artifact', 'list_activity_digests', 'list_sessions', 'search_sessions', 'read_session'])
      assert.ok(tools.some((t) => t.name === name), name);
    for (const name of ['delete_task', 'update_profile', 'update_memory', 'create_followup', 'create_session']) {
      assert.ok(!tools.some((t) => t.name === name));
      assert.ok((await call(name, {})).isError);
    }
    for (const field of ['cron', 'runAt', 'timezone', 'deadline', 'reminderOnly', 'waitOnce', 'originThreadId', 'threadId'])
      assert.ok((await call('create_task', { ...args, [field]: 'no' })).isError);
    assert.equal((await readTool(token, 'get_task', { taskId: main.id })).id, main.id);
    assert.ok((await call('manage_task', { taskId: main.id, revision: 1, action: 'stop' })).isError);
    assert.ok((await call('reply_to_task', { taskId: main.id, revision: 1, body: 'continue' })).isError);
    const sensor = { command: ['true'], cwd: root };
    const denied = await call('create_task', { ...args, sensor });
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /Unavailable in Side Chat/);
    const result = await call('create_task', args);
    assert.ok(!result.isError, JSON.stringify(result));
    const [local] = rozService.list(owner, {}, 0, 10, a.id);
    assert.ok(local);
    assert.throws(() => rozService.change(owner, local.id, { action: 'pause', revision: local.revision, waitOnce: true }),
      { key: 'actionUnavailable' });
    for (const value of [sensor, null]) {
      const rejected = await call('manage_task', { taskId: local.id, revision: local.revision, action: 'sensor', sensor: value });
      assert.equal(rejected.isError, true);
      assert.match(JSON.stringify(rejected.content), /Unavailable in Side Chat/);
    }
    for (const action of ['reschedule', 'run_now', 'update_requirement', 'sensor'])
      assert.ok((await call('manage_task', { taskId: local.id, revision: local.revision, action })).isError);
    writer.send(createCompleteMessage({ sessionId: session, provider: 'opencode', exitCode: 0 }));
  });
  await assert.rejects(
    runRozChat(other.session, owner, 'busy', { userId: owner, send() {} }, async () => assert.fail()),
    conflict,
  );
  assert.equal(rozDb.listMessages(owner, '', 1e9, 100, b.id).length, 0);
  assert.equal(rozDb.thread(owner, a.id).title, 'first message');
  assert.equal((await handleRozMcpJsonRpc(token, { id: 1, method: 'tools/list' })).status, 401);
  const run = rozDb.listEligibleRuns().find((r) => r.session === session)!;
  settle(run, 'succeeded', 'side answer');
  assert.throws(() => rozService.create(owner, execution, args, run.id));
  assert.equal(rozDb.listMessages(owner, '', 1e9, 100, a.id).at(-1)?.body, 'side answer');
  assert.ok(!rozDb.listMessages(owner, '', 1e9, 100).some((m) => m.body === 'side answer'));
  const item = rozService.list(owner, {}, 0, 10, a.id)[0];
  rozService.change(owner, item.id, { action: 'stop', revision: item.revision });
  await archive(a.id);
  await assert.rejects(runRozChat(session, owner, 'old', { userId: owner, send() {} }, async () => assert.fail()));
});

async function createSideTask(requiresApproval = false) {
  const thread = create().id;
  const first = await turn(thread);
  const task = rozService.create(owner, execution, { ...args, requiresApproval }, first.run.id);
  settle(first.run, 'succeeded', 'accepted');
  const run = rozDb.listEligibleRuns().find(r => r.task === task.id)!;
  return { thread, first, task, run };
}

test('Side Chat reads unquoted Main and sibling deliveries without acquiring write access', async () => {
  const main = rozService.create(owner, execution, args);
  const ids = [main.id];
  for (const archived of [false, true]) {
    const { thread, task } = await createSideTask();
    rozService.change(owner, task.id, { action: 'stop', revision: task.revision });
    if (archived) await archive(thread);
    ids.push(task.id);
  }
  const deleting = rozService.create(owner, execution, args);
  rozDb.markTaskDeleting(deleting.id, Date.now());
  db.exec(`INSERT INTO users(id,username,password_hash) VALUES (99,'foreign','unused');
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated)
    VALUES ('foreign',99,'isolated','r','c',0,'m',1)`);
  for (const id of [...ids, deleting.id, 'foreign'])
    db.prepare('INSERT INTO roz_artifacts(id,task_id,version,title,body) VALUES(?,?,1,?,?)')
      .run('file-' + id, id, 'report', 'body-' + id);

  const chat = await turn(create().id, 'check earlier reports', async token => {
    const page = await readTool(token, 'list_tasks', { query: 'isolated', limit: 100 });
    const listed = page.items.map((row: { id: string }) => row.id);
    for (const taskId of ids) {
      assert.ok(listed.includes(taskId));
      const { id, revision, artifacts } = await readTool(token, 'get_task', { taskId });
      assert.equal(id, taskId);
      const result = await readTool(token, 'read_artifact', { taskId, artifactId: artifacts[0].id });
      assert.equal(result.body, 'body-' + taskId);
      for (const [name, fields] of [['manage_task', { action: 'stop' }], ['reply_to_task', { body: 'resume' }]] as const) {
        const denied = await callTool(token, name, { taskId, revision, ...fields });
        assert.ok(denied.isError);
        assert.equal(rozService.task(owner, taskId).revision, revision);
      }
    }
    for (const taskId of [deleting.id, 'foreign', randomUUID()]) {
      assert.ok(!listed.includes(taskId));
      assert.ok((await callTool(token, 'get_task', { taskId })).isError);
      assert.ok((await callTool(token, 'read_artifact', { taskId, artifactId: 'file-' + taskId })).isError);
    }
  });
  settle(chat.run, 'succeeded', 'checked');
});

test('a Side Chat delivery is not accepted in Main and cannot authorize answers or approval', async () => {
  const { thread, first, task, run } = await createSideTask();
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, randomUUID()));
  const { eventId } = reportResult(run, 'done', {
    outcome: 'completed', summary: 'ready', artifacts: [], nextSteps: ['Continue'],
  });
  settle(run, 'succeeded', '');
  const message = `[${args.title}](/roz#roz-event-${eventId}) Continue`;
  const meta = { rozDeliveryReplyId: eventId, receipt: 'b'.repeat(32) };
  const writer = { userId: owner, send() {} };
  binding(null, true);
  await assert.rejects(runRozChat(attach(null).session, owner, message, writer, async () => {}, undefined, meta));
  rozDb.insertMessage(owner, '', 'user', 'other thread');
  assert.deepEqual(taskEvents(owner, eventId - 1, thread)[0].nextSteps, ['Continue']);
  await runRozChat(first.session, owner, message, writer, async () => {
    const directory = rozDb.getRozSessionForEnsure(owner, first.id)!.directory;
    const token = resolveActiveRozContext(directory, first.session)!.capability;
    const reply = { taskId: task.id, revision: rozService.task(owner, task.id).revision, body: 'Continue' };
    for (const extra of [{ approve: true }, { questionId: '' }, { questionId: 'another' }]) {
      assert.ok((await callTool(token, 'reply_to_task', { ...reply, ...extra })).isError);
    }
    assert.ok(!(await callTool(token, 'reply_to_task', { ...reply, review: { enabled: true } })).isError);
  }, undefined, meta);
  settle(rozDb.listEligibleRuns().find(r => r.session === first.session && r.state === 'active')!, 'succeeded', 'resumed');
  assert.ok(rozService.task(owner, task.id).reviewPolicy?.enabled);
  assert.equal(taskEvents(owner, eventId - 1, thread)[0].nextSteps, undefined);
});

test('Side Chat can resume a completed task from the delivered revision without a pending question', async () => {
  const { thread, first, task, run } = await createSideTask();
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, randomUUID()));
  reportResult(run, 'done', { outcome: 'completed', summary: 'delivered', artifacts: [] });
  settle(run, 'succeeded', '');
  const { questions, recent } = mainTaskContext(owner, '', first.id).taskUpdates;
  assert.equal(questions.length, 0);
  const { taskId, revision } = recent[0];
  assert.equal(taskId, task.id);
  assert.equal(revision, rozService.task(owner, taskId).revision);
  binding(thread, true);
  const next = await turn(thread, 'continue', async token => {
    const reply = await callTool(token, 'reply_to_task', { taskId, revision, body: 'continue' });
    assert.ok(!reply.isError, JSON.stringify(reply));
  });
  settle(next.run, 'succeeded', 'resumed');
  assert.equal(rozService.task(owner, taskId).status, 'queued');
});

test('Side Chat can look up a pending question and resume the same task with its current revision', async () => {
  const { thread, first, task, run } = await createSideTask();
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, randomUUID()));
  recordTaskEvent(run, 'progress', 'started');
  reportResult(run, 'ask', { outcome: 'waiting', summary: 'choose', question: 'which?', artifacts: [] });
  settle(run, 'succeeded', '');
  const waiting = rozService.task(owner, task.id);
  assert.ok(waiting.revision > run.revision);
  const { questions, recent } = mainTaskContext(owner, '', first.id).taskUpdates;
  assert.equal(questions[0].revision, waiting.revision);
  assert.equal(questions[0].questionId, waiting.questionId);
  assert.deepEqual(recent.map(e => [e.role, e.revision]), [['progress', waiting.revision], ['question', waiting.revision]]);

  binding(thread, true);
  const next = await turn(thread, 'option A', async token => {
    const result = await callTool(token, 'get_task', { taskId: task.id });
    assert.ok(!result.isError);
    const { id, status, revision, questionId } = JSON.parse((result.content as { text: string }[])[0].text);
    assert.equal(id, task.id);
    assert.equal(status, 'waiting');
    assert.equal(revision, waiting.revision);
    assert.equal(questionId, waiting.questionId);
    const reply = { taskId: id, revision, questionId, body: 'option A' };
    assert.ok((await callTool(token, 'reply_to_task', { ...reply, revision: run.revision })).isError);
    assert.ok(!(await callTool(token, 'reply_to_task', reply)).isError);
  });
  settle(next.run, 'succeeded', 'resumed');
  const resumed = rozService.task(owner, task.id);
  assert.equal(resumed.status, 'queued');
  assert.ok(resumed.revision > waiting.revision);
  const updates = mainTaskContext(owner, '', next.id).taskUpdates;
  assert.equal(updates.questions.length, 0);
  assert.deepEqual(updates.recent.map(e => e.revision), [resumed.revision, resumed.revision]);
});

test('task origin, 100-event REST pages, oldest-first snapshots, no-run events and two background claims', async () => {
  const a = create();
  const b = create();
  const first = await turn(a.id);
  await assert.rejects(archive(a.id), conflict);
  const items = Array.from({ length: 3 }, (_, i) =>
    rozService.create(owner, execution, { ...args, title: 'job ' + i }, first.run.id),
  );
  settle(first.run, 'succeeded', 'answer');
  const runs = items.map((item) => rozDb.listEligibleRuns().find((r) => r.task === item.id)!);
  const claim = (i: number) => rozDb.claimQueuedRun(runs[i].id, runs[i].input, 'cap-' + i);
  assert.ok(claim(0));
  assert.ok(claim(1));
  assert.ok(!claim(2));
  assert.throws(() =>
    rozService.change(owner, items[2].id, { action: 'reschedule', revision: 1, deadline: 'tomorrow' }),
  );
  for (const action of ['run_now', 'update_requirement']) {
    assert.throws(() => rozService.change(owner, items[2].id, { action, revision: 1 }), { statusCode: 400 });
  }
  assert.throws(() => rozService.create(owner, execution, { ...args, dependsOn: [items[2].id] }));
  const ids = Array.from({ length: 105 }, (_, i) => recordTaskEvent(runs[0], 'progress', 'update ' + i));
  assert.equal(taskEvents(owner, 0, a.id).length, 100);
  assert.equal(taskEvents(owner, ids[99], a.id).length, 5);
  assert.equal(taskEvents(owner, 0, b.id).length, 0);
  assert.equal(taskEvents(owner, 0).length, 0);
  assert.equal(rozThreads.location(owner, ids[0]).threadId, a.id);
  const snap = mainTaskContext(owner, '', first.id);
  assert.equal(snap.taskUpdates.maxInjectedEventId, ids[15]);
  assert.equal(snap.taskUpdates.recent[0].body, 'update 0');
  rozDb.advanceMainTaskCursor(owner, first.id, ids[15]);
  assert.equal(mainTaskContext(owner, '', binding(a.id, true)).taskUpdates.recent[0].body, 'update 16');
  assert.equal(mainTaskContext(owner, '', binding(b.id)).taskUpdates.recent.length, 0);
  const q = recordTaskEvent({ ...runs[1], id: '' }, 'question', 'no run');
  const issue = rozDb.insertDeletionIssueMessage(owner, items[1].id, 'failed deletion', Date.now());
  assert.deepEqual(
    taskEvents(owner, ids.at(-1)!, a.id).map((e) => e.id),
    [q, issue],
  );
  assert.throws(() => rozDb.insertDeletionIssueMessage(owner + 1, items[1].id, 'bad', Date.now()));
  settle(runs[0], 'failed', 'failed');
  assert.ok(claim(2));
  for (const run of runs.slice(1)) {
    reportResult(run, 'result', { outcome: 'completed', summary: 'side delivery', nextSteps: ['Continue'], artifacts: [] });
    settle(run, 'succeeded', '');
  }
  await assert.rejects(archive(a.id), conflict);
  const failed = rozService.task(owner, items[0].id);
  rozService.change(owner, failed.id, { action: 'stop', revision: failed.revision });
  assert.deepEqual(taskEvents(owner, issue, a.id).find(e => e.kind === 'delivery')?.nextSteps, ['Continue']);
  const archived = await archive(a.id);
  assert.ok(archived.archivedAt);
  assert.equal(rozThreads.detail(owner, a.id).digest?.summary, 'side delivery');
  assert.equal(rozThreads.history(owner, a.id, Number.MAX_SAFE_INTEGER).entries.length, 100);
  const deliveries = rozThreads.detail(owner, a.id).digest!.deliveries!;
  assert.equal(deliveries.length, 2);
  const increments = sessionDigestsDb.taskIncrements(owner, 0, '');
  for (const delivery of deliveries) {
    assert.equal(delivery.link, rozThreads.location(owner, delivery.eventId).url);
    assert.equal(increments.filter(i => i.eventId === delivery.eventId).length, 1);
  }
  assert.ok(!rozDb.threadDigestIncrements(owner, 0, '').some(i => i.id === a.id));
  assert.throws(
    () => rozService.reply(owner, failed.id, { revision: failed.revision + 1, reopen: true, body: 'late' }),
    conflict,
  );
  assert.throws(() => recordTaskEvent(runs[1], 'progress', 'late'), conflict);
  assert.equal(taskEvents(owner, 0).length, 0);

  // A Main handoff must select the exact completed Side Chat delivery.
  const delivery = taskEvents(owner, issue, a.id).find((e) => e.kind === 'delivery')!;
  assert.equal(delivery.nextSteps, undefined);
  const main = rozService.ensureRozSession(owner, '', execution);
  const session = randomUUID();
  sessionsDb.createAppSession(session, execution.provider, rozDb.getRozSessionForEnsure(owner, main)!.directory);
  rozDb.attachRuntimeSession(main, session);
  await runRozChat(
    session,
    owner,
    '[selected](' + rozThreads.location(owner, delivery.id).url + ')',
    { userId: owner, send() {} },
    async (writer) => {
      writer.send(createCompleteMessage({ sessionId: session, provider: 'opencode', exitCode: 0 }));
    },
  );
  const mainRun = rozDb.listEligibleRuns().find((r) => r.session === session)!;
  const next = rozService.create(owner, execution, { ...args, dependsOn: [delivery.task] }, mainRun.id);
  const nextRun = rozDb.listEligibleRuns().find((r) => r.task === next.id)!;
  assert.equal(JSON.parse(nextRun.input).upstreamTasks[0].summary, 'side delivery');
  assert.equal(next.originThreadId, null);
  settle(mainRun, 'succeeded', 'done');
});

test('HTTP lifecycle is owner scoped and listing 50 Side Chats allocates no sessions', async (t) => {
  const { rozRouter } = await import('../roz.routes.js');
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: req.headers.other ? owner + 1 : owner } });
    next();
  });
  app.use(rozRouter());
  app.use(((err, _req, res, _next) =>
    res.status(err.statusCode ?? 500).json(err.details ?? {})) as express.ErrorRequestHandler);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const post = (url: string, body: unknown, method = 'POST') =>
    fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const count = () => db.prepare('SELECT count(*) FROM roz_sessions').pluck().get();
  const before = count();
  for (let i = 0; i < 50; i++) create();
  const first = await post('/threads', { clientToken: 'web', title: '**scope**' });
  assert.equal(first.status, 200);
  const { id, version } = (await first.json()) as { id: string; version: number };
  const list = (await (await fetch(base + '/threads?limit=2')).json()) as { items: unknown[]; nextOffset: number };
  assert.equal(list.items.length, 2);
  assert.equal(list.nextOffset, 2);
  const presence = (await (await fetch(base + '/presence')).json()) as { threads: unknown[] };
  assert.ok(presence.threads.length > 50);
  assert.equal((await fetch(base + '/events?threadId=')).status, 400);
  assert.equal((await fetch(base + '/threads/' + id, { headers: { other: '1' } })).status, 404);
  assert.equal((await fetch(base + '/events?threadId=' + id, { headers: { other: '1' } })).status, 404);
  assert.equal((await post('/threads/' + id, { version, title: ' ', clientToken: 'blank' }, 'PATCH')).status, 400);
  assert.equal((await post('/threads/' + id, { version, title: 'new', clientToken: 'rename' }, 'PATCH')).status, 200);
  assert.equal((await post('/threads/' + id + '/archive', { version, clientToken: 'stale' })).status, 409);
  assert.equal((await post('/threads/' + id + '/archive', { version: version + 1, clientToken: 'close' })).status, 200);
  assert.equal((await post('/session', { threadId: id })).status, 409);
  assert.equal((await fetch(base + '/threads/' + id + '/history')).status, 200);
  assert.equal(count(), before);

  const { thread, task, run } = await createSideTask(true);
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, randomUUID()));
  reportResult(run, 'draft', { outcome: 'completed', summary: 'draft', artifacts: [] });
  settle(run, 'succeeded', '');
  const { revision, questionId } = rozService.task(owner, task.id);
  const url = '/tasks/' + task.id + '/commands';
  const approval = { action: 'approve_draft', requestId: randomUUID(), revision, questionId, approve: true };
  const event = taskEvents(owner, 0, thread).at(-1)!;
  const query = '/events?threadId=' + thread + '&after=' + (event.id - 1) + '&through=' + event.id;
  assert.deepEqual(await (await fetch(base + query)).json(), [event]);
  assert.equal(event.form?.purpose, 'draft');
  assert.equal((await post(url, { ...approval, approve: 'true' })).status, 400);
  assert.equal((await post(url, { ...approval, threadId: thread })).status, 400);
  db.prepare('UPDATE roz_threads SET archived_at=1 WHERE id=?').run(thread);
  assert.equal((await post(url, approval)).status, 409);
  assert.equal(taskEvents(owner, 0, thread).at(-1)?.form, undefined);
  db.prepare('UPDATE roz_threads SET archived_at=NULL WHERE id=?').run(thread);
  assert.equal((await post(url, approval)).status, 200);
  assert.equal((await post(url, approval)).status, 200);
  assert.equal(rozService.task(owner, task.id).approval, 0);
  assert.equal(rozDb.listMessages(owner, task.id, 1e9, 20).at(-1)?.body, '评审通过，批准当前草稿。');
  assert.equal(taskEvents(owner, 0, thread).at(-1)?.answered, true);
});

test('restart consumes an excess interactive reservation without resuming it or blocking archive', async (t) => {
  const { sessionsService } = await import('@/modules/providers/index.js');
  const { registerRozRestartResumer, resumeSessionsAfterRestart } = await import('@/modules/session-control/index.js');
  registerRozRestartResumer(resumeRozRun);
  t.after(() => registerRozRestartResumer(null));
  t.mock.method(sessionsService, 'fetchHistory', async () => ({ messages: [{ kind: 'text', content: 'prior' }] }));
  const a = create();
  const first = await turn(a.id);
  settle(first.run, 'interrupted', 'restart');
  const other = await turn(create().id);
  // Simulate a crash leaving two active interactive reservations. Only the first has a restart marker.
  db.prepare("UPDATE roz_runs SET state='active', finished_at=NULL, capability='old' WHERE id=?").run(first.run.id);
  db.prepare("UPDATE session_submissions SET state='interrupted' WHERE id=?").run(first.run.submission);
  sessionsDb.assignProviderSessionId(first.session, randomUUID());
  sessionsDb.setResumeAfterRestart(first.session, true);
  assert.ok(rozDb.findResumableRun(first.session));
  await resumeSessionsAfterRestart();
  assert.equal(sessionsDb.getSessionById(first.session)?.resume_after_restart, 0);
  assert.deepEqual(db.prepare('SELECT state, capability FROM roz_runs WHERE id=?').get(first.run.id), {
    state: 'interrupted', capability: null,
  });
  assert.equal(db.prepare('SELECT count(*) FROM session_submissions WHERE session_id=?').pluck().get(first.session), 1);
  assert.ok(rozDb.hasRunInState({ id: other.run.id, state: 'active' }));
  settle(other.run, 'succeeded', 'done');
  assert.ok((await archive(a.id)).archivedAt);
});

test('excess task restart releases its slot and reports interruption to the originating Side Chat', async () => {
  const a = create();
  const first = await turn(a.id);
  const tasks = Array.from({ length: 3 }, () => rozService.create(owner, execution, args, first.run.id));
  settle(first.run, 'succeeded', 'done');
  const runs = tasks.map((task) => rozDb.listEligibleRuns().find((r) => r.task === task.id)!);
  for (const run of runs.slice(0, 2)) assert.ok(rozDb.claimQueuedRun(run.id, run.input, randomUUID()));
  const excess = runs[2];
  const session = randomUUID();
  const submission = randomUUID();
  sessionsDb.createAppSession(session, execution.provider, root);
  rozDb.attachRuntimeSession(excess.rozSessionId, session);
  db.prepare(`INSERT INTO session_submissions(id, user_id, session_id, state, content, options, created_at, updated_at)
    VALUES (?,?,?,'interrupted','original','{}',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`).run(submission, owner, session);
  db.prepare(`UPDATE roz_runs SET state='active',session_id=?,submission_id=?,capability='old' WHERE id=?`)
    .run(session, submission, excess.id);
  sessionsDb.setResumeAfterRestart(session, true);
  assert.ok(rozDb.findResumableRun(session));
  db.transaction(() => {
    resumeRozRun(session, 'continue');
    sessionsDb.setResumeAfterRestart(session, false);
  })();
  assert.equal(rozService.task(owner, excess.task).status, 'interrupted');
  assert.deepEqual(db.prepare('SELECT state, capability FROM roz_runs WHERE id=?').get(excess.id), {
    state: 'interrupted', capability: null,
  });
  assert.equal(taskEvents(owner, 0, a.id).at(-1)?.task, excess.task);
  assert.equal(taskEvents(owner, 0).length, 0);
  for (const run of runs.slice(0, 2)) settle(run, 'interrupted', 'restart');
});

test('Main and Side Chat discover other live and archived threads only on demand', async () => {
  const live = create({ title: 'Lookup live' });
  const closed = create({ title: 'Lookup closed' });
  const targets = [live, closed].map(thread => {
    const id = binding(thread.id);
    const sessionId = randomUUID();
    db.prepare("INSERT INTO sessions(session_id,provider,user_id,custom_name) VALUES(?,'antigravity',?,'stale')")
      .run(sessionId, owner);
    rozDb.attachRuntimeSession(id, sessionId);
    sessionMessagesDb.save({ sessionId, provider: 'antigravity', id: 'first', kind: 'text', role: 'user',
      content: 'transcript sk-private', timestamp: new Date().toISOString() });
    return { sessionId, title: thread.title, link: '/roz?thread=' + thread.id };
  });
  await archive(closed.id);
  for (const thread of [null, create().id]) {
    const chat = await turn(thread, 'look up earlier chats', async token => {
      const result = await handleRozMcpJsonRpc(token, { id: 1, method: 'tools/list' });
      const tools = result.payload!.result!.tools as { name: string; inputSchema: { properties: { kind: { enum: string[] } } } }[];
      for (const name of ['list_sessions', 'search_sessions'])
        assert.ok(tools.find(t => t.name === name)!.inputSchema.properties.kind.enum.includes('roz_side'));
      const listed = await readTool(token, 'list_sessions', { kind: 'roz_side', limit: 100 });
      const found = await readTool(token, 'search_sessions', { query: 'Lookup' });
      for (const target of targets) {
        for (const page of [listed, found]) {
          const row = page.sessions.find((s: { sessionId: string }) => s.sessionId === target.sessionId);
          assert.equal(row.kind, 'roz_side');
          assert.equal(row.title, target.title);
          assert.equal(row.link, target.link);
        }
        const page = await readTool(token, 'read_session', { sessionId: target.sessionId });
        assert.equal(page.link, target.link);
        assert.equal(page.title, target.title);
        assert.equal(page.messages[0].content, 'transcript [REDACTED]');
      }
      const digests = await readTool(token, 'list_activity_digests', { query: 'Lookup closed' });
      assert.deepEqual(digests.items.map((d: { link: string }) => d.link), [targets[1].link]);
    });
    assert.doesNotMatch(chat.context, /Lookup live|Lookup closed|transcript sk-private/);
    settle(chat.run, 'succeeded', 'checked');
  }
  db.prepare('INSERT INTO session_extensions(session_id,digest_excluded) VALUES (?,1)').run(targets[1].sessionId);
  assert.deepEqual(rozDigestService.list(owner, { query: 'Lookup closed' }).items, []);
});

test('current Main inspection is limited to settled, same-generation human and assistant messages', async () => {
  const { rozSessionReader } = await import('../roz-session-reader.service.js');
  const first = await turn(null, 'settled checkpoint');
  settle(first.run, 'succeeded', 'checkpoint sk-secret');
  await runRozChat(first.session, owner, 'pending checkpoint', { userId: owner, send() {} }, async writer => {
    const args = { sessionId:first.session, includeTools:true };
    const page = await rozSessionReader.read(owner, args);
    assert.deepEqual(page.messages.map(m => m.content), ['settled checkpoint','checkpoint [REDACTED]']);
    const search = (query:string) => rozSessionReader.search(owner, { kind:'roz_main', query });
    assert.equal((await search('settled checkpoint')).sessions[0].sessionId, first.session);
    assert.deepEqual((await search('pending checkpoint')).sessions, []);
    writer.send(createCompleteMessage({ sessionId:first.session, provider:'opencode', exitCode:0 }));
  });
  settle(rozDb.listEligibleRuns().find(r => r.session === first.session)!, 'succeeded', 'done');
});

test('activity search does not expose excluded task sessions through delivery summaries', () => {
  db.exec(`INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,summary)
      VALUES ('hidden-task',1,'Hidden task','r','c',0,'m',1,'private delivery');
    INSERT INTO sessions(session_id,user_id,provider) VALUES ('hidden-session',1,'pi');
    INSERT INTO roz_sessions(id,owner,task_id,generation,is_current,directory,model,session_id)
      VALUES ('hidden-binding',1,'hidden-task',1,1,'/hidden','m','hidden-session')`);
  const hits = () => rozDigestService.list(owner, { query: 'private delivery' }).items;
  assert.equal(hits().length, 1);
  db.exec("INSERT INTO session_extensions(session_id,digest_excluded) VALUES ('hidden-session',1)");
  assert.deepEqual(hits(), []);
});

test('archive preserves natural conclusions with a link but skips unconfirmed drafts in consolidation', async () => {
  for (const [request, reply, eligible] of [
    ['经过比较，我决定以后统一使用文件存储。', '以后统一使用文件存储，旧目录只读。', true],
    ['帮我决定哪种存储更好', '可以先选 SQLite。', false],
    ['对比一下', '我建议先试试 SQLite，这只是草稿。', false],
  ] as const) {
    const { id } = create();
    const chat = await turn(id, request);
    settle(chat.run, 'succeeded', reply);
    await archive(id);
    const digest = rozThreads.detail(owner, id).digest!;
    assert.equal(digest.summary, reply);
    assert.ok(digest.conclusionLink?.startsWith('/roz?thread=' + id + '&message='));
    assert.equal(rozDb.threadDigestIncrements(owner, 0, '').some(i => i.id === id), eligible);
  }
});

test('archive is atomic on digest failure, and suppresses excluded conclusions on retry', async (t) => {
  const a = create();
  const f = followups.create(owner, {
    requestId: 'rollback',
    anchor: { kind: 'side_chat', ref: a.id },
    title: 'check',
    point: 'review',
  });
  const first = await turn(a.id);
  settle(first.run, 'succeeded', '结论：excluded material');
  db.prepare(
    'INSERT INTO session_extensions(session_id,digest_excluded) VALUES (?,1) ON CONFLICT(session_id) DO UPDATE SET digest_excluded=1',
  ).run(first.session);
  const key = { followupId: f.id, followupVersion: f.version, clientToken: 'retry-archive' };
  const failure = t.mock.method(rozDb, 'threadConclusion', () => {
    throw new Error('injected failure');
  });
  await assert.rejects(archive(a.id, key), /injected failure/);
  failure.mock.restore();
  assert.equal(rozDb.thread(owner, a.id).archivedAt, null);
  assert.equal(rozDb.followupState(owner, f.id)?.closed_at, null);
  await archive(a.id, key);
  const digest = rozThreads.detail(owner, a.id).digest!;
  assert.equal(digest.status, 'skipped');
  assert.doesNotMatch(JSON.stringify(digest), /excluded material/);
});

test('cross-thread dependencies pin one exact delivery and artifact version, never grant upstream writes', async () => {
  const a = create().id, b = create().id;
  for (const [from, to] of [[null, a], [a, null], [a, b], [b, a]]) {
    binding(from, true);
    const first = await turn(from);
    const task = rozService.create(owner, execution, args, first.run.id);
    settle(first.run, 'succeeded', 'accepted');
    const deliver = (summary: string) => {
      const run = rozDb.listEligibleRuns().find(r => r.task === task.id)!;
      assert.ok(rozDb.claimQueuedRun(run.id, run.input, randomUUID()));
      const { eventId } = reportResult(run, summary, {
        outcome: 'completed', summary, artifacts: [{ title: summary, body: summary }],
      });
      settle(run, 'succeeded', '');
      return { eventId, link: '[selected](' + rozThreads.location(owner, eventId).url + ')' };
    };
    const original = deliver('original');
    rozService.reply(owner, task.id, { revision: rozService.task(owner, task.id).revision, body: 'revise' });
    const latest = deliver('changed');
    binding(to, true);
    const unquoted = await turn(to, 'without a link');
    assert.throws(() => rozService.create(owner, execution, { ...args, dependsOn: [task.id] }, unquoted.run.id));
    settle(unquoted.run, 'succeeded', 'need a delivery');
    binding(to, true);
    const ambiguous = await turn(to, original.link + ' ' + latest.link);
    const input = { ...args, dependsOn: [task.id] };
    assert.throws(() => rozService.create(owner, execution, input, ambiguous.run.id));
    settle(ambiguous.run, 'succeeded', 'clarify');
    binding(to, true);
    let childId = '';
    const selected = await turn(to, original.link, async token => {
      const target = { taskId: task.id, revision: rozService.task(owner, task.id).revision };
      assert.ok((await callTool(token, 'reply_to_task', { ...target, body: 'change', approve: true })).isError);
      assert.ok((await callTool(token, 'manage_task', { ...target, action: 'stop' })).isError);
      assert.ok((await callTool(token, 'delete_task', target)).isError);
      const pending = await readTool(token, 'create_task', { ...args, title: 'local wait' });
      assert.ok((await callTool(token, 'create_task', { ...args, title:'mixed', dependsOn:[task.id,pending.id] })).isError);
      if (from === a) {
        const waiting = await readTool(token, 'create_task', { ...args, dependsOn:[pending.id] });
        await readTool(token, 'manage_task', {
          taskId: waiting.id, revision: waiting.revision, action:'dependencies', dependsOn:[task.id],
        });
        childId = waiting.id;
      } else {
        childId = (await readTool(token, 'create_task', input)).id;
      }
      rozService.change(owner, pending.id, { action: 'stop', revision: pending.revision });
    });
    const child = rozService.task(owner,childId);
    const queued = rozDb.listEligibleRuns().find(r => r.task === child.id)!;
    const [snapshot] = JSON.parse(queued.input).upstreamTasks;
    assert.equal(child.originThreadId, to);
    assert.equal(snapshot.eventId, original.eventId);
    assert.equal(snapshot.id, task.id);
    assert.equal(snapshot.summary, 'original');
    assert.equal(snapshot.artifacts.length, 1);
    assert.equal(snapshot.artifacts[0].version, 1);
    assert.equal(snapshot.artifacts[0].id, rozDb.listTaskArtifacts(task.id).find(x => x.version === 1)!.id);
    settle(selected.run, 'succeeded', 'done');
    rozService.change(owner, child.id, { action: 'stop', revision: child.revision });
    if (from === b) {
      const anchor = { kind: 'task_delivery', ref: String(original.eventId) };
      const receipt = followups.create(owner, { anchor, requestId: randomUUID(), title: 'Original delivery', point: 'review' });
      assert.equal(followups.source(owner, receipt.id).href, rozThreads.location(owner, original.eventId).url);
      assert.ok(followups.readTool(owner, 'read_followup', { id: receipt.id, threadId: b }));
      assert.ok(!mainTaskContext(owner, '').workingMemory?.some(i => i.id === receipt.id));
    }
  }
});
