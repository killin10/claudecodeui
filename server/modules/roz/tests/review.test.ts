import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, afterEach, test } from 'node:test';

import { closeConnection, getConnection, initializeDatabase, rozDb, sessionsDb, sessionControlDb } from '@/modules/database/index.js';
import type { RozRun } from '@/shared/index.js';

const root = await mkdtemp(path.join(tmpdir(), 'roz-review-'));
process.env.DATABASE_PATH = path.join(root, 'auth.db');
await writeFile(process.env.DATABASE_PATH, '');
const { rozService } = await import('../roz.service.js');
const { settle } = await import('../roz-results.js');
const { rozWorker } = await import('../roz-worker.js');
const { handleRozMcpJsonRpc: rpc } = await import('../roz-mcp.js');
const { sessionControlService } = await import('@/modules/session-control/index.js');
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
  return { ...run, session, token, submission: submissionId };
}
function finish(run: RozRun, state: RozRun['state'] = 'succeeded') {
  sessionControlDb.transition(run.submission, ['running'], 'succeeded');
  settle(run, state, '');
}
async function call(run: ReturnType<typeof start>, name: string, extra = {}, denied = false) {
  const reply = await rpc(run.token, { id: 1, method: 'tools/call', params: {
    name, arguments: { eventKey: run.id, summary: name, ...extra },
  } });
  assert.equal(Boolean(reply.payload?.result?.isError), denied, JSON.stringify(reply.payload));
}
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

test('two rounds serialize by task, reuse separate sessions and unlock dependencies only on settled delivery', async () => {
  const id = create();
  const child = create({ enabled: true }, [id]);
  const first = start(id);
  assert.equal(task(id).reviewPolicy?.maxRounds, 2);
  await call(first, 'deliver_result', {}, true);
  await call(first, 'request_review');
  await call(first, 'request_review');
  assert.equal(task(id).reviewPolicy?.round, 1);
  assert.equal(rozDb.listEligibleRuns().length, 1);
  assert.equal(task(id).question, '');
  finish(first);
  const reviewer = start(id);
  const executorToken = db.prepare("SELECT report_token FROM roz_sessions WHERE id=?").pluck().get(first.session) as string;
  assert.equal((await rpc(executorToken, { id: 3, method: 'tools/list' })).status, 401);
  assert.equal(db.prepare("SELECT report_token FROM roz_sessions WHERE id=?").pluck().get(reviewer.session), null);
  assert.equal(reviewer.role, 'reviewer');
  assert.notEqual(reviewer.session, first.session);
  assert.equal(task(id).latestSessionId, first.session);
  assert.equal(task(id).activeSessionRole, 'reviewer');
  assert.equal(rozService.taskSession(1, reviewer.session).otherSessionId, first.session);
  const tools = (await rpc(reviewer.token, {id: 2, method:'tools/list'})).payload!.result!.tools as {name:string}[];
  assert.deepEqual(tools.map(t => t.name), ['approve_review','request_changes','escalate_to_user','read_memory']);
  for (const name of ['ask_user','deliver_result','request_review','create_task','update_memory']) await call(reviewer, name, {}, true);
  const comments = [{ path: 'file', line: 2, body: 'Fix race' }];
  const artifacts = [{ title: 'Findings', body: 'Evidence' }];
  await call(reviewer, 'request_changes', { comments, artifacts });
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
  await call(approved, 'deliver_result');
  assert.deepEqual(runs(child), []);
  finish(approved);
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

test('ending without delivery cannot unlock dependents of a reviewed task', () => {
  const id = create();
  const child = create({ enabled: true }, [id]);
  rozService.change(1, id, { action: 'end', revision: task(id).revision });
  assert.equal(runs(child).length, 0);
});

test('a changed requirement during review cannot queue an obsolete approval', async () => {
  const id = create();
  const first = start(id);
  await call(first, 'request_review');
  finish(first);
  const reviewer = start(id);
  rozService.reply(1, id, { revision: task(id).revision, body: 'Change requirements' });
  await call(reviewer,'approve_review',{},true);
  finish(reviewer);
  assert.equal(task(id).status,'waiting');
  assert.ok(task(id).questionId);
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
    assert.equal(task(id).reviewPolicy?.round, 1);
  }
});
test('review exceptions including a crash after approval and silent success fail closed', async () => {
  for (const state of ['succeeded','failed','cancelled','interrupted'] as const) {
    const id = create();
    const run = start(id);
    await call(run, 'request_review');
    finish(run);
    const review = start(id);
    if (state === 'failed') await call(review, 'approve_review');
    finish(review, state);
    assert.ok(task(id).questionId);
    assert.equal(task(id).status, 'waiting');
    assert.ok(!runs(id).some(row => row.state === 'queued'));
  }
});
test('review execution uses task override, dedicated defaults or main, never writable task defaults', async () => {
  for (const provider of ['pi','opencode','codex','antigravity'] as const) {
    const main = { ...selection, provider, permissionMode: 'bypassPermissions' };
    for (const level of [0,1,2]) {
      rozService.saveSettings(1, { ...main, reviewExecution: level ? { ...main, model:'dedicated' } : null });
      const id = create({ enabled:true, ...(level === 2 && {model:'override'}) });
      const run = start(id);
      await call(run, 'request_review');
      finish(run);
      const review = start(id);
      assert.equal(review.provider, provider);
      assert.equal(review.permissionMode, 'plan');
      assert.equal(review.model, ['test','dedicated','override'][level]);
      finish(review);
    }
  }
});
