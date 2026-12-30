import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import express from 'express';

import type { RozPresence, RozTaskDiff } from '../../../../shared/roz.js';

test('Web task diff is scoped, read-only and includes the complete task checkout', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'roz-diff-')));
  const previous = process.cwd();
  process.chdir(home);
  process.env.HOME = home;
  process.env.DATABASE_PATH = ':memory:';
  const { getConnection, initializeDatabase, closeConnection } = await import('@/modules/database/index.js');
  await initializeDatabase();
  t.after(() => { closeConnection(); process.chdir(previous); rmSync(home, { recursive: true, force: true }); });
  const db = getConnection();
  assert.equal(db.name, ':memory:');
  db.exec("INSERT INTO users(username,password_hash) VALUES ('one','x'), ('two','x')");
  const repo = join(home, 'repo');
  const task = randomUUID();
  const work = join(home, 'roz-worktrees', task);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.org', ...args], { cwd, encoding: 'utf8' }).trim();
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'file'), 'old\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const baseSha = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-q', '-b', 'task', work);
  const binding = { repoRoot: repo, commonDir: join(repo,'.git'), worktreePath: work, relativeDir: '', branch: 'task',
    branchMode: 'create', branchOwned: true, generation: 1, state: 'ready', baseSha, baseline: 'main' };
  writeFileSync(join(work, 'file'), 'committed\n');
  git(work, 'commit', '-qam', 'task change');
  writeFileSync(join(work, '-new [1].ts'), 'staged\n');
  git(work, 'add', '.');
  writeFileSync(join(work, '-new [1].ts'), 'unstaged\n');
  writeFileSync(join(work, 'untracked'), 'hello\n');
  mkdirSync(join(repo, 'sub'));
  writeFileSync(join(repo, 'file'), 'main only\n');
  git(repo, 'config', 'filter.custom.clean', 'touch ran-filter && cat');
  writeFileSync(join(repo, '.gitattributes'), 'file filter=custom\n');
  writeFileSync(join(repo, 'bin'), Buffer.from([0,1,2]));
  writeFileSync(join(repo, 'big'), 'x'.repeat(2_000_000));
  writeFileSync(join(home, 'private'), 'outside secret');
  symlinkSync(join(home, 'private'), join(repo, 'link'));
  const insert = db.prepare(`INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,cwd,status,worktree)
    VALUES (?,1,'Test','','',0,'m',10,?,'completed',?)`);
  insert.run(task, repo, JSON.stringify(binding));
  insert.run('gone', repo, JSON.stringify({ ...binding, state: 'removed' }));
  insert.run('repo', join(repo, 'sub'), null);
  insert.run('plain', home, null);
  const { rozRouter } = await import('../roz.routes.js');
  const app = express();
  app.use('/api/roz', (req, _res, next) => {
    if (req.headers.owner) Object.assign(req, { user: { id: Number(req.headers.owner) } });
    next();
  }, rozRouter());
  app.use((error: { statusCode: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.sendStatus(error.statusCode || 500));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const get = (id: string, owner = '1') => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/roz/tasks/${id}/diff`, { headers: { owner } });
  const read = async (id: string) => {
    const res = await get(id);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return await res.json() as RozTaskDiff;
  };
  await t.test('presence groups only current, owned questions and failures', async () => {
    db.exec(`UPDATE roz_tasks SET status='waiting',approval=1 WHERE id IN ('${task}','repo');
      UPDATE roz_tasks SET status='failed' WHERE id='plain';
      INSERT INTO roz_interactions(id,owner,task_id,prompt,payload_json) VALUES
        ('d',1,'${task}','Review','{"form":{"purpose":"draft"}}'), ('q',1,'repo','Ask','{"form":{"purpose":"clarify"}}');
      INSERT INTO roz_timeline_entries(owner,subject_task_id,entry_kind,role,body) VALUES
        (1,'plain','task_event','issue','Failure');`);
    const presence = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/roz/presence`, { headers: { owner: '1' } });
    const { needsInput } = await presence.json() as RozPresence;
    assert.ok(needsInput);
    assert.deepEqual(needsInput.map(row => row.kind).sort(), ['draft','issue','question']);
    assert.ok(needsInput.find(row => row.taskId === 'plain')?.eventId);
  });
  await t.test('bounds tracked patch output while preserving the file list', async () => {
    writeFileSync(join(repo, 'a-large'), '1234\n'.repeat(450_000));
    git(repo, 'add', 'a-large');
    const diff = await read('repo');
    assert.ok(diff.truncated);
    assert.ok(diff.files.find(file => file.path === 'a-large')?.truncated);
    assert.ok(diff.files.some(file => file.path === 'file'));
    git(repo, 'reset', '-q', '--', 'a-large');
    rmSync(join(repo, 'a-large'));
  });
  const changes = () => db.prepare('SELECT total_changes()').pluck().get();
  const initial = changes();
  const index = readFileSync(join(repo,'.git/index'));
  await t.test('requires login and refuses other owners', async () => {
    assert.equal((await get(task,'')).status, 401);
    assert.equal((await get(task,'2')).status, 404);
  });
  await t.test('uses the merge base plus staged, unstaged and new files, not the source repo', async () => {
    const diff = await read(task);
    assert.equal(diff.base, baseSha);
    assert.equal(diff.branch, 'task');
    assert.deepEqual(diff.files.map(f => f.path), ['-new [1].ts', 'file', 'untracked']);
    assert.match(diff.files[0].patch, /\+unstaged/);
    assert.match(diff.files[1].patch, /\+committed/);
    assert.match(diff.files[2].patch, /\+hello/);
  });
  await t.test('resolves a nested cwd, skips filters, limits large files and never follows links', async () => {
    const diff = await read('repo');
    assert.match(diff.files.find(f => f.path === 'file')!.patch, /\+main only/);
    assert.ok(diff.files.find(f => f.path === 'bin')?.binary);
    assert.ok(diff.files.find(f => f.path === 'big')?.truncated);
    assert.doesNotMatch(JSON.stringify(diff), /outside secret/);
    assert.equal(existsSync(join(repo, 'ran-filter')), false);
    assert.deepEqual(readFileSync(join(repo,'.git/index')), index);
  });
  await t.test('never falls back to source for removed or missing worktrees', async () => {
    assert.equal((await read('gone')).status, 'worktree_cleaned');
    rmSync(work, { recursive: true });
    assert.equal((await read(task)).status, 'worktree_cleaned');
    assert.equal((await read('plain')).status, 'not_git_repo');
  });
  assert.equal(changes(), initial);
});
