import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Clock,
  FileText,
  History,
  MessageCircle,
  Settings2,
} from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { copyTextToClipboard, createClientToken, formatDateTime24 } from '@/shared/utils';
import { TaskMarkdown } from '@/modules/roz/TaskMarkdown';
import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import { TaskDependencies } from '@/modules/roz/TaskDependencies';
import { TaskReviewStatus, TaskStatus } from '@/modules/roz/TaskStatus';
import { ExecutionSelect } from '@/modules/roz/ExecutionSelect';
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
import type { RozDetail, RozExecution } from '@shared/roz';

const RUN_KEYS: Record<string, string> = {
  ...ROZ_TASK_STATUS_KEYS,
  active: 'running',
  succeeded: 'succeeded',
  cancelled: 'cancelled',
};

/** Rendered by RozTasksView on `/roz/tasks/:id` to inspect and control a single task. */
export function TaskDetailView({ detail, refresh }: { detail: RozDetail; refresh: () => Promise<void> }) {
  const { t, i18n } = useTranslation('roz');
  const { task, artifacts, runs } = detail;
  const reviewer = runs.find(run => run.role === 'reviewer' && run.session === task.latestReviewSessionId);
  const navigate = useNavigate();
  // Displays mutation errors returned by task control commands.
  const [error, setError] = useState('');
  // Holds unsaved execution overrides (provider/model/effort/permissionMode) while editing task management.
  const [draft, setDraft] = useState<RozExecution>();
  // Only mount the execution editor when the reader opens task management.
  const [manage, setManage] = useState(false);
  // Holds unsaved working directory input until saved or cleared.
  const [cwd, setCwd] = useState<string>();
  // Prevents duplicate task commands with different requestIds while one mutation is in flight.
  const [busy, setBusy] = useState(false);
  // Retains one idempotency token per logical task command across retries until inputs change or it succeeds.
  const pendingCommandTokenRef = useRef<{ key: string; token: string } | null>(null);

  async function change(action: string, selection?: RozExecution | { cwd: string }) {
    if (busy) return;
    setBusy(true);
    const commandKey = JSON.stringify({ taskId: task.id, revision: task.revision, action, selection });
    if (pendingCommandTokenRef.current?.key !== commandKey) {
      pendingCommandTokenRef.current = { key: commandKey, token: createClientToken() };
    }
    try {
      await readApiJson(
        await api.roz.taskCommand(task.id, {
          requestId: pendingCommandTokenRef.current.token,
          revision: task.revision,
          action,
          ...selection,
        }),
      );
      pendingCommandTokenRef.current = null;
      if (action === 'delete') {
        navigate('/roz/tasks', { replace: true });
        return;
      }
      if (action === 'execution') setDraft(undefined);
      if (action === 'directory') setCwd(undefined);
      setError('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
    await refresh();
  }

  const { hash } = useLocation();
  const question = taskDisplayStatus(task) === 'waiting' && task.question;
  // Only collapse the exact assistant copy paired with this timeline event, never equal text from other turns.
  const questions = detail.questions ?? [];
  const paired = new Set(questions.map(entry => entry.summaryMessageId));
  const activity = [
    ...detail.messages.filter(entry => !paired.has(entry.id)),
    ...questions.filter(entry => entry.id !== detail.conversationEvent || entry.body !== question),
  ].sort((a, b) => b.id - a.id);
  const current = question || task.summary || (['failed', 'interrupted'].includes(task.status) && runs[0]?.error);

  return (
    <>
      <div className="flex items-center justify-between">
        <Link
          to="/roz/tasks"
          className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft aria-hidden="true" size={15} />
          {t('common:tabs.tasks')}
        </Link>
        <button
          type="button"
          onClick={() => setManage(!manage)}
          aria-expanded={manage}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium text-muted-foreground hover:bg-muted"
        >
          <Settings2 aria-hidden="true" size={15} />
          {t('taskManagement')}
        </button>
      </div>
      {manage && (
        <section className="space-y-3 rounded-xl border bg-card p-4 text-sm">
          <ExecutionSelect value={draft ?? task} change={setDraft} workspacePath={task.cwd} />
          <label className="grid gap-1 text-sm">
            {t('workDirectory')}
            <input
              className="rounded-lg border bg-background p-2"
              value={cwd ?? task.cwd}
              disabled={busy}
              placeholder={t('inheritDirectory')}
              onChange={(event) => setCwd(event.target.value)}
            />
          </label>
          {cwd !== undefined && cwd !== task.cwd && (
            <button
              disabled={busy}
              className="rounded-lg border px-3 py-2 disabled:opacity-50"
              onClick={() => void change('directory', { cwd })}
            >
              {t('common:buttons.save')}
            </button>
          )}
          {draft && (
            <button
              disabled={busy}
              className="rounded-lg border px-3 py-2 disabled:opacity-50"
              onClick={() => void change('execution', draft)}
            >
              {t('saveExecution')}
            </button>
          )}
          <div className="flex flex-wrap gap-2 border-t pt-3 [&>button]:rounded-lg [&>button]:border [&>button]:px-3 [&>button]:py-1.5 [&>button:disabled]:opacity-50 [&>button:hover]:bg-muted">
            {['waiting', 'running', 'queued'].includes(task.status) && (
              <button disabled={busy} onClick={() => void change('pause')}>
                {t('pause')}
              </button>
            )}
            {task.status === 'paused' && (
              <button disabled={busy} onClick={() => void change('resume')}>
                {t('resume')}
              </button>
            )}
            {!['stopping', 'completed', 'stopped'].includes(task.status) && (
              <button disabled={busy} onClick={() => void change('stop')}>
                {t('stop')}
              </button>
            )}
            <details className="text-muted-foreground">
              <summary className="cursor-pointer px-2 py-1.5">{t('schedules:more')}</summary>
              <div className="flex flex-wrap gap-3 px-2 py-1.5">
                {!['stopped', 'stopping', 'completed'].includes(task.status) && (
                  <button disabled={busy} onClick={() => void change('end')}>
                    {t('end')}
                  </button>
                )}
                <button
                  className="text-destructive"
                  disabled={busy || Boolean(task.deletion)}
                  onClick={() => {
                    if (window.confirm(t('deleteConfirm', { title: task.title }))) void change('delete');
                  }}
                >
                  {t('common:buttons.delete')}
                </button>
              </div>
            </details>
          </div>
          <p className="text-xs text-muted-foreground">{t('controlHint')}</p>
        </section>
      )}
      <header className="space-y-2">
        <h2 className="break-words text-xl font-semibold tracking-tight sm:text-2xl">{task.title}</h2>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <TaskStatus status={taskDisplayStatus(task)} />
          <TaskReviewStatus policy={task.reviewPolicy} />
          <time className="text-xs text-muted-foreground">
            {formatDateTime24(new Date(task.updated), i18n.language)}
          </time>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {task.latestSessionId && <Link className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90" to={rozSessionLink(task.latestSessionId)}>
            {t(task.latestSessionRunState === 'active' && taskDisplayStatus(task) === 'running' ? 'liveSession' : 'viewSession')}
          </Link>}
          {task.latestReviewSessionId && <Link className="rounded-lg border bg-card px-3 py-1.5 text-sm font-medium hover:bg-muted" to={rozSessionLink(task.latestReviewSessionId)}>
            {t('viewReviewSession')}
          </Link>}
          <TaskExecutionLabel provider={task.provider} model={task.model} />
          {task.reviewPolicy?.round && reviewer ? <span className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            {t('reviewerRole')} <TaskExecutionLabel provider={reviewer.provider} model={reviewer.model} />
          </span> : null}
          <code className="break-all text-xs text-muted-foreground">{task.cwd || t('inheritDirectory')}</code>
        </div>
        {task.status === 'running' && Boolean(task.nextCheck) && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Clock aria-hidden="true" size={14} />
            <span>{t('nextCheck')}</span>
            <time>
              {formatDateTime24(new Date(task.nextCheck!), i18n.language, { timeZone: task.trackingZone })}
              {task.trackingZone ? ` · ${task.trackingZone}` : ''}
            </time>
            <code>{task.trackingCron}</code>
          </div>
        )}
        <TaskDependencies task={task} />
      </header>
      {(current || detail.conversationEvent) && (
        <section className="space-y-2 rounded-xl border bg-card px-4 py-3.5 sm:px-5">
          <h3 className="text-xs font-semibold text-muted-foreground">
            {question ? t('waiting') : t('latestUpdate')}
          </h3>
          {current && <TaskMarkdown>{current}</TaskMarkdown>}
          {detail.conversationEvent && (
            <Link
              className="inline-flex items-center gap-1.5 py-1 text-sm font-medium text-primary hover:underline"
              to={question ? rozReplyLink(detail.conversationEvent) : rozEventLink(detail.conversationEvent)}
            >
              <MessageCircle size={14} />
              {t(question ? 'replyInChat' : 'inConversation')}
            </Link>
          )}
        </section>
      )}
      {detail.files?.map((file, index) => (
        <div key={file.path + index} className="flex items-center gap-2 rounded-lg border p-3 text-sm">
          <FileText size={15} />
          <span>{t(file.change)}</span>
          <Link
            to={ROZ_CONVERSATION_PATH}
            state={createRozOutputLocationState(file.path)}
            className="flex-1 break-all text-primary underline"
          >
            {file.path}
          </Link>
          <button onClick={() => void copyTextToClipboard(file.path)}>
            {t('common:fileOperations.copyPath')}
          </button>
        </div>
      ))}
      {artifacts.length > 0 && <h3 className="font-medium">{t('outputs')}</h3>}
      {artifacts.map((artifact) => (
        <details
          id={rozArtifactAnchorId(artifact.id)}
          key={artifact.id}
          open={hash === rozArtifactHash(artifact.id)}
          ref={(node) => {
            if (node && hash === '#' + node.id && !node.dataset.located) {
              node.dataset.located = 'true';
              node.scrollIntoView?.({ block: 'center' });
            }
          }}
          className="rounded-xl border bg-card p-4"
        >
          <summary className="cursor-pointer font-medium">
            <FileText aria-hidden="true" size={15} className="mx-1 inline text-primary" /> {artifact.title}{' '}
            <span className="text-xs font-normal text-muted-foreground">v{artifact.version}</span>
            <span className="mt-1 block truncate pl-6 text-xs font-normal text-muted-foreground">
              {artifact.body
                .split('\n')
                .find((line) => line.trim() && line.replace(/^#+\s*/, '').trim() !== artifact.title)
                ?.replace(/^#+\s*/, '')}
            </span>
          </summary>
          {artifact.path && (
            <div className="flex items-center gap-2 text-xs">
              <Link
                to={ROZ_CONVERSATION_PATH}
                state={createRozOutputLocationState(artifact.path)}
                className="break-all text-primary underline"
              >
                {artifact.path}
              </Link>
              <button onClick={() => void copyTextToClipboard(artifact.path!)}>
                {t('common:fileOperations.copyPath')}
              </button>
            </div>
          )}
          <article className="mt-3">
            <TaskMarkdown>{artifact.body}</TaskMarkdown>
          </article>
        </details>
      ))}
      {runs.length > 0 && (
        <section className="space-y-2 border-t pt-3">
          <h3 className="flex items-center gap-2 font-medium"><History size={15} />{t('runHistory')}</h3>
          <ol className="divide-y rounded-lg border bg-card">
            {runs.map((run, index) => {
              const time = run.createdAt ?? run.scheduledFor;
              return (
                <li key={run.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs">
                  <strong className="font-mono">#{runs.length - index}</strong>
                  <span className="rounded bg-muted px-1.5 py-0.5 font-medium">{t(run.role === 'reviewer' ? 'reviewerRole' : 'executorRole')}</span>
                  <span>{t(RUN_KEYS[run.state])}</span>
                  {time && <time dateTime={time}>{formatDateTime24(new Date(time), i18n.language)}</time>}
                  <TaskExecutionLabel provider={run.provider} model={run.model} />
                  {run.session && <Link className="ms-auto text-primary hover:underline" to={rozSessionLink(run.session)}>{t('openSession')}</Link>}
                  {run.error && <span className="basis-full break-words text-muted-foreground">{run.error === 'end_requested' ? t('stopping') : run.error}</span>}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      <details className="border-t pt-3">
        <summary className="cursor-pointer font-medium">{t('activity')}</summary>
        <div className="space-y-3 py-3 text-sm">
          <ol className="space-y-3 border-l border-border pl-4">
            {activity.map((message) => (
              <li key={message.id} className="relative">
                <span className="absolute -left-[1.2rem] top-2 h-1.5 w-1.5 rounded-full bg-muted-foreground/60" />
                <div className="mb-1 flex flex-wrap items-center gap-2 text-xs font-medium text-muted-foreground">
                  {t(message.role === 'user' ? 'settings:mcp.scope.user' : 'title')}
                  {message.role === 'question' && (
                    <Link className="inline-flex items-center gap-1 text-primary hover:underline" to={rozEventLink(message.id)}>
                      <MessageCircle aria-hidden="true" size={14} />
                      {t('inConversation')}
                    </Link>
                  )}
                </div>
                <TaskMarkdown>{message.body}</TaskMarkdown>
              </li>
            ))}
          </ol>
        </div>
      </details>
      <details className="border-t pt-3">
        <summary className="cursor-pointer font-medium">{t('requirements')}</summary>
        {task.requirement && <TaskMarkdown>{task.requirement}</TaskMarkdown>}
        {task.requirement && task.criteria && <hr className="my-3 border-border" />}
        {task.criteria && <TaskMarkdown>{task.criteria}</TaskMarkdown>}
      </details>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
