import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
const { findActiveRozContext, closeConnection, getConnection, initializeDatabase, rozDb, sessionsDb, sessionControlDb, projectsDb, rozWorkspace } = await import('@/modules/database/index.js');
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
const nonce = 'a'.repeat(64);
sessionControlDb.insert({ submissionId: main, sessionId: main, userId: 1, content: 'create', options: {}, state: 'running', result: [], error: null, createdAt: now, updatedAt: now });
rozDb.insertActiveMainRun({ ...selection, owner: 1, id: main, revision: 1, rozSessionId: main, session: main, submission: main, input: '{"request":"create"}', capability: nonce });
const token = findActiveRozContext(rozDb.getRozSessionForEnsure(1, main)!.directory, main, main)!.capability;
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

for (const worktree of [false, true]) {
  test(`workspace memory follows verified submission and refreshed context (worktree=${worktree})`, async t => {
    const { rozContext } = await import('../roz-context-store.js');
    const { resolveRozActiveContext } = await import('../roz-runtime-interceptor.js');
    const { dispatchIdentity } = await import('@/shared/index.js');
    const item = await create({ worktree });
    const topic = 'workspace';
    const write = (mode: string) => rozContext.update(1, 'memory', { topic, mode: 'replace', summary: 'test',
      content: `---\nroz_path: /unrelated, ~/${path.basename(repo)}/\nroz_mode: ${mode}\n---\n# Rules\nPrivate` });
    write('required');
    t.after(() => rozContext.update(1, 'memory', { topic, mode: 'delete', summary: 'cleanup' }));
    rozWorker.start();
    await waitFor(() => submitted(item.id));
    const active = queued(item.id);
    const target = worktree ? path.join(managed, item.id, 'api') : item.cwd;
    const input = JSON.parse(active.input);
    assert.equal(input.task.cwd, target);
    assert.equal(input.memoryTopics[0].priority, 'required');
    sessionControlDb.transition(active.submission, ['queued'], 'running');
    const refresh = () => dispatchIdentity.run(active.submission, () => {
      const bound = resolveRozActiveContext(target, active.session, true)!;
      assert.doesNotMatch(JSON.stringify(bound), /unrelated|Private|memoryTask/);
      return JSON.parse(bound.context!);
    });
    assert.equal(refresh().memoryTopics[0].priority, 'required');
    write('off');
    assert.equal(refresh().memoryTopics[0].priority, undefined);
    write('summary');
    assert.equal(refresh().memoryTopics[0].priority, 'summary');
    if (worktree) {
      const current = ready(item.id);
      rozDb.saveWorktree(1, item.id, { ...current, generation: current.generation + 1 });
      assert.equal(refresh().memoryTopics[0].priority, undefined);
    } else {
      rmSync(item.cwd, { recursive: true });
      symlinkSync(repo, item.cwd);
      assert.equal(refresh().memoryTopics[0].priority, undefined);
    }
    assert.equal(refresh().task.cwd, target);
  });
}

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
  const { capability } = findActiveRozContext(target, active.session, active.submission)!;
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
    assert.deepEqual(stopped.worktree, item === partial
      ? { ...current.worktree, terminalAt: stopped.updated } : current.worktree);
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

test('a real reviewer keeps its checkout and executor diff across an early restart and cannot recreate a missing checkout', async t => {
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
  await rozWorker.close();
  const { resumeRozRun } = await import('../roz-session.js');
  const { registerRozRestartResumer, resumeSessionsAfterRestart } = await import('@/modules/session-control/index.js');
  registerRozRestartResumer(resumeRozRun);
  t.after(() => registerRozRestartResumer(null));
  assert.ok(sessionControlDb.transition(reviewer.submission, ['queued'], 'interrupted'));
  sessionsDb.setResumeAfterRestart(reviewer.session, true);
  await resumeSessionsAfterRestart();
  rozWorker.start();
  await waitFor(() => Boolean(queued(item.id)?.submission));
  const retry = queued(item.id);
  assert.equal(retry.id, reviewer.id);
  assert.notEqual(retry.submission, reviewer.submission);
  assert.equal(sessionsDb.getSessionById(retry.session)?.project_path, cwd);
  assert.equal(JSON.parse(retry.input).task.worktree.generation, w.generation);
  assert.match(JSON.parse(retry.input).reviewGit.committed, /review-this/);
  assert.equal(task(item.id).reviewPolicy?.round, 1);
  db.prepare("UPDATE roz_runs SET state='succeeded',reported=1 WHERE id=?").run(reviewer.id);
  rmSync(w.worktreePath, { recursive: true });
  rozService.reply(1, item.id, { revision: task(item.id).revision, body: 'continue' });
  await waitFor(() => Boolean(task(item.id).worktree?.blockedRunId));
  assert.equal(existsSync(w.worktreePath), false);
});

