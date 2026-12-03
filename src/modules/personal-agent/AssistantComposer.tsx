import { createClientToken } from '@/shared/utils';
import { useRef, useState } from 'react';
import { ArrowUp, Paperclip } from 'lucide-react';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import type { AgentTask } from '@shared/personal-agent';

/** AssistantPage binds the composer to a specific task revision or the main conversation. */
export function AssistantComposer({ task, refresh }: { task?: AgentTask; refresh: () => Promise<void> }) {
  const key = 'assistant-draft-' + (task?.id ?? 'main');
  const [text, setText] = useState(() => sessionStorage.getItem(key) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<{ fingerprint: string; requestId: string }>();
  const revision = useRef(task?.revision);
  const picker = useRef<HTMLInputElement>(null);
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
    const args = {
      body,
      ...(task
        ? { revision: text ? revision.current : task.revision, questionId: task.question, approve }
        : {}),
    };
    const fingerprint = JSON.stringify(args);
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, requestId: createClientToken() };
    try {
      await assistantApi(task ? '/tasks/' + task.id + '/replies' : '/messages', {
        ...args,
        requestId: pending.current.requestId,
      });
      update('');
      pending.current = undefined;
      await refresh();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
      await refresh();
      revision.current = undefined;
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
            const next = text + '\n\n' + file.name + '\n' + (await file.text());
            if (next.length > 50000) {
              setError('消息和资料合计超过 50000 字符。');
              return;
            }
            update(next);
          }}
        />
        <button
          type="button"
          disabled={busy}
          className="flex items-center gap-1 text-sm text-muted-foreground"
          onClick={() => picker.current?.click()}
        >
          <Paperclip size={16} /> 附文本资料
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
    </form>
  );
}
