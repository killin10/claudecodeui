import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { managedGitEnvironment } from '@/shared/index.js';

import type { RozTask, RozTaskDiff, RozTaskDiffFile, RozWorktree } from '../../../shared/roz.js';

import { RozError } from './roz-i18n.js';
import { checkWorktreePath } from './roz-paths.js';

const execute = promisify(execFile);
const MAX_FILES = 1000;
const MAX_PATCH = 256_000;
const MAX_OUTPUT = 2_000_000;
const MAX_FILE_BYTES = 512_000;
const MAX_FILE_LINES = 3000;

// Avoid optional index writes, external diffs, text conversions, lazy fetches and repository hooks.
function reader(cwd: string, timeout = 10_000) {
  const args = ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.bigFileThreshold=16m', '-c', 'diff.autoRefreshIndex=false'];
  const options = { cwd, env: { ...managedGitEnvironment(), LC_ALL: 'C', GIT_ALLOW_PROTOCOL: '' },
    timeout, maxBuffer: MAX_OUTPUT };
  function command(...params: string[]): [string, string[]] {
    return process.platform === 'darwin'
      ? ['/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny file-write* network*)(allow file-write* (literal "/dev/null"))',
        '/usr/bin/git', ...args, ...params]]
      : ['git', [...args, ...params]];
  }
  async function git(...params: string[]) {
    return (await execute(...command(...params), options)).stdout;
  }
  // Keep raw bytes for binary detection and read one extra byte to distinguish exact fits.
  async function blob(ref: string) {
    const maxBuffer = MAX_FILE_BYTES + 1;
    try {
      return (await execute(...command('show', '--no-ext-diff', '--no-textconv', ref, '--'),
        { ...options, encoding: 'buffer', maxBuffer })).stdout;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
          'stdout' in error && Buffer.isBuffer(error.stdout) && error.stdout.length === maxBuffer) return error.stdout;
      throw error;
    }
  }
  return { git, blob, async disableFilters() {
    // Git applies clean/process filters on working-tree reads even with --no-textconv.
    const keys = (await git('config', '--null', '--name-only', '--list')).split('\0');
    for (const key of new Set(keys)) {
      if (/^filter\..+\.(clean|process|required)$/i.test(key)) {
        if (key.includes('=')) throw new Error('Invalid filter');
        args.push('-c', key + (/\.required$/i.test(key) ? '=false' : '='));
      }
    }
  } };
}

// On maxBuffer retain complete NUL-delimited names and mark incomplete patches rather than claiming a clean tree.
async function bounded(read: Promise<string>, result: RozTaskDiff) {
  try { return await read; } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' &&
        'stdout' in error && typeof error.stdout === 'string') {
      result.truncated = true;
      return error.stdout;
    }
    throw error;
  }
}

// Reject links in any component, not just the leaf. On Darwin O_NOFOLLOW_ANY
// (sys/fcntl.h, not exposed by Node) enforces this atomically during open.
async function workspaceBytes(repo: string, name: string, limit: number, prefix = false) {
  const target = path.resolve(repo, name);
  if (!limit || !target.startsWith(repo + path.sep) || await realpath(target) !== target) return;
  const noLinks = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW;
  const handle = await open(target, constants.O_RDONLY | noLinks | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || (!prefix && info.size > limit)) return;
    if (process.platform === 'linux' && await realpath('/proc/self/fd/' + handle.fd) !== target) return;
    const bytes = Buffer.alloc(Math.min(info.size, limit));
    if ((await handle.read(bytes)).bytesRead === bytes.length) return bytes;
  } finally { await handle.close(); }
}

// Git omits untracked files. Only synthesize a patch when the entire file fits.
async function untracked(repo: string, file: RozTaskDiff['files'][number], budget: number) {
  const bytes = await workspaceBytes(repo, file.path, Math.min(budget, MAX_PATCH));
  if (!bytes) return;
  file.truncated = false;
  if (bytes.includes(0)) { file.binary = true; return; }
  const lines = bytes.toString().split('\n');
  const newline = lines.at(-1) === '';
  if (newline) lines.pop();
  file.added = lines.length;
  const name = JSON.stringify('b/' + file.path);
  file.patch = `--- /dev/null\n+++ ${name}\n` + (lines.length ? `@@ -0,0 +1,${lines.length} @@\n+${lines.join('\n+')}\n` : '')
    + (newline ? '' : '\\ No newline at end of file\n');
}

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