const day = 86_400_000;
const ended = Date.now();
async function completed(extra = {}, status: RozTask['status'] = 'completed') {
  const { prepareWorktree } = await import('../roz-worktree.js');
  const { id } = await create(extra);
  const run = queued(id);
  assert.ok(rozDb.claimQueuedRun(run.id, run.input, 'test'));
  await prepareWorktree(run, task(id));
  rozDb.settleActiveRun(run.id, 'succeeded', '');
  rozDb.updateTaskReport(id, status, 'summary', ended);
  const w = ready(id);
  assert.equal(w.terminalAt, ended);
  return { id, run, w, dir: w.worktreePath };
}

test('manage_task execution validates in the ready checkout without moving it or starting work', async () => {
  const { id, w, dir } = await completed();
  const before = task(id);
  const change = () => handleRozMcpJsonRpc(token, { id: 1, method: 'tools/call', params: {
    name: 'manage_task', arguments: { taskId: id, revision: before.revision, action: 'execution', provider: 'codex', model: 'test' },
  } });
  modelPaths.length = 0;
  db.prepare("UPDATE roz_tasks SET worktree='{' WHERE id=?").run(id);
  assert.equal((await change()).payload?.result?.isError, true);
  assert.deepEqual(modelPaths, []);
  rozDb.saveWorktree(1, id, w);
  const response = await change();
  assert.ok(!response.payload?.result?.isError, JSON.stringify(response.payload));
  assert.deepEqual(modelPaths, [path.join(dir, 'api')]);
  assert.equal(task(id).provider, 'codex');
  assert.equal(task(id).cwd, before.cwd);
  assert.deepEqual(task(id).worktree, w);
  assert.equal(queued(id), undefined);
});

async function sweep(now = ended) {
  const { sweepWorktrees } = await import('../roz-cleanup.js');
  await sweepWorktrees(now);
}

function commit(dir: string, value: string, file = 'api/file') {
  writeFileSync(path.join(dir, file), value);
  git(dir, 'add', file);
  git(dir, 'commit', '-m', value);
  return git(dir, 'rev-parse', 'HEAD');
}

for (const mode of ['squash', 'revert', 'conflict', 'unmerged', 'ff', 'merge']) {
  test('automatic cleanup and branch proof: ' + mode, async () => {
    const { id, w, dir, run } = await completed({ worktreeBranch: 'created', worktreeBranchMode: 'create' });
    commit(dir, 'one');
    const tip = commit(dir, 'two');
    if (mode === 'ff' || mode === 'merge') git(repo, 'merge', mode === 'ff' ? '--ff-only' : '--no-ff', 'created');
    else if (mode !== 'unmerged') {
      git(repo, 'merge', '--squash', 'created');
      git(repo, 'commit', '-m', 'squashed');
      if (mode === 'revert') git(repo, 'revert', '--no-edit', 'HEAD');
      if (mode === 'conflict') commit(repo, 'changed');
    }
    commit(repo, 'later', 'other');
    const base = commit(repo, 'later still', 'other');
    const objects = () => readdirSync(path.join(repo, '.git/objects'), { recursive: true }).sort();
    const before = objects();
    await sweep();
    assert.deepEqual(objects(), before);
    if (['revert', 'conflict', 'unmerged'].includes(mode)) {
      assert.equal(ready(id).branch, w.branch);
      assert.equal(git(dir, 'rev-parse', 'HEAD'), tip);
      return;
    }
    const removed = task(id).worktree;
    assert.equal(removed?.state, 'removed');
    assert.equal(removed.tip, tip);
    assert.equal(removed.mergedBaseSha, base);
    assert.equal(existsSync(dir), false);
    assert.equal(git(repo, 'branch', '--list', 'created'), '');
    if (mode !== 'squash') return;
    git(repo, 'reflog', 'expire', '--expire=now', '--all');
    git(repo, 'gc', '--prune=now');
    assert.throws(() => git(repo, 'cat-file', '-e', tip));
    const latest = commit(repo, 'newer', 'other');
    // Simulate the next main turn (a task cannot be replied to by its own creator turn).
    db.prepare('UPDATE roz_tasks SET created_by_run_id=NULL WHERE id=?').run(id);
    const response = await handleRozMcpJsonRpc(token, { id: 7, method: 'tools/call', params: {
      name: 'reply_to_task', arguments: { taskId: id, revision: task(id).revision, body: 'continue' },
    } });
    assert.ok(!response.payload?.result?.isError, JSON.stringify(response.payload));
    assert.notEqual(queued(id).rozSessionId, run.rozSessionId);
    rozWorker.start();
    await waitFor(() => submitted(id));
    assert.equal(ready(id).generation, 2);
    assert.equal(ready(id).baseSha, latest);
    assert.equal(ready(id).terminalAt, undefined);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), latest);
  });
}

