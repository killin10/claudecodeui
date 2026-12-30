import { memo, useEffect, useRef, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  AlertCircle, ArrowLeft, ChevronRight, FileText, MessageCircle, Pause, Play, Square,
} from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { createClientToken, formatDateTime24 } from '@/shared/utils';
import { RecurringActionButton, TaskRequirements, TaskSchedule } from '@/modules/roz/RecurringTaskControls';
import { useThreadReadOnly } from '@/modules/roz/context/RozPresenceContext';
import { ExtendWait, WaitBadge, WaitOverview, WaitTimeoutActions } from '@/modules/roz/WaitOnce';
import { SensorPanel } from '@/modules/roz/SensorPanel';
import { ArtifactReader } from '@/modules/roz/ArtifactReader';
import { TaskDashboard } from '@/modules/roz/TaskDashboard';
import { TaskWorktree } from '@/modules/roz/TaskWorktree';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import { TaskPathCopy } from '@/modules/roz/TaskPathCopy';
import { TaskReviewStatus, TaskStatus } from '@/modules/roz/TaskStatus';
import {
  ROZ_CONVERSATION_PATH,
  rozSessionLink,
  rozArtifactAnchorId,
  rozArtifactHash,
  rozEventLink,
  rozReplyLink,
  createRozOutputLocationState,
} from '@/modules/roz/utils/rozNavigation';
import { taskDisplayStatus } from '@shared/roz';
import type { RozDetail, RozExecution, RozTask } from '@shared/roz';

const PRIMARY = 'inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:opacity-90';
const SECONDARY = 'inline-flex items-center gap-1.5 rounded-lg border bg-card px-3 py-2 text-xs font-medium hover:bg-muted disabled:opacity-50';
const CARD = 'group rounded-xl border bg-card';
const ERROR = 'border-red-500/35 bg-red-500/10 text-red-700 dark:text-red-300';

function PanelHeading({ children, count }: { children: ReactNode; count?: ReactNode }) {
  return (
    <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3.5 text-sm font-semibold group-open:border-b [&::-webkit-details-marker]:hidden">
      {children}
      {count != null && <span className="rounded-full bg-muted px-1.5 text-xs font-normal text-muted-foreground">{count}</span>}
      <ChevronRight aria-hidden size={15} className="ms-auto shrink-0 text-muted-foreground transition-transform group-open:!rotate-90 motion-reduce:transition-none" />
    </summary>
  );
}

// The workspace is hidden on detail routes. Use the same handoff as the output list.
const DetailMarkdown = memo(function DetailMarkdown({ children }: { children: string }) {
  const navigate = useNavigate();
  return (
    <TaskMarkdown openFile={(path, line) => navigate(ROZ_CONVERSATION_PATH, {
      state: createRozOutputLocationState(path, line),
    })}>{children}</TaskMarkdown>
  );
});

function OutputPath({ path }: { path: string }) {
  return (
    <>
      <Link to={ROZ_CONVERSATION_PATH} state={createRozOutputLocationState(path)}
        className="min-w-0 flex-1 break-all font-mono text-xs text-primary hover:underline">
        {path}
      </Link>
      <TaskPathCopy path={path} />
    </>
  );
}

function Outputs({ files = [], artifacts }: Pick<RozDetail, 'files' | 'artifacts'>) {
  const { t } = useTranslation('roz');
  const { hash } = useLocation();
  if (!files.length && !artifacts.length) return null;
  return (
    <section className="space-y-2.5">
      <h3 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"><FileText aria-hidden size={14} />{t('outputs')}</h3>
      {files.map((file, index) => (
        <div key={file.path + index} className="flex items-center gap-2 rounded-xl border bg-card px-4 py-3 text-xs">
          <span className="rounded-full bg-muted px-2 py-1 text-muted-foreground">{t(file.change)}</span>
          {file.unavailable ? (
            <div className="min-w-0 flex-1 space-y-1 text-muted-foreground">
              <code className="block break-all">{file.path}</code>
              <span className="inline-block rounded bg-muted px-2 py-1">{t('worktreeRemoved')}</span>
            </div>
          ) : <OutputPath path={file.path} />}
        </div>
      ))}
      {artifacts.map(artifact => (
        <details key={artifact.id} id={rozArtifactAnchorId(artifact.id)} className={CARD}
          open={hash === rozArtifactHash(artifact.id)}
          ref={node => {
            if (node && hash === '#' + node.id && !node.dataset.located) {
              node.dataset.located = 'true';
              node.scrollIntoView?.({ block: 'center' });
            }
          }}>
          <PanelHeading count={`v${artifact.version}`}>
            <FileText aria-hidden size={15} className="shrink-0" />
            <span className="truncate" title={artifact.title}>{artifact.title}</span>
          </PanelHeading>
          <article className="space-y-3 p-4">
            {artifact.path && <div className="flex items-center gap-2"><OutputPath path={artifact.path} /></div>}
            <DetailMarkdown>{artifact.body}</DetailMarkdown>
          </article>
        </details>
      ))}
    </section>
  );
}

