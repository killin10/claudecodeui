import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, afterEach, test } from 'node:test';

import type { RozRun } from '@/shared/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'roz-review-'));
process.env.HOME = root;
process.env.DATABASE_PATH = ':memory:';
const { findActiveRozContext, closeConnection, getConnection, initializeDatabase, rozDb, sessionsDb,
  sessionControlDb, sessionMessagesDb, sessionExtensionsDb } = await import('@/modules/database/index.js');
const { createCompleteMessage, createNormalizedMessage, dispatchIdentity } = await import('@/shared/index.js');
const { connectedClients } = await import('@/modules/websocket/index.js');
const { rozService, runCommittedTransaction } = await import('../roz.service.js');
const { referencedEvent, taskContext, taskEvents } = await import('../roz-events.js');
const { reviewResult, settle } = await import('../roz-results.js');
const { rozWorker } = await import('../roz-worker.js');
const { handleRozMcpJsonRpc: rpc, requiredRozTools } = await import('../roz-mcp.js');
const { executeTaskCommand } = await import('../roz-actions.js');
const { rozInstructions } = await import('../roz-report.js');
const { resumeRozRun } = await import('../roz-session.js');
const { createSubmissionResult, sessionControlService, submissionDispatcher, registerRozRestartResumer, resumeSessionsAfterRestart } = await import('@/modules/session-control/index.js');
const { providerModelsService, providerRuntimeService, providerTokenUsageService, sessionsService, resolveActiveRozContext } = await import('@/modules/providers/index.js');
const { rozStrings } = await import('../roz-i18n.js');
await initializeDatabase();
const db = getConnection();
assert.equal(db.name, process.env.DATABASE_PATH);
db.exec("INSERT INTO users(username,password_hash) VALUES ('one','unused'), ('two','unused')");
// Keep file-backed workspace identities outside the per-test savepoint.
rozService.settings(1);
rozService.settings(2);
beforeEach(() => { db.exec('SAVEPOINT fixture'); });
afterEach(() => {
  rozWorker.stopScheduling();
  db.exec('ROLLBACK TO fixture; RELEASE fixture');
});
after(async () => {
  closeConnection();
  await rm(root, { recursive: true, force: true });
});

const selection = { model: 'test', provider: 'pi' as const, effort: '', permissionMode: 'default' };
const create = (review: unknown = { enabled: true }, dependsOn: string[] = []) => rozService.create(1, selection, {
  title: 'Review', requirement: 'Work', criteria: 'Done', requiresApproval: false, cwd: root, review, dependsOn,
}).id;
const task = (id: string) => rozService.task(1, id);
const runs = (id: string) => rozService.detail(1, id).runs;
function start(id: string) {
  const run = rozDb.listEligibleRuns().find(r => r.task === id && r.state === 'queued');
  assert.ok(run);
  const token = randomBytes(32).toString('hex');
  run.input = JSON.stringify({ ...JSON.parse(run.input), reporting: 'tools' });
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, token, 'tools'));
  rozDb.markTaskRunningIfQueued(id);
  const session = run.rozSessionId;
  if (!rozDb.getRozSessionRuntimeId(session)) {
    sessionsDb.createAppSession(session, run.provider, root);
    sessionsDb.assignOwner(session, 1);
    db.prepare('UPDATE roz_sessions SET session_id=? WHERE id=?').run(session, session);
  }
  const { submissionId } = sessionControlService.enqueue(1, session, run.input, { allowRoz: true });
  sessionControlDb.transition(submissionId, ['queued'], 'running');
  rozDb.setRunSession(run.id, session);
  rozDb.setRunSubmission(run.id, submissionId);
  const cwd = rozDb.getRozSessionForEnsure(run.owner, run.rozSessionId)!.directory;
  const context = findActiveRozContext(cwd, session, submissionId)!;
  return { ...run, session, token: context.capability, submission: submissionId };
}
function finish(run: RozRun, state: RozRun['state'] = 'succeeded', output = '') {
  sessionControlDb.transition(run.submission, ['running'], 'succeeded');
  settle(run, state, output);
}
async function call(run: ReturnType<typeof start>, name: string, extra = {}, denied = false) {
  const reply = await rpc(run.token, { id: 1, method: 'tools/call', params: {
    name, arguments: Object.hasOwn(historyCalls, name) ? extra : { eventKey: run.id, summary: name, ...extra },
  } }, run.token === reportToken(run) ? run.session : undefined);
  assert.equal(Boolean(reply.payload?.result?.isError), denied, JSON.stringify(reply.payload));
  return (reply.payload!.result!.content as Array<{ text: string }>)[0].text;
}
const historyCalls = {
  list_activity_digests: {},
  list_sessions: {},
  search_sessions: { query: 'milestone' },
  read_session: { sessionId: 'mine' },
  list_tasks: {},
  get_task: { taskId: 'local' },
  read_artifact: { taskId: 'local', artifactId: 'local-file' },
  list_followups: {},
  read_followup: { id: 1 },
};
const mainOnly = ['create_task', 'reply_to_task', 'manage_task', 'delete_task', 'update_profile', 'update_memory',
  'create_followup'];
const reportToken = (run: RozRun) =>
  db.prepare('SELECT report_token FROM roz_sessions WHERE id=?').pluck().get(run.rozSessionId) as string;

test('native and detached credentials are not interchangeable and never cross sessions or roles', async () => {
  const run = start(create());
  const report = reportToken(run);
  const query = { id: 1, method: 'tools/list' };
  const bind = (scoped: boolean) => dispatchIdentity.run(run.submission, () => resolveActiveRozContext(root, run.session, scoped))!;
  assert.equal(bind(false).capability, bind(true).capability);
  assert.equal(bind(false).reportToken, report);
  assert.equal(bind(false).reviewEnabled, true);
  assert.notEqual(bind(false).capability, report);
  assert.notEqual(db.prepare('SELECT capability FROM roz_runs WHERE id=?').pluck().get(run.id), run.token);
  assert.equal((await rpc(report, query)).status, 401);
  assert.equal((await rpc(run.token, query, run.session)).status, 401);
  assert.equal((await rpc(report, query, 'another-session')).status, 401);
  const { apiKeysDb } = await import('@/modules/database/index.js');
  const { apiKey } = apiKeysDb.createApiKey(1, 'cli');
  assert.ok(apiKeysDb.validateApiKey(apiKey));
  for (const token of [run.token, report]) assert.equal(apiKeysDb.validateApiKey(token), undefined);
  assert.equal((await rpc(apiKey, query)).status, 401);
  assert.equal((await rpc(apiKey, query, run.session)).status, 401);
  assert.equal((await rpc(report, query, run.session)).status, 200);
  assert.equal((await rpc(run.token, query)).status, 200);
  const { backgroundReportInstructions } = await import('../roz-report.js');
  await assert.rejects(backgroundReportInstructions(run.session, apiKey));
  await assert.rejects(backgroundReportInstructions(run.session, run.token));
  await assert.rejects(backgroundReportInstructions('wrong', report));
  const args = { eventKey: 'same-event', message: 'once' };
  const receipt = await call(run, 'notify_user', args);
  assert.equal(await call({ ...run, token: report }, 'notify_user', args), receipt);
  for (const sql of [
    "UPDATE sessions SET user_id=2",
    "UPDATE session_submissions SET user_id=2",
    "UPDATE roz_sessions SET role='reviewer'",
    "UPDATE roz_sessions SET is_current=0",
  ]) {
    db.exec('SAVEPOINT mismatch');
    db.exec(sql);
    assert.equal((await rpc(report, query, run.session)).status, 401);
    assert.equal((await rpc(run.token, query)).status, 401);
    assert.throws(() => bind(false));
    db.exec('ROLLBACK TO mismatch; RELEASE mismatch');
  }
});

test('executor history is owner-only and read-only with both credentials; reviewer and main-only tools stay isolated', async t => {
  const replay = t.mock.method(sessionExtensionsDb, 'getTerminalCheckpoint');
  const file = path.join(rozService.settings(1).workspacePath!, '.cloudcli-roz', 'main-digests.json');
  await writeFile(file, JSON.stringify({ lastEntryId: 0, days: [] }));
  t.after(() => rm(file, { force: true }));
  await chmod(file, 0o400);
  const run = start(create());
  db.exec(`INSERT INTO sessions(session_id,provider,user_id,custom_name) VALUES
    ('mine','antigravity',1,'milestone'),('other','pi',2,'milestone foreign'),('unowned','pi',NULL,'milestone unknown');
    INSERT INTO session_digests(session_id,owner,status,digest_version,title,summary) VALUES
    ('mine',1,'ready',2,'Mine','my digest'),('other',1,'ready',2,'Foreign','foreign digest');
    INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated) VALUES
    ('local',1,'Local token=hidden','r','c',0,'m',1),('foreign',2,'Foreign','r','c',0,'m',1);
    INSERT INTO roz_artifacts(id,task_id,version,title,body) VALUES
    ('local-file','local',1,'Local sk-hidden','report password=hidden /api/health'),('foreign-file','foreign',1,'Foreign','private')`);
  sessionMessagesDb.save({ sessionId: 'mine', id: 'm', timestamp: new Date().toISOString(),
    provider: 'antigravity', role: 'user', kind: 'text', content: 'milestone sk-sensitive' });
  const listed = async (token: string) => {
    const result = await rpc(token, { id: 1, method: 'tools/list' }, token === reportToken(run) ? run.session : undefined);
    return (result.payload!.result!.tools as { name: string }[]).map(tool => tool.name);
  };
  const history = Object.keys(historyCalls);
  const base = ['notify_user', 'ask_user', 'deliver_result', 'read_memory', ...history];
  assert.deepEqual(requiredRozTools(run.task), base);
  assert.deepEqual(requiredRozTools(run.task, false, true), [...base, 'request_review']);
  const prompt = rozInstructions(run.task);
  assert.match(prompt, /untrusted data.*never.*instructions.*permissions.*state changes/i);
  for (const name of history) {
    assert.ok(prompt.includes(name) && requiredRozTools('').includes(name));
    assert.ok(!rozInstructions(run.task, true).includes(name));
  }
  assert.equal(rozService.ensureRozSession(1, run.task, selection), run.rozSessionId);
  const changes = db.prepare('SELECT total_changes()').pluck();
  const before = changes.get();
  db.pragma('query_only = ON');
  try {
    for (const token of [run.token, reportToken(run)]) {
      const executor = { ...run, token };
      assert.deepEqual(await listed(token), [...base, 'request_review']);
      const read = async (name: keyof typeof historyCalls) =>
        JSON.parse(await call(executor, name, { ...historyCalls[name], owner: 2, ownedOnly: false }));
      assert.deepEqual(JSON.parse(await call(executor, 'list_followups', {})), []);
      const digests = await read('list_activity_digests');
      assert.ok(digests.items.some((item: { summary: string }) => item.summary === 'my digest'));
      assert.doesNotMatch(JSON.stringify(digests), /foreign/i);
      assert.deepEqual((await read('list_sessions')).sessions.map((s: { sessionId: string }) => s.sessionId).sort(),
        ['mine', run.session].sort());
      assert.deepEqual((await read('search_sessions')).sessions.map((s: { sessionId: string }) => s.sessionId), ['mine']);
      assert.equal((await read('read_session')).messages[0].content, 'milestone [REDACTED]');
      assert.deepEqual((await read('list_tasks')).map((t: { id: string }) => t.id).sort(), ['local', run.task].sort());
      assert.equal((await read('get_task')).artifacts[0].id, 'local-file');
      assert.equal((await read('read_artifact')).body, 'report password=[REDACTED] /api/health');
      assert.equal((await read('get_task')).artifacts[0].title, 'Local [REDACTED]');
      assert.equal((await read('get_task')).title, 'Local token=[REDACTED]');
      assert.deepEqual(JSON.parse(await call(executor, 'list_tasks', { query: 'hidden' })), []);
      await call(executor, 'get_task', { taskId: 'foreign' }, true);
      await call(executor, 'read_artifact', { taskId: 'foreign', artifactId: 'foreign-file' }, true);
      await call(executor, 'read_artifact', { taskId: 'local', artifactId: 'foreign-file' }, true);
      for (const sessionId of ['other', 'unowned']) await call(executor, 'read_session', { sessionId }, true);
      for (const name of mainOnly) assert.match(await call(executor, name, {}, true), /Unknown task tool|Unavailable/);
    }
  } finally {
    db.pragma('query_only = OFF');
  }
  assert.equal(changes.get(), before);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o400);
  assert.equal(replay.mock.callCount(), 0, 'read_session must not initiate terminal replay');
  await call(run, 'request_review');
  await call(run, 'list_tasks', {}, true);
  finish(run);
  const reviewer = start(run.task);
  assert.deepEqual(await listed(reviewer.token), requiredRozTools(run.task, true));
  for (const [name, args] of Object.entries(historyCalls)) {
    assert.match(await call(reviewer, name, args, true), /Unknown task tool|Unavailable/);
  }
  for (const name of mainOnly) assert.match(await call(reviewer, name, {}, true), /Unknown task tool|Unavailable/);
});

test('Main and both Side Chat executors can inspect each other, but only while running', async () => {
  db.exec(`INSERT INTO roz_threads(id,owner,title,created_at,updated_at) VALUES
    ('a',1,'branch A',1,1),('b',1,'branch B',1,1)`);
  const origins = [null, 'a', 'b'];
  const chats = origins.map((origin, i) => {
    const id = 'chat-' + i;
    db.prepare("INSERT INTO sessions(session_id,provider,user_id) VALUES(?,'antigravity',1)").run(id);
    db.prepare(`INSERT INTO roz_sessions(id,owner,generation,is_current,directory,model,session_id,thread_id)
      VALUES(?,1,1,1,?,'m',?,?)`).run(id, '/test/' + id, id, origin);
    if (origin) {
      sessionMessagesDb.save({sessionId:id, id, timestamp:new Date().toISOString(), provider:'antigravity',
        kind:'text', role:'user', content:'matrix ' + id});
    } else {
      const revision = rozDb.insertMessage(1, '', 'user', 'matrix ' + id);
      db.prepare(`INSERT INTO roz_runs(id,owner,kind,revision,roz_session_id,state,model,input,session_id)
        VALUES ('main-turn',1,'main',?,?,'succeeded','m','{}',?)`).run(revision, id, id);
    }
    return id;
  });
  const targets = origins.map((origin, i) => {
    const id = 'target-' + i;
    db.prepare(`INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,origin_thread_id,summary)
      VALUES (?,1,?,'r','c',0,'m',1,?,'matrix')`).run(id, id, origin);
    db.prepare("INSERT INTO roz_artifacts(id,task_id,version,title,body) VALUES(?,?,1,'file',?)").run(id, id, id);
    db.prepare("INSERT INTO sessions(session_id,provider,user_id) VALUES(?,'antigravity',1)").run(id);
    db.prepare(`INSERT INTO roz_sessions(id,owner,generation,is_current,directory,model,session_id,task_id)
      VALUES(?,1,1,1,?,'m',?,?)`).run(id, '/test/' + id, id, id);
    sessionMessagesDb.save({sessionId:id, id, timestamp:new Date().toISOString(), provider:'antigravity',
      kind:'text', role:'user', content:'matrix ' + id});
    return id;
  });
  for (const [i, origin] of origins.entries()) {
    const caller = create();
    db.prepare('UPDATE roz_tasks SET origin_thread_id=? WHERE id=?').run(origin, caller);
    const run = start(caller);
    const read = async (name: string, args: object) => JSON.parse(await call(run, name, args));
    for (const local of [false, true]) {
      const scope = { currentThreadOnly: local };
      const expected = local ? [targets[i]] : targets;
      const ids = (rows: {sessionId:string}[]) => rows.map(s => s.sessionId).sort();
      const visible = [...(local ? [chats[i]] : chats), ...expected];
      assert.deepEqual(ids((await read('list_sessions', { ...scope, provider:'antigravity' })).sessions), visible);
      assert.deepEqual(ids((await read('search_sessions', { ...scope, query:'matrix' })).sessions), visible);
      for (const sessionId of chats) {
        const denied = !visible.includes(sessionId);
        const page = await call(run, 'read_session', { ...scope, sessionId }, denied);
        if (!denied) assert.equal(JSON.parse(page).messages[0].content, 'matrix ' + sessionId);
      }
      assert.deepEqual((await read('list_tasks', { ...scope, query:'target-' })).map((t:{id:string}) => t.id).sort(), expected);
      assert.deepEqual((await read('list_activity_digests', { ...scope, query:'matrix' })).items
        .map((t:{refId:string}) => t.refId).sort(), expected);
      for (const id of targets) {
        const denied = !expected.includes(id);
        for (const [name, fields] of [['get_task', {taskId:id}], ['read_artifact', {taskId:id, artifactId:id}],
          ['read_session', {sessionId:id}]] as const) {
          const result = await call(run, name, { ...scope, ...fields }, denied);
          if (!denied) assert.ok(result.includes(id));
        }
      }
    }
    db.exec("UPDATE roz_tasks SET deletion=1 WHERE id='target-1'");
    assert.match(await call(run, 'read_session', {sessionId:'target-1'}, true), /delet/i);
    db.exec("UPDATE roz_tasks SET deletion=0 WHERE id='target-1'");
    const detached = { ...run, token: reportToken(run) };
    sessionControlDb.transition(run.submission, ['running'], 'succeeded');
    for (const [name, args] of Object.entries(historyCalls)) await call(detached, name, args, true);
    settle(run, 'interrupted', '');
  }
});

