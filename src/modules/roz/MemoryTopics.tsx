import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { RozSettings } from '@shared/roz';
import { api, readApiJson } from '@/shared/api';
import { Button, Input } from '@/shared/ui';

/** IdentitySettings and topic drafts use the same byte-aware Markdown control. */
export function ContextEditor({ label, filename, hint, value, limit, change }: {
  label: string; filename?: string; hint?: string; value: string; limit: number; change: (value: string) => void;
}) {
  const id = useId();
  const { t } = useTranslation('roz');
  const bytes = new TextEncoder().encode(value).length;
  return (
    <div className={filename ? 'space-y-2 p-4' : 'space-y-2'}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <label className="text-sm font-medium" htmlFor={id}>{label}</label>
        <code dir="ltr" className="text-xs">{filename}</code>
      </div>
      {hint && <p id={id + '-hint'} className="text-sm leading-5 text-foreground/80">{hint}</p>}
      <textarea id={id} dir="auto" aria-invalid={bytes > limit} aria-describedby={`${hint ? id + '-hint ' : ''}${id}-count`}
        className="block min-h-32 w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-sm leading-6 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        rows={limit === 8192 ? 6 : 9} value={value} onChange={event => change(event.target.value)} />
      <div id={id + '-count'} className="flex flex-wrap justify-between gap-2 text-xs">
        <span>Markdown · {t('characters', { length: Array.from(value).length })}</span>
        <span dir="ltr" className={bytes > limit ? 'font-semibold text-red-700 dark:text-red-300' : ''}>{bytes} / {limit} B</span>
      </div>
    </div>
  );
}

type TopicDraft = { topic: string; content: string; version: string | null };

/** IdentitySettings keeps topic saves independent of unsaved profile edits. */
export function MemoryTopics({ topics, update }: {
  topics: NonNullable<RozSettings['memoryTopics']>;
  update: (topics: NonNullable<RozSettings['memoryTopics']>) => void;
}) {
  const { t } = useTranslation('roz');
  // A null version means create-only; an existing file must match its loaded hash.
  const [draft, setDraft] = useState<TopicDraft>();
  // Prevent overlapping loads and edits while a topic request is pending.
  const [busy, setBusy] = useState(false);
  // Keep failed drafts editable and show a reload action for concurrent changes.
  const [error, setError] = useState('');
  // Require a second explicit action before deleting a topic.
  const [confirm, setConfirm] = useState(false);

  function close() {
    setDraft(undefined);
    setConfirm(false);
    setError('');
  }

  async function request(action: 'open' | 'save' | 'delete', topic: string) {
    setBusy(true);
    setError('');
    try {
      if (action === 'open') {
        const note = await readApiJson<Omit<TopicDraft, 'topic'>>(await api.roz.memoryTopic(topic));
        setDraft({ topic, ...note });
        setConfirm(false);
        return;
      }
      if (!draft) return;
      const response = action === 'save'
        ? await api.roz.saveMemoryTopic(topic, draft.content, draft.version)
        : await api.roz.deleteMemoryTopic(topic, draft.version!);
      if (response.status === 409) {
        setError('contextConflict');
        return;
      }
      await readApiJson(response);
      const next = topics.filter(item => item.topic !== topic);
      if (action === 'save') {
        const summary = draft.content.split(/\r?\n/).find(line => line.trim())?.trim().slice(0, 120) ?? '';
        next.push({ topic, filename: topic + '.md', summary });
      }
      update(next.sort((a, b) => a.topic.localeCompare(b.topic)));
      close();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3 p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{t('memoryTopics')}</h3>
        {!draft && <Button type="button" variant="outline" size="sm" onClick={() => setDraft({ topic: '', content: '', version: null })}>{t('newTopic')}</Button>}
      </div>
      {!draft && (topics.length ? topics.map(item => (
        <button type="button" key={item.topic} className="flex w-full flex-wrap gap-2 rounded-md bg-muted/50 p-2 text-start hover:bg-accent" onClick={() => void request('open', item.topic)}>
          <code dir="ltr" className="break-all">{item.filename}</code><span className="truncate">{item.summary}</span>
        </button>
      )) : <p className="text-foreground/80">{t('noTopics')}</p>)}
      {draft && <>
        {draft.version === null ? <>
          <Input aria-label={t('topicName')} dir="ltr" placeholder={t('topicName')} value={draft.topic}
            onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
            onChange={event => setDraft({ ...draft, topic: event.target.value })} />
          <code dir="ltr" className="block break-all text-xs">memory/ · [a-z0-9][a-z0-9_-]&#123;0,63&#125; · .md</code>
        </> : <code dir="ltr" className="block break-all">memory/{draft.topic}.md</code>}
        <ContextEditor label={t('topicBody')} value={draft.content} limit={16384} change={content => setDraft({ ...draft, content })} />
        <div className="flex flex-wrap justify-end gap-2">
          {draft.version && <Button className="me-auto" type="button" variant="outline"
            onClick={() => confirm ? void request('delete', draft.topic) : setConfirm(true)}>{t(confirm ? 'confirmTopicDelete' : 'common:buttons.delete')}</Button>}
          <Button type="button" variant="outline" onClick={close}>{t('common:buttons.cancel')}</Button>
          <Button type="button" disabled={!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(draft.topic) || new TextEncoder().encode(draft.content).length > 16384}
            onClick={() => void request('save', draft.topic)}>{t('common:buttons.save')}</Button>
        </div>
      </>}
      {error && <div role="alert" className="space-y-2">
        {error === 'contextConflict' && draft ? <><p>{t('contextConflict')}</p>
          <Button type="button" variant="outline" onClick={() => void request('open', draft.topic)}>{t('reloadContext')}</Button></> : error}
      </div>}
    </fieldset>
  );
}
