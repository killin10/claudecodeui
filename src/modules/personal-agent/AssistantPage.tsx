import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ContextType, ReactNode } from 'react';
import { NavLink, Link, useLocation, useMatch, useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import { Activity, AlertCircle, ArrowLeft, Bot, CheckCircle2, ChevronRight, CircleAlert, Clock, FileText, History, ListChecks, MessageCircle, PauseCircle, Settings2, Square } from 'lucide-react';

import { ChatHostExtensionContext, type ChatHostExtension } from '@/modules/chat';
import { api, readApiJson } from '@/shared/api';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ChatMessage } from '@/shared/types';
import { copyTextToClipboard, createClientToken } from '@/shared/utils';
import { AssistantSettings, ExecutionSelect } from '@/modules/personal-agent/AssistantSettings';
import {
  AssistantTaskEventCard,
  replaceAssistantTaskReplyPrefix,
} from '@/modules/personal-agent/AssistantTaskEventCard';
import { AssistantExecutionContext } from '@/modules/personal-agent/context/AssistantExecutionContext';
import { useTaskEvents } from '@/modules/personal-agent/hooks/useTaskEvents';
import { assistantProviders } from '@shared/personal-agent';
import type {
  AgentDetail,
  AgentExecution,
  AgentStatus,
  AgentTask,
} from '@shared/personal-agent';

const statusKeys: Record<AgentStatus, string> = {
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  paused: 'paused',
  stopping: 'stopping',
  stopped: 'stopped',
  completed: 'common:status.completed',
  failed: 'common:status.failed',
  interrupted: 'common:schedules.states.interrupted',
};

const runKeys: Record<string, string> = {
  ...statusKeys,
  active: 'running',
  succeeded: 'succeeded',
  cancelled: 'cancelled',
};

const taskStates = {
  waiting: { group: 'attention', icon: MessageCircle, color: 'text-amber-700 dark:text-amber-400' },
  failed: { group: 'attention', icon: AlertCircle, color: 'text-destructive' },
  interrupted: { group: 'attention', icon: AlertCircle, color: 'text-destructive' },
  running: { group: 'active', icon: Activity, color: 'text-primary' },
  queued: { group: 'active', icon: Clock, color: 'text-muted-foreground' },
  stopping: { group: 'active', icon: Square, color: 'text-muted-foreground' },
  paused: { group: 'active', icon: PauseCircle, color: 'text-muted-foreground' },
  completed: { group: 'closed', icon: CheckCircle2, color: 'text-emerald-700 dark:text-emerald-400' },
  stopped: { group: 'closed', icon: Square, color: 'text-muted-foreground' },
} as const;

function displayStatus(task: AgentTask): AgentStatus {
  return task.question && ['queued', 'running'].includes(task.status) ? 'waiting' : task.status;
}

function TaskStatus({ task }: { task: AgentTask }) {
  const { t } = useTranslation('assistant');
  const status = displayStatus(task);
  const { icon: Icon, color } = taskStates[status];
  return <span className={'inline-flex items-center gap-1.5 text-xs font-medium ' + color}>
    <Icon aria-hidden="true" size={14} />{t(statusKeys[status])}
  </span>;
}