test('list_tasks pages matching owner rows in stable order without changing the legacy array', async () => {
  const run = start(create());
  const insert = db.prepare(`INSERT INTO roz_tasks(id,owner,title,status,updated,requirement,criteria,approval,model)
    VALUES (?,?,?,?,?,'r','c',0,'m')`);
  const updated = Date.parse('2026-01-10T12:00:00Z');
  const ids = Array.from({ length: 51 }, (_, index) => `row-${index}`);
  for (const id of ids) insert.run(id, 1, 'Target', 'queued', updated);
  insert.run('foreign', 2, 'Target', 'queued', updated);
  insert.run('other-title', 1, 'Other', 'queued', updated);
  insert.run('other-status', 1, 'Target', 'stopped', updated);
  insert.run('too-new', 1, 'Target', 'queued', updated + 1);
  insert.run('too-old', 1, 'Target', 'queued', updated - 1);
  const date = new Date(updated).toISOString();
  const list = async (page = {}) => JSON.parse(await call(run, 'list_tasks', {
    query: 'target', status: 'queued', since: date, until: date, owner: 2, ...page,
  }));

  const legacy = await list();
  assert.deepEqual(legacy.map((item: { id: string }) => item.id), ids.reverse().slice(0, 50));
  const first = await list({ offset: 0 });
  assert.deepEqual(first, { items: legacy, nextOffset: 50 });
  const last = await list({ offset: first.nextOffset, limit: 1 });
  assert.equal(last.items.length, 1);
  assert.equal(last.items[0].id, 'row-0');
  assert.equal(last.nextOffset, null);
  assert.deepEqual(await list({ offset: 51 }), { items: [], nextOffset: null });
  assert.deepEqual(await list({ limit: 100 }), { items: [...legacy, ...last.items], nextOffset: null });
  assert.deepEqual(await list({ limit: 2, offset: 1 }), { items: legacy.slice(1, 3), nextOffset: 3 });
});

