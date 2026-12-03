import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Paperclip } from 'lucide-react';
import { createClientToken } from '@/shared/utils';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import type { AgentTask } from '@shared/personal-agent';

/** AssistantPage binds the composer to a specific task revision or the main conversation. */
export function AssistantComposer({ task, refresh }: { task?: AgentTask; refresh: () => Promise<void> }) {
  const key = 'assistant-draft-' + (task?.id ?? 'main');
  const [text, setText] = useState(() => sessionStorage.getItem(key) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef<{ fingerprint: string; payload: Record<string, unknown> }>();
  const revision = useRef(task?.revision);
  const picker = useRef<HTMLInputElement>(null);
  const [resources, setResources] = useState<{ id: string; name: string }[]>([]);
  const [selected, select] = useState<string[]>([]);
  useEffect(() => {
    void assistantApi<typeof resources>('/resources')
      .then(setResources)
      .catch((err) => setError(err.message));
  }, []);
  const update = (value: string) => {
    if (!text) revision.current = task?.revision;
    setText(value);
    sessionStorage.setItem(key, value);
  };
  async function send(approve: boolean) {
    if (busy) return;
    const body = text.trim() || (approve ? '确认当前草稿，请定稿。' : '');
    if (!body) return;
    setBusy(true);
    setError('');
    setNotice('');
    const args = {
      body,
      resourceIds: selected,
      ...(task
        ? { revision: text ? revision.current : task.revision, questionId: task.question, approve }
        : {}),
    };
    const fingerprint = JSON.stringify([body, selected, approve]);
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, payload: { ...args, requestId: createClientToken() } };
    try {
      await assistantApi(task ? '/tasks/' + task.id + '/replies' : '/messages', pending.current.payload);
      update('');
      select([]);
      pending.current = undefined;
      if (task) setNotice(task.status === 'running' ? '已收到，本轮结束后处理。' : '已收到回复。');
      await refresh();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      await refresh();
      if ((err as { status?: number }).status === 409) {
        pending.current = undefined;
        revision.current = undefined;
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="space-y-2 border-t bg-background py-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!revision.current) revision.current = task?.revision;
        void send(false);
      }}
    >
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      <textarea
        aria-label={task ? '回复任务' : '给助理发消息'}
        value={text}
        maxLength={50000}
        onChange={(event) => update(event.target.value)}
        placeholder={task ? '补充要求或回复这个任务…' : '给助理发消息…'}
        className="min-h-20 w-full resize-y rounded-xl border bg-background p-3 text-sm"
      />
      <div className="flex items-center gap-2">
        <input
          type="file"
          hidden
          ref={picker}
          accept=".txt,.md,text/plain,text/markdown"
          onChange={async (event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) return;
            if (file.size > 48000) {
              setError('请选择 48 KB 以内的文本资料。');
              return;
            }
            try {
              const resource = await assistantApi<{ id: string; name: string }>('/resources', {
                requestId: createClientToken(),
                name: file.name,
                body: await file.text(),
              });
              setResources((current) => [resource, ...current]);
              select((current) => [...current, resource.id]);
            } catch (err) {
              setError((err as Error).message);
            }
          }}
        />
        <button
          type="button"
          disabled={busy}
          className="flex items-center gap-1 text-sm text-muted-foreground"
          onClick={() => picker.current?.click()}
        >
          <Paperclip size={16} /> 授权文本资料
        </button>
        <div className="flex-1" />
        {task?.approval === 1 && task.question && (
          <button
            type="button"
            disabled={busy}
            className="rounded-lg border px-3 py-2 text-sm"
            onClick={() => void send(true)}
          >
            确认定稿
          </button>
        )}
        <button
          disabled={busy || !text.trim()}
          className="flex items-center gap-1 rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          <ArrowUp size={16} />
          发送
        </button>
      </div>
      {resources.length > 0 && (
        <details className="text-sm">
          <summary>引用已授权资料{selected.length ? ' · ' + selected.length : ''}</summary>
          {resources.map((item) => (
            <label key={item.id} className="flex items-center gap-2 py-1">
              <input
                type="checkbox"
                checked={selected.includes(item.id)}
                onChange={(event) =>
                  select((current) =>
                    event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id),
                  )
                }
              />
              {item.name}
            </label>
          ))}
        </details>
      )}
    </form>
  );
}