async function worktreeBase(git: ReturnType<typeof reader>['git'], { baseline, baseSha }: RozWorktree, head: string) {
  // Insertion order breaks ties: local branch, origin tracking branch, recorded start.
  const tips = new Map<string, string | undefined>();
  if (baseline) {
    const local = 'refs/heads/' + baseline;
    const remote = 'refs/remotes/origin/' + baseline;
    const refs = await git('for-each-ref', '--format=%(refname) %(objectname)', local, remote);
    const rows = refs.split('\n').map(row => row.split(' '));
    const localSha = rows.find(([name]) => name === local)?.[1];
    const remoteSha = rows.find(([name]) => name === remote)?.[1];
    if (localSha) tips.set(localSha, baseline);
    if (remoteSha && remoteSha !== localSha && (await git('remote')).split('\n').includes('origin')) {
      tips.set(remoteSha, 'origin/' + baseline);
    }
  }
  if (baseSha && !tips.has(baseSha)) tips.set(baseSha, undefined);

  const bases = new Map<string, string | undefined>();
  for (const [tip, label] of tips) {
    const base = tip === head ? head : (await git('merge-base', tip, head).catch(error => {
      // Unrelated histories or a missing object can be skipped, but not a timeout.
      if (error.code === 1 || error.code === 128) return '';
      throw error;
    })).trim();
    if (base === head) return { base, baseline: label };
    if (base && !bases.has(base)) bases.set(base, label);
  }
  if (!bases.size) return;
  // Drop ancestors in one pass. Only incomparable merge bases need a history count.
  let candidates = [...bases.keys()];
  if (candidates.length > 1) {
    const independent = (await git('merge-base', '--independent', ...candidates)).trim().split('\n');
    candidates = candidates.filter(base => independent.includes(base));
  }
  let best = candidates[0];
  if (candidates.length > 1) {
    const counts = await Promise.all(candidates.map(async base => Number(await git('rev-list', '--count', `${base}..${head}`))));
    best = candidates[counts.indexOf(Math.min(...counts))];
  }
  return { base: best, baseline: bases.get(best) };
}

/** Worker and MCP sample only HEAD, outside SQLite transactions. Missing Git must not fail a turn. */
export async function readTaskHead(task: RozTask) {
  const w = task.worktree;
  if (task.deletion || (w && w.state !== 'ready')) return;
  const cwd = w ? w.worktreePath : task.cwd;
  if (!cwd || !path.isAbsolute(cwd)) return;
  const sha = (await reader(cwd, 1000).git('rev-parse', '--verify', 'HEAD').catch(() => '')).trim();
  return COMMIT_ID.test(sha) ? sha : undefined;
}