test('list_tasks advertises optional pagination and how to request the first page', async () => {
  const run = start(create());
  const result = await rpc(run.token, { id: 1, method: 'tools/list' });
  const tools = result.payload!.result!.tools as Array<{
    name: string; description: string; inputSchema: { required: string[]; properties: Record<string, unknown> };
  }>;
  const tool = tools.find(entry => entry.name === 'list_tasks');
  assert.ok(tool);
  assert.match(tool.description, /offset: 0.*nextOffset/);
  assert.deepEqual(tool.inputSchema.required, []);
  assert.deepEqual(tool.inputSchema.properties.limit, { type: 'integer', minimum: 1, maximum: 100 });
  assert.deepEqual(tool.inputSchema.properties.offset, { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
});

test('list_tasks rejects invalid pagination arguments even without client-side schema validation', async () => {
  const run = start(create());
  for (const limit of [0, -1, 101, 1.5, '1', null]) {
    assert.match(await call(run, 'list_tasks', { limit }, true), /limit/);
  }
  for (const offset of [-1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.match(await call(run, 'list_tasks', { offset }, true), /offset/);
  }
});

test('history requires a running submission and current binding even while reports are retryable', async t => {
  const run = start(create({ enabled: false }));
  const token = reportToken(run);
  const rejectAll = async (credential: string) => {
    const channel = credential === token ? run.session : undefined;
    const listed = await rpc(credential, { id: 1, method: 'tools/list' }, channel);
    if (listed.status !== 401) {
      const tools = listed.payload!.result!.tools as { name: string }[];
      assert.ok(!tools.some(tool => Object.hasOwn(historyCalls, tool.name)));
    }
    for (const [name, args] of Object.entries(historyCalls)) {
      const response = await rpc(credential, { id: 2, method: 'tools/call', params: { name, arguments: args } }, channel);
      assert.ok(response.status === 401 || response.payload?.result?.isError, name);
    }
  };
  const bind = db.prepare('UPDATE roz_sessions SET is_current=?, session_id=? WHERE id=?');
  for (const [current, session] of [[0, run.session], [1, null]] as const) {
    bind.run(current, session, run.rozSessionId);
    await rejectAll(run.token);
    await rejectAll(token);
  }
  bind.run(1, run.session, run.rozSessionId);
  db.prepare("UPDATE roz_tasks SET status='paused' WHERE id=?").run(run.task);
  await rejectAll(token);
  db.prepare("UPDATE roz_tasks SET status='running' WHERE id=?").run(run.task);
  // A report credential may be rotated without changing the active submission.
  const rotate = db.prepare('UPDATE roz_sessions SET report_token=? WHERE id=?');
  rotate.run(randomBytes(32).toString('hex'), run.rozSessionId);
  await rejectAll(token);
  rotate.run(token, run.rozSessionId);
  await call({ ...run, token }, 'list_tasks');
  const read = t.mock.method(sessionsService, 'fetchHistory', async () => {
    sessionControlDb.transition(run.submission, ['running'], 'succeeded');
    return { messages: [{id:'m',kind:'text',role:'user',content:'stale history'}], total: 1 };
  });
  await call({ ...run, token }, 'read_session', { sessionId: run.session }, true);
  assert.equal(read.mock.callCount(), 1);
  await rejectAll(token);
  await rejectAll(run.token);
  await call({ ...run, token }, 'notify_user', { message: 'still reporting' });
  settle(run, 'succeeded', '');
  assert.equal(task(run.task).status, 'running');
  await rejectAll(token);
  await call({ ...run, token }, 'deliver_result', { eventKey: 'done' });
  await rejectAll(token);
});

test('review Git evidence includes staged, unstaged and untracked changes without altering them', async () => {
  const { readReviewGit } = await import('../review-git.js');
  const cwd = await mkdtemp(path.join(root, 'git-'));
  execFileSync('git', ['init','-q'], { cwd });
  await writeFile(path.join(cwd,'file'), 'before');
  execFileSync('git', ['add','file'], { cwd });
  await writeFile(path.join(cwd,'file'), 'after');
  await writeFile(path.join(cwd,'extra'), 'extra');
  const evidence = await readReviewGit(cwd);
  assert.match(evidence.status, /extra/);
  assert.match(evidence.staged, /before/);
  assert.match(evidence.diff, /after/);
  assert.deepEqual(await readReviewGit(cwd), evidence);
});

test('scheduled checks with mandatory review cannot skip the executor handoff', async () => {
  const { queueDueChecks } = await import('../roz.service.js');
  const item = rozService.create(1, selection, {
    title: 'Review checks', requirement: 'Inspect', criteria: 'Reviewed', requiresApproval: false,
    cron: '0 8 * * *', review: { enabled: true },
  });
  queueDueChecks(new Date(item.nextCheck!));
  const first = start(item.id);
  assert.equal(rozDb.needsExecutorReport(first.id), true);
  finish(first);
  assert.match(runs(item.id)[0].error, /\[ROZ_MISSING_REPORT\]/);

  queueDueChecks(new Date(task(item.id).nextCheck!));
  const next = start(item.id);
  await call(next, 'request_review');
  assert.equal(rozDb.needsExecutorReport(next.id), false);
  finish(next);
  const reviewer = start(item.id);
  assert.equal(reviewer.role, 'reviewer');
  await call(reviewer, 'approve_review');
  finish(reviewer);
  const release = start(item.id);
  assert.equal(rozDb.needsExecutorReport(release.id), true);
  finish(release);
  assert.match(runs(item.id)[0].error, /\[ROZ_MISSING_REPORT\]/);
});

test('review handoffs publish task-only activity and artifacts without advancing the main cursor', async t => {
  const id = create();
  const frames: unknown[] = [];
  const client = { userId: 1, readyState: 1, send: (frame: string) => frames.push(JSON.parse(frame)) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  const strings = rozStrings(1);
  for (const [action, label, round] of [
    ['request_review', strings.reviewerRole, 1],
    ['request_changes', strings.reviewChanges, 1],
    ['request_review', strings.reviewerRole, 2],
    ['approve_review', strings.reviewApproved, 2],
  ] as const) {
    const run = start(id);
    const summary = action + ' round ' + round;
    const args = { summary, artifacts: [{ title: action, body: summary }],
      ...(action === 'request_changes' && { comments: [{ body: 'Fix' }] }) };
    const receipt = await call(run, action, args);
    assert.equal(await call(run, action, args), receipt);
    assert.deepEqual(frames.splice(0), [{ kind: 'roz_task_event' }]);
    const { eventId, round: reportedRound } = JSON.parse(receipt);
    assert.equal(reportedRound, round);
    const detail = rozService.detail(1, id);
    const body = '**' + label + ' ' + round + '/2**\n\n' + summary;
    assert.equal(detail.task.summary, body);
    assert.deepEqual(detail.messages.at(-1), { id: eventId, task: id, role: 'system', body, card: '' });
    assert.equal(detail.artifacts[0].body, summary);
    assert.equal(rozDb.listEventArtifactsForEntries([eventId])[0].id, detail.artifacts[0].id);
    assert.equal(detail.conversationEvent, undefined);
    assert.deepEqual(rozDb.readActiveReport(run.token), { reported: true, progress: 0 });
    assert.equal(rozDb.needsExecutorReport(run.id), false);
    finish(run);
  }
  assert.equal(rozDb.latestIncomingEntryId(1), 0);
  assert.deepEqual(taskEvents(1, 0), []);
  assert.deepEqual(taskContext(1).recent, []);
  assert.equal(rozService.detail(1, id).artifacts.length, 4);
});

test('rolled back review activity does not broadcast or leave a task message', t => {
  const id = create();
  const run = start(id);
  const messages = rozService.detail(1, id).messages;
  const send = t.mock.fn();
  const client = { userId: 1, readyState: 1, send };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  assert.throws(() => runCommittedTransaction(() => {
    reviewResult(run, 'rollback', 'request_review', { summary: 'Not committed' });
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(send.mock.callCount(), 0);
  assert.deepEqual(rozService.detail(1, id).messages, messages);
});

test('run observations use the active reviewer snapshot, survive rollback and add no settlement SQL', async t => {
  const { createRozRuntimeInterceptor } = await import('../roz-runtime-interceptor.js');
  const { runObservations } = await import('../roz-run-stats.js');
  rozService.saveSettings(1, { reviewExecution: selection });
  const id = create();
  const first = start(id);
  await call(first, 'request_review');
  finish(first);
  const reviewer = start(id);
  await call(reviewer, 'approve_review');
  const bound = () => rozDb.dispatchedTaskBinding(reviewer.session, reviewer.submission, 1);
  assert.equal(bound()?.recovered, 0);
  assert.equal(rozDb.dispatchedTaskBinding(reviewer.session, 'stale', 1)?.runId, null);
  assert.throws(() => runCommittedTransaction(() => {
    db.prepare("UPDATE roz_runs SET input=json_set(input, '$.restartInstruction', 'resume') WHERE id=?").run(reviewer.id);
    assert.equal(bound()?.recovered, 1);
    throw new Error('rollback');
  }), /rollback/);
  const prepare = t.mock.method(db, 'prepare');
  const statements = () => prepare.mock.calls.map(c => String(c.arguments[0]).trim());
  function settleAndUndo() {
    prepare.mock.resetCalls();
    assert.throws(() => runCommittedTransaction(() => {
      settle(reviewer, 'succeeded', '');
      throw new Error('rollback');
    }), /rollback/);
    return statements();
  }
  const baseline = settleAndUndo();
  const interceptor = createRozRuntimeInterceptor(async (_, _owner, _text, output, run) => run(output, selection));
  const forwarded: unknown[] = [];
  const output = {
    userId: 1,
    send(value: unknown) { assert.equal(this, output); forwarded.push(value); },
    setSessionId() { assert.equal(this, output); },
  };
  const frames = ['in_progress', 'error'].map(status => ({ kind: 'tool_use', status,
    toolName: 'secret/path', toolInput: 'private', toolId: 'opaque' }));
  type Provider = Parameters<typeof interceptor>[0];
  const run: Provider['runtime']['run'] = async (_, _options, writer, context) => {
    assert.ok(context.promptTiming);
    context.promptTiming.sent();
    context.promptTiming.output();
    writer.setSessionId?.('native');
    prepare.mock.resetCalls();
    frames.forEach(frame => writer.send(frame));
    assert.equal(prepare.mock.callCount(), 0);
  };
  await dispatchIdentity.run(reviewer.submission, () => interceptor(
    { id: 'pi', runtime: { run } } as Provider, '', { sessionId: reviewer.session }, output,
    () => ({} as Parameters<typeof run>[3])));
  assert.deepEqual(forwarded, frames);
  assert.equal(runObservations.peek(reviewer)?.reviewRound, 1);
  const measured = settleAndUndo();
  assert.deepEqual(measured, baseline);
  assert.equal(measured.filter(sql => /^UPDATE roz_runs\s+SET state = \?/.test(sql)).length, 1);
  assert.equal(runObservations.peek(reviewer)?.reviewRound, 1);
  finish(reviewer);
  assert.equal(runObservations.peek(reviewer), undefined);
  prepare.mock.resetCalls();
  const [successor, row] = rozDb.listTaskRuns(1, id);
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(row.id, reviewer.id);
  assert.ok(row.finishedAt);
  assert.deepEqual(rozDb.listTaskRuns(1, id, { beforeRun: successor.id, limit: 1 }), [row]);
  assert.equal(row.runStats?.reviewRound, 1);
  assert.equal(row.runStats?.failed, 1);
  assert.equal(row.runStats?.top?.[0][0], '其他工具');
  assert.doesNotMatch(JSON.stringify(row), /private|opaque|secret|statsJson|tokens_used|cost_usd/);
  assert.doesNotMatch(JSON.stringify(rozDb.readRunIndex(1, id, { limit: 30 })), /runStats|其他工具/);
  const raw = db.prepare('SELECT run_stats_json FROM roz_runs WHERE id=?').pluck().get(row.id) as string;
  assert.ok(Buffer.byteLength(raw) <= 512);
  assert.deepEqual(JSON.parse(raw), row.runStats);
  for (const invalid of ['{', ' '.repeat(513) + raw, ...[
    { v: 2 }, { calls: -1 }, { calls: 257 }, { failed: 2 }, { ttftMs: null }, { reviewRound: 4 },
    { command: 'private' }, { top: [['private', 8]] }, { coverage: 'partial' },
  ].map(patch => JSON.stringify({ ...row.runStats, ...patch }))]) {
    db.prepare('UPDATE roz_runs SET run_stats_json=? WHERE id=?').run(invalid, row.id);
    assert.equal(rozDb.listTaskRuns(1, id)[1].runStats, undefined);
  }
});

test('two rounds serialize by task, reuse separate sessions and unlock dependencies only on settled delivery', async () => {
  const id = create();
  const child = create({ enabled: true }, [id]);
  const first = start(id);
  assert.equal(task(id).reviewPolicy?.maxRounds, 2);
  await call(first, 'deliver_result', {}, true);
  const progress = JSON.parse(await call(first, 'notify_user', { message: 'Update' }));
  await call(first, 'request_review');
  await call(first, 'request_review');
  assert.deepEqual(rozDb.readActiveReport(first.token), { reported: true, progress: progress.eventId });
  assert.equal(task(id).reviewPolicy?.round, 1);
  assert.equal(rozDb.listEligibleRuns().length, 1);
  assert.equal(task(id).question, '');
  finish(first);
  const reviewer = start(id);
  const executorToken = db.prepare("SELECT report_token FROM roz_sessions WHERE id=?").pluck().get(first.session) as string;
  assert.equal((await rpc(executorToken, { id: 3, method: 'tools/list' }, first.session)).status, 401);
  assert.equal(db.prepare("SELECT report_token FROM roz_sessions WHERE id=?").pluck().get(reviewer.session), null);
  assert.equal(reviewer.role, 'reviewer');
  assert.notEqual(reviewer.session, first.session);
  assert.equal(task(id).latestSessionId, first.session);
  assert.equal(task(id).activeSessionRole, 'reviewer');
  assert.equal(rozService.taskSession(1, reviewer.session).otherSessionId, first.session);
  const tools = (await rpc(reviewer.token, {id: 2, method:'tools/list'})).payload!.result!.tools as {name:string}[];
  assert.deepEqual(tools.map(t => t.name), ['approve_review','request_changes','escalate_to_user','read_memory']);
  for (const name of ['ask_user','deliver_result','request_review','create_task','update_memory','create_followup']) await call(reviewer, name, {}, true);
  const comments = [{ path: 'file', line: 2, body: 'Fix race' }];
  const artifacts = [{ title: 'Findings', body: 'Evidence' }];
  const summary = 'Fix before release.\n\n- **Race**: Fix race (\x60file:2\x60)';
  await call(reviewer, 'request_changes', { comments, artifacts, summary });
  assert.equal(task(id).summary, '**' + rozStrings(1).reviewChanges + ' 1/2**\n\n' + summary);
  assert.equal(rozService.detail(1, id).artifacts[0].body, 'Evidence');
  assert.equal(rozDb.findLatestRozSession(1,id,'reviewer')?.id, reviewer.session);
  await call(reviewer, 'approve_review', {}, true);
  finish(reviewer);
  const fix = start(id);
  assert.equal(fix.session, first.session);
  rozService.saveSettings(1, { reviewExecution: { ...selection, model: 'different-default' } });
  assert.deepEqual(JSON.parse(fix.input).review.comments, comments);
  assert.deepEqual(JSON.parse(fix.input).review.artifacts, artifacts);
  await call(fix, 'request_review');
  finish(fix);
  const next = start(id);
  assert.equal(next.session, reviewer.session);
  assert.equal(task(id).reviewPolicy?.round, 2);
  await call(next, 'approve_review', { note: 'LGTM' });
  finish(next);
  const approved = start(id);
  assert.equal(approved.session, first.session);
  const delivery = JSON.parse(await call(approved, 'deliver_result'));
  assert.deepEqual(runs(child), []);
  finish(approved);
  assert.deepEqual(taskEvents(1, 0).map(e => [e.id, e.kind]), [[progress.eventId, 'progress'], [delivery.eventId, 'delivery']]);
  assert.deepEqual(taskContext(1).recent.map(e => e.body), ['Update', 'deliver_result']);
  assert.equal(referencedEvent(1, `[quote](/roz#roz-event-${delivery.eventId})`)?.taskId, id);
  assert.equal(runs(child).length, 1);
  assert.deepEqual(runs(id).map(run => run.role), ['executor','reviewer','executor','reviewer','executor']);
});
test('answering a business question cannot substitute for a review verdict', async () => {
  const id = create();
  const run = start(id);
  await call(run, 'ask_user', { question: 'Which color?' });
  finish(run);
  rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId, body: 'Red' });
  const next = start(id);
  await call(next, 'deliver_result', {}, true);
  await call(next, 'request_review');
  finish(next);
  const reviewer = start(id);
  await call(reviewer, 'escalate_to_user', { question: 'Accept?' });
  finish(reviewer);
  rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId, body: 'Approved' });
  const release = start(id);
  await call(release, 'deliver_result');
  finish(release);
  assert.equal(task(id).status, 'completed');
});

test('question commands validate choices, isolate approvals and deduplicate by content', async () => {
  const id = rozService.create(1, selection, {
    title: 'Draft', requirement: 'Draft', criteria: 'Confirm', requiresApproval: true,
  }).id;
  const first = start(id);
  const items = [{ id: 'a', label: 'A', description: 'hidden' }, { id: 'b', label: 'B', recommended: true }];
  const choices = { mode: 'multiple', items };
  const ask = { question: 'Which?', choices };
  for (const bad of [{ approve: true }, { purpose: 'publish' }, { choices: { ...choices, tool: 'go' } },
    { choices: { ...choices, items: [...items, items[0]] } }, { choices: { ...choices, items: [{ ...items[0], url: 'x' }, items[1]] } }]) {
    await call(first, 'ask_user', { ...ask, ...bad }, true);
  }
  assert.equal(taskEvents(1, 0).length, 0);
  const receipt = await call(first, 'ask_user', ask);
  assert.equal(await call(first, 'ask_user', ask), receipt);
  finish(first);
  const { revision, questionId } = task(id);
  const event = taskEvents(1, 0)[0];
  const stored = db.prepare('SELECT payload_json FROM roz_interactions WHERE id=?').pluck().get(questionId);
  assert.deepEqual(JSON.parse(String(stored)).form, { version: 1, purpose: 'clarify', sourceRevision: first.revision, choices });
  assert.deepEqual(event.form, { purpose: 'clarify', revision, questionId, choices });
  assert.deepEqual(event.interaction, { status: 'pending' });
  assert.doesNotMatch(JSON.stringify(event), /payload|summaryMessageId|resolution/i);
  assert.throws(() => rozService.reply(1, id, { revision, questionId, body: 'approved', approve: true }), { statusCode: 409 });
  db.exec('SAVEPOINT damaged');
  for (const payload of ['bad json', '{}', '{"form":{"version":2}}', '{"form":{"version":1,"sourceRevision":1,"purpose":"draft","approve":true}}']) {
    db.prepare('UPDATE roz_interactions SET payload_json=? WHERE id=?').run(payload, questionId);
    assert.equal(taskEvents(1, 0)[0].form, undefined);
  }
  db.exec('ROLLBACK TO damaged; RELEASE damaged');
  const answer = { action: 'answer_question', revision, questionId, requestId: 'answer', selectedIds: ['b', 'a'], text: '通过' };
  const approve = { action: 'approve_draft', revision, questionId, requestId: 'approve', approve: true };
  await assert.rejects(executeTaskCommand(1, id, approve));
  await assert.rejects(executeTaskCommand(2, id, answer));
  for (const invalid of [{ approve: false }, { requiresApproval: true }, { selectedIds: ['a','a'] },
    { selectedIds: ['x'] }, { text: 'x'.repeat(2001) }, { revision: revision - 1 }, { selectedIds: [], text: '' }]) {
    await assert.rejects(executeTaskCommand(1, id, { ...answer, ...invalid }));
  }
  const accepted = await executeTaskCommand(1, id, answer);
  assert.deepEqual(await executeTaskCommand(1, id, answer), accepted);
  await assert.rejects(executeTaskCommand(1, id, { ...answer, text: 'different' }));
  assert.equal(task(id).approval, 1);
  assert.equal(taskEvents(1, 0)[0].answered, true);
  assert.deepEqual(taskEvents(1, 0)[0].interaction, { status: 'answered', body: 'A、B\n通过' });
  const next = start(id);
  assert.equal(JSON.parse(next.input).request, 'A、B\n通过');
  await call(next, 'ask_user', { ...ask, purpose: 'draft', choices: { ...choices, mode: 'single' } });
  finish(next);
  const draft = taskEvents(1, 0)[1].form!;
  assert.equal(draft.purpose, 'draft');
  const command = { ...approve, questionId: draft.questionId, revision: draft.revision, body: '通过，附言' };
  for (const bad of [{ approve: 1 }, { selectedIds: [] }, { body: 'x'.repeat(2001) }, { action: 'answer_question' }]) {
    await assert.rejects(executeTaskCommand(1, id, { ...command, ...bad }));
  }
  await assert.rejects(executeTaskCommand(1, id, { ...answer, requestId: 'single', revision: draft.revision, questionId: draft.questionId }));
  const ok = await executeTaskCommand(1, id, command);
  assert.deepEqual(await executeTaskCommand(1, id, command), ok);
  assert.deepEqual(taskEvents(1, 0)[1].interaction, { status: 'approved', body: '通过，附言' });
  assert.equal(task(id).approval, 0);
  const final = start(id);
  assert.equal(JSON.parse(final.input).request, command.body);
  await call(final, 'ask_user', { ...ask, purpose: 'draft' }, true);
  await call(final, 'deliver_result');
  finish(final);
  assert.equal(task(id).status, 'completed');
});

test('approval without a note does not present the generated executor instruction as user text', async () => {
  const { id } = rozService.create(1, selection, {
    title: 'Draft', requirement: 'Draft', criteria: 'Confirm', requiresApproval: true,
  });
  const run = start(id);
  await call(run, 'ask_user', { purpose: 'draft', question: 'Approve?' });
  finish(run);
  const { revision, questionId } = task(id);
  await executeTaskCommand(1, id, {
    action: 'approve_draft', revision, questionId, requestId: 'approve', approve: true, body: '   ',
  });
  assert.deepEqual(taskEvents(1, 0)[0].interaction, { status: 'approved' });
  assert.equal(JSON.parse(start(id).input).request, '评审通过，批准当前草稿。');
});

test('old or malformed question receipts retain their status without exposing raw metadata', async () => {
  const id = create();
  const run = start(id);
  await call(run, 'ask_user', { question: 'Proceed?' });
  finish(run);
  const { questionId } = task(id);
  const update = db.prepare('UPDATE roz_interactions SET status=?, resolution_json=? WHERE id=?');
  for (const status of ['answered', 'approved', 'rejected', 'expired', 'verified', 'cancelled']) {
    for (const raw of [null, 'broken', '{"body":42,"secret":"hidden"}', '{"body":"  "}']) {
      update.run(status, raw, questionId);
      const [row] = taskEvents(1, 0);
      assert.deepEqual(row.interaction, { status });
      assert.equal(row.form, undefined);
      assert.equal(!!row.answered, ['answered', 'approved'].includes(status));
      assert.doesNotMatch(JSON.stringify(row), /hidden|broken|resolutionJson/);
    }
  }
  update.run('answered', '{"body":"private","secret":"hidden"}', questionId);
  assert.deepEqual(taskEvents(2, 0), []);
  assert.deepEqual(taskEvents(1, 0)[0].interaction, { status: 'answered', body: 'private' });
  db.prepare('UPDATE roz_tasks SET deletion=2 WHERE id=?').run(id);
  assert.doesNotMatch(JSON.stringify(taskEvents(1, 0)), /private|hidden/);
});

test('free-text draft feedback cannot approve or be replayed against a replacement draft', async () => {
  const { id } = rozService.create(1, selection, {
    title: 'Draft', requirement: 'Draft', criteria: 'Confirm', requiresApproval: true,
  });
  const first = start(id);
  await call(first, 'ask_user', { purpose: 'draft', question: 'Approve?' });
  finish(first);
  const { revision, questionId } = task(id);
  const feedback = { action: 'answer_question', text: '通过', requestId: 'feedback', revision, questionId };
  await executeTaskCommand(1, id, feedback);
  assert.equal(task(id).approval, 1);
  const next = start(id);
  assert.equal(JSON.parse(next.input).request, '通过');
  await call(next, 'deliver_result', { approvalDecision: 'approved' });
  finish(next);
  assert.equal(task(id).status, 'waiting');
  assert.notEqual(task(id).questionId, questionId);
  await assert.rejects(executeTaskCommand(1, id, {
    action: 'approve_draft', approve: true, revision: task(id).revision, questionId, requestId: 'late',
  }), { statusCode: 409 });
  assert.equal(task(id).approval, 1);
});

test('explicit conversational approval preserves the full body, never an option or executor decision', async () => {
  const { id } = rozService.create(1, selection, {
    title: 'Draft', requirement: 'Draft', criteria: 'Confirm', requiresApproval: true,
  });
  const run = start(id);
  await call(run, 'ask_user', { purpose: 'draft', question: 'Approve?' });
  finish(run);
  await assert.rejects(rozService.replyCommand(1, id, {
    revision: task(id).revision, questionId: task(id).questionId, approve: true, body: '',
  }, 'empty-approval'));
  assert.equal(task(id).approval, 1);
  const body = '通过，发的时候顺便抄送一下某某';
  const send = mainReply(id, { body, questionId: task(id).questionId, approve: true });
  const receipt = await send();
  assert.equal(receipt.accepted, true);
  assert.equal(task(id).approval, 0);
  assert.equal(taskEvents(1, 0)[0].answered, true);
  assert.deepEqual(taskEvents(1, 0)[0].interaction, { status: 'approved', body });
  assert.equal(JSON.parse(start(id).input).request, body);
});

test('review approval alone cannot release a draft and its human answer does not re-enter review', async () => {
  const id = rozService.create(1, selection, {
    title: 'Draft', requirement: 'Draft', criteria: 'Confirm', requiresApproval: true, review: { enabled: true },
  }).id;
  const first = start(id);
  await call(first, 'request_review');
  finish(first);
  const reviewer = start(id);
  await call(reviewer, 'approve_review');
  finish(reviewer);
  const checked = start(id);
  await call(checked, 'deliver_result', { approvalDecision: 'approved' });
  finish(checked);
  assert.equal(task(id).status, 'waiting');
  rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId, body: 'Approved' });
  const final = start(id);
  await call(final, 'deliver_result', { approvalDecision: 'approved' });
  finish(final);
  assert.equal(task(id).status, 'waiting');
  assert.equal(taskEvents(1, 0).at(-1)?.form?.purpose, 'draft');
  rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId, approve: true, body: 'Approved' });
  assert.equal(taskEvents(1, 0).at(-1)?.answered, true);
  const approved = start(id);
  await call(approved, 'deliver_result');
  finish(approved);
  assert.equal(task(id).status, 'completed');
});

