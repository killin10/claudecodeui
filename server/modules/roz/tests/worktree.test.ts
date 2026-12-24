import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, mock, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { RozTask } from '@/shared/index.js';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'roz-wt-')));
process.env.HOME = root;
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.DATABASE_PATH = path.join(root, 'auth.db');
writeFileSync(process.env.DATABASE_PATH, '');
const { closeConnection, getConnection, initializeDatabase, rozDb, sessionsDb, sessionControlDb, projectsDb, rozWorkspace } = await import('@/modules/database/index.js');
const { rozService } = await import('../roz.service.js');
const { rozWorker } = await import('../roz-worker.js');
const { handleRozMcpJsonRpc } = await import('../roz-mcp.js');
const { providerModelsService } = await import('@/modules/providers/index.js');
const { readReviewGit } = await import('../review-git.js');
await initializeDatabase();
const db = getConnection();
assert.equal(db.name, process.env.DATABASE_PATH);
db.exec("INSERT INTO users(username,password_hash) VALUES ('test','unused')");
rozService.settings(1);
const selection = { provider: 'pi' as const, model: 'test', effort: '', permissionMode: 'default' };
const main = rozService.ensureRozSession(1, '', selection);
sessionsDb.createAppSession(main, 'pi', root);
rozDb.attachRuntimeSession(main, main);
const now = new Date().toISOString();
const token = 'a'.repeat(64);
sessionControlDb.insert({ submissionId: main, sessionId: main, userId: 1, content: 'create', options: {}, state: 'running', result: [], error: null, createdAt: now, updatedAt: now });
rozDb.insertActiveMainRun({ ...selection, owner: 1, id: main, revision: 1, rozSessionId: main, session: main, submission: main, input: '{"request":"create"}', capability: token });
const managed = path.join(root, 'roz-worktrees');
let repo: string;
let modelPaths: Array<string | undefined>;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
const task = (id: string) => rozService.task(1, id);
beforeEach(() => {
  db.exec('SAVEPOINT fixture');
  repo = mkdtempSync(path.join(root, 'repo-'));
  git(repo, 'init', '-b', 'develop');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.org');
  mkdirSync(path.join(repo, 'api'));
  writeFileSync(path.join(repo, 'api/file'), 'base');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  modelPaths = [];
  mock.method(providerModelsService, 'getProviderModels', async (_provider: string, cwd?: string) => {
    modelPaths.push(cwd);
    return { DEFAULT: 'test', OPTIONS: [{ value: 'test', label: 'Test' }] };
  });
});
afterEach(async () => {
  await rozWorker.close();
  mock.restoreAll();
  db.exec('ROLLBACK TO fixture; RELEASE fixture');
  rmSync(managed, { recursive: true, force: true });
});
after(() => { closeConnection(); rmSync(root, { recursive: true, force: true }); });

async function create(extra: Record<string, unknown> = {}, denied = false): Promise<RozTask> {
  const args = { title: randomUUID(), requirement: 'work', criteria: 'done', requiresApproval: false, cwd: path.join(repo, 'api'), worktree: true, ...extra };
  const { payload } = await handleRozMcpJsonRpc(token, { id: 1, method: 'tools/call', params: { name: 'create_task', arguments: args } });
  const result = payload!.result!;
  const value = (result.content as { text: string }[])[0].text;
  assert.equal(Boolean(result.isError), denied, value);
  return denied ? undefined! : JSON.parse(value);
}
async function waitFor(check: () => boolean) {
  const until = Date.now() + 15000;
  while (!check() && Date.now() < until) await delay(25);
  assert.ok(check());
}
const queued = (id: string) => rozDb.listEligibleRuns().find(r => r.task === id)!;
const submitted = (id: string) => Boolean(rozService.detail(1, id).runs[0]?.submission);