test('B waits 24 hours even for a merged tip, C reminds only at 14 days; root ignores only build products', async () => {
  writeFileSync(path.join(repo, '.gitignore'), 'dist/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-m', 'ignore');
  const clean = await completed({}, 'stopped');
  const dirty = await completed();
  const tracked = await completed();
  mkdirSync(path.join(clean.dir, 'dist'));
  writeFileSync(path.join(clean.dir, 'dist/file'), 'cache');
  writeFileSync(path.join(dirty.dir, 'new'), 'new');
  writeFileSync(path.join(tracked.dir, 'api/file'), 'edit');
  await sweep(ended + day - 1);
  assert.equal(ready(clean.id).terminalAt, ended);
  await sweep(ended + day);
  assert.equal(task(clean.id).worktree?.state, 'removed');
  assert.equal(git(repo, 'branch', '--list', clean.w.branch), '');
  await sweep(ended + 14 * day - 1);
  assert.ok(!ready(dirty.id).needsAttention);
  await sweep(ended + 14 * day);
  assert.ok(ready(dirty.id).needsAttention);
  assert.ok(ready(tracked.id).needsAttention);
});

test('HTTP preview binds ignored contents, task, revision, generation and tip; double cleanup conflicts', async t => {
  const { default: express } = await import('express');
  const { rozRouter } = await import('../roz.routes.js');
  const { id, w, dir, run } = await completed();
  const app = express();
  app.use(express.json(), (req, _res, next) => { Object.assign(req, { user: { id: 1 } }); next(); });
  app.use(rozRouter());
  app.use((error: { statusCode: number }, _req: import('express').Request, res: import('express').Response, _next: import('express').NextFunction) => {
    res.sendStatus(error.statusCode || 500);
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/tasks/' + id;
  const preview = async () => {
    const response = await fetch(url + '/worktree/cleanup');
    assert.equal(response.status, 200);
    return await response.json() as Record<string, unknown>;
  };
  const clean = (input: object) => fetch(url + '/commands', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'cleanWorktree', requestId: randomUUID(), ...input }) });
  writeFileSync(path.join(dir, '.gitignore'), 'ignored');
  writeFileSync(path.join(dir, 'ignored'), 'one');
  const first = await preview();
  writeFileSync(path.join(dir, 'ignored'), 'two');
  assert.equal((await clean(first)).status, 409);
  assert.equal((await clean({ ...first, generation: 2 })).status, 409);
  assert.equal((await clean({ ...first, revision: 0 })).status, 409);
  const next = await preview();
  git(dir, 'commit', '--allow-empty', '-m', 'new tip');
  assert.equal((await clean(next)).status, 409);
  const location = path.join(dir, 'api/file');
  rozDb.upsertOutputFile(id, run.id, null, null, location, 'modified');
  rozDb.upsertOutputFile(id, run.id, null, null, repo, 'modified');
  rozDb.insertArtifact(randomUUID(), id, run.id, null, null, 'kept', 'body');
  const final = await preview();
  const results = await Promise.all([clean(final), clean(final)]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal(task(id).worktree?.state, 'removed');
  assert.ok(git(repo, 'branch', '--list', w.branch));
  const response = await handleRozMcpJsonRpc(token, { id: 4, method: 'tools/call', params: { name: 'get_task', arguments: { taskId: id } } });
  const detail = JSON.parse((response.payload!.result!.content as { text: string }[])[0].text);
  assert.equal(detail.worktree.effectiveCwd, path.join(dir, 'api'));
  assert.equal(detail.worktree.reason, 'Worktree 已清理');
  assert.equal(detail.artifacts[0].title, 'kept');
  assert.equal(rozService.detail(1, id).files?.find(f => f.path === location)?.unavailable, 'Worktree 已清理');
  const child = await create({ dependsOn: [id] });
  assert.deepEqual(JSON.parse(queued(child.id).input).upstreamTasks[0].files, [{ path: repo, change: 'modified' }]);
});