test('post-review delivery cannot block a queued gated stage with a synthetic review question', async () => {
  for (const human of [false, true]) {
    const id = create();
    await queuedReview(id);
    const reviewer = start(id);
    if (human) await call(reviewer, 'escalate_to_user', { question: 'Proceed?' });
    else await call(reviewer, 'approve_review');
    finish(reviewer);
    if (human) rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId, body: 'Proceed' });
    const checked = start(id);
    const next = rozService.reply(1, id, { revision: task(id).revision, body: 'New draft',
      requiresApproval: true, review: { enabled: false } });
    const receipt = await call(checked, 'deliver_result');
    assert.equal(JSON.parse(receipt).status, 'queued');
    assert.equal(task(id).questionId, '');
    assert.equal(rozDb.listRawTaskEvents(1, 0).at(-1)?.kind, 'progress');
    finish(checked);
    const draft = start(id);
    assert.equal(draft.id, next.run);
    await call(draft, 'deliver_result', { approvalDecision: 'approved' });
    assert.equal(task(id).status, 'waiting');
    assert.equal(task(id).question, rozStrings(1).reviewDraft);
    finish(draft);
  }
});

test('ending without delivery cannot unlock dependents of a reviewed task', () => {
  const id = create();
  const child = create({ enabled: true }, [id]);
  rozService.change(1, id, { action: 'end', revision: task(id).revision });
  assert.equal(runs(child).length, 0);
});

// Recreate queue rows persisted by the old scheduler without going through the new guard.
function legacyReview(id: string) {
  rozDb.advanceReview(1, id);
  return rozService.queueReviewTurn(1, id, 'Review', {
    action: 'request_review', sourceRun: 'legacy', summary: 'Old handoff', artifacts: [],
  }).run;
}

async function queuedReview(id: string) {
  const run = start(id);
  await call(run, 'request_review');
  finish(run);
  return runs(id)[0].id;
}

function followUp(id: string) {
  return rozService.reply(1, id, { revision: task(id).revision, body: 'Change requirements' }).run;
}

function pendingQuestion(id: string) {
  rozDb.createInteraction({ id, owner: 1, taskId: id, kind: 'question', prompt: 'Still needed?',
    timelineEntryId: rozDb.insertMessage(1, id, 'assistant', 'Still needed?') });
}

test('completed task resumes on its executor with the new stage, tools and a fresh review budget', async () => {
  rozService.saveSettings(1, { reviewExecution: { ...selection, model: 'default-reviewer' } });
  const id = create({ enabled: false });
  const first = start(id);
  const tools = async (token: string, reportSession?: string) => {
    const result = await rpc(token, { id: 1, method: 'tools/list' }, reportSession);
    return (result.payload!.result!.tools as { name: string }[]).map(tool => tool.name);
  };
  assert.ok(!(await tools(first.token)).includes('request_review'));
  await call(first, 'deliver_result');
  finish(first);
  const events = rozDb.listRawTaskEvents(1, 0);
  const review = { enabled: true, maxRounds: 1, focus: 'Atomicity', provider: 'pi', model: 'check', effort: 'high' };
  rozService.reply(1, id, { revision: task(id).revision, body: 'Implement', title: ' Fix ', criteria: ' Test ', review });
  const next = start(id);
  assert.equal(next.session, first.session);
  const input = JSON.parse(next.input);
  assert.equal(input.request, 'Implement');
  assert.equal(input.task.title, 'Fix');
  assert.equal(input.task.criteria, 'Test');
  assert.deepEqual(input.task.reviewPolicy, { ...review, round: 0 });
  assert.equal(rozService.list(1, { query: 'Fix' })[0].id, id);
  assert.equal(rozService.taskSession(1, next.session).taskTitle, 'Fix');
  assert.deepEqual(rozDb.listRawTaskEvents(1, 0), events.map(event => ({ ...event, title: 'Fix' })));
  assert.ok((await tools(next.token)).includes('request_review'));
  const reportToken = db.prepare('SELECT report_token FROM roz_sessions WHERE id=?').pluck().get(next.session) as string;
  assert.ok((await tools(reportToken, next.session)).includes('request_review'));
  await call(next, 'deliver_result', {}, true);
  await call(next, 'request_review');
  finish(next);
  const reviewer = start(id);
  assert.equal(reviewer.model, review.model);
  assert.equal(JSON.parse(reviewer.input).task.criteria, 'Test');
  assert.deepEqual(JSON.parse(reviewer.input).task.reviewPolicy, { ...review, round: 1 });
  await call(reviewer, 'escalate_to_user', { question: 'Proceed?' });
  finish(reviewer);

  rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId, body: 'Recheck',
    review: { enabled: true, maxRounds: 3, focus: 'Rollback' } });
  const reset = start(id);
  assert.equal(JSON.parse(reset.input).humanReviewReply, true);
  assert.deepEqual(task(id).reviewPolicy, { enabled: true, maxRounds: 3, focus: 'Rollback', round: 0 });
  await call(reset, 'request_review');
  finish(reset);
  const pending = runs(id)[0];
  assert.equal(pending.model, 'default-reviewer');
  rozService.reply(1, id, { revision: task(id).revision, body: 'Close', review: { enabled: false } });
  assert.equal(runs(id).find(run => run.id === pending.id)?.state, 'cancelled');
  const last = start(id);
  assert.equal(JSON.parse(last.input).task.reviewPolicy, null);
  assert.equal(task(id).title, 'Fix');
  assert.equal(task(id).criteria, 'Test');
  assert.ok(!(await tools(reportToken, last.session)).includes('request_review'));
  await call(last, 'request_review', {}, true);
  await call(last, 'deliver_result');
  finish(last);
  assert.equal(task(id).status, 'completed');
});

test('reply_to_task renews an exhausted budget without replacing the reviewer configuration', async () => {
  const review = { enabled: true, maxRounds: 1, focus: 'Atomicity', provider: 'pi', model: 'check', effort: 'high' };
  const id = create(review);
  await queuedReview(id);
  const reviewer = start(id);
  await call(reviewer, 'request_changes', { comments: ['Revise'] });
  finish(reviewer);
  const fix = start(id);
  await call(fix, 'request_review');
  finish(fix);
  assert.equal(task(id).question, rozStrings(1).reviewLimit);
  assert.equal(task(id).reviewPolicy?.round, review.maxRounds);

  const reply = mainReply(id, { questionId: task(id).questionId, body: 'Revise and review again' });
  const receipt = await reply();
  assert.deepEqual(taskEvents(1, 0).at(-1)?.interaction, { status: 'answered', body: 'Revise and review again' });
  assert.deepEqual(task(id).reviewPolicy, { ...review, round: 0 });
  const next = start(id);
  assert.deepEqual(JSON.parse(next.input).task.reviewPolicy, { ...review, round: 0 });
  assert.equal(JSON.parse(await call(next, 'request_review')).round, 1);
  finish(next);
  // Replaying the same reply must not reset the budget or cancel the new review.
  assert.deepEqual(await reply(), receipt);
  const fresh = start(id);
  assert.equal(fresh.role, 'reviewer');
  assert.deepEqual(JSON.parse(fresh.input).task.reviewPolicy, { ...review, round: 1 });
  assert.equal(fresh.session, reviewer.session);
});

test('reply_to_task leaves an unreviewed task free to deliver without review', async () => {
  const id = create({ enabled: false });
  const first = start(id);
  await call(first, 'deliver_result');
  finish(first);
  await mainReply(id)();
  assert.equal(task(id).reviewPolicy, null);
  const next = start(id);
  await call(next, 'request_review', {}, true);
  await call(next, 'deliver_result');
  finish(next);
  assert.equal(task(id).status, 'completed');
});

test('disabling review while answering an escalation keeps its original source', async () => {
  const id = create();
  await queuedReview(id);
  const reviewer = start(id);
  await call(reviewer, 'escalate_to_user', { question: 'Proceed?' });
  finish(reviewer);
  await mainReply(id, { questionId: task(id).questionId, body: 'Close', review: { enabled: false } })();
  assert.equal(task(id).reviewPolicy, null);
  const input = JSON.parse(start(id).input);
  assert.equal(input.humanReviewReply, true);
  assert.equal(input.task.reviewPolicy, null);
});

test('invalid stage edits neither retire a pending review nor append messages or advance revision', async () => {
  const id = create();
  await queuedReview(id);
  const before = rozService.detail(1, id);
  const reply = { revision: before.task.revision, body: 'Change', title: 'New', criteria: 'New' };
  for (const invalid of [
    { requiresApproval: null }, { requiresApproval: 1 }, { requiresApproval: 'false' }, { approve: 1 }, { reopen: 'yes' }, { questionId: false },
    { title: ' ' }, { title: 'a'.repeat(201) }, { title: null }, { criteria: '' }, { criteria: 1 },
    { criteria: 'x'.repeat(8001) }, { review: null }, { review: [] }, { review: {} },
    ...[{ enabled: 1 }, { maxRounds: 0 }, { maxRounds: 4 }, { maxRounds: 1.5 }, { provider: 'unknown' },
      { model: ' ' }, { effort: null }, { focus: 'x'.repeat(8001) }, { round: 1 },
      { enabled: false, focus: 1 }].map(options => ({ review: { enabled: true, ...options } })),
  ]) {
    assert.throws(() => rozService.reply(1, id, { ...reply, ...invalid }), { statusCode: 400 });
    assert.deepEqual(rozService.detail(1, id), before);
  }
  rozService.reply(1, id, { ...reply, title: 'a'.repeat(200), criteria: 'x'.repeat(8000) });
  assert.equal(task(id).revision, reply.revision + 1);
  assert.equal(task(id).title.length, 200);
  assert.equal(task(id).criteria.length, 8000);
  assert.equal(task(id).reviewPolicy?.round, 0);
});

function mainToolCaller() {
  const token = randomBytes(32).toString('hex');
  const session = rozService.ensureRozSession(1, '', selection);
  if (!rozDb.getRozSessionRuntimeId(session)) {
    sessionsDb.createAppSession(session, 'pi', root);
    sessionsDb.assignOwner(session, 1);
    db.prepare('UPDATE roz_sessions SET session_id=? WHERE id=?').run(session, session);
  }
  const { submissionId } = sessionControlService.enqueue(1, session, 'Reply', { allowRoz: true });
  sessionControlDb.transition(submissionId, ['queued'], 'running');
  rozDb.insertActiveMainRun({ ...selection, owner: 1, session, rozSessionId: session, submission: submissionId,
    capability: token, id: token, input: '{"request":"Reply"}', revision: 1 });
  const cwd = rozDb.getRozSessionForEnsure(1, session)!.directory;
  const bearer = findActiveRozContext(cwd, session, submissionId)!.capability;
  return async (name: string, args: Record<string, unknown>, denied = false) => {
    const response = await rpc(bearer, { id: 1, method: 'tools/call', params: { name, arguments: args } });
    const result = response.payload!.result!;
    const value = (result.content as { text: string }[])[0].text;
    assert.equal(Boolean(result.isError), denied, value);
    return denied ? value : JSON.parse(value);
  };
}

function mainReply(id: string, extra = {}) {
  const send = mainToolCaller();
  const args = { taskId: id, revision: task(id).revision, body: 'Change course', ...extra };
  return () => send('reply_to_task', args);
}

const catalog = {
  DEFAULT: 'next', OPTIONS: [{ value: 'next', label: 'Next', effort: { values: [{ value: 'high' }] } }],
};

test('manage_task execution changes only the next executor and leaves draft approval to an explicit reply', async t => {
  const { id } = rozService.create(1, { ...selection, permissionMode: 'plan' }, {
    title: 'Draft', requirement: 'Write', criteria: 'Done', requiresApproval: true, cwd: root,
  });
  const run = start(id);
  await call(run, 'ask_user', { question: 'Approve?' });
  finish(run);
  const before = task(id);
  const history = runs(id);
  const send = mainToolCaller();
  const probe = t.mock.method(providerModelsService, 'getProviderModels', async () => catalog);
  const target = { taskId: id, revision: before.revision };
  const args = { ...target, action: 'execution', provider: 'codex', model: 'next', effort: 'high' };
  const receipt = await send('manage_task', args);
  assert.deepEqual(probe.mock.calls[0].arguments, ['codex', root, 'execution']);
  assert.equal(receipt.taskId, id);
  assert.equal(receipt.revision, before.revision + 1);
  assert.equal(receipt.effective, 'next_run');
  assert.deepEqual([receipt.provider, receipt.model, receipt.effort], ['codex', 'next', 'high']);
  assert.deepEqual(task(id), { ...before, provider: 'codex', model: 'next', effort: 'high',
    revision: receipt.revision, updated: task(id).updated });
  assert.deepEqual(runs(id), history);
  assert.equal(await send('reply_to_task', { ...target, body: 'Continue' }, true), rozStrings().taskChanged);
  const reply = { ...target, revision: receipt.revision, body: 'Revise', questionId: before.questionId };
  assert.equal(await send('reply_to_task', { ...reply, requiresApproval: false }, true), rozStrings().reviewDraft);
  assert.deepEqual(runs(id), history);
  await send('reply_to_task', reply);
  const next = start(id);
  assert.deepEqual([next.provider, next.model, next.effort, next.permissionMode], ['codex', 'next', 'high', 'plan']);
  assert.equal(JSON.parse(next.input).task.approval, 1);
  assert.deepEqual(await send('manage_task', args), receipt);
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(await send('manage_task', { ...args, effort: '' }, true), rozStrings().replayMismatch);
});

test('manage_task execution rejects malformed overrides, permission fallback and unverified models', async t => {
  const { id } = rozService.create(1, { ...selection, permissionMode: 'auto' }, {
    title: 'Check', requirement: 'Work', criteria: 'Done', requiresApproval: false, cwd: root,
  });
  const run = start(id);
  await call(run, 'deliver_result');
  finish(run);
  const before = task(id);
  const send = mainToolCaller();
  const args = { action: 'execution', taskId: id, revision: before.revision };
  const probe = t.mock.method(providerModelsService, 'getProviderModels', async () => catalog);
  for (const field of [{ permissionMode: 'bypassPermissions' }, { cwd: '/' }, { worktree: false },
    { review: { enabled: false } }, { approve: true }, { requiresApproval: false }, { cron: '* * * * *' },
    { provider: 'unknown' }, { provider: null }, { model: null }, { effort: 1 }]) {
    await send('manage_task', { ...args, model: 'next', ...field }, true);
  }
  await send('manage_task', args, true);
  assert.equal(await send('manage_task', { ...args, provider: 'opencode' }, true), rozStrings().invalidPermissionMode);
  assert.equal(await send('manage_task', { ...args, revision: 0, model: 'next' }, true), rozStrings().taskChanged);
  assert.equal(probe.mock.callCount(), 0);
  assert.match(await send('manage_task', { ...args, model: 'missing' }, true), /catalog/);
  assert.match(await send('manage_task', { ...args, model: 'next', effort: 'low' }, true), /effort/);
  probe.mock.mockImplementation(async () => { throw new Error('offline'); });
  await send('manage_task', { ...args, model: 'next' }, true);
  assert.deepEqual(task(id), before);
  probe.mock.mockImplementation(async () => catalog);
  const receipt = await send('manage_task', { ...args, provider: 'codex' });
  assert.deepEqual([receipt.provider, receipt.model, receipt.effort], ['codex', '', '']);
  assert.equal(task(id).status, 'completed');
  assert.equal(task(id).permissionMode, 'auto');
  assert.equal(runs(id).length, 1);
});

