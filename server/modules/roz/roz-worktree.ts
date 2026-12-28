import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { isRozWorktree, rozDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { managedWorktrees } from '@/modules/worktrees/index.js';
import type { RozMemoryTask, RozRun, RozTask, RozWorktree } from '@/shared/index.js';

import { RozError } from './roz-i18n.js';
import { checkWorktreePath, effectiveCwd } from './roz-paths.js';
import { afterCommit, runCommittedTransaction } from './roz.service.js';

/** Worker and provider refresh compare the live owner-scoped task with the bound turn. No Git discovery. */
export function memorySource(task: RozMemoryTask | undefined, snapshot: RozTask | undefined, cwd?: string) {
  if (!task || !snapshot || !cwd || task.id !== snapshot.id || snapshot.cwd !== cwd || task.deletion
    || !path.isAbsolute(task.cwd) || task.cwd.split(path.sep).includes('..')) return;
  const source = task.cwd.replace(/\/+$/, '');
  try {
    if (task.worktree) {
      const ready = requireReadyWorktree(task, cwd);
      const saved = snapshot.worktree;
      if (saved?.state !== 'ready' || saved.generation !== ready.generation || saved.repoRoot !== ready.repoRoot
        || saved.worktreePath !== ready.worktreePath || saved.relativeDir !== ready.relativeDir) return;
    } else if (snapshot.worktree || cwd !== task.cwd || isRozWorktree(cwd)) return;
    if (source && realpathSync.native(source) === source && statSync(source).isDirectory()) return source;
  } catch {
    // Ownership is optional for ranking only. Dispatch still enforces its own mandatory worktree checks.
    return;
  }
}

/** Worker and runtime interceptor check the durable binding, not the original cwd or the model's snapshot. */
export function requireReadyWorktree(task: RozMemoryTask, cwd: string) {
  const w = task.worktree;
  if (w?.state === 'removed') throw new Error('Worktree 已清理。');
  if (w?.state !== 'ready' || w.blockedRunId || cwd !== effectiveCwd(task) || task.deletion
    || task.status === 'stopping' || task.status === 'stopped') throw new Error('Worktree 尚未就绪或工作目录不匹配。');
  checkWorktreePath(task.id, w);
  if (realpathSync.native(cwd) !== cwd || path.join(w.repoRoot, w.relativeDir) !== task.cwd) {
    throw new Error('Worktree 子目录与来源不匹配。');
  }
  return w;
}

function checkClaim(run: RozRun, expected: RozWorktree) {
  const current = rozDb.getTask(run.owner, run.task);
  if (!current || !rozDb.ownsWorktreeClaim(run) || JSON.stringify(current.worktree) !== JSON.stringify(expected)
    || rozDb.getRozSessionForEnsure(run.owner, run.rozSessionId)?.directory !== effectiveCwd(current)) {
    throw new Error('Worktree 任务或会话已改变。');
  }
  return current;
}

/** Service revalidates the exact blocked FIFO row before any cancellation or authorization change. */
export function blockedWorktree(owner: number, id: string, input: Record<string, unknown>) {
  const task = rozDb.getTask(owner, id);
  const w = task?.worktree;
  if (!task || task.deletion || task.status !== 'queued' || task.revision !== input.revision
    || !w || w.state === 'invalid' || !['pending', 'creating', 'ready'].includes(w.state)
    || !w.blockedRunId || w.blockedRunId !== input.blockedRunId
    || !rozDb.hasRunInState({ owner, task: id, state: 'queued', id: w.blockedRunId })) {
    throw new RozError('taskChanged', 409);
  }
  return w;
}

/** Web action resolves the replacement outside SQLite. Never trust a client-supplied base SHA. */
export async function replacementBase(owner: number, id: string, input: Record<string, unknown>) {
  const w = blockedWorktree(owner, id, input);
  try {
    checkWorktreePath(id, w);
    return await managedWorktrees.replacement(w);
  } catch { throw new RozError('actionUnavailable', 409); }
}

/** Reply and cleanup completion both run this inside their transaction, whichever arrives last. */
export function reopenWorktree(owner: number, id: string) {
  const w = rozDb.getTask(owner, id)?.worktree;
  if (w?.state !== 'removed' || !rozDb.hasRunInState({ task: id, state: 'queued' })) return;
  rozDb.saveWorktree(owner, id, { ...w, generation: w.generation + 1, state: 'pending', branchOwned: false,
    terminalAt: undefined, needsAttention: undefined, reason: undefined });
}

/** Only the worker's active, unsubmitted run may prepare its tree. No Git or network I/O inside SQLite. */
export async function prepareWorktree(run: RozRun, task: RozTask) {
  const w = task.worktree;
  if (!w || w.state === 'invalid') throw new Error('Worktree 记录损坏，已阻止运行。');
  const cwd = effectiveCwd(task);
  if (path.join(w.repoRoot, w.relativeDir) !== task.cwd) throw new Error('Worktree 来源目录不匹配。');
  checkClaim(run, w);
  if (w.state === 'ready') {
    await managedWorktrees.verify(requireReadyWorktree(task, cwd));
    if (!w.needsCheck) return w;
    const ready = { ...w, needsCheck: undefined, reason: undefined };
    runCommittedTransaction(() => {
      checkClaim(run, w);
      rozDb.saveWorktree(run.owner, run.task, ready);
    });
    return ready;
  }
  if (w.state !== 'pending' || w.blockedRunId) throw new Error('Worktree 创建未完成，请先核对现场。');
  checkWorktreePath(task.id, w);
  const creating: RozWorktree = { ...w, state: 'creating', operationId: randomUUID() };
  const { baseSha, branchMode } = await managedWorktrees.create(w, (expectedSha, baseline) => {
    checkWorktreePath(task.id, w, true);
    creating.expectedSha = expectedSha;
    creating.baseline = baseline;
    runCommittedTransaction(() => {
      const current = checkClaim(run, w);
      if (current.deletion || current.status === 'stopping' || current.status === 'stopped') throw new Error('任务已停止或删除。');
      rozDb.saveWorktree(run.owner, run.task, creating);
    });
  });
  checkWorktreePath(task.id, w);
  return runCommittedTransaction(() => {
    // If stopped during add, keep the verified identity but never enqueue the stopped turn.
    checkClaim(run, creating);
    const ready: RozWorktree = { ...w, state: 'ready', branchMode, branchOwned: branchMode !== 'existing', branchDeleted: undefined,
      baseSha, baseline: creating.baseline, rebuildFrom: undefined, tip: undefined,
      mergedBaseSha: undefined, mergeKind: undefined, needsCheck: undefined, reason: undefined };
    rozDb.saveWorktree(run.owner, run.task, ready);
    return ready;
  });
}

/** Worker retries are explicit: preserve the original queued input byte-for-byte, even after a restart. */
export function blockWorktree(run: RozRun, error: unknown) {
  runCommittedTransaction(() => {
    const task = rozDb.getTask(run.owner, run.task);
    if (!task?.worktree || task.deletion || ['stopping', 'stopped'].includes(task.status) || !rozDb.ownsWorktreeClaim(run)) return;
    const reason = error instanceof Error ? error.message : 'Worktree 预检失败，请核对后重试。';
    rozDb.unclaimWorktreeRun(run.id);
    const canRebuild = error instanceof Error && 'canRebuild' in error && error.canRebuild === true;
    rozDb.saveWorktree(run.owner, run.task, { ...task.worktree, blockedRunId: run.id, reason, ...(canRebuild && { canRebuild: true }) });
    afterCommit(() => broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), run.owner));
  });
}