test('retry keeps the complete queued input, old role and FIFO position', async () => {
  const { executeTaskCommand } = await import('../roz-actions.js');
  const { id } = await create({ worktreeBranch: 'missing' });
  const run = queued(id);
  const input = JSON.stringify({ ...JSON.parse(run.input), approvalQuestion: 'draft', humanReviewReply: true,
    upstreamTasks: [{ id: 'up' }], review: { action: 'request_changes', summary: 'fix' } });
  db.prepare('UPDATE roz_runs SET input=? WHERE id=?').run(input, run.id);
  rozWorker.start();
  await waitFor(() => task(id).worktree?.blockedRunId === run.id);
  await rozWorker.close();
  const command = { action: 'retryWorktree', revision: task(id).revision, blockedRunId: run.id, requestId: randomUUID() };
  await assert.rejects(executeTaskCommand(1, id, { ...command, blockedRunId: 'wrong' }));
  await assert.rejects(executeTaskCommand(2, id, command));
  await assert.rejects(executeTaskCommand(1, id, { ...command, revision: 0 }));
  git(repo, 'branch', 'missing');
  await executeTaskCommand(1, id, command);
  assert.equal(queued(id).id, run.id);
  assert.equal(queued(id).input, input);
  rozWorker.start();
  await waitFor(() => submitted(id));
  assert.equal(queued(id).id, run.id);
  assert.equal(ready(id).branch, 'missing');
});

test('external starting work stays until merged, local and tracking branches are never deleted', async () => {
  const bare = origin();
  git(repo, 'switch', '-c', 'external');
  const initial = commit(repo, 'valuable');
  git(repo, 'switch', 'develop');
  const external = await completed({ worktreeBranch: 'external' });
  const tracked = await completed({ worktreeBranch: 'feature/remote' });
  await sweep(ended + day);
  assert.equal(ready(external.id).baseSha, initial);
  assert.equal(task(tracked.id).worktree?.state, 'removed');
  assert.equal(git(repo, 'rev-parse', 'feature/remote'), git(bare, 'rev-parse', 'feature/remote'));
  git(repo, 'merge', '--ff-only', 'external');
  await sweep(ended + day);
  assert.equal(task(external.id).worktree?.state, 'removed');
  assert.equal(git(repo, 'rev-parse', 'external'), initial);
});

test('origin/HEAD fallback: a failed batch consumes its hour, ignores stale refs, then fetches only the baseline', async () => {
  const { worktreeCleanup } = await import('@/modules/worktrees/index.js');
  const bare = origin();
  git(repo, 'switch', '-c', 'topic');
  git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  git(repo, 'update-ref', 'refs/remotes/origin/develop', 'HEAD');
  const a = await completed();
  const b = await completed();
  assert.equal(a.w.baseline, 'develop');
  const tip = commit(a.dir, 'new work');
  git(repo, 'update-ref', 'refs/remotes/origin/develop', tip);
  git(bare, 'fetch', repo, 'refs/heads/' + a.w.branch + ':refs/heads/develop');
  git(bare, 'tag', 'unwanted', 'develop');
  git(repo, 'remote', 'set-url', 'origin', bare + '.offline');
  const fetches = mock.method(worktreeCleanup, 'refreshBaselines');
  await sweep();
  assert.equal(ready(a.id).branch, a.w.branch);
  git(repo, 'remote', 'set-url', 'origin', bare);
  await sweep(ended + 3599999);
  assert.equal(fetches.mock.callCount(), 1);
  assert.equal(ready(a.id).branch, a.w.branch);
  await sweep(ended + 3600000);
  assert.equal(fetches.mock.callCount(), 2);
  assert.deepEqual(fetches.mock.calls[1].arguments[1], ['develop']);
  assert.equal(task(a.id).worktree?.state, 'removed');
  assert.equal(ready(b.id).branch, b.w.branch);
  assert.equal(git(repo, 'tag'), '');
  assert.equal(git(bare, 'rev-parse', 'develop'), tip);
});