/** Rendered by RozTasksView on `/roz/tasks/:id` to inspect and control a single task. */
export function TaskDetailView({ detail, refresh }: { detail: RozDetail; refresh: () => Promise<void> }) {
  const { t, i18n } = useTranslation('roz');
  const navigate = useNavigate();
  // Keep successful changes (including a partial save) until polling catches up with the command receipt.
  const [receipt, setReceipt] = useState<RozTask & { queuedRunId?: string; rotated?: boolean }>();
  const task = receipt && receipt.revision > detail.task.revision
    ? { ...detail.task, ...receipt, sensorBound: receipt.sensorBound, displayStatus: receipt.status === detail.task.status ? detail.task.displayStatus : undefined }
    : detail.task;
  // Pin the editor to the inspected revision, including while polling refreshes the task.
  const [editingSensor, setEditingSensor] = useState<number>();
  const focusRun = useRef<(id: string) => void>(null);
  // Displays mutation errors returned by task control commands.
  const [error, setError] = useState('');
  // Lock the controls for the entire batch, including its final refresh.
  const [busy, setBusy] = useState(false);
  // Retain the same request ID for retries of an unchanged command.
  const pending = useRef<{ key: string; token: string }>();
  // A slow command must not navigate or refresh a different task after the reader leaves.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  // Worktree commands share the task lock, but do not advance its revision. Reload files and runs too.
  async function runWorktree(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await operation();
    } finally {
      if (mounted.current) await refresh();
      setBusy(false);
    }
  }

  type DashboardAction = Parameters<ComponentProps<typeof TaskDashboard>['change']>[0];
  type RecurringAction = Parameters<ComponentProps<typeof TaskSchedule>['change']>[0];
  async function change(action: 'pause' | 'resume' | 'stop' | DashboardAction | RecurringAction) {
    if (busy) return false;
    setBusy(true);
    setError('');
    let deleted = false;
    let revision = task.revision;
    async function send(command: string | RecurringAction, selection?: RozExecution | { cwd: string }) {
      const payload = typeof command === 'string' ? { revision, action: command, ...selection } : command;
      const key = JSON.stringify([task.id, payload]);
      if (pending.current?.key !== key) pending.current = { key, token: createClientToken() };
      const saved = await readApiJson<RozTask>(await api.roz.taskCommand(task.id, { ...payload, requestId: pending.current.token }));
      pending.current = undefined;
      revision = saved.revision;
      setReceipt({ ...saved, rotated: payload.action === 'rotate_session' });
    }
    try {
      if (typeof action === 'string') {
        await send(action);
        deleted = action === 'delete';
        if (deleted && mounted.current) navigate('/roz/tasks', { replace: true });
      } else if ('action' in action) {
        await send(action);
      } else {
        // Validate models in the saved workspace and use its returned revision, not a guessed increment.
        if (action.cwd !== undefined) {
          await send('directory', { cwd: action.cwd });
          action.directorySaved();
        }
        if (action.execution) await send('execution', action.execution);
      }
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      if (mounted.current && !deleted) await refresh();
      setBusy(false);
    }
  }

  const readOnly = useThreadReadOnly(task.originThreadId);
  const status = taskDisplayStatus(task);
  const waiting = !readOnly && status === 'waiting';
  const failed = status === 'failed' || status === 'interrupted';
  const question = waiting && task.question;
  const event = (waiting && task.questionEvent) || detail.conversationEvent;
  // If the refresh fails after admission, keep the task locked until a fresh snapshot arrives.
  const queued = Boolean(receipt?.queuedRunId && (receipt.revision > detail.task.revision ||
    detail.runs.some(run => run.id === receipt.queuedRunId && run.state === 'queued')));
  const hasOpenRun = queued || (detail.hasOpenRun ?? detail.runs.some(run => run.state === 'queued' || run.state === 'active'));
  const paused = task.status === 'paused' || !!detail.schedulingPaused;
  const blocked = hasOpenRun || waiting || !!task.questionId || !!task.deletion || !!task.worktree || !['running', 'paused'].includes(task.status);
  const recurring = { task, busy, change, clearError: () => setError(''), blocked };
  const latestRun = detail.runs[0];
  const scheduledFailure = status === 'scheduled' && ['failed', 'interrupted'].includes(latestRun?.state);
  const issue = failed || scheduledFailure;
  const current = question || (scheduledFailure && latestRun.error) || task.summary || (failed && latestRun?.error);
  // Only collapse the exact assistant copy paired with this timeline event, never equal text from other turns.
  const questions = detail.questions ?? [];
  const paired = new Set(questions.map(entry => entry.summaryMessageId));
  const activity = [
    ...detail.messages.filter(entry => !paired.has(entry.id)),
    ...questions.filter(entry => entry.id !== event || entry.body !== question),
  ].sort((a, b) => b.id - a.id);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link to="/roz/tasks" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft aria-hidden size={15} />{t('backToTasks')}
        </Link>
        {!readOnly && <div className="ms-auto flex min-w-0 flex-wrap justify-end gap-1.5 sm:gap-2 max-sm:[&>button]:px-2">
          {task.trackingCron && <>
            <RecurringActionButton {...recurring} action="run_now" blocked={blocked || paused || !!detail.sensor?.probing} className={SECONDARY} />
            {task.waitOnce && <ExtendWait task={task} disabled={blocked || busy} change={change} />}
            <RecurringActionButton {...recurring} action="rotate_session" className={SECONDARY} />
          </>}
          {['waiting', 'running', 'queued'].includes(task.status) && (
            <button className={SECONDARY} disabled={busy} onClick={() => void change('pause')}><Pause aria-hidden size={13} />{t('pause')}</button>
          )}
          {task.status === 'paused' && (
            <button className={SECONDARY} disabled={busy} onClick={() => void change('resume')}><Play aria-hidden size={13} />{t('resume')}</button>
          )}
          {!['stopping', 'completed', 'stopped'].includes(task.status) && (task.waitOnce && !task.waitOutcome
            ? <RecurringActionButton {...recurring} action="stop" blocked={!!task.deletion} className={SECONDARY + ' text-destructive'} />
            : <button className={SECONDARY} disabled={busy} onClick={() => void change('stop')}><Square aria-hidden size={13} />{t('stop')}</button>
          )}
        </div>}
      </div>
      <header className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-4 sm:px-5">
        <div className="min-w-0 flex-[1_1_22rem] space-y-2">
          <h2 className="text-lg font-semibold leading-snug tracking-tight">{task.title}</h2>
          <div className="flex flex-wrap items-center gap-2 [&>span]:rounded-full [&>span]:bg-muted [&>span]:px-2 [&>span]:py-1">
            <TaskStatus status={queued ? 'queued' : status} />
            {task.waitOnce && <>
              <WaitBadge outcome={task.waitOutcome} />
              <span className="text-xs text-muted-foreground">{t(detail.sensor ? 'waitProbe' : 'waitPoll')}</span>
            </>}
            <TaskReviewStatus policy={task.reviewPolicy} />
            <time className="text-xs text-muted-foreground">{formatDateTime24(new Date(task.updated), i18n.language)}</time>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 empty:hidden">
          {!task.deletion && (task.worktree || task.cwd) && <ArtifactReader key={task.id} taskId={task.id}
            artifacts={detail.artifacts} showDiff diffOnly
            onFileOpen={path => navigate(ROZ_CONVERSATION_PATH, { state: createRozOutputLocationState(path) })}
            onFill={readOnly ? undefined : feedback => navigate(task.originUrl || ROZ_CONVERSATION_PATH, {
              state: { replyTask: { id: task.id, title: task.title, feedback } },
            })} />}
          {task.latestSessionId && <Link className={PRIMARY} to={rozSessionLink(task.latestSessionId)}>{t('openSession')}</Link>}
          {task.latestReviewSessionId && <Link className={SECONDARY} to={rozSessionLink(task.latestReviewSessionId)}>{t('viewReviewSession')}</Link>}
          {event && <Link className={SECONDARY} to={waiting ? rozReplyLink(event, task.originUrl) : rozEventLink(event, task.originUrl)}>
            <MessageCircle aria-hidden size={14} />{t(waiting ? 'replyToTask' : 'inConversation')}
          </Link>}
        </div>
      </header>
      {receipt?.rotated && receipt.revision === task.revision && !error && !hasOpenRun && (
        <p role="status" className="text-sm text-muted-foreground">{t('sessionRotated')}</p>
      )}
      {error && <div role="alert" className={`flex items-start gap-2 rounded-xl border px-4 py-3 text-sm ${ERROR}`}>
        <AlertCircle aria-hidden size={16} className="mt-0.5 shrink-0" />{error}
      </div>}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-4">
          {task.waitOnce && <WaitOverview task={task} detail={detail} />}
          {!readOnly && (detail.sensor || editingSensor !== undefined) && <SensorPanel {...recurring} detail={detail}
            paused={paused} revision={editingSensor} edit={setEditingSensor} openRun={id => focusRun.current?.(id)} />}
          {(current || waiting || issue) && (
            <section className={`space-y-2 rounded-xl border p-4 sm:px-5 ${waiting ? 'border-amber-500/40 bg-amber-500/10 text-amber-800 dark:text-amber-300' : issue ? ERROR : 'bg-card text-muted-foreground'}`}>
              <h3 className="flex items-center gap-1.5 text-xs font-semibold">
                {waiting || issue ? <AlertCircle aria-hidden size={14} /> : <MessageCircle aria-hidden size={14} />}
                {t(waiting ? 'waiting' : issue ? 'eventIssue' : status === 'completed' ? 'eventDelivery' : 'latestUpdate')}
              </h3>
              {current && <DetailMarkdown>{current}</DetailMarkdown>}
              {waiting && task.waitOutcome === 'timed_out' && !task.deletion && !detail.waitDecisionBlocked &&
                <WaitTimeoutActions id={task.id} revision={task.revision} disabled={busy || hasOpenRun} change={change}
                  timezone={detail.triggers?.find(row => row.kind === 'cron')?.timezone || 'UTC'} />}
              {waiting && event && <Link className={PRIMARY} to={rozReplyLink(event, task.originUrl)}><MessageCircle aria-hidden size={14} />{t('replyInChat')}</Link>}
            </section>
          )}
          <Outputs files={detail.files} artifacts={detail.artifacts} />
          {(task.trackingCron || task.requirement || task.criteria) && (
            <TaskRequirements {...recurring}>
              <div className="space-y-3 p-4">
                {task.requirement && <section className="rounded-xl border bg-muted/30 p-4">
                  <h4 className="mb-2 w-fit rounded-full border bg-card px-2 py-1 text-xs font-semibold">{t('executionRequirement')}</h4>
                  <DetailMarkdown>{task.requirement}</DetailMarkdown>
                </section>}
                {task.criteria && <section className="rounded-xl border bg-muted/30 p-4">
                  <h4 className="mb-2 w-fit rounded-full bg-primary/10 px-2 py-1 text-xs font-semibold text-primary">{t('acceptanceCriteria')}</h4>
                  <DetailMarkdown>{task.criteria}</DetailMarkdown>
                </section>}
              </div>
            </TaskRequirements>
          )}
          {activity.length > 0 && <details className={CARD}>
            <PanelHeading count={activity.length}><MessageCircle aria-hidden size={15} />{t('activity')}</PanelHeading>
            <ol className="m-5 space-y-4 border-s ps-4">
              {activity.map(message => (
                <li key={message.id} className="relative">
                  <span aria-hidden className="absolute -start-[1.25rem] top-1 size-2 rounded-full bg-muted-foreground ring-4 ring-card" />
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
                    {t(message.role === 'user' ? 'settings:mcp.scope.user' : 'title')}
                    {message.role === 'question' && (
                      <Link className="inline-flex items-center gap-1 text-primary hover:underline" to={rozEventLink(message.id, task.originUrl)}>
                        <MessageCircle aria-hidden size={14} />{t('inConversation')}
                      </Link>
                    )}
                  </div>
                  <DetailMarkdown>{message.body}</DetailMarkdown>
                </li>
              ))}
            </ol>
          </details>}
        </div>
        <TaskDashboard focusRun={focusRun} key={String(readOnly)} task={task} detail={detail} busy={busy || task.worktree?.state === 'removing'} change={change} clearError={recurring.clearError}>
          {!readOnly && task.worktree && <TaskWorktree
            key={[task.id, task.revision, task.status, task.worktree.state === 'invalid' ? 'invalid' : task.worktree.generation].join(':')}
            task={task} hasOpenRun={hasOpenRun} busy={busy} run={runWorktree} />}
          {!readOnly && (task.trackingCron || task.waitOnce) && <TaskSchedule {...recurring} triggers={detail.triggers} paused={paused} queued={queued}
            configure={detail.sensor || editingSensor !== undefined ? undefined : () => { setError(''); setEditingSensor(task.revision); }} />}
        </TaskDashboard>
      </div>
    </>
  );
}
