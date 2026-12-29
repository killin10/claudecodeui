import { ArrowUpRight, ChevronDown, Clock, History, Settings2, Timer } from 'lucide-react';
import { useImperativeHandle, useMemo, useState } from 'react';
import type { ReactNode, Ref } from 'react';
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
import { formatDateTime24, parseSessionActivity } from '@/shared/utils';
import type { RozDetail, RozExecution, RozRunState, RozTask } from '@shared/roz';

const RUN_BADGES: Record<RozRunState, [string, string]> = {
  active: ['running', 'bg-blue-500/10 text-blue-700 dark:text-blue-300'],
  queued: ['queued', 'bg-muted text-muted-foreground'],
  succeeded: ['succeeded', 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'],
  failed: [ROZ_TASK_STATUS_KEYS.failed, 'bg-red-500/10 text-red-700 dark:text-red-300'],
  interrupted: [ROZ_TASK_STATUS_KEYS.interrupted, 'bg-red-500/10 text-red-700 dark:text-red-300'],
  cancelled: ['cancelled', 'bg-muted text-muted-foreground'],
};

function durationFormatter(language: string) {
  const format = (unit: string) => new Intl.NumberFormat(language, {
    style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1,
  }).format;
  const minutes = format('minute');
  const seconds = format('second');
  const milliseconds = format('millisecond');
  return (ms: number) => {
    if (ms < 1000) return milliseconds(ms);
    if (ms < 60_000) return seconds(ms / 1000);
    const rest = Math.floor(ms / 1000) % 60;
    return [minutes(Math.floor(ms / 60_000)), rest && seconds(rest)].filter(Boolean).join(' ');
  };
}

function RunSummary({ run, duration, serverNow }: {
  serverNow?: number;
  run: RozDetail['runs'][number];
  duration: (ms: number) => string;
}) {
  const { t } = useTranslation('roz');
  const active = run.state === 'active';
  const start = run.startedAt && parseSessionActivity(run.startedAt);
  const end = active ? serverNow : run.finishedAt && parseSessionActivity(run.finishedAt);
  const elapsed = typeof start === 'number' && typeof end === 'number' && end >= start ? end - start : undefined;
  const stats = run.runStats;
  const top = stats?.top;
  const tool = (name: string) => name === '其他工具' ? t('runOtherTool') : name;
  if (elapsed === undefined && stats?.ttftMs === undefined && stats?.calls === undefined) return null;
  const facts = (
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 font-medium tabular-nums">
      {elapsed !== undefined && <span className="inline-flex items-center gap-1">
        <Timer aria-hidden size={13} />{active ? t('runElapsed', { time: duration(elapsed) }) : duration(elapsed)}
      </span>}
      {stats?.ttftMs !== undefined && <span className="text-teal-700 dark:text-teal-300" title={t('runFirstOutput')}>
        TTFT {duration(stats.ttftMs)}
      </span>}
      {stats?.calls !== undefined && <span>{t(stats.coverage === 'partial' ? 'runAtLeast' : 'runCalls', { count: stats.calls })}</span>}
      {stats?.failed !== undefined && <span className={stats.failed ? 'text-red-700 dark:text-red-300' : 'text-muted-foreground'}>
        {t('runFailures', { count: stats.failed })}
      </span>}
      {top?.length ? <span>{t('runSlowest')} <code>{tool(top[0][0])}</code> {duration(top[0][1])}</span> : null}
    </span>
  );
  if (!top?.length) return <div className="py-1">{facts}</div>;
  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none items-center gap-1 rounded py-1 hover:text-primary focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        {facts}
        <ChevronDown aria-hidden size={14} className="shrink-0 text-muted-foreground group-open:rotate-180" />
      </summary>
      <ol className="mt-1 space-y-1 rounded-md bg-muted/60 px-2.5 py-2" aria-label={t('runSlowest')}>
        {top.map(([name, ms], index) => (
          <li className="flex items-center gap-2 tabular-nums" key={index}>
            <span className="text-muted-foreground">{index + 1}.</span>
            <code>{tool(name)}</code><span className="ms-auto">{duration(ms)}</span>
          </li>
        ))}
      </ol>
    </details>
  );
}

type RunFocus = Ref<(id: string) => void>;

function RunHistory({ detail, focusRun }: { detail: RozDetail; focusRun?: RunFocus }) {
  const { t, i18n } = useTranslation('roz');
  const duration = useMemo(() => durationFormatter(i18n.language), [i18n.language]);
  type Page = Pick<RozDetail, 'runs' | 'beforeRun'>;
  // Polling owns the head. Keep only explicitly requested older pages for this cursor.
  const [older, setOlder] = useState<Page>({ runs: [], beforeRun: detail.beforeRun });
  // Prevent duplicate page requests and let a failed page retry without losing the visible history.
  const [loading, setLoading] = useState(false);
  // A page failure must not replace the task's own error or hide a successful command.
  const [error, setError] = useState('');
  const runs = [...detail.runs, ...older.runs];
  const total = detail.runCount ?? runs.length;
  function focus(id: string) {
    const node = document.getElementById('run-' + id);
    node?.focus({ preventScroll: true });
    node?.scrollIntoView?.({ block: 'center' });
    return !!node;
  }
  useImperativeHandle(focusRun, () => id => {
    if (!focus(id)) void loadEarlier(id);
  });
  async function loadEarlier(target?: string) {
    if (!older.beforeRun || loading) return;
    setLoading(true);
    setError('');
    try {
      let cursor = older.beforeRun;
      const additions: Page['runs'] = [];
      do {
        const page = await readApiJson<Page>(await api.roz.taskDetail(detail.task.id, {}, cursor));
        additions.push(...page.runs);
        if (!target || !page.beforeRun || page.runs.some(run => run.id === target)) {
          setOlder({ beforeRun: page.beforeRun, runs: [...older.runs, ...additions] });
          if (target) requestAnimationFrame(() => focus(target));
          break;
        }
        cursor = page.beforeRun;
      } while (cursor);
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
          const times = [['plannedTime', run.scheduledFor], ['queuedAt', run.createdAt], ['startedAt', run.startedAt], ['finishedAt', run.finishedAt]] as const;
          const [label, color] = RUN_BADGES[run.state];
          return (
            <li key={run.id} id={'run-' + run.id} tabIndex={-1} className="space-y-1.5 px-4 py-3 text-xs focus:bg-primary/10 focus:outline-none">
              <div className="flex flex-wrap items-center gap-1.5">
                <strong className="font-mono">#{total - index}</strong>
                <span className="rounded border bg-muted/40 px-1.5 py-0.5">{run.role === 'reviewer' && run.runStats?.reviewRound
                  ? t('runReviewRound', { count: run.runStats.reviewRound })
                  : t(run.role === 'reviewer' ? 'reviewerRole' : 'executorRole')}</span>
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
              <RunSummary run={run} duration={duration} serverNow={detail.serverNow} />
              {times.map(([key, value]) => value && Number.isFinite(parseSessionActivity(value)) && (
                <div key={key} className="flex flex-wrap justify-between gap-x-2 text-muted-foreground">
                  <span>{t(key)}</span>
                  <time dateTime={value} className="tabular-nums">{formatDateTime24(new Date(parseSessionActivity(value)), i18n.language, { timeZone: detail.task.trackingZone || undefined })}</time>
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
export function TaskDashboard({ task, detail, busy, change, clearError, children, focusRun }: {
  focusRun?: RunFocus;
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
      <RunHistory focusRun={focusRun} key={detail.beforeRun} detail={detail} />
    </aside>
  );
}
