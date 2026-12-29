import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeConnection, getConnection, initializeDatabase, rozDb, sessionControlDb, sessionsDb } from '@/modules/database/index.js';
import { createCompleteMessage, createNormalizedMessage } from '@/shared/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'roz-main-updates-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
const { rozService, parseRozRunInput } = await import('../roz.service.js');
const { runRozChat } = await import('../roz-session.js');
const { mainTaskContext } = await import('../roz-events.js');
const { reportResult, settle } = await import('../roz-results.js');
const { resolveActiveRozContext } = await import('@/modules/providers/index.js');
const execution = { provider: 'opencode' as const, model: 'updates', permissionMode: 'default', effort: '' };

before(async () => {
  assert.equal(getConnection().name, process.env.DATABASE_PATH);
  await initializeDatabase();
});
after(async () => {
  closeConnection();
  await rm(root, { recursive: true, force: true });
});

function fixture(sessionId: string) {
  const owner = Number(getConnection().prepare("INSERT INTO users(username,password_hash) VALUES (?,'unused')").run(sessionId).lastInsertRowid);
  rozService.saveSettings(owner, execution);
  const binding = rozService.ensureRozSession(owner, '', execution);
  const { directory } = rozDb.getRozSessionForEnsure(owner, binding)!;
  sessionsDb.createAppSession(sessionId, execution.provider, directory);
  rozDb.attachRuntimeSession(binding, sessionId);
  const cursor = (id = binding) => getConnection().prepare('SELECT last_task_event_id FROM roz_sessions WHERE id=?').pluck().get(id);
  const snapshot = (request = '', id = binding) => mainTaskContext(owner, request, id);
  function task(title: string) {
    const { id } = rozService.create(owner, execution, { title, requirement: 'Check', criteria: 'Report', requiresApproval: false });
    const run = rozDb.listEligibleRuns().find(row => row.task === id)!;
    assert.ok(rozDb.claimQueuedRun(run.id, run.input, 'cap-' + id));
    return {
      run,
      progress: (body: string) => rozDb.insertTaskEventMessage(run, 'progress', body, Date.now()),
      report(summary: string, question = '') {
        const { eventId } = reportResult(run, 'result', { outcome: question ? 'waiting' : 'completed', summary, question, artifacts: [] });
        settle(run, 'succeeded', '');
        return eventId;
      },
    };
  }
  async function chat(request = 'hello') {
    let context = '';
    await runRozChat(sessionId, owner, request, { userId: owner, send() {} }, async writer => {
      context = resolveActiveRozContext(directory, sessionId)!.context!;
      writer.send(createNormalizedMessage({ sessionId, provider: execution.provider, kind: 'text', role: 'assistant', content: 'answer' }));
      writer.send(createCompleteMessage({ sessionId, provider: execution.provider, exitCode: 0 }));
    });
    const run = rozDb.listEligibleRuns().filter(row => row.session === sessionId).at(-1)!;
    assert.equal(context, run.input);
    const input = parseRozRunInput(context);
    assert.ok(!input.task);
    return { run, recent: input.taskUpdates!.recent };
  }
  return { owner, binding, cursor, snapshot, task, chat };
}

test('delivery clicks require the exact owner, unique anchor, current delivery and verbatim text', async () => {
  const { rozDeliveryReplyPrefix } = await import('../../../../shared/roz.js');
  const session = 'steps-main';
  const { owner, task } = fixture(session);
  const title = 'A [x](/roz#roz-event-7) `v` ![ok] \\';
  const { run } = task(title);
  const deliver = (key: string) => reportResult(run, key, {
    outcome: 'completed', summary: key, nextSteps: ['Continue'], artifacts: [],
  }).eventId;
  const old = deliver('first');
  const id = deliver('second');
  const prefix = rozDeliveryReplyPrefix(id, title);
  const submit = (event: number, content: string, sid = session, user = owner) =>
    runRozChat(sid, user, content, { userId: user, send() {} }, async () => {}, undefined,
      { rozDeliveryReplyId: event, receipt: 'a'.repeat(32) });
  const foreign = fixture('steps-other');
  await assert.rejects(submit(id, prefix + 'Continue', 'steps-other', foreign.owner));
  await assert.rejects(submit(old, rozDeliveryReplyPrefix(old, title) + 'Continue'));
  await assert.rejects(submit(id, prefix + prefix + 'Continue'));
  await assert.rejects(submit(id, prefix + 'Continue '));
  const accepted = await Promise.allSettled([submit(id, prefix + 'Continue'), submit(id, prefix + 'Continue')]);
  assert.equal(accepted.filter(r => r.status === 'fulfilled').length, 1);
  const active = rozDb.listEligibleRuns().find(row => row.session === session)!;
  const input = parseRozRunInput(active.input);
  assert.ok(!input.task && input.deliveryReply);
  assert.deepEqual(input.quotedEvent, { taskId: run.task, kind: 'delivery', body: 'second', reference: run.id + ':second' });
  assert.equal(input.quotedEvents, undefined);
  const { resumeRozRun } = await import('../roz-session.js');
  sessionControlDb.transition(active.submission, ['running', 'succeeded'], 'interrupted');
  resumeRozRun(session, 'recover');
  const recovered = JSON.parse(getConnection().prepare('SELECT input FROM roz_runs WHERE id=?').pluck().get(active.id) as string);
  assert.equal(recovered.deliveryReply, true);
  assert.equal(recovered.restartInstruction, 'recover');
});