test('locked, nested, rebasing and mismatched worktrees survive both cleanup paths', async () => {
  const { previewCleanup } = await import('../roz-cleanup.js');
  const locked = await completed(), nested = await completed(), rebasing = await completed(), wrong = await completed();
  git(repo, 'worktree', 'lock', locked.dir);
  writeFileSync(path.join(repo, '.git/info/exclude'), 'nested/');
  git(nested.dir, 'init', 'nested');
  mkdirSync(path.join(git(rebasing.dir, 'rev-parse', '--absolute-git-dir'), 'rebase-merge'));
  git(wrong.dir, 'switch', '-c', 'wrong');
  await sweep(ended + day);
  for (const item of [locked, nested, rebasing, wrong]) {
    assert.ok(existsSync(item.dir));
    assert.equal(ready(item.id).baseSha, item.w.baseSha);
    await assert.rejects(previewCleanup(1, item.id), { statusCode: 409 });
  }
});

test('reply before cleanup invalidates preflight, including a manual confirmation', async () => {
  const { previewCleanup, cleanWorktree } = await import('../roz-cleanup.js');
  const { worktreeCleanup } = await import('@/modules/worktrees/index.js');
  const { id, dir } = await completed();
  const preview = await previewCleanup(1, id);
  const inspect = worktreeCleanup.inspect;
  mock.method(worktreeCleanup, 'inspect', async (...args: Parameters<typeof inspect>) => {
    const result = await inspect(...args);
    rozService.reply(1, id, { revision: task(id).revision, body: 'arrived first' });
    return result;
  });
  await sweep(ended + day);
  await assert.rejects(cleanWorktree(1, id, preview), { statusCode: 409 });
  assert.equal(ready(id).terminalAt, undefined);
  assert.ok(queued(id));
  assert.ok(existsSync(dir));
});

test('reply during removing queues once, both roles retire and completion preserves revision and summary', async () => {
  const { previewCleanup } = await import('../roz-cleanup.js');
  const { worktreeCleanup } = await import('@/modules/worktrees/index.js');
  const { id, run } = await completed();
  const reviewer = rozService.ensureRozSession(1, id, selection, false, undefined, 'reviewer');
  const original = worktreeCleanup.remove;
  let reply = '';
  mock.method(worktreeCleanup, 'remove', async (...args: Parameters<typeof original>) => {
    const revision = task(id).revision;
    assert.equal(task(id).worktree?.state, 'removing');
    assert.equal(rozDb.getRozSessionRuntimeAndLegacy(reviewer)?.legacyTools, 1);
    assert.equal(rozDb.getRozSessionRuntimeAndLegacy(run.rozSessionId)?.legacyTools, 1);
    assert.throws(() => rozService.change(1, id, { action: 'delete', revision }));
    await assert.rejects(previewCleanup(1, id), { statusCode: 409 });
    reply = rozService.reply(1, id, { revision, body: 'please continue' }).run!;
    assert.equal(queued(id), undefined);
    assert.equal(rozDb.claimQueuedRun(reply, '{}', 'x'), false);
    rozDb.updateTaskSummary(1, id, 'new summary', Date.now());
    await original(...args);
  });
  const before = task(id).revision;
  await sweep(ended + day);
  assert.ok(reply);
  assert.equal(queued(id).id, reply);
  assert.notEqual(queued(id).rozSessionId, run.rozSessionId);
  assert.equal(task(id).summary, 'new summary');
  assert.equal(task(id).revision, before + 1);
  assert.equal(task(id).worktree?.state, 'pending');
  rozWorker.start();
  await waitFor(() => submitted(id));
  assert.equal(ready(id).generation, 2);
});