// Both endpoints pin the same comparison. The client never supplies a repository or revision.
async function resolveDiff(task: RozTask, scope?: 'last_commit'): Promise<RozTaskDiff | Pick<ReturnType<typeof reader>, 'git' | 'blob'> & {
  result: RozTaskDiff; repo: string;
  workspace: boolean; args: string[]; range: string[];
}> {
  if (task.deletion) throw new RozError('taskMissing', 404);
  const w = task.worktree;
  const result: RozTaskDiff = { status: 'unavailable', repo: task.cwd, files: [] };
  if (w?.state === 'invalid') return result;
  const cleaned = w && (w.state === 'removed' || !(await stat(w.worktreePath).catch(() => null))?.isDirectory());
  const cwd = w ? cleaned ? w.repoRoot : w.worktreePath : task.cwd;
  if (w) {
    Object.assign(result, { repo: w.repoRoot, worktree: w.worktreePath, branch: w.branch, baseline: w.baseline, base: w.baseSha });
    if (cleaned) {
      result.status = 'worktree_cleaned';
      if (scope || !task.gitHeadSha || task.gitHeadSha === w.baseSha) return result;
    } else if (w.state !== 'ready') return result;
  } else if (!cwd || !path.isAbsolute(cwd)) return { ...result, status: 'not_git_repo' };
  try {
    if (w) checkWorktreePath(task.id, w);
    const root = await reader(cwd).git('rev-parse', '--show-toplevel').catch(() => '');
    if (!root) return w ? result : { ...result, status: 'not_git_repo' };
    const repo = await realpath(root.slice(0, -1));
    const { git, blob, disableFilters } = reader(repo);
    const branch = cleaned ? '' : (await git('symbolic-ref', '-q', '--short', 'HEAD').catch(() => '')).trim();
    if (w) {
      const common = (await git('rev-parse', '--path-format=absolute', '--git-common-dir')).slice(0, -1);
      if (repo !== cwd || await realpath(common) !== w.commonDir || (!cleaned && branch !== w.branch)) return result;
    } else {
      result.repo = repo;
      result.branch = branch || 'HEAD';
    }

    async function resolves(sha: string) {
      return COMMIT_ID.test(sha) && (await git('rev-parse', '--verify', sha + '^{commit}').catch(() => '')).trim() === sha;
    }
    const head = cleaned ? '' : (await git('rev-parse', '--verify', 'HEAD').catch(() => '')).trim();
    const base = w ? w.baseSha : task.gitBaseSha;
    const tip = task.gitHeadSha;
    if (cleaned) {
      // Never inspect the source checkout's index or pending files, even on a missing object.
      if (!base || !tip || !await resolves(base) || !await resolves(tip)) return result;
      result.mode = 'cleaned_worktree';
      result.head = tip;
    } else if (scope === 'last_commit') {
      if (!head) return result;
      result.mode = 'last_commit';
      result.head = head;
      const parent = (await git('rev-parse', '--verify', head + '~1').catch(() => '')).trim();
      if (!parent) return { ...result, base: undefined, status: 'no_parent' };
      result.base = parent;
    } else {
      result.mode = 'workspace';
      result.head = head || undefined;
      if (w) {
        if (!head) return result;
        const selected = await worktreeBase(git, w, head);
        if (!selected) return result;
        Object.assign(result, selected);
      } else if (base && tip !== base && await resolves(base) && (!tip || await resolves(tip))) {
        result.base = base;
        if (tip && (task.status === 'completed' || head !== tip)) {
          result.mode = 'task';
          result.head = tip;
        }
      } else {
        // Equal endpoints have no task commits. Follow HEAD so later commits stay out of the workspace diff.
        result.base = head || (await git('hash-object', '-t', 'tree', '/dev/null')).trim();
      }
    }

    const workspace = result.mode === 'workspace';
    if (workspace) await disableFilters();
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=dirty'];
    const range = [result.base!, ...(workspace ? [] : [result.head!]), '--'];
    return { result, repo, git, blob, workspace, args, range };
  } catch { return result; }
}

