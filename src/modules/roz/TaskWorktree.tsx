import { GitBranch } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TaskPathCopy } from '@/modules/roz/TaskPathCopy';
import { api, readApiJson } from '@/shared/api';
import { Dialog, DialogContent } from '@/shared/ui/Dialog';
import { createClientToken } from '@/shared/utils';
import type { RozDetail, RozTask } from '@shared/roz';

type CleanupPreview = {
  revision: number;
  generation: number;
  tip: string;
  fingerprint: string;
  confirmation: string;
  branch: string;
  worktreePath: string;
  dirty: boolean;
  changes: string;
};

const ACTION = 'rounded-lg border bg-card px-3 py-2 font-medium hover:bg-muted disabled:opacity-50';
const NOTICE = 'rounded-md bg-amber-500/10 px-2 py-1.5 text-amber-800 dark:text-amber-300';
const STATE = { pending: 'queued', creating: 'worktreeCreating', ready: 'worktreeReady', removing: 'worktreeRemoving', removed: 'worktreeRemoved' };

/** TaskDetailView places this card in TaskDashboard only for isolated tasks. */
export function TaskWorktree({ task, runs, run, busy }: {
  task: RozTask;
  runs: RozDetail['runs'];
  run: (operation: () => Promise<void>) => Promise<void>;
  busy: boolean;
}) {
  const { t } = useTranslation('roz');
  // A confirmation belongs to the exact preview, even if the next preview lists identical paths.
  const [preview, setPreview] = useState<(CleanupPreview & { changed: boolean })>();
  // Keep preflight and recovery errors next to the controls, visible even on a narrow screen.
  const [error, setError] = useState('');
  const tree = task.worktree;
  const valid = tree && tree.state !== 'invalid' ? tree : undefined;
  const blocked = valid?.blockedRunId;
  const attention = tree?.state === 'invalid' || blocked || valid?.needsCheck;
  const canClean = valid?.state === 'ready' && !attention && !task.deletion && !task.activeSessionRole
    && ['completed', 'stopped', 'failed', 'interrupted'].includes(task.status)
    && task.latestSessionRunState !== 'active' && task.latestSessionRunState !== 'queued'
    && !runs.some(({ state }) => state === 'queued' || state === 'active');
  const canRetry = blocked && !task.deletion && task.status === 'queued' && ['pending', 'creating', 'ready'].includes(valid.state);
  const canRebuild = canRetry && valid.state === 'pending' && valid.branchMode === 'existing' && valid.baseline && valid.canRebuild;
  // A poll can observe our own transient removing state before a conflict returns a fresh preview.
  if (preview && !busy && !canClean) setPreview(undefined);

  async function inspect(changed: boolean) {
    const snapshot = await readApiJson<CleanupPreview>(await api.roz.previewWorktreeCleanup(task.id));
    if (snapshot.revision !== task.revision || snapshot.generation !== valid?.generation
      || snapshot.branch !== valid.branch || snapshot.worktreePath !== valid.worktreePath) {
      throw new Error(t('taskChanged'));
    }
    setPreview({ ...snapshot, changed });
  }

  function perform(action: 'preview' | 'cleanWorktree' | 'retryWorktree' | 'rebuildWorktree') {
    void run(async () => {
      setError('');
      try {
        if (action === 'preview') return await inspect(false);
        const command = { action, revision: task.revision, requestId: createClientToken() };
        if (action === 'cleanWorktree') {
          if (!canClean || !preview) return;
          const { generation, tip, fingerprint, confirmation } = preview;
          const response = await api.roz.taskCommand(task.id, { ...command, generation, tip, fingerprint, confirmation });
          if (response.status === 409) return await inspect(true);
          await readApiJson(response);
          setPreview(undefined);
        } else {
          await readApiJson(await api.roz.taskCommand(task.id, { ...command, blockedRunId: blocked }));
        }
      } catch (err) {
        setPreview(undefined);
        setError((err as Error).message);
      }
    });
  }

  return (
    <section aria-label="Worktree" className="rounded-xl border bg-card text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><GitBranch aria-hidden size={15} />Worktree</h3>
        <span className={attention ? NOTICE : 'rounded-md bg-muted px-2 py-1 text-muted-foreground'}>
          {t(attention || !valid ? 'attentionTasks' : STATE[valid.state])}
        </span>
      </div>
      <div className="space-y-3 p-4 leading-relaxed">
        {valid && <>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
            <dt className="text-muted-foreground">{t(valid.branchMode === 'existing' ? 'worktreeExisting' : 'worktreeOwned')}</dt>
            <dd dir="auto" className="font-mono">{valid.branch}</dd>
            <dt className="text-muted-foreground">{t('worktreeBaseline')}</dt>
            <dd dir="auto" className="font-mono">{valid.baseline || t('worktreeUnknown')}</dd>
          </dl>
          {valid.effectiveCwd && <div>
            <h4 className="mb-1 text-muted-foreground">{t('workDirectory')}</h4>
            <div className="flex items-start gap-2 rounded-lg border bg-muted/40 p-2">
              <code dir="auto" className="min-w-0 flex-1 break-all">{valid.effectiveCwd}</code>
              <TaskPathCopy path={valid.effectiveCwd} compact />
            </div>
          </div>}
          {valid.needsAttention && valid.state === 'ready' && <p className={NOTICE}>{t('worktreeIdle')}</p>}
        </>}
        {tree?.reason && tree.state !== 'removed' && <p className="text-muted-foreground">{tree.reason}</p>}
        {canRebuild && <p className={NOTICE}>{t('worktreeRebuildHint', { baseline: valid.baseline })}</p>}
        {error && <p role="alert" className="text-red-700 dark:text-red-300">{error}</p>}
        {canRetry && <div className="flex flex-wrap gap-2">
          <button className={ACTION} disabled={busy} onClick={() => perform('retryWorktree')}>{t('common:buttons.retry')}</button>
          {canRebuild && <button className={ACTION} disabled={busy} onClick={() => perform('rebuildWorktree')}>{t('worktreeRebuild')}</button>}
        </div>}
        {canClean && <button className={`${ACTION} text-red-700 dark:text-red-300`} disabled={busy}
          onClick={() => perform('preview')}>{t('worktreeClean')}</button>}
      </div>
      <Dialog open={Boolean(canClean && preview)} onOpenChange={open => { if (!busy && !open) setPreview(undefined); }}>
        {preview && <DialogContent aria-label={t('worktreeClean')} className="max-h-[90dvh] w-[calc(100%-2rem)] space-y-3 overflow-y-auto p-4 text-sm [overflow-wrap:anywhere] sm:p-5">
          <h3 className="text-base font-semibold">{t('worktreeClean')}</h3>
          {preview.changed && <p role="alert" className={NOTICE}>{t('worktreeChanged')}</p>}
          <div className="space-y-1 rounded-lg border bg-muted/40 p-3 font-mono text-xs">
            <p>{preview.branch} · {preview.tip.slice(0, 10)}</p>
            <p className="break-all text-muted-foreground">{preview.worktreePath}</p>
          </div>
          <p>{t('worktreeWarning')}</p>
          <p>{t('worktreeKeep')}</p>
          <p className="text-xs text-muted-foreground">{t(preview.dirty ? 'worktreeChanges' : 'worktreeCleanStatus')}</p>
          {preview.changes && <pre dir="ltr" className="max-h-36 overflow-y-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-2 text-xs">{preview.changes}</pre>}
          <div className="flex flex-wrap justify-end gap-2 pt-1">
            <button className={ACTION} disabled={busy} onClick={() => setPreview(undefined)}>{t('common:buttons.cancel')}</button>
            <button className="rounded-lg bg-red-700 px-3 py-2 font-medium text-white hover:bg-red-800 disabled:opacity-50"
              disabled={busy} onClick={() => perform('cleanWorktree')}>{t('worktreeConfirm')}</button>
          </div>
        </DialogContent>}
      </Dialog>
    </section>
  );
}
