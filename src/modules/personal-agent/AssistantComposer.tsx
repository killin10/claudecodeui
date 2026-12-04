import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Paperclip } from 'lucide-react';

import { createClientToken } from '@/shared/utils';
import { assistantApi } from '@/modules/personal-agent/assistant-api';
import type { AgentTask } from '@shared/personal-agent';

/** AssistantPage binds the reply form to a specific task revision. */
export function AssistantComposer({ task, refresh }: { task: AgentTask; refresh: () => Promise<void> }) {
  const { t } = useTranslation('assistant');
  const key = 'assistant-draft-' + task.id;
  const [text, setText] = useState(() => sessionStorage.getItem(key) ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | { key: 'fileLimit' }>('');
  const [notice, setNotice] = useState('');
  const pending = useRef<{ fingerprint: string; payload: Record<string, unknown> }>();
  const revision = useRef<number | undefined>(task.revision);
  const picker = useRef<HTMLInputElement>(null);
  const [resources, setResources] = useState<{ id: string; name: string }[]>([]);
  const [selected, select] = useState<string[]>([]);
  useEffect(() => {
    void assistantApi<typeof resources>('/resources')
      .then(setResources)
      .catch((err) => setError(err.message));
  }, []);
  const update = (value: string) => {
    if (!text) revision.current = task.revision;
    setText(value);
    sessionStorage.setItem(key, value);
  };
  async function send(approve: boolean) {
    if (busy) return;
    const body = text.trim() || (approve ? t('approveBody') : '');
    if (!body) return;
    setBusy(true);
    setError('');
    setNotice('');
    const args = {
      body,
      resourceIds: selected,
      revision: text ? revision.current : task.revision,
      questionId: task.question,
      approve,
    };
    // Retry the same intent even if the generated approval text now has a different display language.
    const fingerprint = JSON.stringify([text.trim(), selected, approve]);
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, payload: { ...args, requestId: createClientToken() } };
    try {
      await assistantApi('/tasks/' + task.id + '/replies', pending.current.payload);
      update('');
      select([]);
      pending.current = undefined;
      setNotice(task.status === 'running' ? 'queuedReply' : 'received');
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
        if (!revision.current) revision.current = task.revision;
        void send(false);
      }}
    >
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {typeof error === 'string' ? error : t(error.key)}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {t(notice)}
        </p>
      )}
      <textarea
        aria-label={t('reply')}
        value={text}
        maxLength={50000}
        onChange={(event) => update(event.target.value)}
        placeholder={t('replyHint')}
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
              setError({ key: 'fileLimit' });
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
          <Paperclip size={16} /> {t('grant')}
        </button>
        <div className="flex-1" />
        {task.approval === 1 && task.question && (
          <button
            type="button"
            disabled={busy}
            className="rounded-lg border px-3 py-2 text-sm"
            onClick={() => void send(true)}
          >
            {t('approve')}
          </button>
        )}
        <button
          disabled={busy || !text.trim()}
          className="flex items-center gap-1 rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          <ArrowUp size={16} />
          {t('chat:input.send')}
        </button>
      </div>
      {resources.length > 0 && (
        <details className="text-sm">
          <summary>{t('reference')}{selected.length ? ' · ' + selected.length : ''}</summary>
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