function TaskLink({ task }: { task: AgentTask }) {
  const { t, i18n } = useTranslation('assistant');
  const minutes = Math.max(0, Math.floor((Date.now() - task.updated) / 60000));
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
  const date = new Date(task.updated);
  const preview = (displayStatus(task) === 'waiting' && task.question) || task.summary || task.requirement;
  return (
    <div>
      <Link to={'/assistant/tasks/' + task.id}
        className="group flex items-center gap-3 px-4 py-3.5 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:px-5">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <strong className="min-w-0 break-words text-sm font-semibold">{task.title}</strong>
            <TaskStatus task={task} />
          </div>
          {preview && <p className="mt-1 line-clamp-2 break-words text-sm text-muted-foreground">{preview}</p>}
          <time dateTime={date.toISOString()} title={date.toLocaleString(i18n.language)} className="mt-1 block text-xs text-muted-foreground">
            {minutes < 60 ? relative.format(-minutes, 'minute') : minutes < 1440 ? relative.format(-Math.floor(minutes / 60), 'hour') : date.toLocaleDateString(i18n.language)}
          </time>
        </div>
        <ChevronRight aria-hidden="true" size={15} className="shrink-0 text-muted-foreground" />
      </Link>
      {displayStatus(task) === 'waiting' && task.questionEvent && <Link className="mx-4 mb-3 inline-block text-sm text-primary hover:underline" to={'/assistant#assistant-reply-' + task.questionEvent}>{t('replyInChat')}</Link>}
      {task.status === 'completed' && (task.latestArtifact || task.latestFile) &&
        <Link className="mx-4 mb-3 inline-block text-sm text-primary hover:underline"
          to={task.latestArtifact ? '/assistant/tasks/' + task.id + '#artifact-' + task.latestArtifact : '/assistant'}
          state={task.latestArtifact ? undefined : { assistantOutputPath: task.latestFile }}>{t('outputs')}</Link>}
    </div>
  );
}

function TaskList({ tasks, showClosed, setShowClosed }: {
  tasks: AgentTask[];
  showClosed?: boolean;
  setShowClosed: (open: boolean) => void;
}) {
  const { t } = useTranslation('assistant');
  const groups = { attention: 'attentionTasks', active: 'inProgress', closed: 'closedTasks' } as const;
  if (!tasks.length) return <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">{t('empty')}</p>;
  return <>{(Object.keys(groups) as (keyof typeof groups)[]).map(group => {
    const rows = tasks.filter(task => taskStates[displayStatus(task)].group === group);
    if (!rows.length) return null;
    const expanded = group !== 'closed' || (showClosed ?? rows.length === tasks.length);
    const heading = <>{t(groups[group])}<span className="ml-2 text-xs font-normal tabular-nums text-muted-foreground">{rows.length}</span></>;
    return <section key={group} className="space-y-2">
      <h2 className="text-sm font-semibold">{group === 'closed' ? <button className="flex items-center py-1" aria-expanded={expanded} onClick={() => setShowClosed(!expanded)}>
        {heading}<ChevronRight aria-hidden="true" size={14} className={expanded ? 'ml-1 rotate-90' : 'ml-1'} />
      </button> : heading}</h2>
      {expanded && <div className="divide-y divide-border/60 overflow-hidden rounded-xl border bg-card">{rows.map(task => <TaskLink key={task.id} task={task} />)}</div>}
    </section>;
  })}</>;
}