test('restart reconciles complete, missing and partial registration without replaying destructive operations', async () => {
  const { recoverWorktrees } = await import('../roz-cleanup.js');
  const { worktreeCleanup } = await import('@/modules/worktrees/index.js');
  const keep = await completed(), gone = await completed(), partial = await completed(), lost = await completed(), adding = await completed();
  for (const { id, w } of [keep, gone, partial]) {
    rozDb.saveWorktree(1, id, { ...w, state: 'removing', operationId: randomUUID(), tip: w.baseSha });
  }
  rozDb.saveWorktree(1, adding.id, { ...adding.w, state: 'creating', branchOwned: false, operationId: randomUUID() });
  git(repo, 'worktree', 'remove', gone.dir);
  git(repo, 'worktree', 'remove', lost.dir);
  rmSync(partial.dir, { recursive: true });
  const remove = mock.method(worktreeCleanup, 'remove');
  await recoverWorktrees();
  assert.equal(remove.mock.callCount(), 0);
  assert.ok(!ready(keep.id).needsCheck);
  assert.equal(task(gone.id).worktree?.state, 'removed');
  assert.ok(git(repo, 'branch', '--list', gone.w.branch));
  assert.ok(ready(partial.id).needsCheck);
  assert.ok(ready(lost.id).needsCheck);
  assert.equal(task(adding.id).worktree?.state, 'creating');
  assert.ok(task(adding.id).worktree?.reason);
});

test('removed external task: confirmed missing branch can be replaced, never borrowing prior approval', async () => {
  const { executeTaskCommand } = await import('../roz-actions.js');
  origin();
  git(repo, 'branch', 'external');
  const { id } = await completed({ worktreeBranch: 'external' });
  await sweep(ended + day);
  git(repo, 'branch', '-D', 'external');
  rozService.reply(1, id, { revision: task(id).revision, body: 'continue' });
  const run = queued(id);
  const input = JSON.stringify({ ...JSON.parse(run.input), approvalQuestion: 'old draft', humanReviewReply: true,
    review: { action: 'approve_review', summary: 'old' }, upstreamTasks: [{ id: 'retained' }] });
  db.prepare('UPDATE roz_runs SET input=? WHERE id=?').run(input, run.id);
  rozWorker.start();
  await waitFor(() => task(id).worktree?.blockedRunId === run.id);
  await rozWorker.close();
  const blocked = task(id).worktree;
  assert.equal(blocked?.state, 'pending');
  assert.equal(blocked.canRebuild, true);
  const body = { action: 'rebuildWorktree', revision: task(id).revision, blockedRunId: run.id, requestId: randomUUID() };
  git(repo, 'branch', 'external');
  await assert.rejects(executeTaskCommand(1, id, body), { statusCode: 409 });
  git(repo, 'branch', '-D', 'external');
  const latest = commit(repo, 'latest');
  await executeTaskCommand(1, id, body);
  assert.equal(queued(id).id, run.id);
  const payload = JSON.parse(queued(id).input);
  assert.equal(payload.approvalQuestion, undefined);
  assert.equal(payload.humanReviewReply, undefined);
  assert.equal(payload.review, undefined);
  assert.equal(payload.upstreamTasks[0].id, 'retained');
  rozWorker.start();
  await waitFor(() => submitted(id));
  assert.equal(ready(id).branch, 'roz/' + id);
  assert.equal(ready(id).branchOwned, true);
  assert.equal(ready(id).baseSha, latest);
  await rozWorker.close();
  const first = queued(id);
  assert.equal(first.rozSessionId, run.rozSessionId);
  assert.ok(first.session);
  assert.ok(sessionControlDb.transition(first.submission, ['queued'], 'succeeded'));
  assert.ok(rozDb.settleActiveRun(first.id, 'succeeded', ''));
  rozDb.updateTaskReport(id, 'completed', 'first on rebuilt branch', Date.now());
  rozService.reply(1, id, { revision: task(id).revision, body: 'follow up' });
  assert.equal(queued(id).rozSessionId, first.rozSessionId);
  assert.deepEqual(rozDb.getRozSessionRuntimeAndLegacy(first.rozSessionId), { session: first.session, legacyTools: 0 });
});

test('missing external branch does not offer replacement from a missing baseline', async () => {
  git(repo, 'branch', 'external');
  const { id } = await completed({ worktreeBranch: 'external' });
  await sweep(ended + day);
  git(repo, 'branch', '-D', 'external');
  git(repo, 'branch', '-m', 'develop', 'renamed');
  rozService.reply(1, id, { revision: task(id).revision, body: 'continue' });
  const run = queued(id);
  rozWorker.start();
  await waitFor(() => task(id).worktree?.blockedRunId === run.id);
  await rozWorker.close();
  const blocked = task(id).worktree;
  assert.equal(blocked?.state, 'pending');
  assert.ok(!blocked.canRebuild);
  assert.match(blocked.reason ?? '', /基线/);
});

