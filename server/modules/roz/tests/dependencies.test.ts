import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, afterEach, test } from 'node:test';

import type { WebSocket } from 'ws';

import { closeConnection, getConnection, initializeDatabase, notificationPreferencesDb, rozDb, sessionsDb } from '@/modules/database/index.js';
import type { RozRun } from '@/shared/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'roz-dependencies-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
const { chatRunRegistry, connectedClients } = await import('@/modules/websocket/index.js');
const {
  createNotificationEvent, notifyBackgroundWorkCompleted, notifyRunFailed, notifyRunStopped, notifyUserIfEnabled,
  registerDesktopNotificationClient, unregisterDesktopNotificationClient,
} = await import('@/modules/notifications/index.js');
const { rozService, runCommittedTransaction, queueDueChecks } = await import('../roz.service.js');
const { reportResult, settle } = await import('../roz-results.js');
const { rozWorker } = await import('../roz-worker.js');
const { registerRozWorkerWaker } = await import('../roz-wake.js');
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
const create = (title: string, dependsOn: unknown = [], options = {}) => rozService.create(1, selection, {
  title, requirement: 'Work on ' + title, criteria: 'Done', requiresApproval: false, dependsOn, ...options,
}).id;
const task = (id: string) => rozService.task(1, id);
const runs = (id: string) => rozService.detail(1, id).runs;
const change = (id: string, action: string, options = {}) =>
  rozService.change(1, id, { revision: task(id).revision, action, ...options });
const queued = (id: string) => {
  const run = rozDb.listEligibleRuns().find(row => row.task === id);
  assert.ok(run);
  return run;
};
function start(id: string) {
  const run = queued(id);
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, ''));
  rozDb.markTaskRunningIfQueued(id);
  return run;
}
function report(run: RozRun, extra = {}) {
  runCommittedTransaction(() => reportResult(run, 'result', {
    outcome: 'completed', summary: 'Delivered', artifacts: [], ...extra,
  }));
}

function captureNotifications() {
  const messages: { title: string; body: string; data: Record<string, unknown> }[] = [];
  const socket = {
    OPEN: 1, readyState: 1, send: (frame: string) => messages.push(JSON.parse(frame).payload),
  } as unknown as WebSocket;
  notificationPreferencesDb.updatePreferences(1, { channels: { desktop: true } });
  registerDesktopNotificationClient({ userId: 1, deviceId: 'test', ws: socket });
  return { messages, close: () => unregisterDesktopNotificationClient(socket) };
}