function TaskView({ detail, refresh }: { detail: AgentDetail; refresh: () => Promise<void> }) {
  const { t, i18n } = useTranslation('assistant');
  const { task, artifacts, runs } = detail;
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<AgentExecution>();
  // Only mount the execution editor when the reader opens task management.
  const [manage, setManage] = useState(false);
  const [cwd, setCwd] = useState<string>();
  // Prevents duplicate task commands with different requestIds while one mutation is in flight.
  const [busy, setBusy] = useState(false);
  async function change(action: string, selection?: AgentExecution | { cwd: string }) {
    if (busy) return;
    setBusy(true);
    try {
      await readApiJson(
        await api.personalAgent.taskCommand(task.id, {
          requestId: createClientToken(),
          revision: task.revision,
          action,
          ...selection,
        }),
      );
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
  const question = displayStatus(task) === 'waiting' && task.question;
  const activity = [...detail.messages, ...(detail.questions ?? [])].sort((a, b) => b.id - a.id);
  const current = question || task.summary || (['failed', 'interrupted'].includes(task.status) && runs[0]?.error);
  return (
    <>
      <div className="flex items-center justify-between">
      <Link to="/assistant/tasks" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft aria-hidden="true" size={15} />{t('common:tabs.tasks')}
      </Link>
        <button type="button" onClick={() => setManage(!manage)} aria-expanded={manage}
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium text-muted-foreground hover:bg-muted">
          <Settings2 aria-hidden="true" size={15} />{t('taskManagement')}
        </button>
      </div>
      {manage && <section className="space-y-3 rounded-xl border bg-card p-4 text-sm">
          <ExecutionSelect value={draft ?? task} change={setDraft} />
          <label className="grid gap-1 text-sm">
            {t('workDirectory')}
            <input className="rounded-lg border bg-background p-2" value={cwd ?? task.cwd}
              disabled={busy}
              placeholder={t('inheritDirectory')} onChange={event => setCwd(event.target.value)} />
          </label>
          {cwd !== undefined && cwd !== task.cwd && (
            <button disabled={busy} className="rounded-lg border px-3 py-2 disabled:opacity-50" onClick={() => void change('directory', { cwd })}>{t('common:buttons.save')}</button>
          )}
          {draft && (
            <button disabled={busy} className="rounded-lg border px-3 py-2 disabled:opacity-50" onClick={() => void change('execution', draft)}>
              {t('saveExecution')}
            </button>
          )}
          <div className="flex flex-wrap gap-2 border-t pt-3 [&>button]:rounded-lg [&>button]:border [&>button]:px-3 [&>button]:py-1.5 [&>button:disabled]:opacity-50 [&>button:hover]:bg-muted">
            {['waiting', 'running', 'queued'].includes(task.status) && (
              <button disabled={busy} onClick={() => void change('pause')}>{t('pause')}</button>
            )}
            {task.status === 'paused' && <button disabled={busy} onClick={() => void change('resume')}>{t('resume')}</button>}
            {!['stopping', 'completed', 'stopped'].includes(task.status) && (
              <button disabled={busy} onClick={() => void change('stop')}>{t('stop')}</button>
            )}
            <details className="text-muted-foreground">
              <summary className="cursor-pointer px-2 py-1.5">{t('common:schedules.more')}</summary>
              <div className="flex flex-wrap gap-3 px-2 py-1.5">
                {!['stopped', 'stopping', 'completed'].includes(task.status) && (
                  <button disabled={busy} onClick={() => void change('end')}>{t('end')}</button>
                )}
                <button className="text-destructive" disabled={busy || Boolean(task.deletion)} onClick={() => {
                  if (window.confirm(t('deleteConfirm', { title: task.title }))) void change('delete');
                }}>{t('common:buttons.delete')}</button>
              </div>
            </details>
          </div>
          <p className="text-xs text-muted-foreground">{t('controlHint')}</p>
      </section>}
      <header className="space-y-2">
        <h2 className="break-words text-xl font-semibold tracking-tight sm:text-2xl">{task.title}</h2>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1"><TaskStatus task={task} />
          <time className="text-xs text-muted-foreground">{new Date(task.updated).toLocaleString(i18n.language)}</time>
        </div>
        {task.status === 'running' && Boolean(task.nextCheck) && <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <Clock aria-hidden="true" size={14} /><span>{t('nextCheck')}</span>
          <time>{formatNextCheck(task.nextCheck!, task.trackingZone)}{task.trackingZone ? ` · ${task.trackingZone}` : ''}</time>
          <code>{task.trackingCron}</code>
        </div>}
      </header>
      {(current || detail.conversationEvent) && (
        <section className="space-y-2 rounded-xl border bg-card px-4 py-3.5 sm:px-5">
          <h3 className="text-xs font-semibold text-muted-foreground">{question ? t('waiting') : t('latestUpdate')}</h3>
          {current && <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{current}</p>}
          {detail.conversationEvent && <Link className="inline-flex items-center gap-1.5 py-1 text-sm font-medium text-primary hover:underline"
            to={'/assistant#assistant-' + (question ? 'reply-' : 'event-') + detail.conversationEvent}><MessageCircle size={14} />{t(question ? 'replyInChat' : 'inConversation')}</Link>}
        </section>
      )}
      {detail.files?.map((file,index) => <div key={file.path + index} className="flex items-center gap-2 rounded-lg border p-3 text-sm">
        <FileText size={15} /><span>{t(file.change)}</span><Link to="/assistant" state={{ assistantOutputPath: file.path }} className="flex-1 break-all text-primary underline">{file.path}</Link>
        <button onClick={() => void copyTextToClipboard(file.path)}>{t('common:fileOperations.copyPath')}</button>
      </div>)}
      {artifacts.length > 0 && <h3 className="font-medium">{t('outputs')}</h3>}
      {artifacts.map((artifact) => (
        <details id={'artifact-' + artifact.id} key={artifact.id} open={hash === '#artifact-' + artifact.id}
          ref={node => {
            if (node && hash === '#' + node.id && !node.dataset.located) {
              node.dataset.located = 'true';
              node.scrollIntoView({ block: 'center' });
            }
          }} className="rounded-xl border bg-card p-4">
          <summary className="cursor-pointer font-medium">
            <FileText aria-hidden="true" size={15} className="mx-1 inline text-primary" /> {artifact.title} <span className="text-xs font-normal text-muted-foreground">v{artifact.version}</span>
            <span className="mt-1 block truncate pl-6 text-xs font-normal text-muted-foreground">
              {artifact.body.split('\n').find(line => line.trim() && line.replace(/^#+\s*/, '').trim() !== artifact.title)?.replace(/^#+\s*/, '')}
            </span>
          </summary>
          {artifact.path && <div className="flex items-center gap-2 text-xs">
            <Link to="/assistant" state={{ assistantOutputPath: artifact.path }} className="break-all text-primary underline">{artifact.path}</Link>
            <button onClick={() => void copyTextToClipboard(artifact.path!)}>{t('common:fileOperations.copyPath')}</button>
          </div>}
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
            {activity.map(message => <li key={message.id} className="relative whitespace-pre-wrap break-words leading-relaxed">
              <span className="absolute -left-[1.2rem] top-2 h-1.5 w-1.5 rounded-full bg-muted-foreground/60" />
              <span className="mb-1 block text-xs font-medium text-muted-foreground">
                {t(message.role === 'user' ? 'settings:mcp.scope.user' : 'title')}
              </span>
              {message.role === 'question' ? <Link className="text-primary hover:underline" to={'/assistant#assistant-event-' + message.id}>
                <MessageCircle aria-hidden="true" size={14} className="mr-1 inline" />{message.body}
              </Link> : message.body}
            </li>)}
          </ol>
          {runs.length > 0 && <h4 className="flex items-center gap-2 font-medium"><History size={15} />{t('runHistory')}</h4>}
          {runs.map((run) => (
            <details key={run.id} className="rounded-lg border bg-card px-3 py-2"><summary className="cursor-pointer">
              {t(runKeys[run.state] ?? run.state, { defaultValue: run.state })} · {assistantProviders[run.provider]}
              {run.scheduledFor && <time className="ms-2 text-muted-foreground" dateTime={run.scheduledFor}>{new Date(run.scheduledFor).toLocaleString(i18n.language)}</time>}</summary><div className="mt-2 space-x-1 break-words text-muted-foreground">{run.model || t('defaultModel')}
              {run.effort && ' · ' + run.effort} · {t('chat:codex.modes.' + run.permissionMode)}{' '}
              {run.session && (
                <Link className="underline" to={'/session/' + run.session}>
                  {t('openSession')}
                </Link>
              )}{' '}
              {run.error === 'end_requested' ? t('stopping') : run.error}
            </div></details>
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

export type AssistantSessionShellState = {
  hasSession: boolean;
  ready: boolean;
  error: string;
  execution?: ContextType<typeof AssistantExecutionContext>;
  retry: () => void;
};

function AssistantChatHostBridge({
  execution,
  children,
}: {
  execution?: ContextType<typeof AssistantExecutionContext>;
  children: ReactNode;
}) {
  const { hash } = useLocation();
  const events = useTaskEvents();
  const timelineEvents = useMemo<ChatMessage[]>(
    () =>
      events.map((event) => ({
        type: 'assistant',
        timestamp: event.time,
        content: event.body,
        model: event.model ?? undefined,
        assistantTaskEvent: event,
      })),
    [events],
  );
  const pendingComposerTransform = useMemo(() => {
    const activeHash = hash || window.location.hash;
    const match = /^#assistant-reply-(\d+)$/.exec(activeHash);
    if (!match) return null;
    const event = events.find((item) => item.id === Number(match[1]));
    if (!event || event.deleted) return null;
    return {
      id: String(event.id),
      apply: (value: string) => replaceAssistantTaskReplyPrefix(value, event.id, event.title),
    };
  }, [events, hash]);
  const onComposerTransformApplied = useCallback((id: string) => {
    window.history.replaceState(window.history.state, '', '#assistant-event-' + id);
  }, []);
  const renderTimelineEvent = useCallback<NonNullable<ChatHostExtension['renderTimelineEvent']>>(
    (message, { onFileOpen, quoteIntoComposer }) => {
      const event = message.assistantTaskEvent;
      if (!event) return null;
      return (
        <AssistantTaskEventCard
          event={event}
          onFileOpen={onFileOpen ? (filePath) => onFileOpen(filePath) : undefined}
          onReply={(eventId, title) =>
            quoteIntoComposer((value) => replaceAssistantTaskReplyPrefix(value, eventId, title))
          }
        />
      );
    },
    [],
  );
  const extension = useMemo<ChatHostExtension>(
    () => ({
      execution,
      timelineEvents,
      renderTimelineEvent,
      pendingComposerTransform,
      onComposerTransformApplied,
    }),
    [execution, onComposerTransformApplied, pendingComposerTransform, renderTimelineEvent, timelineEvents],
  );
  return <ChatHostExtensionContext.Provider value={extension}>{children}</ChatHostExtensionContext.Provider>;
}

/** Keeps navigation visible while the conversation uses the standard workspace and session binding. */
export function AssistantPage({
  mobileMenu,
  sessionState,
  children,
}: {
  mobileMenu?: ReactNode;
  sessionState?: AssistantSessionShellState;
  children: ReactNode;
}) {
  const { t } = useTranslation('assistant');
  const main = Boolean(useMatch('/assistant'));
  const settings = Boolean(useMatch('/assistant/settings'));
  const ready = sessionState ? sessionState.hasSession && sessionState.ready : true;
  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="pwa-header-safe flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/95 px-3 py-1.5 backdrop-blur-sm sm:px-4 sm:py-2">
        <div className="flex min-w-0 items-center gap-2">
          {mobileMenu}
          <Bot aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
          <h1 title={t('title')} className="truncate text-sm font-medium">{t('title')}</h1>
        </div>
        <nav aria-label={t('title')} className="flex max-w-[65%] shrink-0 items-center gap-0.5 overflow-x-auto sm:gap-1">
          {([
            ['/assistant', t('conversation'), MessageCircle],
            ['/assistant/tasks', t('common:tabs.tasks'), ListChecks],
            ['/assistant/settings', t('common:navigation.settings'), Settings2],
          ] as const).map(([url, label, Icon]) => (
            <NavLink
              end={url === '/assistant'}
              key={url}
              to={url}
              className={({ isActive }) =>
                'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1.5 text-sm focus-visible:outline-offset-[-2px] sm:px-3 ' +
                (isActive ? 'bg-muted font-semibold' : 'text-muted-foreground hover:bg-accent hover:text-foreground')
              }
            >
              <Icon aria-hidden="true" size={15} className="hidden sm:block" />
              {label}
            </NavLink>
          ))}
        </nav>
      </header>
      <div className={main ? 'min-h-0 flex-1' : 'hidden'}>
        {sessionState ? (
          <>
            {ready && sessionState.error && (
              <div role="alert" className="flex items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-destructive">
                <span>{sessionState.error}</span>
                <button type="button" onClick={sessionState.retry} className="underline">
                  {t('common:buttons.retry')}
                </button>
              </div>
            )}
            {sessionState.hasSession && (
              <AssistantExecutionContext.Provider value={sessionState.execution}>
                <AssistantChatHostBridge execution={sessionState.execution}>
                  <div className={ready ? 'h-full' : 'hidden'}>{children}</div>
                </AssistantChatHostBridge>
              </AssistantExecutionContext.Provider>
            )}
            {!ready && (
              <div className="flex h-full flex-col items-center justify-center gap-4 px-6 pb-[8vh] text-center">
                {sessionState.error ? (
                  <div role="alert" className="flex max-w-sm flex-col items-center gap-3">
                    <CircleAlert aria-hidden="true" className="h-6 w-6 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">{sessionState.error}</p>
                    <button
                      onClick={sessionState.retry}
                      className="rounded-lg border border-border bg-background px-4 py-2 text-sm font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {t('common:buttons.retry')}
                    </button>
                  </div>
                ) : (
                  <div role="status" className="flex flex-col items-center gap-4 motion-safe:animate-[settings-fade-in_180ms_ease-out_150ms_both]">
                    <span aria-hidden="true" className="relative grid h-14 w-14 place-items-center rounded-full bg-primary/5 text-primary">
                      <span className="absolute inset-0 rounded-full border-2 border-primary/10 border-t-primary/70 motion-safe:animate-[spin_1.6s_linear_infinite]" />
                      <Bot className="h-6 w-6" strokeWidth={1.6} />
                    </span>
                    <span className="text-sm font-medium text-muted-foreground">{t('openConversation')}</span>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          children
        )}
      </div>
      {!main &&
        (settings ? (
          <div className="flex-1 overflow-y-auto bg-muted/45">
            <div className="mx-auto max-w-3xl px-4 py-5 sm:px-6 sm:py-7">
              <AssistantSettings />
            </div>
          </div>
        ) : (
          <AssistantTasks />
        ))}
    </main>
  );
}

function AssistantTasks() {
  const { t } = useTranslation('assistant');
  const id = useMatch('/assistant/tasks/:id')?.params.id;
  const socket = useOptionalWebSocket();
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [detail, setDetail] = useState<AgentDetail>();
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  // Keep the reader's history group open after returning from task details.
  const [showClosed, setShowClosed] = useState<boolean>();
  const ticket = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++ticket.current;
    try {
      if (id) {
        const current = await readApiJson<AgentDetail>(await api.personalAgent.taskDetail(id));
        if (ticket.current !== seq) return;
        setDetail(current);
      } else {
        const items = await readApiJson<AgentTask[]>(await api.personalAgent.tasks());
        if (ticket.current !== seq) return;
        setTasks(items);
      }
      setLoaded(true);
      setError('');
    } catch (err) {
      if (seq === ticket.current) setError((err as Error).message);
    }
  }, [id]);
  const subscribe = socket?.subscribe;
  const isConnected = socket?.isConnected ?? false;
  useEffect(() => {
    // Only reset the loading gate when navigating between list and task detail (or different tasks),
    // not when WebSocket reconnects in the background.
    setLoaded(false);
  }, [id]);
  useEffect(() => {
    void refresh();
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    const unsubscribe = subscribe?.(event => {
      if (event.kind === 'assistant_task_event' || event.kind === 'assistant_task_deleted') {
        void refresh();
      }
    });
    // WS events drive live updates; keep only a slow safety fallback when disconnected or missed.
    const timer = window.setInterval(visible, isConnected ? 30_000 : 5_000);
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    return () => {
      ++ticket.current;
      unsubscribe?.();
      window.clearInterval(timer);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [isConnected, refresh, subscribe]);
  return (
    <div className="flex-1 overflow-y-auto bg-muted/30">
      <div className="mx-auto max-w-3xl space-y-5 px-4 py-5 sm:px-6 sm:py-7">
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {!loaded ? (
          !error && <p role="status">{t('common:status.loading')}</p>
        ) : id ? (
          detail && <TaskView key={id} detail={detail} refresh={refresh} />
        ) : (
          <TaskList tasks={tasks} showClosed={showClosed} setShowClosed={setShowClosed} />
        )}
      </div>
    </div>
  );
}