test('local-only replacement checks the baseline and refuses unknown or unreachable remotes', async () => {
  const { executeTaskCommand } = await import('../roz-actions.js');
  git(repo, 'branch', 'external');
  const { id } = await completed({ worktreeBranch: 'external' });
  await sweep(ended + day);
  git(repo, 'branch', '-D', 'external');
  rozService.reply(1, id, { revision: task(id).revision, body: 'continue locally' });
  const run = queued(id);
  rozWorker.start();
  await waitFor(() => task(id).worktree?.blockedRunId === run.id);
  await rozWorker.close();
  const blocked = task(id).worktree;
  assert.equal(blocked?.state, 'pending');
  assert.equal(blocked.canRebuild, true);
  const rebuild = () => executeTaskCommand(1, id, {
    action: 'rebuildWorktree', revision: task(id).revision, blockedRunId: run.id, requestId: randomUUID(),
  });
  git(repo, 'remote', 'add', 'other', repo + '.missing');
  await assert.rejects(rebuild(), { statusCode: 409 });
  git(repo, 'remote', 'rename', 'other', 'origin');
  await assert.rejects(rebuild(), { statusCode: 409 });
  git(repo, 'remote', 'remove', 'origin');
  git(repo, 'branch', '-m', 'develop', 'renamed');
  await assert.rejects(rebuild(), { statusCode: 409 });
  assert.equal(task(id).worktree?.blockedRunId, run.id);
  git(repo, 'branch', '-m', 'renamed', 'develop');
  const latest = commit(repo, 'latest local');
  await rebuild();
  assert.equal(queued(id).id, run.id);
  rozWorker.start();
  await waitFor(() => submitted(id));
  assert.equal(ready(id).branch, 'roz/' + id);
  assert.equal(ready(id).baseSha, latest);
  assert.equal(ready(id).branchOwned, true);
});

test('failed and interrupted are manual only; active, pending, deleted and background work fence cleanup', async () => {
  const { sessionsService } = await import('@/modules/providers/index.js');
  const { previewCleanup, cleanWorktree } = await import('../roz-cleanup.js');
  const failed = await completed({}, 'failed'), interrupted = await completed({}, 'interrupted');
  const active = await completed(), removed = await completed(), pending = await completed(), background = await completed();
  db.prepare("UPDATE roz_runs SET state='active' WHERE id=?").run(active.run.id);
  rozService.change(1, removed.id, { action: 'delete', revision: task(removed.id).revision });
  for (const item of [pending, background]) {
    sessionsDb.createAppSession(item.id, 'pi', item.dir);
    rozDb.attachRuntimeSession(item.run.rozSessionId, item.id);
  }
  sessionControlDb.insert({ submissionId: pending.id, sessionId: pending.id, userId: 1, content: 'new', options: {},
    state: 'queued', result: [], error: null, createdAt: now, updatedAt: now });
  mock.method(sessionsService, 'listRunningSessions', async () => [{ sessionId: background.id }]);
  await sweep(ended + day);
  for (const item of [active, removed, pending, background]) {
    await assert.rejects(previewCleanup(1, item.id), { statusCode: 409 });
    assert.ok(existsSync(item.dir));
  }
  for (const item of [failed, interrupted]) {
    writeFileSync(path.join(item.dir, 'local'), 'modified');
    const check = await previewCleanup(1, item.id);
    assert.equal(check.dirty, true);
    await cleanWorktree(1, item.id, check);
    assert.equal(task(item.id).worktree?.state, 'removed');
    assert.ok(git(repo, 'branch', '--list', item.w.branch));
  }
});

test('a changed branch tip after removal defeats conditional deletion', async () => {
  const { worktreeCleanup } = await import('@/modules/worktrees/index.js');
  const first = await completed();
  const changed = commit(repo, 'new tip');
  const original = worktreeCleanup.remove;
  mock.method(worktreeCleanup, 'remove', async (...args: Parameters<typeof original>) => {
    await original(...args);
    git(repo, 'update-ref', 'refs/heads/' + first.w.branch, changed);
  });
  await sweep(ended + day);
  assert.equal(task(first.id).worktree?.state, 'removed');
  assert.equal(git(repo, 'rev-parse', first.w.branch), changed);
});