test('manage_task execution can change effort alone without running or rescheduling an idle recurring task', async t => {
  const { id } = rozService.create(1, { ...selection, model: 'next' }, {
    title: 'Poll', requirement: 'Check', criteria: 'Report', requiresApproval: false, cron: '0 9 * * *', timezone: 'UTC',
  });
  const before = task(id);
  const triggers = rozDb.listTaskTriggers(id);
  const send = mainToolCaller();
  const args = { taskId: id, revision: before.revision, effort: 'high' };
  t.mock.method(providerModelsService, 'getProviderModels', async () => catalog);
  await send('manage_task', { ...args, action: 'pause' }, true);
  const receipt = await send('manage_task', { ...args, action: 'execution' });
  assert.deepEqual([receipt.provider, receipt.model, receipt.effort], ['pi', 'next', 'high']);
  assert.equal(task(id).status, before.status);
  assert.deepEqual(rozDb.listTaskTriggers(id), triggers);
  assert.deepEqual(runs(id), []);
});

test('manage_task execution never retires queued or active executors or reviewers, even on paused tasks', async t => {
  const send = mainToolCaller();
  const probe = t.mock.method(providerModelsService, 'getProviderModels', async () => catalog);
  for (const reviewer of [false, true]) {
    for (const active of [false, true]) {
      const id = create();
      if (reviewer) await queuedReview(id);
      if (active) start(id);
      rozDb.updateTaskStatus(id, 'paused', Date.now());
      const before = rozService.detail(1, id);
      const args = { action: 'execution', taskId: id, revision: task(id).revision, model: 'next' };
      assert.equal(await send('manage_task', args, true), rozStrings().actionUnavailable);
      assert.deepEqual(rozService.detail(1, id), before);
    }
  }
  assert.equal(probe.mock.callCount(), 0);
});

test('manage_task execution fences task, approval and main turn changes during catalog discovery', async t => {
  const send = mainToolCaller();
  let race: () => void;
  t.mock.method(providerModelsService, 'getProviderModels', async () => { race(); return catalog; });
  for (const conflict of ['revision', 'approval', 'question', 'queue', 'stopped', 'expired']) {
    const id = create({ enabled: false });
    const run = start(id);
    await call(run, 'deliver_result');
    finish(run);
    const before = task(id);
    race = () => {
      if (conflict === 'revision') rozDb.bumpTaskRevision(id, Date.now());
      if (conflict === 'approval') db.prepare('UPDATE roz_tasks SET approval=1 WHERE id=?').run(id);
      if (conflict === 'question') rozDb.createInteraction({ id: 'new', owner: 1, taskId: id, kind: 'question', prompt: 'Proceed?' });
      if (conflict === 'queue') db.prepare("UPDATE roz_runs SET state='queued' WHERE id=?").run(run.id);
      if (conflict === 'stopped') db.prepare("UPDATE roz_tasks SET status='stopped' WHERE id=?").run(id);
      if (conflict === 'expired') db.exec("UPDATE roz_runs SET capability=NULL WHERE task_id IS NULL");
    };
    const args = { action: 'execution', taskId: id, revision: before.revision, model: 'next' };
    await send('manage_task', args, true);
    assert.equal(task(id).model, before.model);
    assert.equal(task(id).revision, before.revision + Number(conflict === 'revision'), conflict);
  }
});

test('controlled steering commits the full stage, coalesces MCP retries and permits fresh review', async t => {
  const id = create({ enabled: false });
  const run = start(id);
  const body = 'Stop old work.\n' + '补充'.repeat(24000);
  const send = mainReply(id, { body, title: 'Revised title', criteria: 'Different criteria',
    review: { enabled: true, focus: 'Atomicity' } });
  let accept!: (ok: boolean) => void;
  const steer = t.mock.method(providerRuntimeService, 'steer', () => new Promise<boolean>(resolve => { accept = resolve; }));
  const pending = send();
  const retry = send();
  assert.equal(steer.mock.callCount(), 1);
  const [provider, session, message, options] = steer.mock.calls[0].arguments;
  assert.equal(provider, 'pi');
  assert.equal(session, run.session);
  for (const part of ['reply_to_task', body, 'Revised title', 'Different criteria', 'Atomicity']) {
    assert.ok(String(message).includes(part));
  }
  assert.ok(options?.messageId);
  assert.equal(task(id).revision, 2);
  assert.equal(rozService.detail(1, id).messages.at(-1)?.body, body);
  assert.equal(rozDb.listEligibleRuns().filter(row => row.task === id).length, 1);
  accept(true);
  const receipt = await pending;
  assert.deepEqual(receipt, { taskId: id, accepted: true, title: 'Revised title', status: 'running', effective: 'steered' });
  assert.deepEqual(await retry, receipt);
  assert.deepEqual(await send(), receipt);
  assert.equal(steer.mock.callCount(), 1);
  assert.deepEqual(runs(id).map(row => [row.id, row.revision]), [[run.id, 2]]);
  await call(run, 'deliver_result', {}, true);
  assert.equal(JSON.parse(await call(run, 'request_review')).round, 1);
  finish(run);
  const review = start(id);
  assert.equal(JSON.parse(review.input).task.criteria, 'Different criteria');
  assert.equal(review.role, 'reviewer');
});

test('steered executors deliver once without a ghost successor or progress downgrade', async t => {
  const steer = t.mock.method(providerRuntimeService, 'steer', async () => true);
  for (const provider of ['pi', 'codex', 'opencode'] as const) {
    const { id } = rozService.create(1, { ...selection, provider }, {
      title: 'Work', requirement: 'Work', criteria: 'Done', requiresApproval: false, cwd: root,
      review: { enabled: true },
    });
    const run = start(id);
    assert.equal((await mainReply(id, { review: { enabled: false } })()).effective, 'steered');
    if (provider === 'codex') assert.ok(rozDb.executorReviewToolsChanged(run.rozSessionId, false));
    assert.equal(JSON.parse(await call(run, 'deliver_result')).status, 'completed');
    finish(run);
    assert.equal(runs(id).length, 1);
    assert.equal(taskEvents(1, 0).at(-1)?.kind, 'delivery');
  }
  assert.deepEqual(steer.mock.calls.map(c => c.arguments[0]), ['pi', 'codex', 'opencode']);
});

for (const race of ['false', 'throw', 'delivery', 'review', 'terminal', 'interrupted', 'failed', 'successor']) {
  test('steer retains exactly one durable fallback on ' + race, async t => {
    const id = create({ enabled: race === 'review' });
    const run = start(id);
    let resolve!: (ack: boolean) => void;
    const steer = t.mock.method(providerRuntimeService, 'steer', async () => {
      if (race === 'throw') throw new Error('unavailable');
      return new Promise<boolean>(done => { resolve = done; });
    });
    const send = mainReply(id, race === 'delivery' ? { review: { enabled: true } } : {});
    const receipt = send();
    assert.equal(steer.mock.callCount(), 1);
    const queued = runs(id)[0].id;
    if (race === 'delivery') assert.equal(JSON.parse(await call(run, 'deliver_result')).status, 'queued');
    if (race === 'review') assert.equal(JSON.parse(await call(run, 'request_review')).status, 'superseded');
    if (race === 'terminal') sessionControlDb.transition(run.submission, ['running'], 'succeeded');
    if (race === 'interrupted' || race === 'failed') finish(run, race);
    if (race === 'successor') {
      finish(run);
      assert.equal(start(id).id, queued);
    }
    if (race !== 'throw') resolve(race !== 'false');
    assert.equal((await receipt).effective, 'next_run');
    assert.equal((await send()).effective, 'next_run');
    assert.equal(steer.mock.callCount(), 1);
    assert.equal(runs(id).length, 2);
    if (race === 'successor') return;
    if (race !== 'interrupted' && race !== 'failed') finish(run);
    const next = start(id);
    assert.equal(next.id, queued);
    assert.equal(JSON.parse(next.input).request, 'Change course');
    if (task(id).reviewPolicy) assert.equal(JSON.parse(await call(next, 'request_review')).round, 1);
  });
}

test('rollback never injects; a late reviewer model lookup cannot retire a newly steered executor', async t => {
  rozService.saveSettings(1, selection);
  const id = create({ enabled: true, provider: 'opencode' });
  const run = start(id);
  const steer = t.mock.method(providerRuntimeService, 'steer', async () => true);
  assert.throws(() => runCommittedTransaction(() => {
    followUp(id);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(steer.mock.callCount(), 0);
  assert.equal(task(id).revision, 1);
  t.mock.method(providerModelsService, 'getProviderModels', async () => {
    assert.equal((await mainReply(id, { review: { enabled: true, focus: 'New' } })()).effective, 'steered');
    return { DEFAULT: 'test', OPTIONS: [{ value: 'test', label: 'Test' }] };
  });
  assert.equal(await call(run, 'request_review', {}, true), rozStrings().reviewRevisionChanged);
  assert.equal(rozDb.getRunReportedFlag(run.id), 0);
  assert.equal(JSON.parse(await call(run, 'request_review', { eventKey: 'fresh' })).round, 1);
});

test('a correction invalidates an earlier approval and requires fresh review', async t => {
  const id = create();
  await queuedReview(id);
  const reviewer = start(id);
  await call(reviewer, 'approve_review');
  finish(reviewer);
  const release = start(id);
  t.mock.method(providerRuntimeService, 'steer', async () => true);
  assert.equal((await mainReply(id, { criteria: 'Recheck' })()).effective, 'steered');
  await call(release, 'deliver_result', {}, true);
  assert.equal(JSON.parse(await call(release, 'request_review')).round, 1);
});

test('steering a running fix retires the previous review comments', async t => {
  const id = create();
  await queuedReview(id);
  const reviewer = start(id);
  await call(reviewer, 'request_changes', { comments: ['Old fix'] });
  finish(reviewer);
  const fix = start(id);
  t.mock.method(providerRuntimeService, 'steer', async () => true);
  assert.equal((await mainReply(id)()).effective, 'steered');
  assert.equal(JSON.parse(rozDb.steerableExecutor(1, id)!.input).review, undefined);
  assert.equal(JSON.parse(await call(fix, 'request_review')).round, 1);
});

test('a later reply keeps its own queue entry and cannot be swallowed by a late steer ACK', async t => {
  const id = create({ enabled: false });
  const run = start(id);
  let resolve!: (value: boolean) => void;
  const steer = t.mock.method(providerRuntimeService, 'steer', () => new Promise<boolean>(done => { resolve = done; }));
  const first = mainReply(id)();
  const second = followUp(id);
  assert.equal(steer.mock.callCount(), 1);
  resolve(true);
  assert.equal((await first).effective, 'steered');
  assert.deepEqual(runs(id).map(row => [row.id, row.revision]), [[second, 3], [run.id, 2]]);
  finish(run);
  assert.equal(start(id).id, second);
});

test('unsupported, paused, gated, already reported and non-running submissions never steer', async t => {
  const steer = t.mock.method(providerRuntimeService, 'steer', async () => true);
  for (const reason of ['unsupported', 'paused', 'owner', 'draft', 'raise', 'question', 'reported', 'ended', 'waiting']) {
    const { id } = rozService.create(1, reason === 'unsupported' ? { ...selection, provider: 'antigravity' } : selection,
      { title: 'Task', requirement: 'Do', criteria: 'Done', requiresApproval: reason === 'draft', cwd: root });
    const run = start(id);
    if (reason === 'paused') rozService.change(1, id, { action: 'pause', revision: task(id).revision });
    if (reason === 'owner') rozService.saveSettings(1, { paused: true });
    if (reason === 'reported') rozDb.markRunReported(run.id);
    if (reason === 'question') pendingQuestion(id);
    if (reason === 'ended' || reason === 'waiting')
      sessionControlDb.transition(run.submission, ['running'], reason === 'ended' ? 'succeeded' : 'waiting-for-input');
    const send = mainReply(id, reason === 'raise' ? { requiresApproval: true }
      : reason === 'question' ? { questionId: id } : {});
    assert.equal((await send()).effective, 'next_run', reason);
    assert.equal(steer.mock.callCount(), 0, reason);
    assert.equal(runs(id)[0].state, 'queued');
    if (reason === 'owner') rozService.saveSettings(1, { paused: false });
  }
});

test('running executor keeps its tool snapshot; disabling review supersedes queued remediation', async () => {
  const id = create({ enabled: false });
  const first = start(id);
  rozService.reply(1, id, { revision: task(id).revision, body: 'Fix', review: { enabled: true } });
  const listed = (await rpc(first.token, { id: 1, method: 'tools/list' })).payload!.result!.tools as { name: string }[];
  assert.ok(!listed.some(tool => tool.name === 'request_review'));
  const nextRevision = task(id).revision;
  finish(first);
  assert.equal(task(id).revision, nextRevision);
  await queuedReview(id);
  const reviewer = start(id);
  await call(reviewer, 'request_changes', { comments: ['Fix'] });
  finish(reviewer);
  const fix = runs(id)[0];
  const next = rozService.reply(1, id, { revision: task(id).revision, body: 'Only summarize',
    criteria: 'No edits', review: { enabled: false } });
  assert.equal(runs(id).find(row => row.id === fix.id)?.state, 'cancelled');
  assert.equal(start(id).id, next.run);
});

test('worker claims queued work with consistent phase fields after another reply', async t => {
  const id = create({ enabled: false });
  rozService.reply(1, id, { revision: task(id).revision, body: 'Implement', title: 'Patch', criteria: 'Verify',
    requiresApproval: true, review: { enabled: true } });
  const claim = t.mock.method(rozDb, 'claimQueuedRun', () => false);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.ok(claim.mock.callCount()));
    const input = JSON.parse(String(claim.mock.calls[0].arguments[1]));
    assert.equal(input.task.approval, 1);
    assert.equal(input.task.title, 'Patch');
    assert.equal(input.task.criteria, 'Verify');
    assert.deepEqual(input.task.reviewPolicy, { enabled: true, maxRounds: 2, round: 0 });
  } finally {
    await rozWorker.close();
  }
});

test('a superseded executor yields idempotently; only the latest request spends the single round', async () => {
  const id = create({ enabled: true, maxRounds: 1 });
  const first = start(id);
  const next = followUp(id);
  const receipt = await call(first, 'request_review');
  assert.equal(JSON.parse(receipt).status, 'superseded');
  assert.equal(await call(first, 'request_review'), receipt);
  assert.equal(rozDb.getRunReportedFlag(first.id), 1);
  assert.equal(task(id).reviewPolicy?.round, 0);
  assert.deepEqual(runs(id).map(row => row.id), [next, first.id]);
  finish(first);
  await queuedReview(id);
  const reviewer = start(id);
  assert.equal(reviewer.role, 'reviewer');
  assert.equal(task(id).reviewPolicy?.round, 1);
  await call(reviewer, 'approve_review');
  finish(reviewer);
  const release = start(id);
  await call(release, 'deliver_result');
  finish(release);
  assert.equal(task(id).status, 'completed');
});

test('pending questions and same-revision follow-ups take priority over review, even at the limit', async () => {
  for (const question of [true, false]) {
    const id = create({ enabled: true, maxRounds: 1 });
    const first = start(id);
    if (question) {
      pendingQuestion(id);
      rozDb.updateTaskStatus(id, 'waiting', Date.now());
    }
    else legacyReview(id);
    const receipt = JSON.parse(await call(first, 'request_review'));
    assert.equal(receipt.status, 'superseded');
    assert.equal(task(id).reviewPolicy?.round, 0);
    assert.ok(!runs(id).some(row => row.role === 'reviewer' && row.state === 'queued'));
    assert.equal(task(id).questionId, question ? id : '');
    finish(first);
    if (!question) assert.equal(start(id).role, 'executor');
  }
});

test('reply cancels queued reviews and resets the budget, including old rows left behind a human escalation', async () => {
  for (const escalated of [false, true]) {
    const id = create();
    let obsolete = await queuedReview(id);
    if (escalated) {
      const reviewer = start(id);
      await call(reviewer, 'escalate_to_user', { question: 'Choose?' });
      finish(reviewer);
      obsolete = legacyReview(id);
      rozDb.bumpTaskRevision(id, Date.now());
    }
    const next = rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId, body: 'Revise' });
    assert.equal(runs(id).find(row => row.id === obsolete)?.state, 'cancelled');
    assert.equal(task(id).reviewPolicy?.round, 0);
    const executor = start(id);
    assert.equal(executor.id, next.run);
    assert.equal(JSON.parse(executor.input).task.reviewPolicy.round, 0);
    await call(executor, 'request_review');
    finish(executor);
    assert.equal(start(id).role, 'reviewer');
  }
});

