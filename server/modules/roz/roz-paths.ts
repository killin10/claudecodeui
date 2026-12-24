import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { getDatabasePath, isRozWorktree, rozDb, rozWorktreeRoot } from '@/modules/database/index.js';
import { managedWorktrees } from '@/modules/worktrees/index.js';
import { canonicalFuturePath, type RozOutputFile, type RozTask, type RozWorktree } from '@/shared/index.js';

/** Task detail, event history and downstream input share a generation-aware view, not a file backup. */
export function outputFileView(file: ReturnType<typeof rozDb.listTaskOutputFiles>[number]): RozOutputFile {
  const root = file.retiredRoot;
  const relative = root ? path.relative(root, file.path) : '';
  const retired = root && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  return { path: file.path, change: file.change, ...(retired && { unavailable: 'Worktree 已清理' as const }) };
}

function overlaps(a: string, b: string) {
  return a === b || a.startsWith(b + path.sep) || b.startsWith(a + path.sep);
}

/** MCP and the worker validate both the reserved namespace and its real ancestors. Never follow a replaced root. */
export function checkWorktreePath(id: string, w: RozWorktree, createRoot = false) {
  const root = rozWorktreeRoot();
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)
    || w.worktreePath !== path.join(root, id) || (w.branchMode === 'auto' && w.branch !== 'roz/' + id)
    || !path.isAbsolute(w.repoRoot) || !path.isAbsolute(w.commonDir)
    || overlaps(w.repoRoot, root) || overlaps(w.commonDir, root)
    || canonicalFuturePath(root) !== root || canonicalFuturePath(w.worktreePath) !== w.worktreePath
    || path.isAbsolute(w.relativeDir) || w.relativeDir.split(path.sep).includes('..')) {
    throw new Error('Worktree 路径越界或发生了变化。');
  }
  // Include bare repositories and .git files (linked trees), without relying on Git discovery across mounts.
  for (let dir = root; ; dir = path.dirname(dir)) {
    const exists = (name: string) => lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    if (exists('.git') || (exists('HEAD') && exists('objects') && exists('refs'))) throw new Error('Worktree 托管目录不能位于 Git 仓库内。');
    if (dir === path.dirname(dir)) break;
  }
  for (const { directory, target } of rozDb.listWorkspacePaths()) {
    if ([directory, target].some(dir => dir && overlaps(canonicalFuturePath(dir), root))) {
      throw new Error('Worktree 托管目录与 Roz 工作区重叠。');
    }
  }
  if (createRoot) {
    if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 });
    if (!lstatSync(root).isDirectory() || lstatSync(w.worktreePath, { throwIfNoEntry: false })) {
      throw new Error('Worktree 路径已被占用。');
    }
  }
}

/** MCP calls this before command() so Git discovery never runs inside a SQLite transaction. */
export async function planTaskWorktree(args: Record<string, unknown>, cwd: string) {
  const { worktree, worktreeBranch: branch, worktreeBranchMode: mode } = args;
  if (worktree !== undefined && typeof worktree !== 'boolean') throw new Error('worktree 必须为布尔值。');
  if (cwd && isRozWorktree(cwd)) throw new Error('不能在托管 Worktree 中嵌套任务。');
  if (!worktree) {
    if (branch !== undefined || mode !== undefined) throw new Error('指定分支前请先开启 worktree。');
    return;
  }
  if (!cwd || args.cron !== undefined || args.runAt !== undefined) throw new Error('Worktree 需要 Git 工作目录，且不能使用 cron 或 runAt。');
  if ((branch !== undefined && typeof branch !== 'string') ||
      (mode !== undefined && (branch === undefined || (mode !== 'existing' && mode !== 'create')))) {
    throw new Error('请指定分支名及有效的 worktreeBranchMode。');
  }
  const id = randomUUID();
  const { repoRoot, commonDir } = await managedWorktrees.identity(cwd).catch(() => {
    throw new Error('Worktree 需要现有的 Git 工作目录。');
  });
  const relativeDir = path.relative(repoRoot, cwd);
  const record: RozWorktree = {
    repoRoot, commonDir, relativeDir, worktreePath: path.join(rozWorktreeRoot(), id),
    branch: branch ?? 'roz/' + id, branchMode: branch === undefined ? 'auto' : mode ?? 'existing',
    branchOwned: false, generation: 1, state: 'pending',
  };
  checkWorktreePath(id, record);
  await managedWorktrees.checkBranch(repoRoot, record.branch, record.branchMode === 'auto');
  return { id, record };
}

/** Scheduling, provider selection and runtime guards use the same reserved subdirectory, never the source as fallback. */
export function effectiveCwd(task: Pick<RozTask, 'cwd' | 'worktree'>) {
  const w = task.worktree;
  if (!w) return task.cwd;
  if (w.state === 'invalid') throw new Error(w.reason);
  return path.join(w.worktreePath, w.relativeDir);
}

/** Metadata directory name inside a Roz workspace root. Used by `roz-workspace.ts` and `roz-paths.ts`. */
export const ROZ_META_DIR = '.cloudcli-roz';

/** Canonical path to a task artifact markdown file inside a workspace root. Used by `roz.service.ts`, `roz-events.ts`, and `roz-workspace.ts`. */
export function rozArtifactPath(root: string, taskId: string, version: number): string {
  return path.join(root, ROZ_META_DIR, 'artifacts', taskId, `${version}.md`);
}

/** Root directory holding managed per-session Roz workspaces alongside the SQLite database. Used by `roz.service.ts` and `roz-workspace.ts`. */
export function rozWorkspacesRoot(dbRoot = path.dirname(getDatabasePath())): string {
  return path.join(dbRoot, 'roz-workspaces');
}
