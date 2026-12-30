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

import type { RozPresence, RozTaskDiff, RozTaskDiffFile } from '../../../../shared/roz.js';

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
  const get = (id: string, owner = '1', query = '') => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/roz/tasks/${id}/diff${query}`, { headers: { owner } });
  const read = async (id: string, query = '') => {
    const res = await get(id, '1', query);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return await res.json() as RozTaskDiff;
  };
  const fileQuery = (path: string, last = false) => '/file?path=' + encodeURIComponent(path) + (last ? '&scope=last_commit' : '');
  const file = async (id: string, path: string, last = false) => {
    const res = await get(id, '1', fileQuery(path, last));
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return await res.json() as RozTaskDiffFile;
  };
  await t.test('file reads require ownership, a single canonical path and an allowed scope', async () => {
    assert.equal((await get(task, '2', fileQuery('file'))).status, 404);
    for (const path of ['', '/etc/passwd', '../private', 'sub/../file', './file', 'a//b', '.git/config', 'a\0b'])
      assert.equal((await get('repo', '1', fileQuery(path))).status, 400, path);
    for (const query of ['/file', '/file?path=file&path=x', '/file?path=file&ref=HEAD', '/file?path=file&scope=head',
      '/file?path=file&scope=last_commit&scope=last_commit'])
      assert.equal((await get('repo', '1', query)).status, 400, query);
  });
  await t.test('reads literal changed paths only, bounded and without symlink traversal or filters', async () => {
    assert.deepEqual((await file(task, '-new [1].ts')).lines, ['unstaged']);
    assert.deepEqual((await file(task, 'untracked')).lines, ['hello']);
    assert.deepEqual((await file('repo', 'file')).lines, ['main only']);
    assert.equal(existsSync(join(repo, 'ran-filter')), false);
    const binary = await file('repo', 'bin');
    assert.ok(binary.binary);
    assert.deepEqual(binary.lines, []);
    assert.ok((await file('repo', 'big')).truncated);
    symlinkSync(home, join(repo, 'dirlink'));
    for (const name of ['link', 'dirlink/private', '*', ':(glob)*', 'sub'])
      assert.equal((await get('repo', '1', fileQuery(name))).status, 404, name);
    writeFileSync(join(repo, '.gitignore'), 'secret\n');
    writeFileSync(join(repo, 'secret'), 'ignored');
    assert.equal((await get('repo', '1', fileQuery('secret'))).status, 404);
  });
  await t.test('without files a delivery needs a worktree or two different recorded commits, not just cwd', async () => {
    const { taskEvents } = await import('../roz-events.js');
    db.exec(`INSERT INTO roz_timeline_entries(owner,subject_task_id,entry_kind,role,body) VALUES
      (1,'${task}','task_event','delivery','Worktree'),
      (1,'repo','task_event','question','Question'),
      (1,'repo','task_event','delivery','Delivery')`);
    const candidates = () => taskEvents(1, 0).map(event => event.diffCandidate);
    assert.deepEqual(candidates(), [1, 1, 0]);
    const record = db.prepare("UPDATE roz_tasks SET git_base_sha=?,git_head_sha=? WHERE id='repo'");
    for (const [base, head] of [[baseSha, null], [null, baseSha], ['', baseSha], [baseSha, ''], [baseSha, baseSha]]) {
      record.run(base, head);
      assert.equal(candidates().at(-1), 0);
    }
    record.run(baseSha, 'b'.repeat(40));
    assert.equal(candidates().at(-1), 1);
    record.run(null, null);
  });
  await t.test('only files in the task checkout count toward this delivery, including from a nested cwd', async () => {
    const { taskEvents } = await import('../roz-events.js');
    const { rozDb } = await import('@/modules/database/index.js');
    const root = join(home, 'project');
    const sub = join(root, 'sub');
    mkdirSync(sub, { recursive: true });
    git(root, 'init', '-q', '-b', 'main');
    const file = join(root, 'file');
    writeFileSync(file, 'before');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'initial');
    const sha = git(root, 'rev-parse', 'HEAD');
    insert.run('nested', sub, null);
    db.prepare("UPDATE roz_tasks SET git_base_sha=?,git_head_sha=? WHERE id='nested'").run(sha, sha);
    const preview = join(home, 'project-preview', 'preview.html');
    mkdirSync(join(home, 'project-preview'));
    writeFileSync(preview, 'preview');
    const delivery = (id: string, ...paths: string[]) => {
      const entry = db.prepare(`INSERT INTO roz_timeline_entries(owner,subject_task_id,entry_kind,role,body)
        VALUES (1,?,'task_event','delivery','Files')`).run(id);
      const eventId = Number(entry.lastInsertRowid);
      for (const path of paths) rozDb.upsertOutputFile(id, '', null, eventId, path, 'created');
      return eventId;
    };
    const first = delivery('nested', preview);
    const events = () => taskEvents(1, first - 1);
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.equal(events()[0].diffCandidate, 0);
    assert.equal(events()[0].files?.[0].path, preview);
    assert.ok(!('cwd' in events()[0]));
    writeFileSync(file, 'after');
    delivery('nested', preview, file);
    delivery('plain', preview);
    symlinkSync(join(home, 'project-preview'), join(root, 'previews'));
    delivery('nested', join(root, 'previews', 'preview.html'), join(root, 'missing'));
    assert.deepEqual(events().map(event => event.diffCandidate), [0, 1, 0, 0]);
    db.prepare("UPDATE roz_tasks SET git_head_sha=? WHERE id='nested'").run('b'.repeat(40));
    assert.equal(events()[0].diffCandidate, 1);
  });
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
  const history = join(home, 'history');
  mkdirSync(history);
  git(history, 'init', '-q', '-b', 'main');
  const commit = (cwd: string, name: string) => {
    writeFileSync(join(cwd, name), name + '\n');
    git(cwd, 'add', name);
    git(cwd, 'commit', '-qm', name);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  await t.test('worktree diff uses the closest common ancestor, not the first available ref', async sub => {
    const root = mkdtempSync(join(home, 'baselines-'));
    const id = randomUUID();
    const checkout = join(home, 'roz-worktrees', id);
    git(root, 'init', '-q', '-b', 'master');
    const old = commit(root, 'old');
    git(root, 'switch', '-qc', 'develop');
    const fork = commit(root, 'upstream');
    git(root, 'remote', 'add', 'origin', root);
    git(root, 'update-ref', 'refs/remotes/origin/master', fork);
    git(root, 'update-ref', 'refs/remotes/origin/develop', old);
    git(root, 'worktree', 'add', '-q', '-b', 'task', checkout, 'origin/master');
    const tip = commit(checkout, 'change');
    const info = { ...binding, repoRoot: root, commonDir: join(root, '.git'), worktreePath: checkout, baseSha: fork };
    insert.run(id, root, JSON.stringify(info));
    const compare = async (baseline: string, base = fork) => {
      db.prepare('UPDATE roz_tasks SET worktree=? WHERE id=?').run(JSON.stringify({ ...info, baseline, baseSha: base }), id);
      const diff = await read(id);
      assert.equal(diff.status, 'ok');
      return [diff.base, diff.baseline, diff.files.map(file => file.path)];
    };
    await sub.test('excludes upstream history when local master lags origin/master', async () => {
      assert.deepEqual(await compare('master'), [fork, 'origin/master', ['change']]);
    });
    await sub.test('prefers local develop when ahead of origin/develop or tied with it', async () => {
      assert.deepEqual(await compare('develop'), [fork, 'develop', ['change']]);
      git(root, 'update-ref', 'refs/remotes/origin/develop', fork);
      assert.deepEqual(await compare('develop'), [fork, 'develop', ['change']]);
    });
    await sub.test('does not label the recorded start with a missing or stale branch', async () => {
      assert.deepEqual(await compare('missing'), [fork, undefined, ['change']]);
      git(root, 'branch', 'stale', old);
      git(root, 'update-ref', 'refs/remotes/origin/stale', old);
      assert.deepEqual(await compare('stale'), [fork, undefined, ['change']]);
    });
    await sub.test('ignores unrelated local history and allows a merged task to have an empty diff', async () => {
      const orphan = git(root, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated');
      git(root, 'branch', 'other', orphan);
      const merged = git(root, 'commit-tree', `${tip}^{tree}`, '-p', fork, '-p', tip, '-m', 'merged');
      git(root, 'update-ref', 'refs/remotes/origin/other', merged);
      assert.deepEqual(await compare('other'), [tip, 'origin/other', []]);
    });
    await sub.test('compares independent merge parents by commit count, then label priority', async () => {
      git(root, 'switch', '-qc', 'side', old);
      const side = commit(root, 'side-one');
      const longer = commit(root, 'side-two');
      git(checkout, 'merge', '-q', '--no-edit', 'side');
      git(root, 'update-ref', 'refs/remotes/origin/develop', longer);
      assert.deepEqual(await compare('develop', old), [longer, 'origin/develop', ['change', 'upstream']]);
      git(root, 'update-ref', 'refs/remotes/origin/develop', side);
      assert.deepEqual(await compare('develop', old), [fork, 'develop', ['change', 'side-one', 'side-two']]);
    });
    await sub.test('ignores leftover tracking refs without an origin remote', async () => {
      git(root, 'config', '--remove-section', 'remote.origin');
      git(root, 'update-ref', 'refs/remotes/origin/master', 'task');
      assert.deepEqual(await compare('master'), [fork, undefined, ['change', 'side-one', 'side-two']]);
    });
  });
  const start = commit(history, 'initial');
  insert.run('old', history, null);
  const last = '?scope=last_commit';
  await t.test('rejects refs, paths, repeated and unknown scopes, and scopes access to the owner', async () => {
    assert.equal((await get('old', '2', last)).status, 404);
    for (const query of ['?scope=HEAD~2', '?scope=', last + '&scope=last_commit', '?path=..', last + '&ref=main'])
      assert.equal((await get('old', '1', query)).status, 400, query);
  });
  await t.test('a root commit has no parent to compare', async () => {
    assert.equal((await read('old', last)).status, 'no_parent');
  });
  const end = commit(history, 'task-file');
  await t.test('clean legacy checkout offers a separate first-parent comparison', async () => {
    const clean = await read('old');
    assert.equal(clean.mode, 'workspace');
    assert.equal(clean.head, end);
    assert.deepEqual(clean.files, []);
    const diff = await read('old', last);
    assert.equal(diff.mode, 'last_commit');
    assert.equal(diff.base, start);
    assert.equal(diff.head, end);
    assert.deepEqual(diff.files.map(f => f.path), ['task-file']);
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

  const record = db.prepare('UPDATE roz_tasks SET git_base_sha=?, git_head_sha=?, status=? WHERE id=?');
  await t.test('pins both commit scopes, reads deletions from base and caps bytes and complete lines', async () => {
    const root = mkdtempSync(join(home, 'files-'));
    git(root, 'init', '-q', '-b', 'main');
    const base = commit(root, 'keep');
    git(root, 'rm', '-q', 'keep');
    writeFileSync(join(root, 'added'), 'first\n\nlast');
    writeFileSync(join(root, 'many'), 'line\n'.repeat(10_000));
    writeFileSync(join(root, 'huge'), 'first\n' + 'x'.repeat(3_000_000));
    writeFileSync(join(root, 'binary'), Buffer.from([0, 255]));
    writeFileSync(join(root, 'nonutf8'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'changed');
    const tip = git(root, 'rev-parse', 'HEAD');
    insert.run('files', root, null);
    record.run(base, tip, 'completed', 'files');
    writeFileSync(join(root, 'added'), 'workspace');
    writeFileSync(join(root, 'keep'), 'recreated');
    assert.deepEqual((await file('files', 'added', true)).lines, ['first', '', 'last']);
    assert.deepEqual((await file('files', 'keep', true)).lines, ['keep']);
    commit(root, 'later');
    assert.deepEqual((await file('files', 'added')).lines, ['first', '', 'last']);
    assert.deepEqual((await file('files', 'keep')).lines, ['keep']);
    assert.equal((await get('files', '1', fileQuery('added', true))).status, 404);
    assert.equal((await get('files', '1', fileQuery('later'))).status, 404);
    assert.equal((await file('files', 'binary')).binary, true);
    assert.equal((await file('files', 'nonutf8')).binary, true);
    const many = await file('files', 'many');
    assert.ok(many.truncated && many.lines.length > 0 && many.lines.length < 10_000);
    const huge = await file('files', 'huge');
    assert.ok(huge.truncated);
    assert.deepEqual(huge.lines, ['first']);
    rmSync(join(root, 'later'));
    record.run(null, null, 'running', 'files');
    assert.deepEqual((await file('files', 'later')).lines, ['later']);
  });
  await t.test('reports the tail length without adding file contents to the default patch', async () => {
    const root = mkdtempSync(join(home, 'tails-'));
    git(root, 'init', '-q', '-b', 'main');
    const name = 'line [1].ts';
    const lines = Array.from({ length: 25 }, (_, i) => String(i + 1));
    writeFileSync(join(root, name), lines.join('\n'));
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'base');
    insert.run('tails', root, null);
    lines[6] = 'modified';
    writeFileSync(join(root, name), lines.join('\n'));
    git(root, 'commit', '-qam', 'tip');
    writeFileSync(join(root, name), lines.slice(0, 10).join('\n') + '\n');
    const last = (await read('tails', '?scope=last_commit')).files[0];
    assert.equal(last.newLines, 25);
    assert.doesNotMatch(last.patch, /\n 11\n/);
    assert.deepEqual((await file('tails', name, true)).lines, lines);
    writeFileSync(join(root, name), ['added', ...lines].join('\n'));
    assert.equal((await read('tails')).files[0].newLines, 26);
  });
  await t.test('a task with no commits excludes later commits but still shows pending files', async () => {
    record.run(start, start, 'completed', 'old');
    const clean = await read('old');
    assert.equal(clean.mode, 'workspace');
    assert.deepEqual(clean.files, []);
    assert.equal(clean.base, end);
    assert.equal(clean.head, end);
    const pending = join(history, 'local-only');
    writeFileSync(pending, 'pending\n');
    try {
      assert.deepEqual((await read('old')).files.map(f => f.path), ['local-only']);
    } finally {
      rmSync(pending);
    }
  });
  await t.test('completed ranges exclude even staged and untracked work; live ranges include both', async () => {
    writeFileSync(join(history, 'pending'), 'pending\n');
    git(history, 'add', 'pending');
    writeFileSync(join(history, 'new'), 'new\n');
    record.run(start, null, 'running', 'old');
    assert.deepEqual((await read('old')).files.map(f => f.path), ['pending', 'task-file', 'new']);
    record.run(start, end, 'completed', 'old');
    const fixed = await read('old');
    assert.equal(fixed.mode, 'task');
    assert.deepEqual(fixed.files.map(f => f.path), ['task-file']);
    record.run(start, end, 'running', 'old');
    const live = await read('old');
    assert.equal(live.mode, 'workspace');
    assert.equal(live.base, start);
    assert.deepEqual(live.files.map(f => f.path), ['pending', 'task-file', 'new']);
    record.run(end, end, 'completed', 'old');
    assert.deepEqual((await read('old')).files.map(f => f.path), ['pending', 'new']);
    commit(history, 'unrelated');
    for (const status of ['running', 'completed']) {
      record.run(start, end, status, 'old');
      assert.deepEqual(await read('old'), fixed);
    }
  });
  await t.test('removed checkout reads only verified objects, never source changes', async () => {
    const tip = git(repo, 'rev-parse', 'task');
    record.run(baseSha, tip, 'completed', task);
    const diff = await read(task);
    assert.equal(diff.mode, 'cleaned_worktree');
    assert.equal(diff.base, baseSha);
    assert.equal(diff.head, tip);
    assert.deepEqual(diff.files.map(f => f.path), ['file']);
    assert.match(diff.files[0].patch, /\+committed/);
    assert.deepEqual((await file(task, 'file')).lines, ['committed']);
    assert.equal((await get(task, '1', fileQuery('file', true))).status, 404);
    assert.equal((await get(task, '1', fileQuery('big'))).status, 404);
    db.prepare('UPDATE roz_tasks SET worktree=? WHERE id=?').run(JSON.stringify({ ...binding, state: 'removed' }), task);
    assert.deepEqual(await read(task), diff);
    for (const invalid of [baseSha, 'a'.repeat(40), 'HEAD', git(repo, 'rev-parse', 'HEAD:file')]) {
      record.run(baseSha, invalid, 'completed', task);
      assert.equal((await read(task)).status, 'worktree_cleaned');
    }
  });

  const { rozService } = await import('../roz.service.js');
  const { rozWorker } = await import('../roz-worker.js');
  const { planTaskWorktree } = await import('../roz-paths.js');
  const { handleRozMcpJsonRpc } = await import('../roz-mcp.js');
  const { findActiveRozContext, sessionControlDb, rozDb } = await import('@/modules/database/index.js');
  const { providerModelsService, providerTokenUsageService, sessionsService } = await import('@/modules/providers/index.js');
  t.mock.method(providerModelsService, 'getProviderModels', async () => ({ DEFAULT: 'test', OPTIONS: [{ value: 'test', label: 'Test' }] }));
  t.mock.method(sessionsService, 'listRunningSessions', async () => []);
  t.mock.method(providerTokenUsageService, 'getSessionTokenUsage', async () => null);
  rozService.settings(1);
  for (const worktree of [false, true]) {
    await t.test(`executor records HEAD before enqueue and on delivery (worktree=${worktree})`, async sub => {
      const cwd = mkdtempSync(join(home, 'execution-'));
      git(cwd, 'init', '-q', '-b', 'main');
      const base = commit(cwd, 'first');
      const args = { title: 'Diff', requirement: 'Work', criteria: 'Done', requiresApproval: false, cwd, worktree };
      const { id } = rozService.create(1, { provider: 'pi', model: 'test', permissionMode: 'default', effort: '' },
        args, null, await planTaskWorktree(args, cwd));
      const current = () => rozService.task(1, id);
      rozWorker.start();
      sub.after(() => rozWorker.close());
      const run = () => rozDb.listEligibleRuns().find(r => r.task === id);
      await sub.waitFor(() => assert.ok(run()?.submission || ['failed', 'waiting'].includes(current().status)), { timeout: 8000 });
      assert.ok(run()?.submission, JSON.stringify(rozService.detail(1, id).runs));
      const active = run()!;
      assert.equal(current().gitBaseSha, base);
      const target = worktree ? join(home, 'roz-worktrees', id) : cwd;
      sessionControlDb.transition(active.submission, ['queued'], 'running');
      const { capability } = findActiveRozContext(target, active.session, active.submission)!;
      const head = commit(target, 'change');
      const response = await handleRozMcpJsonRpc(capability, { id: 1, method: 'tools/call', params: {
        name: 'deliver_result', arguments: { eventKey: 'done', summary: 'Done' },
      } });
      assert.ok(!response.payload?.result?.isError, JSON.stringify(response.payload));
      assert.equal(current().gitHeadSha, head);
      assert.equal(current().gitBaseSha, base);
      if (!worktree) commit(target, 'after-delivery');
      sessionControlDb.transition(active.submission, ['running'], 'succeeded');
      await sub.waitFor(() => assert.equal(run(), undefined), { timeout: 5000 });
      assert.equal(current().gitHeadSha, head);
      if (worktree) return;
      assert.deepEqual((await read(id)).files.map(f => f.path), ['change']);

      // A follow-up that exits without delivery still records its endpoint, not a new base.
      rozService.reply(1, id, { revision: current().revision, body: 'Continue' });
      await sub.waitFor(() => assert.ok(run()?.submission), { timeout: 8000 });
      assert.equal(current().gitBaseSha, base);
      const next = run()!;
      sessionControlDb.transition(next.submission, ['queued'], 'running');
      const latest = commit(target, 'follow-up');
      sessionControlDb.transition(next.submission, ['running'], 'failed');
      await sub.waitFor(() => assert.equal(current().gitHeadSha, latest), { timeout: 5000 });
    });
  }
});