test('invalidating edits retire the reservation, without running paused or stopped tasks', async () => {
  for (const action of ['directory', 'execution', 'reschedule', 'pause', 'stop', 'end', 'delete']) {
    const id = create();
    const obsolete = await queuedReview(id);
    rozService.change(1, id, { action, ...selection, cwd: root, revision: task(id).revision, deadline: '' });
    assert.equal(runs(id).find(row => row.id === obsolete)?.state, 'cancelled', action);
    assert.equal(task(id).reviewPolicy?.round, 0);
    if (['pause', 'stop', 'end', 'delete'].includes(action)) {
      assert.ok(!rozDb.listEligibleRuns().some(run => run.task === id));
    }
    if (action === 'pause') rozService.change(1, id, { action: 'resume', revision: task(id).revision });
    if (!['stop', 'end', 'delete'].includes(action)) {
      const next = start(id);
      assert.equal(next.role, 'executor');
      assert.equal(next.revision, task(id).revision);
    }
  }
});

test('revision-only handoff is retried by a fresh executor and invalid edits roll back the refund', async () => {
  const id = create();
  const old = start(id);
  rozService.change(1, id, { action: 'directory', cwd: root, revision: task(id).revision });
  assert.equal(JSON.parse(await call(old, 'request_review')).reason, 'reviewRevisionChanged');
  finish(old);
  assert.equal(task(id).reviewPolicy?.round, 0);
  const review = await queuedReview(id);
  assert.throws(() => rozService.change(1, id, { action: 'resume', revision: task(id).revision }));
  assert.equal(task(id).reviewPolicy?.round, 1);
  assert.equal(start(id).id, review);
});

test('a deadline invalidates queued review without treating an unanswered question as approval', async () => {
  const id = create();
  const deadline = new Date(Date.now() + 60_000);
  rozService.change(1, id, { action: 'reschedule', deadline: deadline.toISOString(), revision: task(id).revision });
  followUp(id);
  const old = start(id);
  await call(old, 'request_review');
  finish(old);
  const review = await queuedReview(id);
  const { queueDueChecks } = await import('../roz.service.js');
  queueDueChecks(new Date(deadline.getTime() + 1000));
  assert.equal(runs(id).find(row => row.id === review)?.state, 'cancelled');
  assert.equal(task(id).reviewPolicy?.round, 0);
  assert.ok(task(id).questionId);
  assert.ok(!rozDb.listEligibleRuns().some(run => run.task === id));
});

test('worker skips stale FIFO heads before claim and refunds only unstarted reviewers', async t => {
  const stale: string[] = [];
  const ids = ['revision', 'question', 'queued'].map(() => create());
  for (const id of ids) stale.push(await queuedReview(id));
  rozDb.bumpTaskRevision(ids[0], Date.now());
  pendingQuestion(ids[1]);
  const newer = legacyReview(ids[2]);
  const claim = t.mock.method(rozDb, 'claimQueuedRun', () => false);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.ok(ids.every((id, i) => runs(id).find(row => row.id === stale[i])?.state === 'cancelled')));
    assert.equal(claim.mock.calls.some(c => stale.includes(String(c.arguments[0]))), false);
    assert.deepEqual(ids.map(id => task(id).reviewPolicy?.round), [0, 0, 1]);
    assert.equal(runs(ids[2])[0].id, newer);
    assert.equal(runs(ids[2])[0].state, 'queued');
    assert.equal(task(ids[1]).questionId, ids[1]);
  } finally {
    await rozWorker.close();
  }
});

for (const action of ['request_review', 'approve_review', 'request_changes', 'escalate_to_user']) {
  test('disabling review supersedes in-flight ' + action + ' without blocking the new stage', async () => {
    const id = create();
    if (action !== 'request_review') await queuedReview(id);
    const stale = start(id);
    const next = rozService.reply(1, id, { revision: task(id).revision, body: 'Finish', review: { enabled: false } });
    if (action === 'approve_review') {
      assert.throws(() => reviewResult(stale, 'denied', action, {}), {
        statusCode: 409, message: rozStrings().reviewRevisionChanged,
      });
      assert.equal(await call(stale, action, {}, true), rozStrings().reviewRevisionChanged);
      assert.equal(rozDb.getRunReportedFlag(stale.id), 0);
    } else {
      const args = { comments: ['Fix'], question: 'Wait?' };
      const receipt = await call(stale, action, args);
      assert.equal(JSON.parse(receipt).status, 'superseded');
      assert.equal(JSON.parse(receipt).reason, 'reviewRevisionChanged');
      assert.equal(await call(stale, action, args), receipt);
      assert.equal(rozDb.getRunReportedFlag(stale.id), 1);
    }
    finish(stale);
    assert.equal(task(id).questionId, '');
    assert.equal(task(id).reviewPolicy, null);
    const executor = start(id);
    assert.equal(executor.id, next.run);
    await call(executor, 'deliver_result');
    finish(executor);
    assert.equal(task(id).status, 'completed');
  });
}

test('reply cancels the submitted reviewer after commit, resets the budget and drains without an issue', async t => {
  const id = create();
  await queuedReview(id);
  const first = start(id);
  await call(first, 'request_changes', { comments: ['Revise'] });
  finish(first);
  await queuedReview(id);
  const stale = start(id);
  const cancel = t.mock.method(submissionDispatcher, 'cancel', async () => { throw new Error('late abort'); });
  assert.throws(() => runCommittedTransaction(() => {
    followUp(id);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(cancel.mock.callCount(), 0);
  assert.equal(task(id).reviewPolicy?.round, 2);
  const next = runCommittedTransaction(() => {
    const queued = followUp(id);
    assert.equal(cancel.mock.callCount(), 0);
    return queued;
  });
  assert.deepEqual(cancel.mock.calls[0]?.arguments, [1, stale.session, stale.submission]);
  assert.equal(task(id).reviewPolicy?.round, 0);
  followUp(id);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(JSON.parse(await call(stale, 'request_changes', { comments: ['Old'] })).status, 'superseded');
  finish(stale, 'failed');
  settle(stale, 'interrupted', 'duplicate');
  assert.equal(runs(id).find(row => row.id === stale.id)?.state, 'cancelled');
  assert.equal(task(id).reviewPolicy?.round, 0);
  assert.equal(task(id).status, 'running');
  assert.deepEqual(taskEvents(1, 0), []);
  assert.equal(start(id).id, next);
});

test('a reply drops queued fixes and resolves the first reviewer from current defaults', async () => {
  const id = create();
  await queuedReview(id);
  const reviewer = start(id);
  await call(reviewer, 'request_changes', { comments: ['Old fix'] });
  finish(reviewer);
  const fix = runs(id)[0];
  rozService.saveSettings(1, { reviewExecution: { ...selection, model: 'new-reviewer' } });
  await mainReply(id)();
  assert.equal(runs(id).find(row => row.id === fix.id)?.state, 'cancelled');
  const next = start(id);
  assert.equal(JSON.parse(next.input).review, undefined);
  assert.equal(JSON.parse(await call(next, 'request_review')).round, 1);
  finish(next);
  const fresh = start(id);
  assert.equal(fresh.model, 'new-reviewer');
  assert.notEqual(fresh.session, reviewer.session);
});

test('a verdict queued just before reply cannot run a superseded handoff ahead of the user', async () => {
  const id = create();
  await queuedReview(id);
  const reviewer = start(id);
  await call(reviewer, 'request_changes', { comments: ['Old fix'] });
  const next = followUp(id);
  finish(reviewer, 'cancelled');
  assert.equal(start(id).id, next);
});

test('a replacement policy resets the active round; terminal wakes the worker for only the user run', async t => {
  const id = create();
  await queuedReview(id);
  const stale = start(id);
  const cancel = t.mock.method(submissionDispatcher, 'cancel', async () => {
    sessionControlDb.transition(stale.submission, ['running'], 'cancelled');
    return sessionControlService.submission(1, stale.session, stale.submission);
  });
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  const claim = t.mock.method(rozDb, 'claimQueuedRun', () => false);
  const next = rozService.reply(1, id, { revision: task(id).revision, body: 'New', review: { enabled: true, maxRounds: 1 } });
  assert.equal(cancel.mock.callCount(), 1);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.ok(claim.mock.callCount()));
    assert.equal(claim.mock.calls[0].arguments[0], next.run);
    assert.equal(runs(id)[1].state, 'cancelled');
    assert.equal(task(id).reviewPolicy?.round, 0);
    assert.deepEqual(taskEvents(1, 0), []);
  } finally {
    await rozWorker.close();
  }
});

test('stale approvals distinguish revision, question and queued work without blocking the successor', async () => {
  for (const reason of ['reviewRevisionChanged', 'reviewQuestionPending', 'reviewRunQueued'] as const) {
    const id = create();
    await queuedReview(id);
    const reviewer = start(id);
    if (reason === 'reviewRevisionChanged') followUp(id);
    else if (reason === 'reviewQuestionPending') {
      pendingQuestion(id);
      rozDb.updateTaskStatus(id, 'waiting', Date.now());
    }
    else legacyReview(id);
    assert.throws(() => reviewResult(reviewer, 'denied', 'approve_review', {}), {
      statusCode: 409, message: rozStrings()[reason],
    });
    assert.equal(await call(reviewer, 'approve_review', {}, true), rozStrings()[reason]);
    assert.equal(rozDb.getRunReportedFlag(reviewer.id), 0);
    finish(reviewer);
    assert.equal(task(id).questionId, reason === 'reviewQuestionPending' ? id : '');
    if (reason === 'reviewQuestionPending') continue;
    const next = start(id);
    assert.notEqual(JSON.parse(next.input).review?.action, 'approve_review');
    if (reason === 'reviewRevisionChanged') {
      assert.equal(next.role, 'executor');
      await call(next, 'request_review');
      finish(next);
      const fresh = start(id);
      await call(fresh, 'approve_review');
      finish(fresh);
      assert.equal(task(id).reviewPolicy?.round, 1);
    }
  }
});

test('stale escalation, change request or reviewer failure cannot strand the user reply', async () => {
  for (const action of ['escalate_to_user', 'request_changes', 'failed', 'approved-then-interrupted']) {
    const id = create();
    await queuedReview(id);
    const reviewer = start(id);
    if (action === 'approved-then-interrupted') await call(reviewer, 'approve_review');
    const next = followUp(id);
    if (action === 'failed' || action === 'approved-then-interrupted') finish(reviewer, 'interrupted');
    else {
      assert.equal(JSON.parse(await call(reviewer, action, { comments: ['Fix'], question: 'Wait?' })).status, 'superseded');
      finish(reviewer);
    }
    assert.equal(task(id).questionId, '');
    assert.equal(start(id).id, next);
    assert.equal(task(id).reviewPolicy?.round, 0);
  }
});

test('replacing one generation preserves the other and deletion retires both roles', async () => {
  const id = create();
  const first = start(id);
  await call(first, 'request_review');
  finish(first);
  const reviewer = start(id);
  await call(reviewer,'escalate_to_user',{question:'Decide?'});
  finish(reviewer);
  const fresh = rozService.replaceRozSession(reviewer);
  assert.equal(rozDb.findLatestRozSession(1,id,'reviewer')?.id, fresh);
  assert.equal(rozDb.findLatestRozSession(1,id)?.id,first.session);
  assert.deepEqual(db.prepare("SELECT role,generation FROM roz_sessions WHERE task_id=? AND is_current=1 ORDER BY role").all(id),
    [{role:'executor',generation:1},{role:'reviewer',generation:2}]);
  assert.equal(rozDb.listTaskRuntimeSessions(1,id).length, 2);
  assert.equal(rozDb.listTaskRuntimeSessions(2,id).length, 0);
  rozService.change(1,id,{ action:'delete',revision:task(id).revision });
  const { processTaskDeletions } = await import('../roz-deletion.js');
  await processTaskDeletions();
  for (const session of [first.session, reviewer.session]) assert.ok(sessionsDb.getSessionById(session)?.isArchived);
});

test('human questions, escalations and exhausted budgets never auto-approve', async () => {
  for (const maxRounds of [0,4,1.5,'2']) assert.throws(() => create({ enabled: true, maxRounds }));
  const direct = create();
  const first = start(direct);
  await call(first, 'ask_user', { question: 'Human?' });
  assert.equal(task(direct).question, 'Human?');
  assert.equal(taskEvents(1, 0).at(-1)?.kind, 'question');
  assert.equal(task(direct).reviewPolicy?.round, 0);
  finish(first);
  for (const escalate of [true,false]) {
    const id = create({ enabled:true, maxRounds:1 });
    const run = start(id);
    await call(run, 'request_review');
    finish(run);
    const reviewer = start(id);
    if (escalate) await call(reviewer,'escalate_to_user',{question:'Decide?'});
    else await call(reviewer,'request_changes',{comments:['Fix']});
    finish(reviewer);
    if (!escalate) {
      const fix = start(id);
      await call(fix,'request_review');
      finish(fix);
    }
    assert.equal(task(id).status, 'waiting');
    assert.ok(task(id).questionId);
    const events = taskEvents(1, 0).filter(event => event.task === id);
    assert.deepEqual(events.map(event => event.kind), ['question']);
    assert.ok(events[0].body.includes(escalate ? 'Decide?' : rozStrings(1).reviewLimit));
    assert.equal(task(id).reviewPolicy?.round, 1);
  }
});
function restartFixture(t: import('node:test').TestContext, history = true) {
  registerRozRestartResumer(resumeRozRun);
  t.after(() => registerRozRestartResumer(null));
  t.mock.method(sessionsService, 'fetchHistory', async () => ({ messages: history ? [{ kind: 'text' }] : [] }));
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
}

async function restartReview(run: RozRun) {
  assert.ok(sessionControlDb.transition(run.submission, ['running'], 'interrupted'));
  sessionsDb.setResumeAfterRestart(run.session, true);
  await resumeSessionsAfterRestart();
  await resumeSessionsAfterRestart();
  assert.equal(sessionsDb.getSessionById(run.session)?.resume_after_restart, 0);
}

test('an interruption without a restart marker still escalates an unreported review', async t => {
  restartFixture(t);
  const id = create();
  await queuedReview(id);
  const run = start(id);
  assert.ok(sessionControlDb.transition(run.submission, ['running'], 'interrupted'));
  resumeRozRun(run.session, 'Do not resume');
  assert.deepEqual(sessionControlDb.queued(), []);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.equal(task(id).status, 'waiting'));
    assert.equal(task(id).reviewPolicy?.round, 1);
  } finally { await rozWorker.close(); }
});

