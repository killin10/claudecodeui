import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { canonicalFuturePath, managedGitEnvironment, type RozWorktree } from '@/shared/index.js';

import { assertBranchAvailable } from './worktree-create.service.js';
import { listWorktreePorcelainEntries, runGitCommand, validateWorktreeBranchName } from './worktree-git.service.js';

function run(args: string[], cwd: string) {
  return runGitCommand(args, cwd, { env: managedGitEnvironment(), timeout: 15000 });
}

async function git(cwd: string, ...args: string[]) {
  return (await run(args, cwd)).stdout.trimEnd();
}

async function identity(cwd: string) {
  const result = await git(cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir');
  const [repoRoot, commonDir, ...extra] = result.split('\n');
  if (!repoRoot || !commonDir || extra.length) throw new Error('无法确认 Git 工作目录。');
  return { repoRoot: realpathSync.native(repoRoot), commonDir: realpathSync.native(commonDir) };
}

async function checkBranch(cwd: string, branch: string, auto: boolean) {
  if (validateWorktreeBranchName(branch) !== branch || /^(?:HEAD$|[A-Z_]+_HEAD$|refs\/|heads\/|tags\/|remotes\/|origin\/|[a-f0-9]{40}$|[a-f0-9]{64}$)/i.test(branch)
    || (!auto && /^roz\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(branch))) {
    throw new Error('请使用无歧义的短分支名，roz/<UUID> 为保留名称。');
  }
  await git(cwd, 'check-ref-format', '--branch', branch);
  if (/^[a-f0-9]{4,63}$/i.test(branch) && await git(cwd, 'rev-parse', '--disambiguate=' + branch)) {
    throw new Error('分支名与已有 Git 对象的缩写有歧义。');
  }
}

// Never use DWIM resolution, a stale tracking ref, or a symbolic branch as a local head.
async function refs(w: RozWorktree) {
  const head = `refs/heads/${w.branch}`;
  const remote = `refs/remotes/origin/${w.branch}`;
  const names = [head, remote, `refs/${w.branch}`, `refs/tags/${w.branch}`, `refs/remotes/${w.branch}`, `refs/remotes/${w.branch}/HEAD`];
  const output = await git(w.repoRoot, 'for-each-ref', '--format=%(refname) %(objectname) %(symref)', ...names);
  const result = new Map<string, string>();
  for (const line of output.split('\n')) {
    const [name, sha, symbolic] = line.split(' ');
    if (!names.includes(name)) continue;
    if (symbolic || (name !== head && name !== remote)) throw new Error(`分支名 ${w.branch} 有歧义。`);
    result.set(name, sha);
  }
  return { local: result.get(head), tracking: result.get(remote) };
}

async function remoteHead(w: RozWorktree) {
  const name = `refs/heads/${w.branch}`;
  try {
    const rows = await git(w.repoRoot, 'ls-remote', '--heads', 'origin', name);
    if (!rows) return;
    const match = rows.split('\n').map(row => row.split('\t')).find(([, ref]) => ref === name);
    if (!match || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(match[0])) throw new Error('无法确认 origin 分支状态。');
    return match[0];
  } catch { throw new Error('无法查询 origin，请检查网络和 Git 权限后重试。'); }
}

async function source(w: RozWorktree) {
  const current = await identity(w.repoRoot);
  if (current.repoRoot !== w.repoRoot || current.commonDir !== w.commonDir) throw new Error('来源仓库已改变。');
  const entries = await listWorktreePorcelainEntries(w.repoRoot, run);
  assertBranchAvailable(entries, w.branch);
  if (lstatSync(w.worktreePath, { throwIfNoEntry: false }) || entries.some(entry => canonicalFuturePath(entry.path) === w.worktreePath)) {
    throw new Error('Worktree 目录已存在或已登记，请核对后重试。');
  }
  const origin = entries.find(entry => canonicalFuturePath(entry.path) === w.repoRoot);
  if (!origin?.headSha || /^0+$/.test(origin.headSha)) throw new Error('无法确认来源 HEAD。');
  return origin;
}

async function preflight(w: RozWorktree) {
  await checkBranch(w.repoRoot, w.branch, w.branchMode === 'auto');
  const start = await source(w);
  const { local } = await refs(w);
  const create = w.branchMode !== 'existing';
  const track = !create && !local;
  let expectedSha = create ? start.headSha : local;
  if (create && local) throw new Error(`本地分支 ${w.branch} 已存在。`);
  if (track || w.branchMode === 'create') {
    const hasOrigin = (await git(w.repoRoot, 'remote')).split('\n').includes('origin');
    const found = hasOrigin ? await remoteHead(w) : undefined;
    if (create && found) throw new Error(`origin 已有同名分支 ${w.branch}。`);
    if (track) {
      if (!found) throw new Error(`本地和 origin 均未找到分支 ${w.branch}，请核对分支名。`);
      try {
        await git(w.repoRoot, 'fetch', '--no-tags', '--no-prune', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=',
          'origin', `+refs/heads/${w.branch}:refs/remotes/origin/${w.branch}`);
      } catch { throw new Error(`获取 origin/${w.branch} 失败，请检查分支和网络后重试。`); }
      expectedSha = found;
    }
  }
  if (!expectedSha) throw new Error('无法确认分支起点。');
  const baseline = start.branch && ['main', 'master', 'develop'].includes(start.branch) ? start.branch
    : (await git(w.repoRoot, 'for-each-ref', '--format=%(symref)', 'refs/remotes/origin/HEAD')).match(/^refs\/remotes\/origin\/(.+)$/)?.[1];
  return { local, track, expectedSha, baseline: baseline === w.branch ? undefined : baseline };
}

const queues = new Map<string, Promise<void>>();
async function serial<T>(commonDir: string, operation: () => Promise<T>) {
  const previous = queues.get(commonDir) ?? Promise.resolve();
  const result = previous.then(operation);
  const tail = result.then(() => {}, () => {});
  queues.set(commonDir, tail);
  try { return await result; }
  finally { if (queues.get(commonDir) === tail) queues.delete(commonDir); }
}

async function verify(w: RozWorktree, expectedSha?: string) {
  const cwd = path.join(w.worktreePath, w.relativeDir);
  if (realpathSync.native(cwd) !== cwd || !lstatSync(path.join(w.worktreePath, '.git')).isFile()) throw new Error('Worktree 目录或子目录已改变。');
  const actual = await identity(cwd);
  if (actual.repoRoot !== w.worktreePath || actual.commonDir !== w.commonDir) throw new Error('Worktree 仓库身份不匹配。');
  const entries = await listWorktreePorcelainEntries(cwd, run);
  const matches = entries.filter(entry => canonicalFuturePath(entry.path) === w.worktreePath);
  const entry = matches[0];
  if (matches.length !== 1 || entry === entries[0] || entry.isPrunable || entry.branch !== w.branch
    || entries.some(other => other !== entry && other.branch === w.branch)
    || await git(cwd, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + w.branch
    || entry.headSha !== await git(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')
    || (expectedSha && entry.headSha !== expectedSha)) throw new Error('Worktree 登记、分支或 HEAD 不匹配。');
}

/** Roz prepares outside the DB transaction and commits its creating fence immediately before add.
 * No project registration, implicit branch selection, force, merge or destructive rollback. */
export const managedWorktrees = {
  identity, checkBranch, verify,
  async create(w: RozWorktree, begin: (expectedSha: string, baseline?: string) => void) {
    const plan = await preflight(w);
    return serial(w.commonDir, async () => {
      await source(w);
      const current = await refs(w);
      if (current.local !== plan.local || (plan.track && current.tracking !== plan.expectedSha)) {
        throw new Error('分支在排队期间已改变，请重试。');
      }
      const args = plan.track ? ['--track', '-b', w.branch, w.worktreePath, `refs/remotes/origin/${w.branch}`]
        : plan.local ? ['--no-guess-remote', w.worktreePath, w.branch]
          : ['-b', w.branch, w.worktreePath, plan.expectedSha];
      begin(plan.expectedSha, plan.baseline);
      await git(w.repoRoot, 'worktree', 'add', ...args);
      await verify(w, plan.expectedSha);
    });
  },
};
