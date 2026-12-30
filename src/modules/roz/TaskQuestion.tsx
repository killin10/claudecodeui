import { Check } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChoiceForm } from '@/modules/roz/ChoiceForm';
import { api, readApiJson } from '@/shared/api';
import { createClientToken } from '@/shared/utils';
import { rozChoiceAnswer, type RozTaskEvent } from '@shared/roz';

/** RozTaskEventCard keys this by the immutable event, never by the task's current question. */
export function TaskQuestion({ event, onRefresh, disabled, resultLabel, replyBody, onResolved }: {
  event: RozTaskEvent; onRefresh?: () => void; disabled?: boolean;
  resultLabel?: string; replyBody?: string;
  onResolved: (value: NonNullable<RozTaskEvent['interaction']>) => void;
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
  const [state, setState] = useState<'idle' | 'sending' | 'conflict'>('idle');
  // Keep lengthy answers compact until the reader requests the full text.
  const [expanded, setExpanded] = useState(false);
  // Keep transport errors inline until the next attempt.
  const [error, setError] = useState('');
  const form = event.form;
  // The immutable form may disappear from the feed while a conflict response is in flight.
  const [original] = useState(form);
  if (!form || resultLabel || state === 'conflict') {
    // A remote resolution must not silently discard an unsent draft or present it as the answer.
    const copy = state === 'sending' && resultLabel ? '' : rozChoiceAnswer(original?.choices, selected, text);
    const conflict = state === 'conflict' || !!copy;
    if (!resultLabel && !conflict) return null;
    const long = replyBody && (replyBody.length > 180 || replyBody.split(/\r\n?|\n/, 5).length > 4);
    return <div data-quote-ignore="true" className="min-w-0 text-xs text-muted-foreground">
      {resultLabel && <div className="rounded-lg bg-muted/60 px-3 py-2 text-foreground/80">
        <span className="font-medium">{resultLabel}</span>
        {replyBody && <p dir="auto" className={`mt-1 whitespace-pre-wrap text-sm [overflow-wrap:anywhere] ${long && !expanded ? 'line-clamp-4' : ''}`}>
          {replyBody}
        </p>}
        {long && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
          className="mt-1 rounded py-1 font-medium text-primary hover:underline">
          {t(expanded ? 'collapseDelivery' : 'expandDelivery')}
        </button>}
      </div>}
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
      onResolved(approve
        ? { status: 'approved', body: text.trim() }
        : { status: 'answered', body: rozChoiceAnswer(choices, selected, text) });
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
      variant={purpose}>
      {draft && <button type="button" disabled={!!selected.length} onClick={() => void send(true)}
        className="inline-flex min-h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary px-1 text-xs font-medium text-primary-foreground shadow-sm enabled:hover:bg-primary/90 disabled:opacity-50 sm:text-sm">
        <Check aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
        {t('choiceApprove')}
      </button>}
    </ChoiceForm>
    {draft && !!selected.length && <p className="mt-2 text-xs text-muted-foreground">{t('choiceUncheck')}</p>}
  </div>;
}
