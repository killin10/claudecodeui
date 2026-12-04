import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useMatch, useNavigate } from 'react-router-dom';
import ReactMarkdown from 'react-markdown';
import { ChevronRight, ListChecks, MessageCircle, Settings2 } from 'lucide-react';

import { createClientToken } from '@/shared/utils';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import { AssistantComposer } from '@/modules/personal-agent/AssistantComposer';
import { AssistantSettings, ModelSelect } from '@/modules/personal-agent/AssistantSettings';
import type { AgentDetail, AgentMessage, AgentStatus, AgentTask } from '@shared/personal-agent';

const labels: Record<AgentStatus, string> = {
  queued: '待处理',
  running: '执行中',
  waiting: '等你回复',
  paused: '已暂停',
  stopping: '停止中',
  stopped: '已停止',
  completed: '已完成',
  failed: '失败',
  interrupted: '待核实',
};

function TaskLink({ task }: { task: AgentTask }) {
  return (
    <Link
      to={'/assistant/tasks/' + task.id}
      className="my-2 flex items-center gap-3 rounded-xl border bg-card px-4 py-3 hover:border-primary/50"
    >
      <ListChecks className="shrink-0 text-muted-foreground" size={18} />
      <div className="min-w-0 flex-1">
        <strong className="break-words">{task.title}</strong>
        <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
          {labels[task.status]}
          {task.question || task.summary ? ' · ' + (task.question || task.summary) : ''}
        </p>
      </div>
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
  const { task, artifacts, runs } = detail;
  const [error, setError] = useState('');
  async function change(action: string, model?: string) {
    try {
      await assistantApi('/tasks/' + task.id + '/commands', {
        requestId: createClientToken(),
        revision: task.revision,
        action,
        model,
      });
      setError('');
    } catch (err) {
      setError((err as Error).message);
    }
    await refresh();
  }
  return (
    <>
      <p className="text-sm text-muted-foreground">{labels[task.status]}</p>
      <h2 className="break-words text-xl font-semibold">{task.title}</h2>
      <p className="whitespace-pre-wrap">{task.question || task.summary || task.requirement}</p>
      {artifacts.map((artifact, index) => (
        <details key={artifact.id} open={index === 0} className="rounded-xl border bg-card p-4">
          <summary className="cursor-pointer font-medium">
            {artifact.title} · v{artifact.version}
          </summary>
          <article className="prose prose-sm mt-3 max-w-none break-words dark:prose-invert">
            <ReactMarkdown skipHtml disallowedElements={['img']}>
              {artifact.body}
            </ReactMarkdown>
          </article>
        </details>
      ))}
      <details>
        <summary className="cursor-pointer text-sm">任务记录与设置</summary>
        <div className="space-y-3 py-3 text-sm">
          <p>{task.requirement}</p>
          <p>{task.criteria}</p>
          <ModelSelect value={task.model} change={(model) => void change('model', model)} />
          {runs.map((run) => (
            <div key={run.id}>
              {run.state} · {run.model || '默认模型'}{' '}
              {run.session && (
                <Link className="underline" to={'/session/' + run.session}>
                  查看会话
                </Link>
              )}{' '}
              {run.error}
            </div>
          ))}
          <div className="flex flex-wrap gap-3">
            {['waiting', 'running', 'queued'].includes(task.status) && (
              <button onClick={() => void change('pause')}>暂停</button>
            )}
            {task.status === 'paused' && <button onClick={() => void change('resume')}>恢复</button>}
            {!['stopping', 'completed', 'stopped'].includes(task.status) && (
              <button onClick={() => void change('stop')}>立即停止</button>
            )}
            {!['stopping', 'completed'].includes(task.status) && (
              <button onClick={() => void change('end')}>结束任务</button>
            )}
          </div>
          <TaskTranscript messages={detail.messages} />
        </div>
      </details>
      {error && <p role="alert">{error}</p>}
      {!['stopping', 'completed', 'stopped'].includes(task.status) && (
        <AssistantComposer task={task} refresh={refresh} />
      )}
    </>
  );
}

// Resolve the durable main binding, then let the ordinary session route own the whole page.
function AssistantSessionEntry() {
  const navigate = useNavigate();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    void assistantApi<{ sessionId: string }>('/session', {})
      .then(({ sessionId }) => {
        if (active) navigate('/session/' + sessionId, { replace: true });
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [navigate, attempt]);
  return error ? (
    <div role="alert">
      {error}{' '}
      <button
        onClick={() => {
          setError('');
          retry((n) => n + 1);
        }}
      >
        重试
      </button>
    </div>
  ) : (
    <p role="status">正在打开助理会话…</p>
  );
}

/** Rendered in the normal workspace shell for assistant conversation, task list and stable task URLs. */
export function AssistantPage({ mobileMenu }: { mobileMenu?: ReactNode }) {
  const main = useMatch('/assistant');
  return main ? <AssistantSessionEntry /> : <AssistantTaskPage mobileMenu={mobileMenu} />;
}

function AssistantTaskPage({ mobileMenu }: { mobileMenu?: ReactNode }) {
  const id = useMatch('/assistant/tasks/:id')?.params.id;
  const settings = Boolean(useMatch('/assistant/settings'));
  const { pathname } = useLocation();
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  const [detail, setDetail] = useState<AgentDetail>();
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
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
  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground">
      <header className="flex items-center gap-3 border-b px-4 py-3">
        {mobileMenu}
        <h1 className="font-semibold">我的助理</h1>
      </header>
      <nav aria-label="我的助理" className="flex gap-1 border-b px-4 py-2">
        {[
          ['/assistant', '对话', MessageCircle],
          ['/assistant/tasks', '任务', ListChecks],
          ['/assistant/settings', '设置', Settings2],
        ].map((entry) => {
          const [url, label, Icon] = entry as [string, string, typeof MessageCircle];
          return (
            <Link
              key={url}
              to={url}
              aria-current={pathname === url ? 'page' : undefined}
              className={
                'inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm ' +
                ((id && label === '任务') || pathname === url
                  ? 'bg-muted font-semibold'
                  : 'text-muted-foreground')
              }
            >
              <Icon size={15} />
              {label}
            </Link>
          );
        })}
      </nav>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl space-y-4 px-4 py-5">
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {settings ? (
            <AssistantSettings />
          ) : !loaded ? (
            <p role="status">载入中…</p>
          ) : id ? (
            detail && <TaskView key={id} detail={detail} refresh={refresh} />
          ) : (
            <>
              {!tasks.length && <p className="text-muted-foreground">还没有任务。</p>}
              {tasks.map((task) => (
                <TaskLink key={task.id} task={task} />
              ))}
            </>
          )}
        </div>
      </div>
    </main>
  );
}