test('create_task rejects illegal combinations, ambiguous names, non-repos and mutable schedules', async () => {
  for (const invalid of [{ worktree: false, worktreeBranch: 'foo' }, { worktree: 'true' }, { cwd: '' }, { cwd: root },
    { worktreeBranchMode: 'create' }, { worktreeBranch: 'x', worktreeBranchMode: 'other' },
    { cron: '* * * * *' }, { runAt: '2099-01-01T00:00:00Z' }]) await create(invalid, true);
  for (const name of ['', 'refs/heads/x', '-foo', 'a..b', 'HEAD', 'origin/topic', 'a'.repeat(40), `roz/${randomUUID()}`]) {
    await create({ worktreeBranch: name, worktreeBranchMode: 'create' }, true);
  }
  await create({ worktreeBranch: git(repo, 'rev-parse', '--short', 'HEAD') }, true);
  const item = await create({ deadline: '2099-01-01T00:00:00Z' });
  assert.ok(item.deadline);
  for (const change of [{ action: 'reschedule', cron: '* * * * *' }, { action: 'directory', cwd: root }]) {
    assert.throws(() => rozService.change(1, item.id, { revision: item.revision, ...change }));
  }
  const rescheduled = await handleRozMcpJsonRpc(token, { id: 2, method: 'tools/call', params: {
    name: 'manage_task', arguments: { taskId: item.id, action: 'reschedule', revision: item.revision, runAt: '2099-01-02T00:00:00Z' },
  } });
  assert.equal(rescheduled.payload?.result?.isError, true);
  const child = await create({ dependsOn: [item.id] });
  assert.equal(queued(child.id), undefined);
  assert.equal(existsSync(managed), false);
});

test('MCP model discovery uses the source before checkout and the worktree for request_review', async () => {
  rozService.saveSettings(1, { reviewExecution: selection });
  const item = await create({ provider: 'opencode', model: 'test', review: { enabled: true, provider: 'opencode' } });
  assert.deepEqual(modelPaths, [item.cwd]);
  assert.equal(existsSync(managed), false);
  const target = path.join(managed, item.id, 'api');
  assert.equal(rozDb.getRozSessionForEnsure(1, queued(item.id).rozSessionId)?.directory, target);
  rozWorker.start();
  await waitFor(() => submitted(item.id));
  const active = queued(item.id);
  sessionControlDb.transition(active.submission, ['queued'], 'running');
  const capability = db.prepare('SELECT capability FROM roz_runs WHERE id=?').pluck().get(active.id) as string;
  modelPaths.length = 0;
  const response = await handleRozMcpJsonRpc(capability, { id: 3, method: 'tools/call', params: {
    name: 'request_review', arguments: { eventKey: 'handoff', summary: 'Review this checkout.' },
  } });
  assert.equal(response.status, 200);
  assert.ok(!response.payload?.result?.isError, JSON.stringify(response.payload));
  assert.deepEqual(modelPaths, [target]);
});

test('Web model discovery uses the source only until ready and rejects damaged records', async () => {
  const { executeTaskCommand } = await import('../roz-actions.js');
  const item = await create();
  const update = (action: string) => executeTaskCommand(1, item.id, {
    action, revision: task(item.id).revision, requestId: randomUUID(), model: 'test',
  });
  await update('model');
  assert.deepEqual(modelPaths, [item.cwd]);
  assert.equal(existsSync(managed), false);
  rozWorker.start();
  await waitFor(() => submitted(item.id));
  const record = ready(item.id);
  modelPaths.length = 0;
  await update('execution');
  assert.deepEqual(modelPaths, [path.join(record.worktreePath, 'api')]);
  rozDb.saveWorktree(1, item.id, { ...record, state: 'removed' });
  modelPaths.length = 0;
  await update('model');
  assert.deepEqual(modelPaths, [item.cwd]);
  db.prepare("UPDATE roz_tasks SET worktree='{' WHERE id=?").run(item.id);
  modelPaths.length = 0;
  await assert.rejects(update('model'), /记录损坏/);
  assert.deepEqual(modelPaths, []);
});