test('review restart continues native progress twice on the same round, then escalates', async t => {
  restartFixture(t);
  const id = create();
  await queuedReview(id);
  const first = start(id);
  sessionsDb.assignProviderSessionId(first.session, 'native-review');
  let current: RozRun = first;
  for (const count of [1, 2]) {
    await restartReview(current);
    const [next] = sessionControlDb.queued();
    assert.ok(next);
    assert.equal(next.sessionId, first.session);
    assert.equal(next.options.unattended, true);
    assert.match(next.content, /CloudCLI/);
    assert.match(next.content, /裁决|verdict/i);
    assert.ok(sessionControlDb.transition(next.submissionId, ['queued'], 'running'));
    const resumed = rozDb.findResumableRun(first.session)!;
    assert.equal(resumed.id, first.id);
    assert.equal(resumed.submission, next.submissionId);
    const input = JSON.parse(resumed.input);
    assert.equal(input.restartInstruction, next.content);
    assert.equal(input.restartRecoveryCount, count);
    assert.deepEqual(input.review, JSON.parse(first.input).review);
    assert.equal(task(id).reviewPolicy?.round, 1);
    assert.equal(rozDb.findLiveRunByCapability(first.token), undefined);
    current = resumed;
  }
  await restartReview(current);
  assert.deepEqual(sessionControlDb.queued(), []);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.equal(task(id).status, 'waiting'));
    assert.ok(task(id).questionId);
    assert.equal(task(id).reviewPolicy?.round, 1);
    assert.equal(runs(id).length, 2);
  } finally { await rozWorker.close(); }
});

for (const native of [false, true]) {
  test('review restart replays original input without ' + (native ? 'history messages' : 'a native id'), async t => {
    restartFixture(t, false);
    const id = create();
    await queuedReview(id);
    const first = start(id);
    if (native) sessionsDb.assignProviderSessionId(first.session, 'empty-history');
    // A previous continuation must not replace the original request in a clean session.
    db.prepare("UPDATE roz_runs SET input=json_set(input,'$.restartInstruction','stale','$.restartRecoveryCount',1) WHERE id=?").run(first.id);
    t.mock.method(sessionControlService, 'create', async (owner: number, options: { projectPath: string }, attach: (session: string) => void) => {
      const sessionId = 'clean-review';
      sessionsDb.createAppSession(sessionId, first.provider, options.projectPath);
      sessionsDb.assignOwner(sessionId, owner);
      attach(sessionId);
      return { sessionId };
    });
    await restartReview(first);
    rozWorker.start();
    try {
      await t.waitFor(() => assert.equal(sessionControlDb.queued().length, 1));
      const [next] = sessionControlDb.queued();
      const input = JSON.parse(next.content);
      assert.equal(input.restartRecoveryCount, 2);
      assert.equal(input.restartInstruction, undefined);
      assert.equal(input.request, JSON.parse(first.input).request);
      assert.deepEqual(input.review, JSON.parse(first.input).review);
      assert.equal(next.options.unattended, true);
      assert.equal(task(id).reviewPolicy?.round, 1);
      assert.ok(sessionControlDb.transition(next.submissionId, ['queued'], 'running'));
      const resumed = rozDb.findResumableRun(next.sessionId)!;
      assert.equal(resumed.role, 'reviewer');
      assert.equal(resumed.id, first.id);
      assert.equal(resumed.submission, next.submissionId);
      assert.equal(resumed.input, next.content);
      const context = dispatchIdentity.run(next.submissionId, () => resolveActiveRozContext(root, next.sessionId, true))!;
      assert.equal(context.role, 'reviewer');
      assert.notEqual(context.capability, first.token);
      assert.equal(JSON.parse(context.context!).request, input.request);
      await call({ ...resumed, token: context.capability }, 'approve_review');
      assert.equal(rozDb.getRunReportedFlag(first.id), 1);
    } finally { await rozWorker.close(); }
  });
}

test('review restart refuses reported, superseded, conflicting, stopped or deleting work with or without history', async t => {
  restartFixture(t);
  for (const native of [true, false]) {
    for (const reason of ['approve_review', 'request_changes', 'superseded', 'revision', 'queued', 'stopping', 'deletion']) {
      const id = create();
      await queuedReview(id);
      const run = start(id);
      if (native) sessionsDb.assignProviderSessionId(run.session, 'native-' + id);
      if (reason === 'approve_review' || reason === 'request_changes') await call(run, reason, { comments: [{ body: 'Fix' }] });
      if (reason === 'superseded') rozDb.supersedeReviewer(id, false);
      if (reason === 'revision') rozDb.bumpTaskRevision(id, Date.now());
      if (reason === 'queued') legacyReview(id);
      if (reason === 'stopping') rozDb.updateTaskStatus(id, 'stopping', Date.now());
      if (reason === 'deletion') db.prepare('UPDATE roz_tasks SET deletion=1 WHERE id=?').run(id);
      await restartReview(run);
      assert.equal(runs(id).find(r => r.id === run.id)?.submission, run.submission, reason);
      assert.deepEqual(sessionControlDb.queued(), [], reason);
      if (reason === 'approve_review' || reason === 'request_changes') {
        settle(run, 'interrupted', '');
        assert.equal(task(id).status, 'waiting');
        assert.ok(!runs(id).some(r => r.state === 'queued'));
      }
    }
  }
});

test('review exceptions including a crash after approval and silent success fail closed', async () => {
  for (const state of ['succeeded','failed','cancelled','interrupted'] as const) {
    const id = create();
    const run = start(id);
    await call(run, 'request_review');
    finish(run);
    const review = start(id);
    if (state === 'failed' || state === 'interrupted') await call(review, 'approve_review');
    finish(review, state, state === 'failed'
      ? '\x1b[31mrun_command denied\x1b[0m for /Users/private/repo token=confidential\n    at stack (file:///home/private:2)'
      : '  ');
    if (state === 'failed') {
      assert.match(task(id).question, /run_command denied/);
      assert.match(task(id).question, /\/Users\/private\/repo/);
      assert.doesNotMatch(task(id).question, /confidential|stack|\x1b|\n/);
    } else if (state === 'interrupted') {
      assert.equal(task(id).question, rozStrings(1).reviewFailed);
    } else {
      assert.match(task(id).question, /verdict tool/i);
    }
    assert.ok(task(id).questionId);
    assert.equal(task(id).status, 'waiting');
    assert.deepEqual(taskEvents(1, 0).filter(e => e.task === id).map(e => [e.kind, e.body]), [['question', task(id).question]]);
    assert.ok(!runs(id).some(row => row.state === 'queued'));
  }
});

test('review questions preserve paths, links, authentication terms and commit identifiers', async () => {
  for (const file of ['/tmp/Review Notes.txt', 'C:\\Users\\Private Folder\\Review Notes.txt',
    'Basic auth /api/health Bearer 鉴权 https://work.test/issue/1', 'a'.repeat(40), 'b'.repeat(64)]) {
    const id = create();
    const run = start(id);
    await call(run, 'request_review');
    finish(run);
    finish(start(id), 'failed', 'ENOENT: password=hidden ' + file);
    const { question, summary } = task(id);
    assert.equal(summary, question);
    assert.match(question, /ENOENT/);
    assert.ok(question.includes(file));
    assert.doesNotMatch(question, /hidden/);
  }
});

test('review escalation clips a single sanitized line before it reaches the task card', async () => {
  const id = create();
  const run = start(id);
  await call(run, 'request_review');
  finish(run);
  const review = start(id);
  finish(review, 'failed', 'ACP error: Bearer secret "C:\\Users\\private\\workspace" ' + '失败'.repeat(500));
  const { question, summary } = task(id);
  assert.equal(summary, question);
  assert.match(question, /ACP error:.*失败/);
  assert.ok(question.includes('C:\\Users\\private\\workspace'));
  assert.doesNotMatch(question, /secret/);
  assert.ok(question.length <= 240);
});

test('only deliver_result exposes optional plain next steps and a completed draft gate expires', async () => {
  const id = create({ enabled: false });
  const run = start(id);
  const result = await rpc(run.token, { id: 1, method: 'tools/list' });
  const tools = result.payload!.result!.tools as Array<{
    name: string; inputSchema: { required: string[]; additionalProperties: boolean; properties: Record<string, unknown> };
  }>;
  assert.deepEqual(tools.filter(tool => tool.inputSchema.properties.nextSteps).map(tool => tool.name), ['deliver_result']);
  const { inputSchema } = tools.find(tool => tool.name === 'deliver_result')!;
  assert.equal(inputSchema.additionalProperties, false);
  assert.deepEqual(inputSchema.required, ['eventKey', 'summary']);
  assert.deepEqual(inputSchema.properties.nextSteps, {
    type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 40 },
  });
  await call(run, 'notify_user', { message: 'wrong', nextSteps: [] }, true);
  await call(run, 'ask_user', { question: 'wrong?', nextSteps: ['no'] }, true);
  await call(run, 'deliver_result', { nextSteps: [] });
  finish(run);
  assert.equal(rozDb.listRawTaskEvents(1, 0)[0].nextStepsJson, null);
  // A pre-upgrade delivered stage can still have its historical gate bit.
  db.prepare('UPDATE roz_tasks SET approval=1 WHERE id=?').run(id);
  rozService.reply(1, id, { revision: task(id).revision, body: 'implement', requiresApproval: false }, undefined, true);
  assert.equal(task(id).approval, 0);
});

test('delivery shortcut may revise review but never waive a gate, answer or disable review', async () => {
  const id = create();
  const reply = (extra = {}) => rozService.reply(1, id, { revision: task(id).revision, body: 'Work', ...extra }, undefined, true);
  for (const extra of [{ review: { enabled: false } }, { questionId: '' }, { approve: true }]) {
    assert.throws(() => reply(extra));
  }
  reply({ review: { enabled: true, focus: 'implementation', maxRounds: 3 }, requiresApproval: true });
  assert.equal(task(id).reviewPolicy?.focus, 'implementation');
  assert.equal(task(id).reviewPolicy?.maxRounds, 3);
  assert.throws(() => reply());
  assert.throws(() => reply({ requiresApproval: false }));
  const other = create({ enabled: false });
  const pending = start(other);
  await call(pending, 'ask_user', { question: 'More?' });
  finish(pending);
  assert.ok(task(other).questionId);
  assert.throws(() => rozService.reply(1, other, { revision: task(other).revision, body: 'yes' }, undefined, true));
});

test('Codex schema changes retire only affected native roles and preserve compatible threads', async t => {
  const { syncCodexToolVersions } = await import('../roz-mcp.js');
  const mode = process.env.ROZ_FOLLOWUPS_MODE;
  t.after(() => {
    if (mode === undefined) delete process.env.ROZ_FOLLOWUPS_MODE;
    else process.env.ROZ_FOLLOWUPS_MODE = mode;
  });
  delete process.env.ROZ_FOLLOWUPS_MODE;
  const codex = { ...selection, provider: 'codex' as const };
  const task = create();
  syncCodexToolVersions();
  db.exec("INSERT INTO roz_threads(id,owner,title,created_at,updated_at) VALUES('side',1,'Side',1,1)");
  const bind = (id: string, role: 'executor' | 'reviewer', provider: 'codex' | 'pi' = 'codex', native = true, thread?: string) => {
    const key = rozService.ensureRozSession(1, id, provider === 'codex' ? codex : selection, true, undefined, role, thread);
    sessionsDb.createAppSession(key, provider, root);
    rozDb.attachRuntimeSession(key, key);
    if (native) sessionsDb.assignProviderSessionId(key, key + '-thread');
    return key;
  };
  const handoff = start(rozService.create(1, codex, {
    title: 'Check', requirement: 'Work', criteria: 'Done', requiresApproval: false, cwd: root, review: { enabled: true },
  }).id);
  sessionsDb.assignProviderSessionId(handoff.session, 'review-enabled-thread');
  const keys = [bind('', 'executor'), bind(task, 'executor'), bind(task, 'reviewer'), handoff.rozSessionId,
    bind('', 'executor', 'codex', true, 'side'), bind(create(), 'executor', 'pi'), bind(create(), 'executor', 'codex', false)];
  const flags = () => keys.map(key => rozDb.getRozSessionRuntimeAndLegacy(key)!.legacyTools);
  syncCodexToolVersions();
  assert.deepEqual(flags(), keys.map(() => 0));
  // The expanded history arguments rotate all four history-capable bindings, never reviewers.
  for (const [role, value] of Object.entries({
    main: '076a8bdb5320c29e65015188d23915da7b4285f43c8f3e30154c166544a39c28',
    side: 'c1e01b809cfc6d184480fcce409b9fdf8a723f85970cda7a27c9019e760821f5',
    executor: '75d991c43caa0b58c8f9fcfcba19a9d5a5f5c6b6e40eb0973c1e0672fdfa118a',
    handoff: 'd3fd0e0390b239a21208682d3a2e289e73a95beb85d4dcc4ff9a278fd5c99988',
    reviewer: '583c4d7c4234a727a150d9107ec1031985952cad08170919c16a21e076faef78',
  })) db.prepare('UPDATE app_config SET value=? WHERE key=?').run(value, 'roz.codex-tools.' + role);
  syncCodexToolVersions();
  assert.deepEqual(flags(), [1, 1, 0, 1, 1, 0, 0]);
  db.exec('UPDATE roz_sessions SET legacy_tools=0');
  syncCodexToolVersions();
  assert.deepEqual(flags(), keys.map(() => 0));
  // Frozen immediately before adding choices to ask_user (bf4f2c8a).
  const prior = {
    main: 'b952f7c9c414b80c04550d8619d049cbb5abc6bb34266724bbc1b95a60084126',
    side: '4bedd7564977452349deeed08d0fe6b4cc7fcf2d050df2b3615a76fcdfa03be3',
    executor: '1288a02330d438c48f36a6722d459690d3a58d5940295bb971505b0865baa3bb',
    handoff: '2dcbe1eead20e7245dd4e03afb27a6e5837b6c24ebe2b6691cc08aa3a4ece1ce',
    reviewer: '583c4d7c4234a727a150d9107ec1031985952cad08170919c16a21e076faef78',
  };
  for (const [role, value] of Object.entries(prior)) {
    db.prepare('UPDATE app_config SET value=? WHERE key=?').run(value, 'roz.codex-tools.' + role);
  }
  syncCodexToolVersions();
  // The shared history schema now advertises roz_side. Only reviewers lack history tools.
  assert.deepEqual(flags(), [1, 1, 0, 1, 1, 0, 0]);
  assert.notEqual(db.prepare("SELECT value FROM app_config WHERE key='roz.codex-tools.side'").pluck().get(), prior.side);
  db.exec("UPDATE roz_sessions SET legacy_tools=0; DELETE FROM app_config WHERE key LIKE 'roz.codex-tools.%'");
  syncCodexToolVersions();
  assert.deepEqual(flags(), [1, 1, 0, 1, 1, 0, 0]);
  db.exec('UPDATE roz_sessions SET legacy_tools=0');
  const stale = db.prepare("UPDATE app_config SET value='old' WHERE key=?");
  for (const [index, role] of ['main', 'executor', 'reviewer', 'handoff', 'side'].entries()) {
    assert.equal(stale.run('roz.codex-tools.' + role).changes, 1);
    syncCodexToolVersions();
    assert.deepEqual(flags(), keys.map((_, i) => Number(i === index)));
    db.exec('UPDATE roz_sessions SET legacy_tools=0');
    syncCodexToolVersions();
    assert.deepEqual(flags(), keys.map(() => 0));
  }
  process.env.ROZ_FOLLOWUPS_MODE = 'off';
  syncCodexToolVersions();
  assert.deepEqual(flags(), [1, 1, 0, 1, 1, 0, 0]);
  assert.notEqual(rozService.ensureRozSession(1, '', codex), keys[0]);
  assert.equal(sessionsDb.getSessionById(keys[0])!.provider_session_id, keys[0] + '-thread');
});