test('only committed human-facing events reach desktop and carry semantic realtime hints', async t => {
  const { recordTaskEvent, recordContextNotice } = await import('../roz-events.js');
  const run = start(create('Release'));
  const { messages, close } = captureNotifications();
  t.after(close);
  const frames: Record<string, unknown>[] = [];
  const client = { userId: 1, readyState: 1, send: (frame: string) => frames.push(JSON.parse(frame)) };
  connectedClients.add(client);
  t.after(() => connectedClients.delete(client));
  assert.throws(() => runCommittedTransaction(() => {
    runCommittedTransaction(() => recordTaskEvent(run, 'delivery', 'rolled back'));
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(frames.length, 0);
  recordContextNotice(1, 'consolidated');
  recordTaskEvent(run, 'progress', 'review');
  const ids = runCommittedTransaction(() => {
    const first = recordTaskEvent(run, 'question', '## **Deploy**   [release](https://example.com)\n- `now`?');
    const second = recordTaskEvent(run, 'question', '😀'.repeat(250));
    const third = recordTaskEvent(run, 'delivery', 'Done');
    assert.equal(messages.length, 0);
    return [first, second, third];
  });
  assert.deepEqual(frames.map(f => f.rozEventKind).filter(Boolean), ['question', 'question', 'delivery']);
  assert.equal(messages.length, 3);
  assert.equal(messages[0].body, 'Needs your reply: Deploy release now?');
  assert.ok(Array.from(messages[1].body).length <= 200);
  assert.match(messages[1].body, /^Needs your reply: 😀+…$/u);
  for (const [i, eventId] of ids.entries()) {
    const kind = i === 2 ? 'delivery' : 'question';
    const { data, title } = messages[i];
    assert.equal(title, 'Release');
    assert.equal(data.taskId, run.task);
    assert.equal(data.eventId, eventId);
    assert.equal(data.rozEventKind, kind);
    assert.equal(data.code, 'roz.' + kind);
    assert.equal(data.urlPath, '/roz#roz-event-' + eventId);
    assert.equal(data.tag, 'roz:' + run.task + ':' + kind + ':' + eventId);
  }
});

test('desktop previews mask the task label and report before shortening', async t => {
  const { recordTaskEvent } = await import('../roz-events.js');
  const run = start(create('Review /api/health sk-hidden'));
  const { messages, close } = captureNotifications();
  t.after(close);
  recordTaskEvent(run, 'question', 'Bearer hidden https://work.test/?token=hidden&ok=1 password=hidden retry?');
  recordTaskEvent(run, 'question', '[工单](https://host/?signature=hidden) Authorization: Bot hidden /api/health');
  assert.equal(messages[1].body, 'Needs your reply: 工单 [REDACTED] /api/health');
  assert.equal(messages[0].title, 'Review /api/health [REDACTED]');
  assert.match(messages[0].body, /&ok=1 .*retry/);
  assert.doesNotMatch(JSON.stringify(messages), /hidden/);
  const { taskEvents } = await import('../roz-events.js');
  assert.doesNotMatch(JSON.stringify(taskEvents(1, 0)), /hidden/);
});

test('draft tables stay on the timeline while notifications and outstanding questions stay focused', async t => {
  const { taskEvents, taskContext } = await import('../roz-events.js');
  const { messages, close } = captureNotifications();
  t.after(close);
  const draft = '| Rule | Value |\n| --- | --- |\n| Only | 42 |';
  const ask = 'Use the table?';
  for (const [summary, question, expected] of [
    [draft, ask, draft + '\n\n' + ask], [ask, ask, ask],
    [draft, draft + '\n' + ask, draft + '\n' + ask], [ask + '\n' + draft, ask, ask + '\n' + draft],
  ]) {
    const id = create('Draft');
    const run = start(id);
    report(run, { outcome: 'waiting', summary, question });
    settle(run, 'succeeded', '');
    const event = taskEvents(1, 0).find(row => row.task === id)!;
    assert.equal(event.body, expected);
    assert.equal(event.question, question);
    assert.equal(taskContext(1).questions.find(row => row.taskId === id)?.question, question);
    const detail = rozService.detail(1, id);
    assert.equal(detail.messages.at(-1)?.body, summary);
    assert.equal(detail.questions?.[0].summaryMessageId, detail.messages.at(-1)?.id);
  }
  assert.equal(messages[0].body, 'Needs your reply: Use the table?');
});

test('draft gates survive supplements and end-without-delivery; only an approved delivery releases the next phase', async () => {
  const { taskEvents } = await import('../roz-events.js');
  const id = create('Draft', [], { requiresApproval: true });
  const reply = (options = {}) => rozService.reply(1, id, { body: 'Next', revision: task(id).revision, ...options });
  const deliver = (decision?: string) => {
    const run = start(id);
    report(run, { approvalDecision: decision });
    settle(run, 'succeeded', '');
  };
  assert.throws(() => reply({ requiresApproval: false }));
  deliver('approved');
  assert.equal(task(id).status, 'waiting');
  assert.equal(taskEvents(1, 0)[0].body, 'Delivered\n\n' + task(id).question);
  const pending = task(id);
  for (const options of [{ requiresApproval: false }, { approve: true, requiresApproval: true }]) {
    assert.throws(() => reply({ questionId: pending.questionId, ...options }));
    assert.deepEqual(task(id), pending);
  }
  reply();
  deliver('approved');
  assert.equal(task(id).status, 'waiting');
  reply({ questionId: task(id).questionId });
  deliver();
  assert.equal(task(id).status, 'waiting');
  reply({ questionId: task(id).questionId, body: 'Approved' });
  assert.equal(JSON.parse(queued(id).input).approvalQuestion, pending.question);
  deliver('approved');
  assert.equal(task(id).status, 'waiting');
  reply({ questionId: task(id).questionId, approve: true });
  deliver('approved');
  assert.equal(task(id).status, 'completed');
  reply();
  assert.equal(JSON.parse(queued(id).input).task.approval, 0);
  deliver();
  assert.equal(task(id).status, 'completed');
  reply({ requiresApproval: true });
  assert.equal(JSON.parse(queued(id).input).task.approval, 1);
  change(id, 'end');
  reply();
  deliver('approved');
  assert.equal(task(id).status, 'waiting');
  reply({ questionId: task(id).questionId, approve: true, requiresApproval: false });
  assert.equal(task(id).approval, 0);
  deliver();
  assert.equal(task(id).status, 'completed');
});

test('a new gate cannot inherit an old question as approval', () => {
  const id = create('Stage');
  const run = start(id);
  report(run, { outcome: 'waiting', question: 'Which format?' });
  settle(run, 'succeeded', '');
  rozService.reply(1, id, { revision: task(id).revision, questionId: task(id).questionId,
    body: 'Write a draft', requiresApproval: true });
  const next = start(id);
  assert.equal(JSON.parse(next.input).approvalQuestion, '');
  report(next, { approvalDecision: 'approved' });
  assert.equal(task(id).status, 'waiting');
});

test('fresh gates cannot reuse a pending draft or a decision already in flight', () => {
  const id = create('Draft', [], { requiresApproval: true });
  const run = start(id);
  report(run);
  settle(run, 'succeeded', '');
  const { revision, questionId } = task(id);
  assert.throws(() => rozService.reply(1, id, { revision, body: 'New draft', requiresApproval: true }),
    { statusCode: 409 });
  rozService.reply(1, id, { revision, questionId, body: 'Approved' });
  const answer = start(id);
  rozService.reply(1, id, { revision: task(id).revision, body: 'New draft', requiresApproval: true });
  report(answer, { approvalDecision: 'approved' });
  assert.equal(task(id).approval, 1);
  assert.equal(task(id).status, 'queued');
  assert.equal(task(id).questionId, '');
  assert.deepEqual(rozDb.listRawTaskEvents(1, 0).map(event => event.kind), ['question', 'progress']);
  assert.throws(() => rozService.reply(1, id, { revision: task(id).revision, body: 'Approved',
    questionId: task(id).questionId, approve: true }), { statusCode: 409 });
  settle(answer, 'succeeded', '');
  const next = start(id);
  assert.equal(JSON.parse(next.input).approvalQuestion, '');
  report(next, { approvalDecision: 'approved' });
  assert.equal(task(id).status, 'waiting');
});

test('raising a gate during delivery posts progress without a draft notification, even when paused', t => {
  const { messages, close } = captureNotifications();
  t.after(close);
  for (const paused of [false, true]) {
    const id = create('Ongoing');
    const first = start(id);
    rozService.reply(1, id, { revision: task(id).revision, body: 'Draft next', requiresApproval: true });
    if (paused) change(id, 'pause');
    report(first);
    settle(first, 'succeeded', '');
    assert.equal(task(id).status, paused ? 'paused' : 'queued');
    assert.equal(task(id).questionId, '');
    assert.equal(task(id).question, '');
    assert.equal(task(id).approval, 1);
    assert.equal(rozDb.listRawTaskEvents(1, 0).at(-1)?.kind, 'progress');
    assert.equal(messages.length, 0);
    if (paused) change(id, 'resume');
    const next = start(id);
    assert.equal(JSON.parse(next.input).task.approval, 1);
    assert.equal(JSON.parse(next.input).approvalQuestion, '');
    settle(next, 'succeeded', '');
  }
});

test('a real ask_user question remains visible alongside a queued supplement', () => {
  const id = create('Draft', [], { requiresApproval: true });
  const first = start(id);
  rozService.reply(1, id, { revision: task(id).revision, body: 'Keep it short' });
  report(first, { outcome: 'waiting', summary: 'Draft', question: 'Which format?' });
  settle(first, 'succeeded', '');
  const { task: saved } = rozService.detail(1, id);
  assert.equal(saved.status, 'queued');
  assert.equal(saved.displayStatus, 'waiting');
  assert.equal(saved.question, 'Which format?');
  assert.ok(saved.questionId);
});

test('each semantic event follows its own existing opt-out', async t => {
  const { recordTaskEvent } = await import('../roz-events.js');
  const run = start(create('Preferences'));
  const { messages, close } = captureNotifications();
  t.after(close);
  for (const [kind, pref] of [['delivery', 'stop'], ['question', 'actionRequired'], ['issue', 'error']] as const) {
    notificationPreferencesDb.updatePreferences(1, { channels: { desktop: true }, events: { [pref]: false } });
    recordTaskEvent(run, kind, 'Muted');
  }
  assert.equal(messages.length, 0);
});

test('failure and dependency question without a run are both deferred, including on outer rollback', t => {
  const a = create('Prerequisite');
  const b = create('Dependent', [a]);
  const run = start(a);
  const { messages, close } = captureNotifications();
  t.after(close);
  assert.throws(() => runCommittedTransaction(() => {
    settle(run, 'failed', 'Bad exit');
    assert.ok(task(b).questionId);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(messages.length, 0);
  settle(run, 'failed', 'Bad exit');
  assert.deepEqual(messages.map(m => m.data.code).sort(), ['roz.issue', 'roz.question']);
  assert.equal(messages.find(m => m.data.taskId === a)?.body, 'Attention: Bad exit');
  assert.equal(messages.find(m => m.data.taskId === b)?.title, 'Dependent');
});

test('task lifecycle is quiet even for native ids, but permissions, main and normal sessions still notify', async t => {
  const { registerRozRuntime } = await import('../index.js');
  registerRozRuntime();
  const run = start(create('Background'));
  for (const id of ['worker', 'main', 'ordinary']) sessionsDb.createAppSession(id, 'pi', root);
  sessionsDb.assignProviderSessionId('worker', 'native');
  rozDb.attachRuntimeSession(run.rozSessionId, 'worker');
  rozDb.attachRuntimeSession(rozService.ensureRozSession(1, '', selection), 'main');
  const { messages, close } = captureNotifications();
  t.after(close);
  assert.equal(rozDb.isTaskSession(2, 'worker', 'pi'), false);
  assert.equal(rozDb.isTaskSession(1, 'worker', 'claude'), false);
  for (const appSessionId of ['worker', 'main', 'ordinary']) {
    const live = chatRunRegistry.startRun({ appSessionId, provider: 'pi', userId: 1, providerSessionId: null, connection: null });
    assert.ok(live);
    live.writer.sendComplete({ exitCode: 0 });
    assert.equal(Boolean(chatRunRegistry.findCompleteEvent(live)?.rozTask), appSessionId === 'worker');
  }
  const input = { userId: 1, sessionId: 'native', provider: 'pi' };
  notifyRunStopped(input);
  notifyRunFailed({ ...input, error: 'private' });
  notifyBackgroundWorkCompleted(input);
  assert.equal(messages.length, 0);
  notifyUserIfEnabled({ userId: 1, event: createNotificationEvent({
    provider: 'pi', sessionId: 'worker', code: 'permission.required', kind: 'action_required',
  }) });
  notifyRunStopped({ ...input, sessionId: 'main' });
  notifyRunStopped({ ...input, sessionId: 'ordinary' });
  assert.deepEqual(messages.map(m => m.data.code), ['permission.required', 'run.stopped', 'run.stopped']);
  assert.equal(messages[1].title, rozService.displayName(1));
  assert.equal(messages[1].data.urlPath, '/roz');
  assert.equal(messages[2].data.urlPath, undefined);
});

test('A → B → C and fan-in: wait for settle, wake after commit, and admit exactly once', () => {
  const a = create('A');
  const b = create('B', [a, a]);
  const c = create('C', [a, b]);
  assert.deepEqual(task(b).dependsOn, [a]);
  assert.deepEqual(runs(b), []);
  assert.deepEqual(runs(c), []);
  const run = start(a);
  const files = [{ path: '/tmp/output.txt', change: 'created' }];
  report(run, { artifacts: [{ title: 'Report', body: 'Private body' }], files });
  assert.equal(task(a).status, 'completed');
  assert.deepEqual(runs(b), []);
  const d = create('D', [a]);
  assert.deepEqual(runs(d), []);
  let wakes = 0;
  registerRozWorkerWaker(() => { wakes++; });
  assert.throws(() => runCommittedTransaction(() => {
    settle(run, 'succeeded', '');
    assert.equal(runs(b).length, 1);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(wakes, 0);
  assert.deepEqual(runs(b), []);
  settle(run, 'succeeded', '');
  assert.ok(wakes > 0);
  settle(run, 'succeeded', '');
  assert.equal(runs(b).length, 1);
  assert.equal(runs(d).length, 1);
  assert.deepEqual(runs(c), []);
  assert.deepEqual(JSON.parse(queued(b).input).upstreamTasks, [
    { id: a, title: 'A', summary: 'Delivered', artifacts: [{ title: 'Report', path: null }], files },
  ]);
  const next = start(b);
  settle(next, 'succeeded', '');
  assert.deepEqual(runs(c), []);
  report(next);
  assert.equal(runs(c).length, 1);
  assert.deepEqual(JSON.parse(queued(c).input).upstreamTasks.map((row: { id: string }) => row.id), [a, b]);
  assert.equal(runs(create('Already ready', [a, b])).length, 1);
  assert.deepEqual(rozService.detail(1, b).task.dependencies, [{ id: a, title: 'A', status: 'completed' }]);
  assert.deepEqual(rozService.list(1, { query: 'B' })[0].dependencies, rozService.detail(1, b).task.dependencies);
});

test('blocked tasks reserve no work; deadline, replies and pause/resume cannot bypass dependencies', t => {
  const { messages, close } = captureNotifications();
  t.after(close);
  const a = create('A');
  settle(start(a), 'succeeded', '');
  const b = create('B', [a], { deadline: new Date(Date.now() + 60000).toISOString() });
  assert.equal(rozDb.hasAnyOpenWork(), false);
  change(b, 'pause');
  assert.equal(change(b, 'resume').status, 'queued');
  queueDueChecks(new Date(Date.now() + 120000));
  assert.ok(task(b).questionId);
  assert.deepEqual(messages.map(m => [m.data.code, m.data.taskId]), [['roz.question', b]]);
  rozService.reply(1, b, { revision: task(b).revision, questionId: task(b).questionId, body: 'Keep waiting' });
  assert.equal(rozDb.hasAnyOpenWork(), false);
  change(b, 'pause');
  change(a, 'end');
  assert.deepEqual(runs(b), []);
  change(b, 'resume');
  assert.equal(runs(b).length, 1);
});

for (const reason of ['failed', 'interrupted', 'stop', 'delete'] as const) {
  test(`${reason} asks once, stays blocked after repair, and clears only on confirmation`, () => {
    const a = create('First');
    const b = create('Second');
    const c = create('Last', [a, b], { requiresApproval: true });
    if (reason === 'failed' || reason === 'interrupted') settle(start(a), reason, 'error');
    else change(a, reason);
    const blocked = task(c);
    assert.equal(blocked.status, 'waiting');
    assert.ok(blocked.questionId);
    assert.match(blocked.question, /First/);
    assert.match(blocked.question, /Second/);
    assert.equal(rozDb.getTaskContext(1).questions[0].taskId, c);
    assert.equal(rozDb.listRawTaskEvents(1, 0).at(-1)?.kind, 'question');
    assert.throws(() => create('Bad', [a]), { statusCode: 400 });
    change(b, 'end');
    if (reason !== 'delete') change(a, 'end');
    assert.equal(task(c).questionId, blocked.questionId);
    assert.equal(task(c).status, 'waiting');
    assert.deepEqual(runs(c), []);
    if (reason === 'failed') {
      rozService.reply(1, c, { revision: blocked.revision, questionId: blocked.questionId, body: 'Continue' });
      assert.equal(JSON.parse(queued(c).input).approvalQuestion, '');
    } else change(c, 'dependencies', { dependsOn: [] });
    assert.equal(task(c).approval, 1);
    assert.equal(task(c).questionId, '');
    assert.equal(runs(c).length, 1);
  });
}

test('unavailable parents preserve the original question and reject early answers without a second event', () => {
  for (const reason of ['failed', 'interrupted', 'stop', 'delete', 'missing'] as const) {
    const a = create('Upstream');
    const b = create('Blocked', [a]);
    if (reason === 'failed' || reason === 'interrupted') settle(start(a), reason, 'error');
    else if (reason === 'missing') {
      db.prepare('UPDATE roz_tasks SET depends_on=? WHERE id=?').run('["missing"]', b);
      rozWorker.start();
      rozWorker.stopScheduling();
    } else change(a, reason);
    const original = task(b);
    assert.ok(original.questionId);
    const reply = { revision: original.revision, body: 'Wait for recovery' };
    assert.throws(() => rozService.reply(1, b, { ...reply, questionId: original.questionId }),
      { statusCode: 409, message: /prerequisite/i });
    assert.deepEqual(task(b), original);
    assert.equal(rozDb.listRawTaskEvents(1, 0).filter(e => e.task === b && e.kind === 'question').length, 1);
    assert.deepEqual(runs(b), []);
  }
});

test('dependency edits reject failed, stopped and interrupted parents without changing queued, paused or waiting tasks', () => {
  const parent = create('Parent');
  const children = [create('Queued', [parent]), create('Paused', [parent]), create('Waiting', [parent])];
  change(children[1], 'pause');
  const unavailable = create('Unavailable');
  change(children[2], 'dependencies', { dependsOn: [unavailable] });
  change(unavailable, 'stop');
  for (const reason of ['failed', 'interrupted', 'stop'] as const) {
    const next = create(reason);
    if (reason === 'stop') change(next, reason);
    else settle(start(next), reason, 'error');
    for (const id of children) {
      const before = task(id);
      assert.throws(() => change(id, 'dependencies', { dependsOn: [next] }), { statusCode: 400 });
      assert.deepEqual(task(id), before);
      assert.deepEqual(runs(id), []);
    }
  }
});

test('first request includes all pre-run user instructions, not just the recent history window', () => {
  const a = create('Source');
  const b = create('Consumer', [a]);
  const notes = Array.from({ length: 20 }, (_, i) => 'Supplement #' + i + '.');
  for (const body of notes) rozService.reply(1, b, { revision: task(b).revision, body });
  assert.deepEqual(runs(b), []);
  change(a, 'stop');
  const { revision, questionId } = task(b);
  change(a, 'end');
  assert.throws(() => rozService.reply(1, b, { revision, body: 'Go' }),
    { statusCode: 409, message: /questionId/ });
  assert.equal(task(b).questionId, questionId);
  rozService.reply(1, b, { revision, questionId, body: 'Continue and include charts.' });
  const { request, approvalQuestion } = JSON.parse(queued(b).input);
  assert.equal(approvalQuestion, '');
  assert.ok(request.startsWith('Work on Consumer'));
  let index = 0;
  for (const body of [...notes, 'Continue and include charts.']) {
    assert.ok(request.indexOf(body) > index);
    index = request.indexOf(body);
  }
  assert.equal(task(b).requirement, 'Work on Consumer');
});

test('clearing dependencies or resuming preserves pre-run supplements', () => {
  const a = create('A');
  const b = create('B', [a]);
  rozService.reply(1, b, { revision: task(b).revision, body: 'Use Markdown.', title: 'Build',
    criteria: 'Verify', review: { enabled: true, focus: 'Coverage' } });
  change(b, 'pause');
  change(b, 'dependencies', { dependsOn: [] });
  rozService.reply(1, b, { revision: task(b).revision, body: 'Include examples.' });
  assert.deepEqual(runs(b), []);
  change(b, 'resume');
  const input = JSON.parse(queued(b).input);
  assert.equal(input.task.title, 'Build');
  assert.equal(input.task.criteria, 'Verify');
  assert.deepEqual(input.task.reviewPolicy, { enabled: true, maxRounds: 2, round: 0, focus: 'Coverage' });
  assert.match(input.request, /Work on B[\s\S]*Use Markdown[\s\S]*Include examples/);
});

test('rejects excess pre-run instructions at write time instead of dropping accepted text on unlock', () => {
  const a = create('Source');
  const b = create('Consumer', [a]);
  const body = 'x'.repeat(50000);
  rozService.reply(1, b, { revision: task(b).revision, body });
  const before = task(b);
  assert.throws(() => rozService.reply(1, b, { revision: before.revision, body }), { statusCode: 400 });
  assert.deepEqual(task(b), before);
  change(a, 'end');
  const request = JSON.parse(queued(b).input).request;
  assert.ok(request.endsWith(body));
  assert.equal(request.length < 100000, true);
});

test('only the first run receives the latest ten artifact references per parent', () => {
  const a = create('A');
  const b = create('B', [a]);
  const first = start(a);
  for (let i = 1; i <= 12; i++) {
    rozDb.insertArtifact('artifact-' + i, a, first.id, 'v' + i, null, 'Version ' + i, 'Private body');
  }
  for (let i = 1; i <= 101; i++) {
    rozDb.upsertOutputFile(a, first.id, 'v' + i, null, '/tmp/file-' + i, 'created');
  }
  report(first);
  settle(first, 'succeeded', '');
  const downstream = start(b);
  const { upstreamTasks } = JSON.parse(downstream.input);
  assert.deepEqual(upstreamTasks[0].artifacts, Array.from({ length: 10 }, (_, i) => ({
    title: 'Version ' + (12 - i), path: null,
  })));
  assert.equal(upstreamTasks[0].files.length, 100);
  assert.equal(upstreamTasks[0].files[0].path, '/tmp/file-101');
  assert.equal(rozService.detail(1, a).files?.length, 101);
  assert.equal(rozService.detail(1, a).artifacts.length, 12);
  report(downstream);
  settle(downstream, 'succeeded', '');
  rozService.reply(1, b, { revision: task(b).revision, body: 'Another pass' });
  const followup = JSON.parse(queued(b).input);
  assert.equal(followup.request, 'Another pass');
  assert.equal(followup.upstreamTasks, undefined);
});

test('validate owner, shape, count after deduplication, schedules, indirect cycles and dependency changes', () => {
  const ids = Array.from({ length: 17 }, (_, i) => create('Task ' + i));
  const foreign = rozService.create(2, selection, { title: 'Other', requirement: 'x', criteria: 'x', requiresApproval: false });
  for (const invalid of [null, 'bad', [false], [' '], ['missing'], [foreign.id], ids]) {
    assert.throws(() => create('Invalid', invalid), { statusCode: 400 });
  }
  const a = create('A', [...ids.slice(0, 16), ids[0]]);
  const b = create('B', [a]);
  const c = create('C', [b]);
  for (const dependsOn of [[a], [c], [foreign.id], undefined]) {
    assert.throws(() => change(a, 'dependencies', { dependsOn }), { statusCode: 400 });
  }
  assert.deepEqual(task(a).dependsOn, ids.slice(0, 16));
  for (const options of [{ cron: '0 9 * * *' }, { runAt: '2099-01-01T00:00:00Z' }]) {
    assert.throws(() => create('Bad', [a], options), { statusCode: 400 });
    assert.throws(() => change(b, 'reschedule', options), { statusCode: 400 });
  }
  change(ids[16], 'end');
  change(b, 'dependencies', { dependsOn: [ids[16]] });
  assert.equal(runs(b).length, 1);
  assert.deepEqual(runs(c), []);
  change(c, 'dependencies', { dependsOn: [] });
  assert.equal(runs(c).length, 1);
});

test('end and stop wait for an active executor, and an open queued run also prevents admission', () => {
  const a = create('Active end');
  const b = create('Active stop');
  const first = start(a);
  const second = start(b);
  const fromA = create('After end', [a]);
  const fromB = create('After stop', [b]);
  change(a, 'end');
  change(b, 'stop');
  assert.deepEqual(runs(fromA), []);
  assert.equal(task(fromB).status, 'queued');
  settle(first, 'cancelled', '');
  settle(second, 'cancelled', '');
  assert.equal(runs(fromA).length, 1);
  assert.equal(task(fromB).status, 'waiting');
  const open = create('Still queued');
  rozDb.updateTaskStatus(open, 'completed', Date.now());
  assert.deepEqual(runs(create('Must wait', [open])), []);
});

test('dependency decisions do not approve drafts, discard other questions, or unpause a task', () => {
  const a = create('A');
  const b = create('B', [a], { requiresApproval: true });
  change(a, 'stop');
  const questionId = task(b).questionId;
  assert.throws(() => rozService.reply(1, b, { revision: task(b).revision, questionId, body: 'OK', approve: true }));
  assert.equal(task(b).approval, 1);
  change(b, 'pause');
  change(b, 'dependencies', { dependsOn: [] });
  assert.equal(task(b).status, 'paused');
  assert.deepEqual(runs(b), []);
  change(b, 'resume');
  assert.equal(runs(b).length, 1);
  const c = create('C', [b]);
  rozDb.createInteraction({ owner: 1, taskId: c, kind: 'question', prompt: 'Deadline?', id: 'other' });
  assert.throws(() => change(c, 'dependencies', { dependsOn: [] }), { statusCode: 409 });
  assert.equal(task(c).questionId, 'other');
  assert.deepEqual(runs(c), []);
});

test('cold start scans once across owners, skips questions and runs, and fails closed for missing rows', () => {
  const a = create('A');
  const b = create('B', [a]);
  const c = create('C', [a]);
  const d = create('D', [a]);
  const other = rozService.create(2, selection, { title: 'Parent', requirement: 'x', criteria: 'x', requiresApproval: false });
  const child = rozService.create(2, selection, { title: 'Child', requirement: 'x', criteria: 'x', requiresApproval: false, dependsOn: [other.id] });
  rozDb.createInteraction({ id: 'pending', owner: 1, taskId: d, kind: 'question', prompt: 'Wait' });
  db.prepare('UPDATE roz_tasks SET depends_on=? WHERE id=?').run('["missing"]', c);
  for (const id of [a, other.id]) {
    rozDb.cancelQueuedTaskRuns(id);
    rozDb.updateTaskStatus(id, 'completed', Date.now());
  }
  for (let i = 0; i < 2; i++) {
    rozWorker.start();
    rozWorker.stopScheduling();
    assert.equal(runs(b).length, 1);
    assert.equal(rozService.detail(2, child.id).runs.length, 1);
    assert.equal(task(c).status, 'waiting');
    assert.equal(task(d).questionId, 'pending');
    assert.deepEqual(runs(d), []);
  }
});
