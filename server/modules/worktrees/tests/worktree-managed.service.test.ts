import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { rozWorktreeRoot } from '@/modules/database/index.js';

import { runGitCommand } from '../services/worktree-git.service.js';
import { listWorktrees } from '../services/worktree-list.service.js';
import { mergeWorktree } from '../services/worktree-merge.service.js';
import { openWorktreeAsProject } from '../services/worktree-open.service.js';
import { removeWorktree } from '../services/worktree-remove.service.js';

test('ordinary operations cannot inspect or mutate Roz registrations through aliases or alternate DB paths', async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'managed-树-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.HOME = root;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const db = path.join(root, 'data/auth.db');
  mkdirSync(path.dirname(db));
  writeFileSync(db, '');
  process.env.DATABASE_PATH = path.join(root, 'alias.db');
  symlinkSync(db, process.env.DATABASE_PATH);
  const managed = path.join(root, 'data/roz-worktrees');
  assert.equal(rozWorktreeRoot(), managed);
  const projectPath = path.join(root, 'repo');
  mkdirSync(projectPath);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: projectPath, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'base');
  const checkout = path.join(managed, 'task');
  const sibling = path.join(managed + '-other', 'task');
  git('worktree', 'add', '-b', 'task', checkout);
  git('worktree', 'add', '-b', 'ordinary', sibling);
  const alias = path.join(root, 'alias');
  symlinkSync(checkout, alias);
  const runGit = runGitCommand;
  const list = await listWorktrees({ projectPath }, { runGit, getProjectByPath: () => null });
  assert.deepEqual(list.worktrees.map(entry => entry.path), [projectPath, sibling]);
  const unexpected = (): never => { throw new Error('unexpected project or cleanup operation'); };
  const projects = { getProjectByPath: unexpected, archiveProject: unexpected, createProject: unexpected, restoreProject: unexpected };
  for (const worktreePath of [checkout, alias, checkout.replace(/^\/private\/var\//, '/var/')]) {
    const input = { projectPath, worktreePath };
    const denied = { code: 'ROZ_WORKTREE_MANAGED' };
    await assert.rejects(openWorktreeAsProject(input, { runGit, projects }), denied);
    await assert.rejects(mergeWorktree(input, { runGit, removeWorktree: unexpected }), denied);
    await assert.rejects(removeWorktree({ ...input, force: true, deleteBranch: true }, { runGit, projects }), denied);
  }
  assert.ok(existsSync(checkout));
});