test('queued sessions reserve the subdirectory; checkout at claim, reviewer and provider share the real tree', async () => {
  const item = await create();
  const cwd = path.join(managed, item.id, 'api');
  const run = queued(item.id);
  assert.equal(rozDb.getRozSessionForEnsure(1, run.rozSessionId)?.directory, cwd);
  assert.equal(existsSync(managed), false);
  git(repo, 'commit', '--allow-empty', '-m', 'later');
  writeFileSync(path.join(repo, 'api/file'), 'dirty source');
  rozWorker.start();
  await waitFor(() => submitted(item.id));
  assert.equal(task(item.id).cwd, path.join(repo, 'api'));
  assert.equal(git(cwd, 'branch', '--show-current'), `roz/${item.id}`);
  assert.equal(git(cwd, 'status', '--porcelain'), '');
  const active = queued(item.id);
  assert.equal(JSON.parse(active.input).task.cwd, cwd);
  assert.equal(sessionsDb.getSessionById(active.session)?.project_path, cwd);
  const reviewer = rozService.ensureRozSession(1, item.id, selection, false, undefined, 'reviewer');
  assert.notEqual(reviewer, active.rozSessionId);
  assert.equal(rozDb.getRozSessionForEnsure(1, reviewer)?.directory, cwd);
  assert.equal(rozWorkspace(cwd), true);
  await create({ cwd }, true);
  await create({ cwd, worktree: false }, true);
  const record = JSON.parse(active.input).task.worktree;
  assert.equal(record.baseSha, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(record.branchOwned, true);
  assert.equal(record.baseline, 'develop');
  writeFileSync(path.join(cwd, 'file'), 'committed');
  git(cwd, 'commit', '-am', 'change');
  writeFileSync(path.join(cwd, 'file'), 'staged');
  git(cwd, 'add', 'file');
  writeFileSync(path.join(cwd, 'file'), 'working');
  const proof = await readReviewGit(cwd, record.baseSha);
  assert.match(proof.committed!, /committed/);
  assert.match(proof.staged, /staged/);
  assert.match(proof.diff, /working/);
});

test('blocked preflight restores exactly the same FIFO row and input, without retrying or starting a provider', async () => {
  const item = await create({ worktreeBranch: 'develop' });
  const run = queued(item.id);
  const input = JSON.stringify({ ...JSON.parse(run.input), approvalQuestion: 'original', humanReviewReply: true, upstreamTasks: [{ id: 'parent' }], review: { action: 'request_changes', summary: 'fix' } });
  db.prepare('UPDATE roz_runs SET input=? WHERE id=?').run(input, run.id);
  rozWorker.start();
  await waitFor(() => Boolean(task(item.id).worktree?.blockedRunId));
  assert.equal(task(item.id).worktree?.blockedRunId, run.id);
  assert.deepEqual(db.prepare('SELECT state, capability, started_at, submission_id, input, revision FROM roz_runs WHERE id=?').get(run.id),
    { state: 'queued', capability: null, started_at: null, submission_id: null, input, revision: run.revision });
  assert.equal(queued(item.id), undefined);
  assert.equal(rozDb.claimQueuedRun(run.id, input, 'new'), false);
});

function origin() {
  const bare = repo + '.git';
  git(repo, 'init', '--bare', bare);
  git(bare, 'fetch', repo, 'refs/heads/develop:refs/heads/feature/remote');
  git(repo, 'remote', 'add', 'origin', bare);
  return bare;
}

function ready(id: string) {
  const w = task(id).worktree;
  assert.ok(w?.state === 'ready', JSON.stringify(w));
  return w;
}

test('local beats origin, remote-only tracks origin, named create uses the claim HEAD and never overwrites', async () => {
  const bare = origin();
  const old = git(repo, 'rev-parse', 'HEAD');
  git(bare, 'branch', 'local', 'feature/remote');
  git(repo, 'commit', '--allow-empty', '-m', 'local-only');
  git(repo, 'branch', 'local');
  const local = await create({ worktreeBranch: 'local' });
  const remote = await create({ worktreeBranch: 'feature/remote', worktreeBranchMode: 'existing' });
  const named = await create({ worktreeBranch: 'feature/new', worktreeBranchMode: 'create' });
  const blocked = await Promise.all([
    create({ worktreeBranch: 'local', worktreeBranchMode: 'create' }),
    create({ worktreeBranch: 'feature/remote', worktreeBranchMode: 'create' }),
    create({ worktreeBranch: 'missing' }),
  ]);
  git(repo, 'commit', '--allow-empty', '-m', 'later');
  rozWorker.start();
  await waitFor(() => [local, remote, named].every(t => submitted(t.id)) && blocked.every(t => task(t.id).worktree?.blockedRunId));
  assert.equal(ready(local.id).branchOwned, false);
  assert.equal(ready(local.id).baseSha, git(repo, 'rev-parse', 'HEAD~1'));
  assert.equal(ready(remote.id).branchOwned, false);
  assert.equal(ready(remote.id).baseSha, old);
  assert.equal(git(ready(remote.id).worktreePath, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature/remote');
  assert.equal(ready(named.id).branchOwned, true);
  assert.equal(ready(named.id).baseSha, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(git(repo, 'branch', '--list', 'missing'), '');
  assert.equal(git(bare, 'branch', '--list', 'feature/new'), '');
  for (const t of blocked) assert.equal(existsSync(path.join(managed, t.id)), false);
});

test('offline origin is never treated as absence or replaced with stale tracking refs', async () => {
  git(repo, 'remote', 'add', 'origin', repo + '-absent');
  git(repo, 'update-ref', 'refs/remotes/origin/cached', 'HEAD');
  git(repo, 'branch', 'offline-local');
  const existing = await create({ worktreeBranch: 'cached' });
  const named = await create({ worktreeBranch: 'new', worktreeBranchMode: 'create' });
  const local = await create({ worktreeBranch: 'offline-local' });
  rozWorker.start();
  await waitFor(() => submitted(local.id) && [existing, named].every(t => task(t.id).worktree?.blockedRunId));
  assert.equal(git(repo, 'branch', '--list', 'new', 'cached'), '');
});

test('concurrent contenders cannot steal a branch and unrelated names still start without origin', async () => {
  const createNamed = (worktreeBranch: string) => create({ worktreeBranch, worktreeBranchMode: 'create' });
  const racers = await Promise.all([createNamed('race'), createNamed('race')]);
  const other = await createNamed('independent');
  rozWorker.start();
  await waitFor(() => submitted(other.id) && racers.every(t => submitted(t.id) || task(t.id).worktree?.blockedRunId));
  assert.equal(racers.filter(t => submitted(t.id)).length, 1);
  assert.equal(racers.filter(t => task(t.id).worktree?.blockedRunId).length, 1);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain').match(/branch refs\/heads\/race/g)?.length, 1);
});

test('malformed non-null records block only their own runs and NULL stays ordinary', async () => {
  const broken = await create();
  const malformed = await create();
  const ordinary = await create({ worktree: false });
  const corrupt = db.prepare('UPDATE roz_tasks SET worktree=? WHERE id=?');
  corrupt.run('{', broken.id);
  corrupt.run('null', malformed.id);
  rozWorker.start();
  await waitFor(() => submitted(ordinary.id) && [broken, malformed].every(t => task(t.id).worktree?.blockedRunId));
  assert.equal(task(ordinary.id).worktree, null);
  assert.equal(task(broken.id).worktree?.state, 'invalid');
  assert.equal(existsSync(managed), false);
});

test('context initialization rejects aliases above and below the reserved root before any write', async () => {
  const { rozContext } = await import('../roz-context-store.js');
  const row = rozDb.getWorkspace(1)!;
  const short = process.platform === 'darwin' ? root.replace(/^\/private\/(var|tmp)\//, '/$1/') : root;
  const alias = short === root ? root + '/.' : short;
  assert.throws(() => rozContext.initialize(row, alias + '/roz-worktrees'), /重叠/);
  assert.throws(() => rozContext.initialize(row, alias + '/roz-worktrees/nested'), /重叠/);
  assert.throws(() => rozContext.initialize(row, alias), /重叠/);
  assert.equal(existsSync(managed), false);
  assert.equal(existsSync(path.join(root, '.cloudcli-roz')), false);
});

test('workspace migration, repository ancestors and a swapped managed root cannot capture a checkout', async () => {
  const { rozWorkspace: workspace } = await import('../roz-workspace.js');
  await assert.rejects(workspace.preview(1, managed));
  mkdirSync(path.join(root, '.git'));
  try { await create({}, true); } finally { rmSync(path.join(root, '.git'), { recursive: true }); }
  const item = await create();
  symlinkSync(repo, managed);
  rozWorker.start();
  await waitFor(() => Boolean(task(item.id).worktree?.blockedRunId));
  assert.equal(existsSync(path.join(repo, item.id)), false);
  assert.equal(git(repo, 'branch', '--list', 'roz/*'), '');
});

test('a linked source uses its own HEAD and shares the collision domain with the primary checkout', async () => {
  const linked = repo + '-linked';
  git(repo, 'worktree', 'add', '-b', 'topic', linked);
  git(linked, 'commit', '--allow-empty', '-m', 'linked-only');
  const auto = await create({ cwd: linked });
  const collision = await create({ worktreeBranch: 'topic' });
  git(repo, 'tag', 'ambiguous');
  const ambiguous = await create({ worktreeBranch: 'ambiguous', worktreeBranchMode: 'create' });
  rozWorker.start();
  await waitFor(() => submitted(auto.id) && [collision, ambiguous].every(t => task(t.id).worktree?.blockedRunId));
  assert.equal(ready(auto.id).commonDir, path.join(repo, '.git'));
  assert.equal(ready(auto.id).baseSha, git(linked, 'rev-parse', 'HEAD'));
  assert.equal(git(repo, 'branch', '--list', 'ambiguous'), '');
});

test('existing paths, duplicate task branches and an escaping subdirectory never start a session', async () => {
  const pathConflict = await create();
  const autoConflict = await create();
  const escaped = await create({ worktreeBranch: 'escaped' });
  mkdirSync(path.join(managed, pathConflict.id), { recursive: true });
  git(repo, 'branch', 'roz/' + autoConflict.id);
  git(repo, 'switch', '-c', 'escaped');
  git(repo, 'rm', '-r', 'api');
  symlinkSync(repo, path.join(repo, 'api'));
  git(repo, 'add', 'api');
  git(repo, 'commit', '-m', 'replace api by symlink');
  git(repo, 'switch', 'develop');
  rozWorker.start();
  const all = [pathConflict, autoConflict, escaped];
  await waitFor(() => all.every(t => task(t.id).worktree?.blockedRunId));
  assert.equal(all.some(t => submitted(t.id)), false);
  assert.equal(task(escaped.id).worktree?.state, 'creating');
  assert.equal(task(autoConflict.id).worktree?.state, 'pending');
});

test('a missing subdirectory prevents ready without mkdir or fallback', async () => {
  mkdirSync(path.join(repo, 'untracked'));
  const item = await create({ cwd: path.join(repo, 'untracked') });
  rozWorker.start();
  await waitFor(() => Boolean(task(item.id).worktree?.blockedRunId));
  assert.equal(submitted(item.id), false);
  assert.equal(existsSync(path.join(managed, item.id, 'untracked')), false);
});

test('runtime checks dispatched cwd, project, generation and Git identity even after a new commit', async () => {
  const { createRozRuntimeInterceptor } = await import('../roz-runtime-interceptor.js');
  const { runRozChat } = await import('../roz-session.js');
  const { dispatchIdentity } = await import('@/shared/index.js');
  const item = await create();
  rozWorker.start();
  await waitFor(() => submitted(item.id));
  const active = queued(item.id);
  sessionControlDb.transition(active.submission, ['queued'], 'running');
  let calls = 0;
  const interceptor = createRozRuntimeInterceptor(runRozChat);
  const provider = { id: 'pi', runtime: { run: async () => { calls++; } } } as unknown as Parameters<typeof interceptor>[0];
  const expected = path.join(ready(item.id).worktreePath, 'api');
  const invoke = async (cwd = expected, projectPath = expected) => dispatchIdentity.run(active.submission, () =>
    interceptor(provider, 'work', { sessionId: active.session, cwd, projectPath }, { userId: 1, send() {} },
      () => ({} as ReturnType<Parameters<typeof interceptor>[4]>)));
  await assert.rejects(invoke(repo));
  await assert.rejects(invoke(expected, repo));
  const original = ready(item.id);
  rozDb.saveWorktree(1, item.id, { ...original, generation: original.generation + 1 });
  await assert.rejects(invoke());
  rozDb.saveWorktree(1, item.id, { ...original, state: 'creating' });
  await assert.rejects(invoke());
  rozDb.saveWorktree(1, item.id, original);
  git(expected, 'commit', '--allow-empty', '-m', 'progress');
  await invoke();
  git(expected, 'switch', '-c', 'wrong');
  await assert.rejects(invoke());
  git(expected, 'switch', ready(item.id).branch);
  rmSync(expected, { recursive: true });
  symlinkSync(repo, expected);
  await assert.rejects(invoke());
  assert.equal(calls, 1);
});

test('only the first worktree column migration retires Codex main threads, not task sessions', async () => {
  const codex = { ...selection, provider: 'codex' as const };
  const item = rozService.create(1, codex, { title: 'legacy', requirement: 'work', criteria: 'done', requiresApproval: false });
  const bindings = [rozService.ensureRozSession(1, '', codex), queued(item.id).rozSessionId];
  for (const id of bindings) {
    sessionsDb.createAppSession(id, 'codex', root);
    db.prepare('UPDATE sessions SET provider_session_id=? WHERE session_id=?').run('native-' + id, id);
    rozDb.attachRuntimeSession(id, id);
  }
  const flags = () => bindings.map(id => db.prepare('SELECT legacy_tools FROM roz_sessions WHERE id=?').pluck().get(id));
  db.exec('ALTER TABLE roz_tasks DROP COLUMN worktree');
  await initializeDatabase();
  assert.deepEqual(flags(), [1, 0]);
  assert.equal(task(item.id).worktree, null);
  db.exec('UPDATE roz_sessions SET legacy_tools=0');
  await initializeDatabase();
  assert.deepEqual(flags(), [0, 0]);
});

test('stop clears a cancelled pending block so a repaired branch can reopen', async () => {
  const item = await create({ worktreeBranch: 'repair' });
  const first = queued(item.id);
  rozWorker.start();
  await waitFor(() => task(item.id).worktree?.blockedRunId === first.id);
  const stopped = rozService.change(1, item.id, { action: 'stop', revision: task(item.id).revision });
  assert.equal(stopped.worktree?.state, 'pending');
  assert.equal(stopped.worktree.blockedRunId, undefined);
  assert.equal(stopped.worktree.reason, undefined);
  assert.equal(db.prepare('SELECT state FROM roz_runs WHERE id=?').pluck().get(first.id), 'cancelled');
  git(repo, 'branch', 'repair');
  rozService.reply(1, item.id, { revision: stopped.revision, reopen: true, body: 'try again' });
  await waitFor(() => submitted(item.id));
  assert.notEqual(queued(item.id).id, first.id);
  assert.equal(ready(item.id).branch, 'repair');
});

test('end releases a cancelled ready block but stop keeps creating and invalid records fenced', async () => {
  const good = await create();
  mkdirSync(path.join(repo, 'empty'));
  const partial = await create({ cwd: path.join(repo, 'empty') });
  const bad = await create();
  db.prepare("UPDATE roz_tasks SET worktree='{' WHERE id=?").run(bad.id);
  rozWorker.start();
  await waitFor(() => submitted(good.id) && [bad, partial].every(t => task(t.id).worktree?.blockedRunId));
  for (const item of [partial, bad]) {
    const current = task(item.id);
    assert.equal(current.worktree?.state, item === partial ? 'creating' : 'invalid');
    const stopped = rozService.change(1, item.id, { revision: current.revision, action: 'stop' });
    assert.deepEqual(stopped.worktree, current.worktree);
  }
  const previous = task(partial.id);
  rozService.reply(1, partial.id, { revision: previous.revision, reopen: true, body: 'continue' });
  const retry = queued(partial.id);
  await waitFor(() => task(partial.id).worktree?.blockedRunId === retry.id);
  assert.equal(task(partial.id).worktree?.state, 'creating');
  assert.equal(submitted(partial.id), false);

  const first = queued(good.id);
  db.prepare("UPDATE roz_runs SET state='succeeded',reported=1 WHERE id=?").run(first.id);
  git(ready(good.id).worktreePath, 'switch', '-c', 'unexpected');
  rozService.reply(1, good.id, { revision: task(good.id).revision, body: 'continue' });
  await waitFor(() => Boolean(task(good.id).worktree?.blockedRunId));
  const ended = rozService.change(1, good.id, { revision: task(good.id).revision, action: 'end' });
  assert.equal(ended.worktree?.state, 'ready');
  assert.equal(ended.worktree.blockedRunId, undefined);
  assert.equal(ended.worktree.reason, undefined);
});

test('stopping between preflight and add wins, with no worktree or unsubmitted active turn left', async () => {
  const { managedWorktrees } = await import('@/modules/worktrees/index.js');
  const item = await create();
  const original = managedWorktrees.create;
  mock.method(managedWorktrees, 'create', (...[w, begin]: Parameters<typeof original>) => original(w, (sha, baseline) => {
    rozService.change(1, item.id, { action: 'stop', revision: task(item.id).revision });
    begin(sha, baseline);
  }));
  rozWorker.start();
  await waitFor(() => task(item.id).status === 'stopped');
  assert.equal(submitted(item.id), false);
  assert.equal(task(item.id).worktree?.state, 'pending');
  assert.equal(existsSync(path.join(managed, item.id)), false);
});

test('every supported provider allocates its session inside the checkout, including registered Antigravity projects', async () => {
  const providers = ['codex', 'pi', 'opencode', 'antigravity'];
  const items = await Promise.all(providers.map(provider => create({ provider, model: 'test' })));
  assert.equal(existsSync(managed), false);
  rozWorker.start();
  await waitFor(() => items.every(item => submitted(item.id) || task(item.id).worktree?.blockedRunId));
  for (const [index, item] of items.entries()) {
    const active = queued(item.id);
    const cwd = path.join(ready(item.id).worktreePath, 'api');
    assert.equal(active.provider, providers[index]);
    assert.equal(sessionsDb.getSessionById(active.session)?.project_path, cwd);
    if (active.provider === 'antigravity') assert.ok(projectsDb.getProjectPath(cwd));
  }
  assert.ok(!projectsDb.getProjectPaths().some(row => row.project_path.startsWith(managed)));
});

test('a real reviewer run sees executor commits and cannot recreate a missing checkout on resume', async () => {
  const item = await create({ review: { enabled: true } });
  rozWorker.start();
  await waitFor(() => submitted(item.id));
  const first = queued(item.id);
  const w = ready(item.id);
  const cwd = path.join(w.worktreePath, 'api');
  writeFileSync(path.join(cwd, 'file'), 'review-this');
  git(cwd, 'commit', '-am', 'work');
  db.prepare("UPDATE roz_runs SET state='succeeded',reported=1 WHERE id=?").run(first.id);
  rozDb.advanceReview(1, item.id);
  rozService.queueReviewTurn(1, item.id, 'review', { action: 'request_review', sourceRun: first.id, summary: 'review changes', artifacts: [] }, selection);
  await waitFor(() => Boolean(queued(item.id)?.submission));
  const reviewer = queued(item.id);
  assert.equal(reviewer.role, 'reviewer');
  assert.notEqual(reviewer.session, first.session);
  assert.equal(sessionsDb.getSessionById(reviewer.session)?.project_path, cwd);
  assert.equal(JSON.parse(reviewer.input).task.cwd, cwd);
  assert.match(JSON.parse(reviewer.input).reviewGit.committed, /review-this/);
  db.prepare("UPDATE roz_runs SET state='succeeded',reported=1 WHERE id=?").run(reviewer.id);
  rmSync(w.worktreePath, { recursive: true });
  rozService.reply(1, item.id, { revision: task(item.id).revision, body: 'continue' });
  await waitFor(() => Boolean(task(item.id).worktree?.blockedRunId));
  assert.equal(existsSync(w.worktreePath), false);
});

test('managed projects and symlink aliases stay out of both lists without hiding similar names', () => {
  mkdirSync(managed);
  const alias = path.join(root, 'alias');
  symlinkSync(managed, alias);
  const sibling = managed + '-ordinary';
  for (const dir of [managed, path.join(managed, 'future'), path.join(alias, 'child'), sibling]) projectsDb.createProjectPath(dir);
  assert.deepEqual(projectsDb.getProjectPaths().map(p => p.project_path).filter(p => p.startsWith(root + path.sep)), [sibling]);
  db.exec('UPDATE projects SET isArchived=1');
  assert.deepEqual(projectsDb.getArchivedProjectPaths().map(p => p.project_path).filter(p => p.startsWith(root + path.sep)), [sibling]);
});
