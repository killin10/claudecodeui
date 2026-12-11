import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import {
  Activity,
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  FileText,
  History,
  MessageCircle,
  PauseCircle,
  Settings2,
  Square,
} from 'lucide-react';

import { api, readApiJson } from '@/shared/api';
import { copyTextToClipboard, createClientToken, isCliDefaultSentinel } from '@/shared/utils';
import { ExecutionSelect } from '@/modules/personal-agent/ExecutionSelect';
import {
  ASSISTANT_CONVERSATION_PATH,
  assistantArtifactAnchorId,
  assistantArtifactHash,
  assistantEventLink,
  assistantReplyLink,
  createAssistantOutputLocationState,
} from '@/modules/personal-agent/utils/assistantNavigation';
import { assistantProviders, taskDisplayStatus } from '@shared/personal-agent';
import type { AgentDetail, AgentExecution, AgentTaskDisplayStatus, AgentTask } from '@shared/personal-agent';

const STATUS_KEYS: Record<AgentTaskDisplayStatus, string> = {
  scheduled: 'scheduled',
  awaitingResult: 'awaitingResult',
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  paused: 'paused',
  stopping: 'stopping',
  stopped: 'stopped',
  completed: 'common:status.completed',
  failed: 'common:status.failed',
  interrupted: 'schedules:states.interrupted',
};

const RUN_KEYS: Record<string, string> = {
  ...STATUS_KEYS,
  active: 'running',
  succeeded: 'succeeded',
  cancelled: 'cancelled',
};

/** Visual grouping and icon metadata for every personal-agent task status; shared by AssistantTasksView and TaskDetailView. */
export const TASK_STATES = {
  waiting: { group: 'attention', icon: MessageCircle, color: 'text-amber-700 dark:text-amber-400' },
  failed: { group: 'attention', icon: AlertCircle, color: 'text-destructive' },
  interrupted: { group: 'attention', icon: AlertCircle, color: 'text-destructive' },
  running: { group: 'active', icon: Activity, color: 'text-primary' },
  scheduled: { group: 'active', icon: Clock, color: 'text-muted-foreground' },
  awaitingResult: { group: 'active', icon: Clock, color: 'text-muted-foreground' },
  queued: { group: 'active', icon: Clock, color: 'text-muted-foreground' },
  stopping: { group: 'active', icon: Square, color: 'text-muted-foreground' },
  paused: { group: 'active', icon: PauseCircle, color: 'text-muted-foreground' },
  completed: { group: 'closed', icon: CheckCircle2, color: 'text-emerald-700 dark:text-emerald-400' },
  stopped: { group: 'closed', icon: Square, color: 'text-muted-foreground' },
} as const;

/** Used by AssistantTasksView and TaskDetailView to render one task's status icon and label. */
export function TaskStatus({ task }: { task: AgentTask }) {
  const { t } = useTranslation('assistant');
  const status = taskDisplayStatus(task);
  const { icon: Icon, color } = TASK_STATES[status];
  return (
    <span className={'inline-flex items-center gap-1.5 text-xs font-medium ' + color}>
      <Icon aria-hidden="true" size={14} />
      {t(STATUS_KEYS[status])}
    </span>
  );
}