test('cold Main starts with the latest sixteen events even when the legacy timeline is longer', () => {
  const { task, snapshot } = fixture('cold-main');
  const job = task('Legacy');
  const bodies = Array.from({ length: 25 }, (_, i) => 'legacy ' + i);
  const ids = bodies.map(job.progress);
  const { recent, maxInjectedEventId } = snapshot().taskUpdates;
  assert.equal(maxInjectedEventId, ids.at(-1));
  assert.equal(recent.length, 16);
  assert.deepEqual(recent.flatMap(row => row.body ?? []), bodies.slice(-6));
});

test('interactive main turns keep six cold bodies, then only new bodies; quotes and pending questions stay complete', async t => {
  const { owner, binding, cursor, snapshot, task, chat } = fixture('interactive');
  const question = 'Which environment?'.repeat(40);
  const questionId = task('Choose').report('Need input', question);
  const activity = task('Analysis');
  const bodies = Array.from({ length: 15 }, (_, i) => `${i}:` + 'x'.repeat(1100));
  const ids = bodies.map(activity.progress);
  const first = await chat();
  assert.equal(first.recent.length, 16);
  assert.deepEqual(first.recent.flatMap(row => row.body ?? []), bodies.slice(-6));
  assert.ok(first.recent.slice(0, 10).every(row => !('body' in row)));
  assert.equal(cursor(), 0, 'a successful native submission still awaits settlement');
  settle(first.run, 'succeeded', 'answer');
  assert.equal(cursor(), ids.at(-1));
  closeConnection();
  await initializeDatabase();
  assert.equal(cursor(), ids.at(-1));
  const second = await chat();
  assert.equal(second.recent.length, 16);
  assert.ok(second.recent.every(row => !('body' in row)));
  assert.equal(second.recent.at(-1)?.title, 'Analysis');
  const thin = JSON.stringify(second.recent).length;
  const original = ['Need input\n\n' + question, ...bodies];
  const full = JSON.stringify(second.recent.map(({ taskId, run, role }, i) => ({ taskId, run, role, body: original[i] }))).length;
  t.diagnostic(`recent: ${full} full vs ${thin} indexed JSON characters`);
  assert.ok(thin < full / 4);
  const delivery = activity.report('Arrived during the reply');
  const artifact = { id: 'artifact-1', title: 'Details', version: 1 };
  rozDb.insertArtifact(artifact.id, activity.run.task, activity.run.id, 'result', delivery, artifact.title, 'on demand');
  settle(second.run, 'succeeded', 'answer');
  assert.equal(cursor(), ids.at(-1));
  const third = await chat();
  assert.deepEqual(third.recent.flatMap(row => row.body ?? []), ['Arrived during the reply']);
  assert.deepEqual(third.recent.at(-1)?.artifacts, [artifact]);
  settle(third.run, 'succeeded', 'answer');
  assert.equal(cursor(), delivery);
  const quoted = snapshot(`[old](/roz#roz-event-${questionId}) [new](/roz#roz-event-${delivery})`);
  assert.deepEqual(quoted.taskUpdates.recent.at(-1)?.artifacts, [artifact]);
  assert.ok(quoted.taskUpdates.recent.every(row => !('body' in row)));
  assert.equal(quoted.taskUpdates.questions[0].question, question);
  assert.equal(quoted.quotedEvent?.body, 'Need input\n\n' + question);
  assert.deepEqual(quoted.quotedEvents?.map(row => row.body), ['Need input\n\n' + question, 'Arrived during the reply']);
  const replacement = rozService.ensureRozSession(owner, '', execution, true);
  assert.notEqual(replacement, binding);
  assert.equal(cursor(replacement), delivery, 'model rotation inherits this conversation’s acknowledgement');
  assert.equal(snapshot('', replacement).taskUpdates.recent.filter(row => row.body).length, 0);
  assert.equal(cursor(binding), delivery);
});

