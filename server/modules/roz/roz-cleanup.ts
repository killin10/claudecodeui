import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setImmediate as yieldBatch } from 'node:timers/promises';

import { appConfigDb, rozDb, sessionControlDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { managedWorktrees, worktreeCleanup } from '@/modules/worktrees/index.js';
import { AppError, type RozWorktree } from '@/shared/index.js';

import { checkWorktreePath } from './roz-paths.js';
import { wakeRozWorker } from './roz-wake.js';
import { reopenWorktree } from './roz-worktree.js';
import { afterCommit, rozService, runCommittedTransaction } from './roz.service.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const confirmationKey = randomBytes(32);
const automatic = ['completed', 'stopped'];
const manualStates = [...automatic, 'failed', 'interrupted'];
const checkReason = 'Worktree 状态异常，请核对目录和 Git 登记。';

function conflict(): never {
  throw new AppError('无法清理 Worktree，请核对任务和目录后重新确认。', { code: 'WORKTREE_CHANGED', statusCode: 409 });
}

function changed(owner: number) {
  afterCommit(() => {
    wakeRozWorker();
    broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event' }), owner);
  });
}

function sessions(owner: number, id: string) {
  const rows = rozDb.listTaskRuntimeSessions(owner, id);
  if (rows.some(row => sessionControlDb.pending(row.session_id))) conflict();
  return rows;
}

async function checkProcesses(owner: number, id: string) {
  const rows = sessions(owner, id);
  if (!rows.length) return;
  const running = await sessionsService.listRunningSessions();
  if (rows.some(row => running.some(item => item.sessionId === row.session_id))) conflict();
}

// No Git, network or filesystem inside this fence. Re-read after every asynchronous preflight.
function candidate(owner: number, id: string, manual: boolean) {
  const task = rozService.task(owner, id);
  rozDb.writable(owner,task.originThreadId ?? null);
  const w = task.worktree;
  if (task.deletion || w?.state !== 'ready' || w.blockedRunId || (!manual && w.needsCheck)
    || !(manual ? manualStates : automatic).includes(task.status)
    || path.join(w.repoRoot, w.relativeDir) !== task.cwd
    || rozDb.hasRunInState({ task: id, state: 'queued' }) || rozDb.hasRunInState({ task: id, state: 'active' })) conflict();
  sessions(owner, id);
  return { owner, id, w, status: task.status, revision: task.revision };
}

type Candidate = ReturnType<typeof candidate>;
function recheck(item: Candidate, manual: boolean) {
  const latest = candidate(item.owner, item.id, manual);
  if (latest.status !== item.status || latest.revision !== item.revision || JSON.stringify(latest.w) !== JSON.stringify(item.w)) conflict();
}

async function inspect(item: Candidate, manual: boolean) {
  checkWorktreePath(item.id, item.w);
  await checkProcesses(item.owner, item.id);
  return worktreeCleanup.inspect(item.w, manual);
}

function ticket(item: Candidate, snapshot: Awaited<ReturnType<typeof inspect>>) {
  const { id, owner, revision, status, w } = item;
  const { tip, fingerprint } = snapshot;
  const generation = w.generation;
  const confirmation = createHmac('sha256', confirmationKey)
    .update(JSON.stringify([owner, id, status, revision, generation, tip, fingerprint, w.lastCleanupAttempt])).digest('hex');
  return { revision, generation, tip, fingerprint, confirmation };
}

/** Authenticated GET for the task dashboard. No receipt, mutation or session allocation. */
export async function previewCleanup(owner: number, id: string) {
  const item = candidate(owner, id, true);
  try {
    const snapshot = await inspect(item, true);
    recheck(item, true);
    return { ...ticket(item, snapshot), branch: item.w.branch, worktreePath: item.w.worktreePath,
      dirty: snapshot.dirty, changes: snapshot.changes,
      warning: '清理 Worktree 会删除未提交的修改及被忽略的文件，保留所有分支、任务记录和 Artifact。请先停止外部写入。' };
  } catch { return conflict(); }
}

async function proof(w: RozWorktree, tip: string, now: number, fresh?: string):
  Promise<Pick<RozWorktree, 'mergedBaseSha' | 'mergeKind'> | undefined> {
  if (w.terminalAt == null || now < w.terminalAt) return;
  if (tip === w.baseSha) {
    if (now - w.terminalAt < DAY) return;
    if (w.branchOwned) return {};
  }
  return worktreeCleanup.mergedIntoBaseline(w, tip, fresh);
}

// A concurrent reply owns the new task status, summary and idle clock. Merge only our operation's fields.
function finish(owner: number, id: string, op: RozWorktree, result: 'ready' | 'removed' | 'check') {
  runCommittedTransaction(() => {
    const w = rozDb.getTask(owner, id)?.worktree;
    if (w?.state !== 'removing' || w.operationId !== op.operationId || w.generation !== op.generation) return;
    const removed = result === 'removed';
    rozDb.saveWorktree(owner, id, { ...w, state: removed ? 'removed' : 'ready', operationId: undefined,
      needsCheck: result === 'check' || undefined, reason: result === 'check' ? checkReason : removed ? 'Worktree 已清理' : undefined,
      lastCleanupAttempt: removed ? undefined : op.operationId, branchDeleted: removed ? op.branchDeleted : undefined,
      needsAttention: undefined, removedThrough: removed ? rozDb.lastOutputId(id) : w.removedThrough,
      ...(!removed && { tip: undefined, mergedBaseSha: undefined, mergeKind: undefined }) });
    if (removed) reopenWorktree(owner, id);
    changed(owner);
  });
}

async function reconcile(w: RozWorktree) {
  try {
    if (w.state === 'removing') {
      if (!w.tip || !w.operationId) return 'check';
      if (await worktreeCleanup.absent(w)) return 'removed';
    }
    await managedWorktrees.verifySource(w);
    await managedWorktrees.verify(w, w.state === 'removing' ? w.tip : undefined);
    return 'ready';
  } catch { return 'check'; }
}

async function remove(item: Candidate, snapshot: Awaited<ReturnType<typeof inspect>>, now: number,
  fresh?: string, input?: Record<string, unknown>) {
  const { owner, id, w } = item;
  const manual = Boolean(input);
  const { tip } = snapshot;
  if (input && Object.entries(ticket(item, snapshot)).some(([key, value]) => input[key] !== value)) conflict();
  const evidence = manual ? {} : !snapshot.dirty && await proof(w, tip, now, fresh);
  if (!evidence) {
    if (w.terminalAt != null && now - w.terminalAt >= 14 * DAY && !w.needsAttention) runCommittedTransaction(() => {
      recheck(item, false);
      rozDb.saveWorktree(owner, id, { ...w, needsAttention: true });
      changed(owner);
    });
    return;
  }
  // Never swap the proof stored for a future rebuild while the operation is in flight.
  async function stillEligible() {
    const latest = await proof(w, tip, now, fresh);
    return latest && latest.mergeKind === op.mergeKind && latest.mergedBaseSha === op.mergedBaseSha;
  }
  const op: RozWorktree = { ...w, ...evidence, tip, state: 'removing', operationId: randomUUID() };
  await managedWorktrees.serial(w.commonDir, async () => {
    await checkProcesses(owner, id);
    runCommittedTransaction(() => {
      recheck(item, manual);
      rozDb.retireWorktreeSessions(owner, id);
      rozDb.saveWorktree(owner, id, op);
      changed(owner);
    });
    try {
      const last = await inspect(item, manual);
      if (last.tip !== tip || (manual ? snapshot.fingerprint !== last.fingerprint : last.dirty)) conflict();
      if (!manual && !await stillEligible()) conflict();
      await checkProcesses(owner, id);
      const entry = await managedWorktrees.verify(w, tip);
      if (entry.isLocked) conflict();
      const current = rozDb.getTask(owner, id)?.worktree;
      if (current?.state !== 'removing' || current.operationId !== op.operationId) conflict();
      sessions(owner, id);
      checkWorktreePath(id, op);
      await worktreeCleanup.remove(op, manual);
    } catch (error) {
      finish(owner, id, op, await reconcile(op));
      throw error;
    }
    // Failure here only retains a local branch; never retry or roll back directory removal.
    try {
      if (!manual && op.branchOwned && await stillEligible()) {
        const current = rozDb.getTask(owner, id)?.worktree;
        if (current?.state === 'removing' && current.operationId === op.operationId) {
          op.branchDeleted = await worktreeCleanup.deleteOwnedBranch(op);
        }
      }
    } catch { /* branch no longer provably safe */ }
    finish(owner, id, op, 'removed');
  });
}

/** Web taskCommand only. Unlike ordinary commands, duplicate confirmation is a conflict, not a replay. */
export async function cleanWorktree(owner: number, id: string, input: Record<string, unknown>) {
  const item = candidate(owner, id, true);
  if (input.revision !== item.revision || input.generation !== item.w.generation || !input.confirmation) conflict();
  try { await remove(item, await inspect(item, true), Date.now(), undefined, input); }
  catch { return conflict(); }
  return rozService.task(owner, id);
}

async function refresh(items: Candidate[], now: number) {
  const { w } = items[0];
  const names = [...new Set(items.flatMap(({ w }) => w.baseline ? [w.baseline] : []))];
  if (!names.length) return;
  await managedWorktrees.verifySource(w);
  const key = 'roz.fetch.' + createHash('sha256').update(w.commonDir).digest('hex');
  // A restart (including after a failed fetch) must not reset the repository's budget.
  if (!runCommittedTransaction(() => {
    const last = appConfigDb.get(key);
    if (last && now - Number(last) < HOUR) return false;
    appConfigDb.set(key, String(now));
    return true;
  })) return;
  return worktreeCleanup.refreshBaselines(w.repoRoot, names);
}

/** Worker runs at most two repository batches concurrently, with no network inside the local queue. */
export async function sweepWorktrees(at?: number) {
  const now = at ?? Date.now();
  const groups = new Map<string, Candidate[]>();
  let count = 0;
  for (const { owner, id } of rozDb.worktreeCandidates(false)) {
    if (++count % 32 === 0) await yieldBatch();
    try {
      const item = candidate(owner, id, false);
      checkWorktreePath(id, item.w);
      const group = groups.get(item.w.commonDir) ?? [];
      group.push(item);
      groups.set(item.w.commonDir, group);
    } catch { /* skip busy, damaged or inaccessible tasks */ }
  }
  const queue = groups.values();
  async function batch() {
    for (const items of queue) {
      const remote = new Map<Candidate, Awaited<ReturnType<typeof inspect>>>();
      for (const item of items) {
        try {
          recheck(item, false);
          const snapshot = await inspect(item, false);
          const unchanged = item.w.baseSha === snapshot.tip;
          if (snapshot.dirty || !item.w.baseline || (unchanged && item.w.branchOwned)) {
            await remove(item, snapshot, now);
          } else if (!unchanged || now - (item.w.terminalAt ?? now) >= DAY) {
            remote.set(item, snapshot);
          }
        } catch { /* invalid, busy, or changed since the scan began */ }
      }
      if (!remote.size) continue;
      const fresh = await refresh([...remote.keys()], at ?? Date.now()).catch(() => undefined);
      for (const [item, snapshot] of remote) {
        await remove(item, snapshot, now, fresh?.get(item.w.baseline ?? '')).catch(() => {});
      }
    }
  }
  await Promise.all([batch(), batch()]);
}

/** Worker startup snapshots pre-existing operations only. Never resume an add or replay a remove. */
export async function recoverWorktrees() {
  for (const { owner, id, worktree } of rozDb.worktreeCandidates(true)) {
    const task = rozDb.getTask(owner, id);
    const w = task?.worktree;
    if (!w || w.state === 'invalid') continue;
    // SQLite may serialize millisecond timestamps as reals. A reply also clears the
    // clock while removing: only the operation and generation identify that fence.
    const original = JSON.parse(worktree) as RozWorktree;
    if (w.state !== original.state || w.operationId !== original.operationId || w.generation !== original.generation) continue;
    const snapshot = JSON.stringify(w);
    let result: Awaited<ReturnType<typeof reconcile>> = 'check';
    try {
      checkWorktreePath(id, w);
      if (w.state !== 'creating') result = await reconcile(w);
    } catch { /* keep the scene for inspection */ }
    if (w.state === 'removing') finish(owner, id, w, result);
    else runCommittedTransaction(() => {
      const current = rozDb.getTask(owner, id);
      if (!current || current.deletion || JSON.stringify(current.worktree) !== snapshot) return;
      if (result === 'check' || w.needsCheck || (automatic.includes(current.status) && !w.terminalAt)) {
        rozDb.saveWorktree(owner, id, { ...w, needsCheck: result === 'check' || undefined,
          reason: result === 'check' ? checkReason : w.blockedRunId ? w.reason : undefined,
          terminalAt: w.terminalAt ?? (automatic.includes(current.status) ? Date.now() : undefined) });
        changed(owner);
      }
    });
  }
}