/** Rendered by AssistantTasksView on `/assistant/tasks/:id` to inspect and control a single task. */
export function TaskDetailView({ detail, refresh }: { detail: AgentDetail; refresh: () => Promise<void> }) {
  const { t, i18n } = useTranslation('assistant');
  const { task, artifacts, runs } = detail;
  const navigate = useNavigate();
  // Displays mutation errors returned by task control commands.
  const [error, setError] = useState('');
  // Holds unsaved execution overrides (provider/model/effort/permissionMode) while editing task management.
  const [draft, setDraft] = useState<AgentExecution>();
  // Only mount the execution editor when the reader opens task management.
  const [manage, setManage] = useState(false);
  // Holds unsaved working directory input until saved or cleared.
  const [cwd, setCwd] = useState<string>();
  // Prevents duplicate task commands with different requestIds while one mutation is in flight.
  const [busy, setBusy] = useState(false);
  // Retains one idempotency token per logical task command across retries until inputs change or it succeeds.
  const pendingCommandTokenRef = useRef<{ key: string; token: string } | null>(null);

  async function change(action: string, selection?: AgentExecution | { cwd: string }) {
    if (busy) return;
    setBusy(true);
    const commandKey = JSON.stringify({ taskId: task.id, revision: task.revision, action, selection });
    if (pendingCommandTokenRef.current?.key !== commandKey) {
      pendingCommandTokenRef.current = { key: commandKey, token: createClientToken() };
    }
    try {
      await readApiJson(
        await api.personalAgent.taskCommand(task.id, {
          requestId: pendingCommandTokenRef.current.token,
          revision: task.revision,
          action,
          ...selection,
        }),
      );
      pendingCommandTokenRef.current = null;
      if (action === 'delete') {
        navigate('/assistant/tasks', { replace: true });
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

  const formatNextCheck = (timestamp: number, timeZone?: string) => {
    try {
      return timeZone
        ? new Date(timestamp).toLocaleString(i18n.language, { timeZone })
        : new Date(timestamp).toLocaleString(i18n.language);
    } catch {
      return new Date(timestamp).toLocaleString(i18n.language);
    }
  };
  const { hash } = useLocation();
  const question = taskDisplayStatus(task) === 'waiting' && task.question;
  const activity = [...detail.messages, ...(detail.questions ?? [])].sort((a, b) => b.id - a.id);
  const current = question || task.summary || (['failed', 'interrupted'].includes(task.status) && runs[0]?.error);

  return (
    <>
      <div className="flex items-center justify-between">
        <Link
          to="/assistant/tasks"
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
          <TaskStatus task={task} />
          <time className="text-xs text-muted-foreground">
            {new Date(task.updated).toLocaleString(i18n.language)}
          </time>
        </div>
        {task.status === 'running' && Boolean(task.nextCheck) && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <Clock aria-hidden="true" size={14} />
            <span>{t('nextCheck')}</span>
            <time>
              {formatNextCheck(task.nextCheck!, task.trackingZone)}
              {task.trackingZone ? ` · ${task.trackingZone}` : ''}
            </time>
            <code>{task.trackingCron}</code>
          </div>
        )}
      </header>
      {(current || detail.conversationEvent) && (
        <section className="space-y-2 rounded-xl border bg-card px-4 py-3.5 sm:px-5">
          <h3 className="text-xs font-semibold text-muted-foreground">
            {question ? t('waiting') : t('latestUpdate')}
          </h3>
          {current && <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{current}</p>}
          {detail.conversationEvent && (
            <Link
              className="inline-flex items-center gap-1.5 py-1 text-sm font-medium text-primary hover:underline"
              to={question ? assistantReplyLink(detail.conversationEvent) : assistantEventLink(detail.conversationEvent)}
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
            to={ASSISTANT_CONVERSATION_PATH}
            state={createAssistantOutputLocationState(file.path)}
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
          id={assistantArtifactAnchorId(artifact.id)}
          key={artifact.id}
          open={hash === assistantArtifactHash(artifact.id)}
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
                to={ASSISTANT_CONVERSATION_PATH}
                state={createAssistantOutputLocationState(artifact.path)}
                className="break-all text-primary underline"
              >
                {artifact.path}
              </Link>
              <button onClick={() => void copyTextToClipboard(artifact.path!)}>
                {t('common:fileOperations.copyPath')}
              </button>
            </div>
          )}
          <article className="prose prose-sm mt-3 max-w-none break-words dark:prose-invert">
            <ReactMarkdown skipHtml disallowedElements={['img']}>
              {artifact.body}
            </ReactMarkdown>
          </article>
        </details>
      ))}
      <details className="border-t pt-3">
        <summary className="cursor-pointer font-medium">{t('activity')}</summary>
        <div className="space-y-3 py-3 text-sm">
          <ol className="space-y-3 border-l border-border pl-4">
            {activity.map((message) => (
              <li key={message.id} className="relative whitespace-pre-wrap break-words leading-relaxed">
                <span className="absolute -left-[1.2rem] top-2 h-1.5 w-1.5 rounded-full bg-muted-foreground/60" />
                <span className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t(message.role === 'user' ? 'settings:mcp.scope.user' : 'title')}
                </span>
                {message.role === 'question' ? (
                  <Link className="text-primary hover:underline" to={assistantEventLink(message.id)}>
                    <MessageCircle aria-hidden="true" size={14} className="mr-1 inline" />
                    {message.body}
                  </Link>
                ) : (
                  message.body
                )}
              </li>
            ))}
          </ol>
          {runs.length > 0 && (
            <h4 className="flex items-center gap-2 font-medium">
              <History size={15} />
              {t('runHistory')}
            </h4>
          )}
          {runs.map((run) => (
            <details key={run.id} className="rounded-lg border bg-card px-3 py-2">
              <summary className="cursor-pointer">
                {t(RUN_KEYS[run.state] ?? run.state, { defaultValue: run.state })} · {assistantProviders[run.provider]}
                {run.scheduledFor && (
                  <time className="ms-2 text-muted-foreground" dateTime={run.scheduledFor}>
                    {new Date(run.scheduledFor).toLocaleString(i18n.language)}
                  </time>
                )}
              </summary>
              <div className="mt-2 space-x-1 break-words text-muted-foreground">
                {run.model && !isCliDefaultSentinel(run.model) ? run.model : t('defaultModel')}
                {run.effort && ' · ' + run.effort} · {t('chat:codex.modes.' + run.permissionMode)}{' '}
                {run.session && (
                  <Link className="underline" to={'/session/' + run.session}>
                    {t('openSession')}
                  </Link>
                )}{' '}
                {run.endRequested || run.error === 'end_requested' ? t('stopping') : run.error}
              </div>
            </details>
          ))}
        </div>
      </details>
      <details className="border-t pt-3">
        <summary className="cursor-pointer font-medium">{t('requirements')}</summary>
        <p className="mt-2 whitespace-pre-wrap">{task.requirement}</p>
        {task.criteria && <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{task.criteria}</p>}
      </details>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