test('unsuccessful settlements replay unread batches, and late successes cannot skip or rewind events', async () => {
  const { cursor, task, chat } = fixture('retry');
  const activity = task('Batch');
  const start = activity.progress('start');
  const cold = await chat();
  settle(cold.run, 'failed', 'failed');
  assert.equal(cursor(), 0);
  const retried = await chat();
  assert.deepEqual(retried.recent, cold.recent);
  settle(retried.run, 'succeeded', 'answer');
  const bodies = Array.from({ length: 19 }, (_, i) => `event-${i}`);
  const ids = bodies.map(activity.progress);
  for (const state of ['failed', 'cancelled', 'interrupted'] as const) {
    const attempt = await chat();
    assert.deepEqual(attempt.recent.map(row => row.body), bodies.slice(0, 16));
    settle(attempt.run, state, 'not delivered');
    settle(attempt.run, 'succeeded', 'duplicate');
    assert.equal(cursor(), start);
  }
  const delayed = await chat();
  const retry = await chat();
  assert.deepEqual(retry.recent.map(row => row.body), bodies.slice(0, 16));
  settle(retry.run, 'succeeded', 'answer');
  assert.equal(cursor(), ids[15]);
  const rest = await chat();
  assert.deepEqual(rest.recent.flatMap(row => row.body ?? []), bodies.slice(16));
  settle(rest.run, 'succeeded', 'answer');
  settle(delayed.run, 'succeeded', 'late');
  assert.equal(cursor(), ids.at(-1));
  activity.report('done');
});

test('worker settles direct submissions and refreshes queued main input against the same binding', async t => {
  const { rozWorker } = await import('../roz-worker.js');
  const { providerTokenUsageService, sessionsService } = await import('@/modules/providers/index.js');
  const { submissionDispatcher, createSubmissionResult } = await import('@/modules/session-control/index.js');
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  t.mock.method(submissionDispatcher, 'wake', () => {});
  t.after(() => rozWorker.close());
  const sessionId = 'queued';
  const { owner, binding, cursor, task, chat, snapshot } = fixture(sessionId);
  const previous = task('Previous').report('previous');
  const direct = await chat();
  const next = task('Next').report('next');
  const id = 'queued-main';
  rozDb.insertRun({ id, owner, task: '', revision: direct.run.revision + 1, rozSessionId: binding,
    ...execution, input: JSON.stringify({ request: 'queued', taskUpdates: { recent: [] } }) });
  const state = () => getConnection().prepare('SELECT state FROM roz_runs WHERE id=?').pluck().get(id);
  rozWorker.start();
  await t.waitFor(() => assert.ok(rozDb.listEligibleRuns().find(row => row.id === id)?.submission), { timeout: 4000 });
  assert.equal(cursor(), previous);
  const run = rozDb.listEligibleRuns().find(row => row.id === id)!;
  const submission = sessionControlDb.get(run.submission, owner)!;
  assert.equal(submission.content, run.input);
  const input = parseRozRunInput(submission.content);
  assert.ok(!input.task);
  assert.deepEqual(input.taskUpdates!.recent.map(row => row.body), [undefined, 'next']);
  assert.ok(sessionControlDb.transition(run.submission, ['queued'], 'running'));
  const result = createSubmissionResult(submission, () => false);
  result.observe(createNormalizedMessage({ sessionId, provider: 'opencode', kind: 'text', role: 'assistant', content: 'answer' }));
  result.observe(createCompleteMessage({ sessionId, provider: 'opencode', exitCode: 0 }));
  await t.waitFor(() => assert.equal(state(), 'succeeded'), { timeout: 4000 });
  assert.equal(cursor(), next);
  assert.ok(snapshot().taskUpdates.recent.every(row => !('body' in row)));
});
