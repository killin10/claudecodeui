import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { NavLink, Link, useMatch } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import { Bot, ChevronRight, ListChecks, MessageCircle, Settings2 } from 'lucide-react';

import { createClientToken } from '@/shared/utils';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import { AssistantSettings, ExecutionSelect } from '@/modules/personal-agent/AssistantSettings';
import { assistantProviders } from '@shared/personal-agent';
import type {
  AgentDetail,
  AgentExecution,
  AgentMessage,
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
  interrupted: 'needsReview',
};

const runKeys: Record<string, string> = {
  ...statusKeys,
  active: 'running',
  succeeded: 'succeeded',
  cancelled: 'cancelled',
};

function TaskLink({ task }: { task: AgentTask }) {
  const { t } = useTranslation('assistant');
  return (
    <Link
      to={'/assistant/tasks/' + task.id}
      className="flex items-center gap-3 px-3 py-3 hover:bg-muted/50"
    >
      <ListChecks className="shrink-0 text-muted-foreground" size={18} />
      <div className="min-w-0 flex-1">
        <strong className="break-words">{task.title}</strong>
        <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
          {t(statusKeys[task.status])}
          {task.question || task.summary ? ' · ' + (task.question || task.summary) : ''}
        </p>
      </div>
      <time className="shrink-0 text-xs text-muted-foreground">{new Date(task.updated).toLocaleDateString()}</time>
      <ChevronRight size={16} />
    </Link>
  );
}

function TaskTranscript({ messages }: { messages: AgentMessage[] }) {
  return (
    <div className="space-y-3">
      {messages.map((message) => (
        <div
          key={message.id}
          className={
            message.role === 'user' ? 'ml-auto w-fit max-w-[90%] rounded-xl bg-muted px-4 py-2' : 'py-1'
          }
        >
          <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">{message.body}</div>
        </div>
      ))}
    </div>
  );
}

