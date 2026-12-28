import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChoiceForm } from '@/modules/roz/ChoiceForm';
import { api, readApiJson } from '@/shared/api';
import { createClientToken } from '@/shared/utils';
import { rozChoiceAnswer, type RozTaskEvent } from '@shared/roz';

/** RozTaskEventCard keys this by the immutable event, never by the task's current question. */
export function TaskQuestion({ event, onRefresh, disabled }: {
  event: RozTaskEvent; onRefresh?: () => void; disabled?: boolean;
}) {
  const { t } = useTranslation('roz');
  // Keep an unsent answer available to copy after a concurrent revision change.
  const [text, setText] = useState('');
  // Recommendations are not answers until the user selects them.
  const [selected, setSelected] = useState<string[]>([]);
  // A transport failure may hide a committed receipt. Only edited submissions get a new key.
  const pending = useRef<{ key: string; requestId: string }>();
  const locked = useRef(false);
  // Server notifications and command receipts can arrive in either order.
  const [state, setState] = useState<'idle' | 'sending' | 'done' | 'conflict'>('idle');
  // Keep transport errors inline until the next attempt.
  const [error, setError] = useState('');
  const form = event.form;
  // The immutable form may disappear from the feed while a conflict response is in flight.
  const [original] = useState(form);
  const answered = state === 'done' || event.answered;
  if (!form || answered || state === 'conflict') {
    const copy = state === 'conflict' || !answered ? rozChoiceAnswer(original?.choices, selected, text) : '';
    const conflict = state === 'conflict' || !!copy;
    if (!answered && !conflict) return null;
    return <div data-quote-ignore="true" className="text-xs text-muted-foreground">
      {answered && <span>{t('choiceReplied')}</span>}
      {conflict && <p role="alert" className="whitespace-pre-wrap break-words">{t('taskChanged')}<br />{copy}</p>}
    </div>;
  }
  const { revision, questionId, purpose, choices } = form;
  const draft = purpose === 'draft';
  const send = async (approve: boolean) => {
    if (locked.current || disabled || (approve && (!draft || selected.length))) return;
    locked.current = true;
    setState('sending');
    setError('');
    const payload = { revision, questionId, ...(approve
      ? { action: 'approve_draft', approve: true, body: text }
      : { action: 'answer_question', selectedIds: selected, text }) };
    const key = JSON.stringify(payload);
    if (pending.current?.key !== key) pending.current = { key, requestId: createClientToken() };
    try {
      await readApiJson(await api.roz.taskCommand(event.task, { ...payload, requestId: pending.current.requestId }));
      setState('done');
      onRefresh?.();
    } catch (e) {
      if ((e as { status?: number }).status === 409) {
        setState('conflict');
        onRefresh?.();
      } else {
        setError((e as Error).message);
        setState('idle');
        locked.current = false;
      }
    }
  };
  return <div data-quote-ignore="true">
    {draft && <p className="text-xs text-muted-foreground">{t('choiceRevision', { revision })}</p>}
    <ChoiceForm choices={choices} selected={selected} onSelect={setSelected} text={text} onText={setText}
      busy={!!disabled || state === 'sending'} error={error} onSend={() => void send(false)}
      sendLabel={draft ? t('choiceFeedback') : undefined}>
      {draft && <button type="button" disabled={!!selected.length} onClick={() => void send(true)}
        className="min-h-9 min-w-0 flex-1 rounded-lg bg-primary px-1 text-xs font-medium text-primary-foreground disabled:opacity-50 sm:text-sm">
        {t('choiceApprove')}
      </button>}
    </ChoiceForm>
    {draft && !!selected.length && <p className="mt-2 text-xs text-muted-foreground">{t('choiceUncheck')}</p>}
  </div>;
}
