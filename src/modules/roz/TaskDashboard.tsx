import { ArrowUpRight, Clock, History, Settings2 } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { ExecutionSelect } from '@/modules/roz/ExecutionSelect';
import { TaskDependencies } from '@/modules/roz/TaskDependencies';
import { useThreadReadOnly } from '@/modules/roz/context/RozPresenceContext';
import { TaskEditButton } from '@/modules/roz/TaskEditButton';
import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { TaskPathCopy } from '@/modules/roz/TaskPathCopy';
import { rozSessionLink } from '@/modules/roz/utils/rozNavigation';
import { api, readApiJson } from '@/shared/api';
import { ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import { formatDateTime24 } from '@/shared/utils';
import type { RozDetail, RozExecution, RozRunState, RozTask } from '@shared/roz';

const RUN_BADGES: Record<RozRunState, [string, string]> = {
  active: ['running', 'bg-blue-500/10 text-blue-700 dark:text-blue-300'],
  queued: ['queued', 'bg-muted text-muted-foreground'],
  succeeded: ['succeeded', 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'],
  failed: [ROZ_TASK_STATUS_KEYS.failed, 'bg-red-500/10 text-red-700 dark:text-red-300'],
  interrupted: [ROZ_TASK_STATUS_KEYS.interrupted, 'bg-red-500/10 text-red-700 dark:text-red-300'],
  cancelled: ['cancelled', 'bg-muted text-muted-foreground'],
};

function RunHistory({ detail }: { detail: RozDetail }) {
  const { t, i18n } = useTranslation('roz');
  type Page = Pick<RozDetail, 'runs' | 'beforeRun'>;
  // Polling owns the head. Keep only explicitly requested older pages for this cursor.
  const [older, setOlder] = useState<Page>({ runs: [], beforeRun: detail.beforeRun });
  // Prevent duplicate page requests and let a failed page retry without losing the visible history.
  const [loading, setLoading] = useState(false);
  // A page failure must not replace the task's own error or hide a successful command.
  const [error, setError] = useState('');
  const runs = [...detail.runs, ...older.runs];
  const total = detail.runCount ?? runs.length;
  async function loadEarlier() {
    if (!older.beforeRun || loading) return;
    setLoading(true);
    setError('');
    try {
      const page = await readApiJson<Page>(await api.roz.taskDetail(detail.task.id, {}, older.beforeRun));
      setOlder({ beforeRun: page.beforeRun, runs: [...older.runs, ...page.runs] });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }
  return (
    <section className="rounded-xl border bg-card">
      <h3 className="flex items-center gap-2 border-b px-4 py-3 text-sm font-semibold">
        <History aria-hidden size={15} />{t('runHistory')}
        <span className="rounded-full bg-muted px-1.5 text-xs font-normal text-muted-foreground">{total}</span>
        {detail.task.trackingZone && <bdi className="ms-auto text-xs font-normal text-muted-foreground">{detail.task.trackingZone}</bdi>}
      </h3>
      {!runs.length && <p className="px-4 py-3 text-xs text-muted-foreground">{t('digestEmpty')}</p>}
      <ol className="divide-y max-lg:max-h-96 max-lg:overflow-y-auto">
        {runs.map((run, index) => {
          const times = [['plannedTime', run.scheduledFor], ['queuedAt', run.createdAt], ['startedAt', run.startedAt]] as const;
          const [label, color] = RUN_BADGES[run.state];
          return (
            <li key={run.id} className="space-y-1.5 px-4 py-3 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <strong className="font-mono">#{total - index}</strong>
                <span className="rounded border bg-muted/40 px-1.5 py-0.5">{t(run.role === 'reviewer' ? 'reviewerRole' : 'executorRole')}</span>
                <span className={`inline-flex items-center gap-1.5 rounded-full px-1.5 py-0.5 font-medium ${color}`}>
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-current" />{t(label)}
                </span>
                {run.session && <Link className="ms-auto inline-flex items-center gap-0.5 font-medium text-primary hover:underline" to={rozSessionLink(run.session)}>
                  {t('openSession')}<ArrowUpRight aria-hidden size={13} />
                </Link>}
              </div>
              <div className="flex items-center justify-between gap-2 text-muted-foreground">
                <TaskExecutionLabel provider={run.provider} model={run.model} fallbackModel={t('defaultModel')} />
              </div>
              {times.map(([key, value]) => value && (
                <div key={key} className="flex flex-wrap justify-between gap-x-2 text-muted-foreground">
                  <span>{t(key)}</span>
                  <time dateTime={value} className="tabular-nums">{formatDateTime24(new Date(value), i18n.language, { timeZone: detail.task.trackingZone || undefined })}</time>
                </div>
              ))}
              {run.error && <p className="whitespace-pre-wrap rounded-md border border-red-500/30 bg-red-500/10 p-2 text-red-700 dark:text-red-300">
                {run.error === 'end_requested' ? t('stopping') : run.error}
              </p>}
            </li>
          );
        })}
      </ol>
      {error && <p className="px-4 py-2 text-xs text-destructive" role="alert">{error}</p>}
      {older.beforeRun && <button className="w-full border-t p-3 text-xs font-medium text-primary hover:bg-muted disabled:opacity-50"
        disabled={loading} onClick={() => void loadEarlier()}>{t('olderRuns')}</button>}
    </section>
  );
}

function Properties({ task }: { task: RozTask }) {
  const { t, i18n } = useTranslation('roz');
  const restricted = ['default', 'plan'].includes(task.permissionMode);
  return (
    <div className="space-y-3.5 p-4 text-xs text-muted-foreground">
      <div className="space-y-1.5">
        <h4>{t('executorAndModel')}</h4>
        <div className="w-fit max-w-full rounded-md border bg-muted/40 px-2 py-1">
          <TaskExecutionLabel provider={task.provider} model={task.model} fallbackModel={t('defaultModel')} />
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5 text-foreground">
        {task.effort && <span className="rounded-md border bg-muted/40 px-2 py-1">{t('effort')}: {task.effort}</span>}
        <span className={`rounded-md border px-2 py-1 ${restricted ? 'border-amber-500/40 bg-amber-500/10 font-medium text-amber-800 dark:text-amber-300' : 'bg-muted/40'}`}>
          {t('chat:codex.permissionMode')}: {task.permissionMode}
        </span>
      </div>
      {!task.worktree && <div className="space-y-1.5">
        <h4>{t('workDirectory')}</h4>
        <div className="flex items-center gap-2 rounded-lg border bg-muted/40 px-2 py-1">
          <code dir="auto" title={task.cwd} className="flex-1 truncate">{task.cwd || t('inheritDirectory')}</code>
          {task.cwd && <TaskPathCopy path={task.cwd} compact />}
        </div>
      </div>}
      {Boolean(task.nextCheck) && !task.trackingCron && <div className="space-y-1.5">
        <h4 className="flex items-center gap-1.5"><Clock aria-hidden size={13} />{t('nextCheck')}</h4>
        {task.nextCheck ? <time className="block">
          {formatDateTime24(new Date(task.nextCheck), i18n.language, { timeZone: task.trackingZone })}
          {task.trackingZone ? ` · ${task.trackingZone}` : ''}
        </time> : null}
      </div>}
      <TaskDependencies task={task} className="[&>span:first-child]:basis-full" />
    </div>
  );
}

type Edits = { execution?: RozExecution; cwd?: string };

/** TaskDetailView keeps configuration and run history alongside the task's reading column. */
export function TaskDashboard({ task, detail, busy, change, clearError, children }: {
  children?: ReactNode;
  task: RozTask;
  detail: RozDetail;
  busy: boolean;
  change: (action: 'end' | 'delete' | (Edits & { directorySaved: () => void })) => Promise<boolean>;
  clearError: () => void;
}) {
  const { t } = useTranslation('roz');
  const readOnly = useThreadReadOnly(task.originThreadId);
  // Only edited fields override the live task snapshot. Closing the editor discards both overrides.
  const [draft, setDraft] = useState<Edits & { catalogPath?: string }>();
  // Keep a destructive confirmation scoped to the revision the user inspected.
  const [deleting, setDeleting] = useState<number>();
  const confirming = deleting !== undefined && deleting === task.revision;
  const execution = draft?.execution;
  const executionChanged = execution && (['provider', 'model', 'effort', 'permissionMode'] as const).some(key => execution[key] !== task[key]);
  const workspace = task.worktree?.state === 'ready' ? task.worktree.effectiveCwd : task.cwd;
  const cwd = !task.worktree && draft?.cwd !== undefined && draft.cwd !== task.cwd ? draft.cwd : undefined;

  function close() {
    setDraft(undefined);
    setDeleting(undefined);
    clearError();
  }

  return (
    <aside className="min-w-0 space-y-4 lg:sticky lg:top-6 lg:max-h-[calc(100dvh-7rem)] lg:self-start lg:overflow-y-auto">
      {children}
      <section className="rounded-xl border bg-card text-xs">
        <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
          <h3 className="flex items-center gap-2 text-sm font-semibold"><Settings2 aria-hidden size={15} />{t('taskManagement')}</h3>
          {!readOnly && !draft && <TaskEditButton disabled={busy || Boolean(task.deletion)} onClick={() => setDraft({})} />}
        </div>
        {!draft ? <Properties task={task} /> : (
          <fieldset disabled={busy} className="min-w-0 space-y-3 p-4 disabled:opacity-60">
            <ExecutionSelect value={execution ?? task} change={value => setDraft({ ...draft, execution: value })} workspacePath={draft.catalogPath ?? workspace} />
            {!task.worktree && <label className="grid grid-cols-1 gap-1 text-sm">
              {t('workDirectory')}
              <input className="min-w-0 rounded-lg border bg-background p-2" value={draft.cwd ?? task.cwd}
                placeholder={t('inheritDirectory')} onChange={event => setDraft({ ...draft, cwd: event.target.value })}
                onBlur={() => {
                  // Query workspace-specific models once the path is entered, not on every keystroke.
                  if (draft.cwd !== undefined) setDraft({ ...draft, catalogPath: draft.cwd });
                }} />
            </label>}
            <div className="flex flex-wrap justify-between gap-2 border-t pt-3">
              <button className="rounded-lg border px-3 py-2 hover:bg-muted" onClick={close}>{t('common:buttons.cancel')}</button>
              <button className="rounded-lg bg-primary px-3 py-2 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                disabled={confirming || (!executionChanged && cwd === undefined)}
                onClick={async () => {
                  const saved = await change({
                    execution: executionChanged ? execution : undefined,
                    cwd,
                    // The resolved path may differ from the input (e.g. a symlink or trailing slash).
                    directorySaved: () => setDraft({ execution }),
                  });
                  if (saved) close();
                }}>{t('settings:actions.saveChanges')}</button>
            </div>
            {confirming ? (
              <div role="group" aria-label={t('common:buttons.delete')} className="space-y-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3">
                <p className="text-red-700 dark:text-red-300">{t('deleteConfirm', { title: task.title })}</p>
                <div className="flex flex-wrap gap-2">
                  <button className="rounded-md bg-red-700 px-2 py-1.5 text-white hover:bg-red-800" onClick={() => void change('delete')}>{t('confirmTopicDelete')}</button>
                  <button className="rounded-md border bg-card px-2 py-1.5 hover:bg-muted" onClick={() => setDeleting(undefined)}>{t('common:buttons.cancel')}</button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 border-t pt-3">
                {!['stopped', 'stopping', 'completed'].includes(task.status) && (
                  <button className="rounded-md border px-2 py-1.5 hover:bg-muted" onClick={async () => { if (await change('end')) close(); }}>{t('end')}</button>
                )}
                <button className="ms-auto rounded-md px-2 py-1.5 text-destructive hover:bg-destructive/10" disabled={Boolean(task.deletion)}
                  onClick={() => setDeleting(task.revision)}>{t('common:buttons.delete')}</button>
                <p className="basis-full text-muted-foreground">{t('controlHint')}</p>
              </div>
            )}
          </fieldset>
        )}
      </section>
      <RunHistory key={detail.beforeRun} detail={detail} />
    </aside>
  );
}