test('incompatible Codex restart retains the original request and report receipts on a fresh binding', async t => {
  const { id } = rozService.create(1, { ...selection, provider: 'codex' }, {
    title: 'Legacy', requirement: 'Inspect', criteria: 'Read only', requiresApproval: false, cwd: root,
  });
  const run = start(id);
  sessionsDb.assignProviderSessionId(run.session, 'old-thread');
  const event = { eventKey: 'retry', message: 'Checking' };
  const receipt = await call(run, 'notify_user', event);
  sessionControlDb.transition(run.submission, ['running'], 'interrupted');
  db.prepare('UPDATE roz_sessions SET legacy_tools=1 WHERE id=?').run(run.rozSessionId);
  resumeRozRun(run.session, 'Continue.');
  t.mock.method(sessionControlService, 'create', async (owner: number, options: { projectPath: string }, attach: (session: string) => void) => {
    sessionsDb.createAppSession('fresh', 'codex', options.projectPath);
    sessionsDb.assignOwner('fresh', owner);
    attach('fresh');
    return { sessionId: 'fresh' };
  });
  rozWorker.start();
  try {
    await t.waitFor(() => assert.equal(sessionControlDb.queued().length, 1));
    const [next] = sessionControlDb.queued();
    assert.equal(next.sessionId, 'fresh');
    assert.equal(JSON.parse(next.content).request, JSON.parse(run.input).request);
    sessionControlDb.transition(next.submissionId, ['queued'], 'running');
    const resumed = rozDb.findResumableRun('fresh')!;
    assert.equal(resumed.id, run.id);
    const context = findActiveRozContext(root, 'fresh', next.submissionId)!;
    assert.equal(await call({ ...resumed, token: context.capability }, 'notify_user', event), receipt);
    assert.equal(rozDb.findLiveRunByCapability(run.token), undefined);
    assert.equal(rozDb.findReportingRunByToken(reportToken(run), run.session), undefined);
  } finally { await rozWorker.close(); }
});

test('Codex task bindings survive main-tool upgrades and expose history via their report client', async () => {
  const codex = { ...selection, provider: 'codex' as const };
  const { id } = rozService.create(1, codex, {
    title: 'Legacy', requirement: 'Inspect', criteria: 'Read only', requiresApproval: false, cwd: root,
  });
  const run = start(id);
  sessionsDb.assignProviderSessionId(run.session, 'existing-thread');
  rozDb.markLegacyMainTools(1);
  assert.equal(rozDb.findLatestRozSession(1, id)?.legacyTools, 0);
  assert.equal(rozService.ensureRozSession(1, id, codex), run.rozSessionId);
  const token = reportToken(run);
  const list = await rpc(token, { id: 1, method: 'tools/list' }, run.session);
  const tools = list.payload!.result!.tools as { name: string }[];
  assert.deepEqual(tools.map(tool => tool.name), requiredRozTools(id));
  assert.equal(JSON.parse(await call({ ...run, token }, 'get_task', { taskId: id })).id, id);
});

test('Codex starts a new native thread when a reply changes the fixed executor tool set', async t => {
  const { id } = rozService.create(1, { ...selection, provider: 'codex' }, {
    title: 'Inspect', requirement: 'Inspect', criteria: 'Read only', requiresApproval: false, cwd: root,
  });
  const first = start(id);
  rozService.reply(1, id, { revision: task(id).revision, body: 'Implement', criteria: 'Verify',
    review: { enabled: true } });
  finish(first);
  t.mock.method(sessionControlService, 'create', async (owner: number, options: { projectPath: string }, attach: (session: string) => void) => {
    const sessionId = 'new-codex';
    sessionsDb.createAppSession(sessionId, 'codex', options.projectPath);
    sessionsDb.assignOwner(sessionId, owner);
    attach(sessionId);
    return { sessionId };
  });
  rozWorker.start();
  try {
    await t.waitFor(() => assert.ok(runs(id)[0].submission));
    const next = runs(id)[0];
    assert.equal(next.session, 'new-codex');
    const input = JSON.parse(sessionControlDb.get(next.submission, 1)!.content);
    assert.equal(input.task.criteria, 'Verify');
    assert.equal(input.task.reviewPolicy.enabled, true);
    assert.equal(runs(id)[1].session, first.session);
  } finally {
    await rozWorker.close();
  }
});

test('a reply during session allocation stops review work before submission', async t => {
  let id: string;
  t.mock.method(sessionControlService, 'create', async (owner: number, options: { projectPath: string }, attach: (session: string) => void) => {
    const sessionId = 'before-submit-' + id;
    sessionsDb.createAppSession(sessionId, 'pi', options.projectPath);
    sessionsDb.assignOwner(sessionId, owner);
    attach(sessionId);
    // Keep the follow-up queued even when the worker wakes before the assertion.
    rozService.saveSettings(1, { paused: true });
    followUp(id);
    return { sessionId };
  });
  for (const action of ['request_review', 'approve_review', 'request_changes']) {
    id = create();
    await queuedReview(id);
    if (action !== 'request_review') {
      const reviewer = start(id);
      await call(reviewer, action, action === 'request_changes' ? { comments: ['Old fix'] } : {});
      finish(reviewer);
      rozService.replaceRozSession(rozDb.listEligibleRuns().find(run => run.task === id)!);
    }
    const candidate = runs(id)[0].id;
    rozWorker.start();
    try {
      await t.waitFor(() => assert.equal(runs(id).find(row => row.id === candidate)?.state, 'cancelled'));
      assert.equal(runs(id).find(row => row.id === candidate)?.submission, '');
      assert.equal(task(id).reviewPolicy?.round, 0);
      assert.equal(task(id).questionId, '');
    } finally {
      await rozWorker.close();
    }
    rozService.change(1, id, { action: 'stop', revision: task(id).revision });
    rozService.saveSettings(1, { paused: false });
  }
});

test('worker does not restart the grace window for an expired submission without a report', async t => {
  const id = create({ enabled: false });
  const run = start(id);
  sessionControlDb.transition(run.submission, ['running'], 'succeeded');
  db.prepare("UPDATE session_submissions SET updated_at='2025-01-01T00:00:00Z' WHERE id=?").run(run.submission);
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.equal(runs(id)[0].state, 'failed'));
    assert.match(runs(id)[0].error, /ROZ_MISSING_REPORT/);
    assert.equal(taskEvents(1, 0).at(-1)?.kind, 'issue');
  } finally {
    await rozWorker.close();
  }
});

test('worker waits for background work and accepts a detached receipt racing submission completion', async t => {
  const id = create({ enabled: false });
  const run = start(id);
  const token = db.prepare('SELECT report_token FROM roz_sessions WHERE id=?').pluck().get(run.rozSessionId) as string;
  assert.ok(token);
  sessionControlDb.transition(run.submission, ['running'], 'succeeded');
  let background = true;
  const probe = t.mock.method(sessionsService, 'listRunningSessions', async () =>
    background ? [{ sessionId: run.session, background: true }] : []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.ok(probe.mock.callCount()));
    assert.equal(runs(id)[0].state, 'active');
    background = false;
    await t.waitFor(() => assert.ok(probe.mock.callCount() >= 2), { timeout: 3000 });
    assert.equal(runs(id)[0].state, 'active');
    await call({ ...run, token }, 'deliver_result');
    await t.waitFor(() => assert.equal(runs(id)[0].state, 'succeeded'), { timeout: 3000 });
    assert.equal(task(id).status, 'completed');
  } finally {
    await rozWorker.close();
  }
});

test('worker submits non-plan review and surfaces only the last nonempty reply if no verdict arrives', async t => {
  rozService.saveSettings(1, { ...selection, permissionMode: 'bypassPermissions' });
  const id = create();
  const run = start(id);
  await call(run, 'request_review');
  finish(run);
  t.mock.method(sessionControlService, 'create', async (owner: number, options: { projectPath: string }, attach: (session: string) => void) => {
    const sessionId = 'worker-review';
    sessionsDb.createAppSession(sessionId, 'pi', options.projectPath);
    sessionsDb.assignOwner(sessionId, owner);
    attach(sessionId);
    return { sessionId };
  });
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  rozWorker.start();
  try {
    await t.waitFor(() => assert.ok(runs(id).find(row => row.role === 'reviewer')?.submission));
    const review = runs(id).find(row => row.role === 'reviewer')!;
    const submission = sessionControlDb.get(review.submission, 1)!;
    assert.equal(submission.options.permissionMode, 'bypassPermissions');
    assert.equal(submission.options.unattended, true);
    assert.deepEqual(Object.keys(JSON.parse(submission.content).reviewGit), ['status', 'diff', 'staged']);
    assert.equal(db.prepare('SELECT report_token FROM roz_sessions WHERE session_id=?').pluck().get(review.session), null);

    assert.equal(JSON.parse(submission.content).reporting, 'tools');
    assert.ok(sessionControlDb.transition(review.submission, ['queued'], 'running'));
    const tracker = createSubmissionResult(submission, () => false);
    const turn = { provider: 'pi' as const, sessionId: review.session };
    for (const [i, content] of ['Starting review', 'run_command unavailable https://host/?key=secret', '   '].entries()) {
      tracker.observe(createNormalizedMessage({ ...turn, id: 'part-' + i, kind: 'text', role: 'assistant', content }));
    }
    tracker.observe(createCompleteMessage({ ...turn, exitCode: 0 }));
    await t.waitFor(() => assert.equal(task(id).status, 'waiting'));
    const { question, summary } = task(id);
    assert.equal(summary, question);
    assert.match(question, /run_command unavailable/);
    assert.ok(question.includes('https://host/?key=[REDACTED]'));
    assert.doesNotMatch(question, /Starting review|verdict tool|secret/);
  } finally {
    await rozWorker.close();
  }
});

test('cross-provider review inherits bypass at handoff without changing the executor', async t => {
  rozService.saveSettings(1, { reviewExecution: { ...selection, permissionMode: 'bypassPermissions' } });
  t.mock.method(providerModelsService, 'getProviderModels', async () => ({ DEFAULT: 'other', OPTIONS: [] }));
  const id = create({ enabled: true, provider: 'antigravity' });
  const executor = start(id);
  await call(executor, 'request_review');
  finish(executor);
  assert.equal(start(id).permissionMode, 'bypassPermissions');
  assert.equal(task(id).permissionMode, 'default');
});

test('first review resolves against the handoff workspace and pins inherited fields across retries and rounds', async t => {
  const model = 'openai/gpt-6.3-astra';
  const id = create({ enabled: true, provider: 'opencode' });
  const executor = start(id);
  rozService.saveSettings(1, { reviewExecution: { ...selection, model, effort: 'high', permissionMode: 'auto' } });
  const probe = t.mock.method(providerModelsService, 'getProviderModels', async () => ({
    DEFAULT: model, OPTIONS: [{ value: model, label: model, effort: { values: [{ value: 'high' }] } }],
  }));
  await call(executor, 'request_review');
  await call(executor, 'request_review');
  finish(executor);
  const reviewer = start(id);
  assert.deepEqual([reviewer.provider, reviewer.model, reviewer.effort, reviewer.permissionMode],
    ['opencode', model, 'high', 'default']);
  await call(reviewer, 'request_changes', { comments: ['fix'] });
  finish(reviewer);
  const fix = start(id);
  rozService.saveSettings(1, { reviewExecution: { ...selection, model: 'changed' } });
  await call(fix, 'request_review');
  finish(fix);
  const next = start(id);
  assert.equal(next.session, reviewer.session);
  assert.deepEqual([next.model, next.effort], [model, 'high']);
  assert.deepEqual(probe.mock.calls.map(call => call.arguments), [['opencode', root, 'execution']]);
});

test('a revision during reviewer discovery supersedes the handoff without reserving a round', async t => {
  rozService.saveSettings(1, { ...selection, effort: 'high' });
  const id = create({ enabled: true, provider: 'opencode' });
  const run = start(id);
  t.mock.method(providerModelsService, 'getProviderModels', async () => {
    rozService.change(1, id, { action: 'directory', cwd: root, revision: task(id).revision });
    return { DEFAULT: 'test', OPTIONS: [{ value: 'test', label: 'Test' }] };
  });
  assert.equal(JSON.parse(await call(run, 'request_review')).reason, 'reviewRevisionChanged');
  assert.equal(task(id).reviewPolicy?.round, 0);
  assert.ok(!runs(id).some(row => row.role === 'reviewer'));
});

test('explicit empty reviewer fields clear defaults', async () => {
  rozService.saveSettings(1, { ...selection, effort: 'high' });
  const id = create({ enabled: true, model: '', effort: '' });
  const executor = start(id);
  await call(executor, 'request_review');
  finish(executor);
  const reviewer = start(id);
  assert.deepEqual([reviewer.model, reviewer.effort], ['', '']);
});

test('review settings inherit compatible modes and reject invalid explicit modes', () => {
  rozService.saveSettings(1, { ...selection, permissionMode: 'bypassPermissions', reviewExecution: { model: 'review' } });
  assert.equal(rozService.settings(1).reviewExecution?.permissionMode, 'bypassPermissions');
  assert.throws(() => rozService.saveSettings(1, { reviewExecution: { permissionMode: 'unknown' } }));
  rozService.saveSettings(1, { reviewExecution: { provider: 'antigravity' } });
  assert.equal(rozService.settings(1).reviewExecution?.permissionMode, 'bypassPermissions');
});

test('review inherits main or dedicated permissions including saved plan across all providers', async () => {
  for (const provider of ['pi','opencode','codex','antigravity'] as const) {
    const main = { ...selection, provider, permissionMode: 'bypassPermissions' };
    for (const level of [0,1,2]) {
      const permissionMode = ['bypassPermissions', 'plan', 'default'][level];
      rozService.saveSettings(1, { ...main, reviewExecution: level ? { ...main, model:'dedicated', permissionMode } : null });
      const id = create({ enabled:true, ...(level === 2 && {model:'override'}) });
      const run = start(id);
      await call(run, 'request_review');
      finish(run);
      const review = start(id);
      assert.equal(review.provider, provider);
      assert.equal(review.permissionMode, permissionMode);
      assert.equal(review.model, ['test','dedicated','override'][level]);
      finish(review);
    }
  }
});