/** Roz Web router passes the authenticated owner's task, never a request path or revision. */
export async function readTaskDiff(task: RozTask, scope?: 'last_commit'): Promise<RozTaskDiff> {
  const source = await resolveDiff(task, scope);
  if (!('result' in source)) return source;
  const { result, repo, git, workspace, args, range } = source;
  try {
    // One Git invocation keeps stats and patches in identical order, even for quoted or newline-containing paths.
    const output = await bounded(git(...args, '--numstat', '-z', '--patch', '--unified=3', ...range), result);
    const boundary = output.indexOf('\0\0');
    const stats = output.slice(0, boundary < 0 ? output.lastIndexOf('\0') : boundary);
    const patches = boundary < 0 ? [] : output.slice(boundary + 2).split(/^(?=diff --git )/m);
    let budget = MAX_OUTPUT;
    function limit(file: RozTaskDiff['files'][number]) {
      const max = Math.min(budget, MAX_PATCH);
      if (file.patch.length > max || (file.patch && !file.patch.endsWith('\n'))) {
        file.patch = file.patch.slice(0, file.patch.lastIndexOf('\n', max - 1) + 1);
        file.truncated = true;
      }
      budget -= file.patch.length;
      result.files.push(file);
    }
    for (const row of stats ? stats.split('\0') : []) {
      if (result.files.length === MAX_FILES) { result.truncated = true; break; }
      const [added, removed, ...name] = row.split('\t');
      const patch = patches[result.files.length];
      const binary = added === '-';
      limit({ path: name.join('\t'), binary, added: Number(added) || 0, removed: Number(removed) || 0,
        patch: binary ? '' : patch ?? '', truncated: !binary && !patch });
    }
    // A -U3 patch ending in three unchanged lines doesn't say how much is hidden
    // below it. One batched numstat against the empty tree gives lengths only,
    // without sending file contents or spawning a process for every path.
    const tails = result.files.filter(file => !file.truncated && /(?:\n [^\n]*){3}\n$/.test(file.patch));
    if (tails.length) {
      const empty = (await git('hash-object', '-t', 'tree', '/dev/null').catch(() => '')).trim();
      const counts = empty && await git('--literal-pathspecs', ...args, '--numstat', '-z',
        empty, ...range.slice(1), ...tails.map(file => file.path)).catch(() => '');
      const byPath = new Map(tails.map(file => [file.path, file]));
      for (const row of counts.split('\0')) {
        const [added, , ...name] = row.split('\t');
        const file = byPath.get(name.join('\t'));
        if (file && /^\d+$/.test(added)) file.newLines = Number(added);
      }
    }
    const others = workspace ? await bounded(git('ls-files', '--others', '--exclude-standard', '-z'), result) : '';
    for (const name of others.split('\0').slice(0, -1)) {
      if (result.files.length === MAX_FILES) { result.truncated = true; break; }
      const file = { path: name, patch: '', added: 0, removed: 0, truncated: true };
      await untracked(repo, file, budget).catch(() => { /* unreadable or changed while listing */ });
      limit(file);
    }
    result.status = 'ok';
    return result;
  } catch { return { ...result, files: [] }; }
}

function fileLines(bytes: Buffer): RozTaskDiffFile {
  if (bytes.includes(0)) return { lines: [], binary: true };
  const truncated = bytes.length > MAX_FILE_BYTES;
  // Drop a cut line (including partial UTF-8) instead of creating a false review anchor.
  const end = truncated ? bytes.lastIndexOf(10, MAX_FILE_BYTES - 1) + 1 : bytes.length;
  if (!isUtf8(bytes.subarray(0, end))) return { lines: [], binary: true };
  const lines = bytes.toString('utf8', 0, end).split('\n', MAX_FILE_LINES + 2);
  if (lines.at(-1) === '') lines.pop();
  return { lines: lines.slice(0, MAX_FILE_LINES), truncated: truncated || lines.length > MAX_FILE_LINES };
}

/** The Roz diff/file route expands only a literal path changed in this owner's comparison. */
export async function readTaskDiffFile(task: RozTask, name: string, scope?: 'last_commit'): Promise<RozTaskDiffFile> {
  if (name.includes('\0') || name.includes('\\') || path.isAbsolute(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))
    throw new RozError('badRange', 400);
  const source = await resolveDiff(task, scope);
  if (!('result' in source)) throw new RozError('diffUnavailable', 404);
  const { result, repo, git, workspace, args, range } = source;
  try {
    // A pathspec can otherwise match wildcards, directories or ignored/unchanged files.
    const raw = await git('--literal-pathspecs', ...args, '--raw', '-z', ...range, name);
    const [record, changed] = raw.split('\0');
    if (changed === name) {
      const [before, after, , , status] = record.slice(1).split(' ');
      const deleted = status === 'D';
      // Never pass a tree, symlink or submodule commit to git show.
      if (!(deleted ? before : after).startsWith('100')) throw new Error();
      if (!workspace || deleted) {
        const revision = deleted ? result.base : result.head;
        return fileLines(await source.blob(revision + ':' + name));
      }
    } else if (!workspace || await git('--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', name) !== name + '\0') {
      throw new Error();
    }
    const bytes = await workspaceBytes(repo, name, MAX_FILE_BYTES + 1, true);
    if (bytes) return fileLines(bytes);
  } catch { /* Do not expose local paths, Git errors or missing objects. */ }
  throw new RozError('diffUnavailable', 404);
}
