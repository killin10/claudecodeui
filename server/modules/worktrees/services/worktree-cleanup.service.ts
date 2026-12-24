import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, realpathSync } from 'node:fs';
import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';

import { canonicalFuturePath, type RozWorktree } from '@/shared/index.js';

import { mergedIntoBaseline, refreshBaselines } from './worktree-baseline.service.js';
import { assertBranchAvailable } from './worktree-create.service.js';
import { listWorktreePorcelainEntries, managedGit as git, runManagedGit as run } from './worktree-git.service.js';
import { managedWorktrees } from './worktree-managed.service.js';

const operations = ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'REVERT_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD',
  'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START', 'AUTO_MERGE'];

// Git status alone does not find ignored repositories. Never follow links. Manual confirmation
// also covers ignored files, empty directories, link targets and edits with identical status codes.
async function inspectFiles(root: string, manual: boolean) {
  const digest = manual ? createHash('sha256') : undefined;
  async function visit(dir: string) {
    const children = await readdir(dir, { withFileTypes: true });
    const names = new Set(children.map(child => child.name));
    if (names.has('HEAD') && names.has('objects') && names.has('refs')) throw new Error('包含嵌套仓库。');
    for (const child of children.sort((a, b) => a.name < b.name ? -1 : 1)) {
      if (child.name === '.git' && dir === root) continue;
      if (child.name.toLowerCase() === '.git' || child.name.includes('\uFFFD')) throw new Error('包含嵌套仓库或无法辨认的路径。');
      const file = path.join(dir, child.name);
      if (digest) {
        const stat = lstatSync(file);
        digest.update(JSON.stringify([file, stat.mode, stat.size]));
        if (stat.isSymbolicLink()) digest.update(await readlink(file, { encoding: 'buffer' }));
        else if (stat.isFile()) {
          for await (const chunk of createReadStream(file)) digest.update(chunk);
        } else if (!stat.isDirectory()) throw new Error('无法确认特殊文件。');
      }
      if (child.isDirectory()) await visit(file);
    }
  }
  await visit(root);
  return digest;
}

async function inspect(w: RozWorktree, manual: boolean) {
  await managedWorktrees.verifySource(w);
  const cwd = w.worktreePath;
  const entry = await managedWorktrees.verify(w);
  const admin = realpathSync.native(await git(cwd, 'rev-parse', '--absolute-git-dir'));
  if (entry.isLocked || !entry.headSha || path.dirname(admin) !== path.join(w.commonDir, 'worktrees')
    || realpathSync.native((await readFile(path.join(admin, 'gitdir'), 'utf8')).trimEnd()) !== path.join(cwd, '.git')
    || operations.some(name => lstatSync(path.join(admin, name), { throwIfNoEntry: false }))) {
    throw new Error('Worktree 已锁定、登记异常或有未完成的 Git 操作。');
  }
  const digest = await inspectFiles(cwd, manual);
  const index = await git(cwd, 'ls-files', '-v', '--stage', '-z');
  if (!manual && /(?:^|\0)[a-zS] /.test(index)) throw new Error('索引中存在跳过检查的文件。');
  // An uninitialized gitlink is an empty placeholder, not a nested repository.
  // Git can hide arbitrary untracked files under that placeholder from status.
  for (const row of index.split('\0')) {
    if (!/^. 160000 /.test(row)) continue;
    const target = path.join(cwd, row.slice(row.indexOf('\t') + 1));
    if (!target.startsWith(cwd + path.sep) || realpathSync.native(target) !== target || (await readdir(target)).length) {
      throw new Error('子模块目录不为空或已改变。');
    }
  }
  const status = await run(['status', '--porcelain', '-uall', '--ignore-submodules=none'], cwd);
  if (status.stderr) throw new Error('无法确认 Worktree 状态。');
  // Walking ignored build trees can be slow; do not rely on a HEAD observed before the walk.
  if (await git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}') !== entry.headSha) throw new Error('Worktree HEAD 已改变。');
  return { tip: entry.headSha, dirty: Boolean(status.stdout), changes: status.stdout.slice(0, 8192),
    fingerprint: digest?.update(index).update(status.stdout).digest('hex') };
}

async function absent(w: RozWorktree) {
  await managedWorktrees.verifySource(w);
  const entries = await listWorktreePorcelainEntries(w.repoRoot, run);
  return !entries.some(entry => canonicalFuturePath(entry.path) === w.worktreePath)
    && !lstatSync(w.worktreePath, { throwIfNoEntry: false });
}

/** Roz maintenance holds the managed repository queue from final inspection through removal. */
export const worktreeCleanup = {
  inspect, absent, refreshBaselines, mergedIntoBaseline,
  async remove(w: RozWorktree, manual: boolean) {
    await git(w.repoRoot, 'worktree', 'remove', ...(manual ? ['--force'] : []), '--', w.worktreePath);
    if (!await absent(w)) throw new Error('无法确认 Worktree 已清理。');
  },
  async deleteOwnedBranch(w: RozWorktree) {
    if (!w.branchOwned || w.branchMode === 'existing' || !w.tip || !await absent(w)) return;
    const head = 'refs/heads/' + w.branch;
    const branch = await git(w.repoRoot, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)%(worktreepath)', head);
    if (branch !== `${head} ${w.tip}`) return;
    const entries = await listWorktreePorcelainEntries(w.repoRoot, run);
    assertBranchAvailable(entries, w.branch);
    // A detached checkout may still own a branch while bisecting or rebasing.
    for (const entry of entries.filter(e => e.isDetached)) {
      const admin = await git(entry.path, 'rev-parse', '--absolute-git-dir');
      if (operations.some(name => lstatSync(path.join(admin, name), { throwIfNoEntry: false }))) return;
    }
    await git(w.repoRoot, 'update-ref', '--no-deref', '-d', head, w.tip);
    return true;
  },
};
