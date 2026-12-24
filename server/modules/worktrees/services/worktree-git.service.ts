// cross-spawn: drop-in spawn with Windows .cmd/PATHEXT resolution (same choice as routes/git.js).
import spawn from 'cross-spawn';

import { isRozWorktree } from '@/modules/database/index.js';
import type { GitCommandResult, GitCommandRunner, WorktreePorcelainEntry } from '@/shared/types.js';
import { AppError, canonicalFuturePath, managedGitEnvironment, normalizeProjectPath } from '@/shared/utils.js';

/**
 * Default `GitCommandRunner`: spawns `git <args>` in `cwd` and captures output.
 * Rejects with an `AppError` carrying git's stderr when the command fails, so
 * callers (and ultimately the API client) see the real git diagnostic.
 */
export function runGitCommand(args: string[], cwd: string, options?: { timeout: number; env: NodeJS.ProcessEnv }): Promise<GitCommandResult> {
  return new Promise((resolve, reject) => {
    // Managed fetches may spawn an SSH/credential helper holding the pipes open.
    const group = Boolean(options && process.platform !== 'win32');
    const child = spawn('git', args, { cwd, shell: false, env: options?.env, detached: group });
    const timeout = options && setTimeout(() => {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* already exited */ }
      reject(new AppError('Git operation timed out', { statusCode: 504 }));
    }, options.timeout);
    child.stdin?.end();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    child.on('error', (error) => {
      clearTimeout(timeout);
      reject(
        new AppError(`Failed to run git: ${error.message}`, {
          code: 'GIT_SPAWN_FAILED',
          statusCode: 500,
        }),
      );
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }

      reject(
        Object.assign(new AppError(`git ${args.join(' ')} failed`, {
          code: 'GIT_COMMAND_FAILED',
          statusCode: 500,
          details: (stderr || stdout).trim(),
        }), { exitCode: code }),
      );
    });
  });
}

/** Managed checkout, proof and cleanup services share the same bounded, noninteractive Git runner. */
export function runManagedGit(args: string[], cwd: string) {
  return runGitCommand(args, cwd, { env: managedGitEnvironment(), timeout: 15000 });
}

/** Managed services use this only for text refs and IDs; porcelain callers keep raw output. */
export async function managedGit(cwd: string, ...args: string[]) {
  return (await runManagedGit(args, cwd)).stdout.trimEnd();
}

/**
 * Defense-in-depth branch-name validation (mirrors routes/git.js), tightened to
 * also reject the leading-dash / lone-dot forms git itself refuses.
 */
export function validateWorktreeBranchName(branch: string): string {
  const trimmed = branch.trim();
  const components = trimmed.split('/');
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.') ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('//') ||
    components.some((component) =>
      component.startsWith('.') || component.toLowerCase().endsWith('.lock')) ||
    !/^[a-zA-Z0-9._/-]+$/.test(trimmed)
  ) {
    throw new AppError('Invalid branch name', {
      code: 'INVALID_BRANCH_NAME',
      statusCode: 400,
    });
  }
  return trimmed;
}

/**
 * Parses `git worktree list --porcelain` output. Entries are separated by blank
 * lines; the first entry is always the main worktree. Paths come back with
 * forward slashes even on Windows, so they are normalized here for stable
 * comparisons against DB-stored project paths.
 */
export function parseWorktreeListPorcelain(output: string): WorktreePorcelainEntry[] {
  const entries: WorktreePorcelainEntry[] = [];
  let current: WorktreePorcelainEntry | null = null;

  const flush = () => {
    if (current) {
      entries.push(current);
      current = null;
    }
  };

  // NUL porcelain keeps spaces, non-ASCII names and newlines literal.
  const nul = output.includes('\0');
  for (const rawLine of output.split(nul ? '\0' : '\n')) {
    const line = nul ? rawLine : rawLine.trimEnd();
    if (!line) {
      flush();
      continue;
    }

    if (line.startsWith('worktree ')) {
      flush();
      current = {
        path: normalizeProjectPath(line.slice('worktree '.length)),
        headSha: null,
        branch: null,
        isDetached: false,
        isLocked: false,
        isPrunable: false,
      };
      continue;
    }

    if (!current) {
      continue;
    }

    if (line.startsWith('HEAD ')) {
      current.headSha = line.slice('HEAD '.length).trim() || null;
    } else if (line.startsWith('branch ')) {
      // Porcelain reports the full ref, e.g. "branch refs/heads/feature/x".
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim() || null;
    } else if (line === 'detached') {
      current.isDetached = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.isLocked = true;
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.isPrunable = true;
    }
  }

  flush();
  return entries;
}

/**
 * Lists the repository's worktrees (main worktree first) for the repo that
 * contains `projectPath`. Throws a 400 `AppError` when the directory is not
 * inside a git repository.
 */
export async function listWorktreePorcelainEntries(
  projectPath: string,
  runGit: GitCommandRunner,
): Promise<WorktreePorcelainEntry[]> {
  let output: string;
  try {
    const result = await runGit(['worktree', 'list', '--porcelain', '-z'], projectPath);
    output = result.stdout;
  } catch (error) {
    throw new AppError('Not a git repository', {
      code: 'NOT_A_GIT_REPOSITORY',
      statusCode: 400,
      details: error instanceof AppError ? error.details : String(error),
    });
  }

  const entries = parseWorktreeListPorcelain(output);
  if (entries.length === 0) {
    throw new AppError('No worktrees found for repository', {
      code: 'WORKTREE_LIST_EMPTY',
      statusCode: 500,
    });
  }

  return entries;
}

/**
 * Finds the worktree entry matching `worktreePath` (normalized comparison).
 * Throws a 404 `AppError` when the path is not a registered worktree of the
 * repository — this is the guard that stops arbitrary paths reaching git.
 */
export function findWorktreeEntryByPath(
  entries: WorktreePorcelainEntry[],
  worktreePath: string,
): WorktreePorcelainEntry {
  const normalized = normalizeProjectPath(worktreePath);
  const comparable = (value: string) =>
    process.platform === 'win32' ? value.toLowerCase() : value;

  const target = comparable(canonicalFuturePath(normalized));
  const match = entries.find((entry) => comparable(entry.path) === comparable(normalized))
    ?? entries.find(entry => comparable(canonicalFuturePath(entry.path)) === target);
  if (!match) {
    throw new AppError('Path is not a worktree of this repository', {
      code: 'WORKTREE_NOT_FOUND',
      statusCode: 404,
    });
  }

  // Always act on the registration, never on an alternate spelling supplied by the caller.
  if (isRozWorktree(match.path) || isRozWorktree(normalized)) {
    throw new AppError('托管目录只能在 Roz 任务中使用「清理 Worktree」。', { code: 'ROZ_WORKTREE_MANAGED', statusCode: 403 });
  }
  return match;
}

/**
 * Counts dirty paths (`git status --porcelain`) inside one worktree. Status
 * failures propagate so callers never mistake an unreadable worktree for clean.
 */
export async function countChangedFiles(
  worktreePath: string,
  runGit: GitCommandRunner,
): Promise<number> {
  const { stdout } = await runGit(['status', '--porcelain'], worktreePath);
  return stdout.split('\n').filter((line) => line.trim().length > 0).length;
}