test('restored local branch wins without resetting its start, even if an external user recreated the name', async () => {
  const { id, w } = await completed({ worktreeBranch: 'mine', worktreeBranchMode: 'create' });
  await sweep(ended + day);
  assert.equal(task(id).worktree?.state, 'removed');
  const newer = commit(repo, 'other branch owner');
  git(repo, 'branch', w.branch);
  rozService.reply(1, id, { revision: task(id).revision, body: 'continue' });
  rozWorker.start();
  await waitFor(() => submitted(id));
  assert.equal(ready(id).branchOwned, false);
  assert.equal(ready(id).baseSha, w.baseSha);
  assert.equal(git(w.worktreePath, 'rev-parse', 'HEAD'), newer);
});

test('no deletion when Squash evidence disappears at final verification or branch deletion', async () => {
  const { worktreeCleanup } = await import('@/modules/worktrees/index.js');
  const { id, dir, w } = await completed();
  commit(dir, 'delta');
  git(repo, 'merge', '--squash', w.branch);
  git(repo, 'commit', '-m', 'squashed');
  const original = worktreeCleanup.mergedIntoBaseline;
  let calls = 0;
  const hook = mock.method(worktreeCleanup, 'mergedIntoBaseline', async (...args: Parameters<typeof original>) => {
    if (++calls === 2) git(repo, 'revert', '--no-edit', 'HEAD');
    return original(...args);
  });
  await sweep();
  assert.ok(existsSync(dir));
  assert.equal(ready(id).branch, w.branch);
  hook.mock.restore();
  git(repo, 'revert', '--no-edit', 'HEAD');
  const remove = worktreeCleanup.remove;
  mock.method(worktreeCleanup, 'remove', async (...args: Parameters<typeof remove>) => {
    await remove(...args);
    git(repo, 'revert', '--no-edit', 'HEAD');
  });
  await sweep();
  assert.equal(task(id).worktree?.state, 'removed');
  assert.ok(git(repo, 'branch', '--list', w.branch));
});

test('remote timeouts are silent, bounded to two concurrent repositories and never use stale tracking refs', async () => {
  const { worktreeCleanup } = await import('@/modules/worktrees/index.js');
  const original = repo;
  const items = [];
  for (let index = 0; index < 3; index++) {
    repo = path.join(root, randomUUID());
    git(original, 'clone', original, repo);
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'config', 'user.email', 'test@example.org');
    const item = await completed();
    items.push(item);
    git(repo, 'update-ref', 'refs/remotes/origin/develop', commit(item.dir, 'work'));
  }
  let active = 0, peak = 0;
  const fetches = mock.method(worktreeCleanup, 'refreshBaselines', async () => {
    peak = Math.max(peak, ++active);
    await delay(400);
    active--;
    throw new Error('timeout');
  });
  await sweep();
  assert.equal(peak, 2);
  assert.equal(fetches.mock.callCount(), 3);
  for (const item of items) assert.equal(ready(item.id).branch, item.w.branch);
});

test('empty gitlinks like plugins/starter allow Squash cleanup; files hidden under a gitlink do not', async () => {
  git(repo, 'update-index', '--add', '--cacheinfo', '160000,' + git(repo, 'rev-parse', 'HEAD') + ',plugins/starter');
  git(repo, 'config', '-f', '.gitmodules', 'submodule.starter.path', 'plugins/starter');
  git(repo, 'config', '-f', '.gitmodules', 'submodule.starter.url', 'https://example.invalid/starter.git');
  git(repo, 'add', '.gitmodules');
  git(repo, 'commit', '-m', 'uninitialized submodule');
  const safe = await completed(), unsafe = await completed();
  writeFileSync(path.join(unsafe.dir, 'plugins/starter/local'), 'not a build product');
  commit(safe.dir, 'squashed');
  git(repo, 'merge', '--squash', safe.w.branch);
  git(repo, 'commit', '-m', 'squash on develop');
  await sweep(ended + day);
  assert.equal(task(safe.id).worktree?.state, 'removed');
  assert.equal(git(repo, 'branch', '--list', safe.w.branch), '');
  assert.equal(ready(unsafe.id).branch, unsafe.w.branch);
  assert.ok(existsSync(path.join(unsafe.dir, 'plugins/starter/local')));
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