function TaskView({ detail, refresh }: { detail: AgentDetail; refresh: () => Promise<void> }) {
  const { t } = useTranslation('assistant');
  const { task, artifacts, runs } = detail;
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<AgentExecution>();
  const [cwd, setCwd] = useState<string>();
  async function change(action: string, selection?: AgentExecution | { cwd: string }) {
    try {
      await assistantApi('/tasks/' + task.id + '/commands', {
        requestId: createClientToken(),
        revision: task.revision,
        action,
        ...selection,
      });
      if (selection) setDraft(undefined);
      if (action === 'directory') setCwd(undefined);
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
    await refresh();
  }
  return (
    <>
      <Link to="/assistant/tasks" className="text-sm text-muted-foreground hover:underline">‹ {t('common:tabs.tasks')}</Link>
      <header className="space-y-1">
        <h2 className="break-words text-xl font-semibold">{task.title}</h2>
        <p className="text-sm text-muted-foreground">{t(statusKeys[task.status])} · {new Date(task.updated).toLocaleString()}</p>
      </header>
      {(task.question || task.summary) && (
        <section className="space-y-2 rounded-lg border bg-muted/35 p-4">
          <p className="whitespace-pre-wrap break-words">{task.question || task.summary}</p>
          {detail.conversationEvent && <Link className="text-sm text-primary hover:underline"
            to={'/assistant#assistant-event-' + detail.conversationEvent}>{t('inConversation')} →</Link>}
        </section>
      )}
      {artifacts.length > 0 && <h3 className="font-medium">{t('outputs')}</h3>}
      {artifacts.map((artifact, index) => (
        <details id={'artifact-' + artifact.id} key={artifact.id} open={location.hash ? location.hash === '#artifact-' + artifact.id : index === 0}
          ref={node => {
            if (node && location.hash === '#' + node.id && !node.dataset.located) {
              node.dataset.located = 'true';
              node.scrollIntoView({ block: 'center' });
            }
          }} className="rounded-xl border bg-card p-4">
          <summary className="cursor-pointer font-medium">
            {artifact.title} · v{artifact.version}
          </summary>
          {artifact.path && <code className="break-all text-xs text-muted-foreground">{artifact.path}</code>}
          <article className="prose prose-sm mt-3 max-w-none break-words dark:prose-invert">
            <ReactMarkdown skipHtml disallowedElements={['img']}>
              {artifact.body}
            </ReactMarkdown>
          </article>
        </details>
      ))}
      <details className="border-t pt-3">
        <summary className="cursor-pointer font-medium">{t('requirements')}</summary>
        <p className="mt-2 whitespace-pre-wrap">{task.requirement}</p>
        {task.criteria && <p className="mt-2 whitespace-pre-wrap text-sm text-muted-foreground">{task.criteria}</p>}
      </details>
      <details className="border-t pt-3">
        <summary className="cursor-pointer font-medium">{t('activity')}</summary>
        <div className="space-y-3 py-3 text-sm">
          <TaskTranscript messages={detail.messages} />
          {runs.map((run) => (
            <div key={run.id}>
              {t(runKeys[run.state] ?? run.state, { defaultValue: run.state })} · {assistantProviders[run.provider]} · {run.model || t('defaultModel')}
              {run.effort && ' · ' + run.effort} · {t('chat:codex.modes.' + run.permissionMode)}{' '}
              {run.session && (
                <Link className="underline" to={'/session/' + run.session}>
                  {t('openSession')}
                </Link>
              )}{' '}
              {run.error === 'end_requested' ? t('stopping') : run.error}
            </div>
          ))}
        </div>
      </details>
      <details className="border-t pt-3">
        <summary className="cursor-pointer text-sm text-muted-foreground">{t('common:schedules.more')}</summary>
        <div className="space-y-3 py-3 text-sm">
          <ExecutionSelect key={(draft ?? task).provider} value={draft ?? task} change={setDraft} />
          <label className="grid gap-1 text-sm">
            {t('workDirectory')}
            <input className="rounded-lg border bg-background p-2" value={cwd ?? task.cwd}
              placeholder={t('inheritDirectory')} onChange={event => setCwd(event.target.value)} />
          </label>
          {cwd !== undefined && cwd !== task.cwd && (
            <button className="rounded-lg border px-3 py-2" onClick={() => void change('directory', { cwd })}>{t('saveExecution')}</button>
          )}
          {draft && (
            <button className="rounded-lg border px-3 py-2" onClick={() => void change('execution', draft)}>
              {t('saveExecution')}
            </button>
          )}
          <div className="flex flex-wrap gap-3">
            {['waiting', 'running', 'queued'].includes(task.status) && (
              <button onClick={() => void change('pause')}>{t('pause')}</button>
            )}
            {task.status === 'paused' && <button onClick={() => void change('resume')}>{t('resume')}</button>}
            {!['stopping', 'completed', 'stopped'].includes(task.status) && (
              <button onClick={() => void change('stop')}>{t('stop')}</button>
            )}
            {!['stopping', 'completed'].includes(task.status) && (
              <button onClick={() => void change('end')}>{t('end')}</button>
            )}
          </div>
        </div>
      </details>
      {error && <p role="alert">{error}</p>}
    </>
  );
}

/** Keeps navigation visible while the conversation uses the standard workspace and session binding. */
export function AssistantPage({ mobileMenu, children }: { mobileMenu?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation('assistant');
  const main = Boolean(useMatch('/assistant'));
  const settings = Boolean(useMatch('/assistant/settings'));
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
      <div className={main ? 'min-h-0 flex-1' : 'hidden'}>{children}</div>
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
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [detail, setDetail] = useState<AgentDetail>();
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  // Remember the selected list scope while polling updates.
  const [scope, setScope] = useState('all');
  const ticket = useRef(0);
  const refresh = useCallback(async () => {
    const seq = ++ticket.current;
    try {
      const [items, current] = await Promise.all([
        assistantApi<AgentTask[]>('/tasks'),
        id ? assistantApi<AgentDetail>('/tasks/' + id) : undefined,
      ]);
      if (ticket.current !== seq) return;
      setTasks(items);
      setDetail(current);
      setLoaded(true);
      setError('');
    } catch (err) {
      if (seq === ticket.current) setError((err as Error).message);
    }
  }, [id]);
  useEffect(() => {
    setLoaded(false);
    void refresh();
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    const timer = window.setInterval(visible, 2000);
    window.addEventListener('focus', visible);
    return () => {
      ++ticket.current;
      window.clearInterval(timer);
      window.removeEventListener('focus', visible);
    };
  }, [refresh]);
  const visibleTasks = tasks.filter(task => {
    if (scope === 'all') return true;
    const closed = task.status === 'completed' || task.status === 'stopped';
    if (scope === 'closed') return closed;
    if (scope === 'waiting') return Boolean(task.question) && !closed;
    return !closed && !task.question;
  });
  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-4 px-4 py-5">
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {!loaded ? (
          <p role="status">{t('common:status.loading')}</p>
        ) : id ? (
          detail && <TaskView key={id} detail={detail} refresh={refresh} />
        ) : (
          <>
            <nav className="flex flex-wrap gap-1" aria-label={t('common:tabs.tasks')}>
              {(['all', 'active', 'waiting', 'closed'] as const).map((value, index) => (
                <button key={value} type="button" aria-pressed={scope === value} onClick={() => setScope(value)}
                  className={'rounded-md px-3 py-1.5 text-sm ' + (scope === value ? 'bg-muted font-medium' : 'text-muted-foreground')}>
                  {t(['common:schedules.filters.all', 'inProgress', 'waiting', 'closedTasks'][index])}
                </button>
              ))}
            </nav>
            <div className="divide-y rounded-lg border bg-card">
            {!visibleTasks.length && <p className="text-muted-foreground">{t('empty')}</p>}
            {visibleTasks.map((task) => (
              <TaskLink key={task.id} task={task} />
            ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
