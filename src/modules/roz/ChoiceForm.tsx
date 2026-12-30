import { Send } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { RozChoices } from '@shared/roz';

type Props = {
  choices?: RozChoices;
  variant: 'chat' | 'draft' | 'clarify';
  selected: string[];
  text: string;
  busy: boolean;
  error: string;
  onSelect: (ids: string[]) => void;
  onText: (value: string) => void;
  onSend: (ids: string[]) => void;
  children?: ReactNode;
};

/** Direct text action for chat choices and delivery cards, without form submission. */
export function TextReplyButton({ children, onClick, disabled, label, className }: {
  children: ReactNode; onClick: () => void; disabled?: boolean; label?: string; className: string;
}) {
  return <button type="button" aria-label={label} disabled={disabled} onClick={onClick}
    className={className + ' focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-60'}>
    {children}
  </button>;
}

/** Controlled plain-text answers for Roz conversations and task questions. The host owns every action. */
export function ChoiceForm({ choices, variant, selected, text, busy, error, onSelect, onText, onSend, children }: Props) {
  const { t } = useTranslation('roz');
  const group = useId();
  const alert = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) alert.current?.focus(); }, [error]);
  const multiple = choices?.mode === 'multiple';
  const direct = !multiple && variant === 'chat';
  const clarify = variant === 'clarify';
  const placeholder = t(clarify ? 'choiceOptional' : variant === 'draft' ? 'choiceChanges' : 'choiceDetails');
  const empty = !selected.length && !text.trim();
  const submit = () => { if (!empty && !busy) onSend(selected); };

  return <form data-quote-ignore="true" className="not-prose mt-3 min-w-0 text-sm text-foreground"
    onSubmit={e => { e.preventDefault(); submit(); }}>
    <fieldset disabled={busy} aria-busy={busy} className="min-w-0 space-y-2">
      {choices?.items.map(({ id, label, description, recommended }) => {
        const active = selected.includes(id);
        const style = 'flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-start hover:bg-accent ' +
          (active ? 'border-primary bg-primary/5' : 'border-border bg-background');
        const copy = <span className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-medium">{label}</span>
          {recommended && <span className="ms-2 text-xs font-medium text-primary">{t('choiceRecommended')}</span>}
          {description && <span className="block text-xs text-muted-foreground">{description}</span>}
        </span>;
        return direct ? <TextReplyButton key={id} className={style} onClick={() => onSend([id])}>{copy}</TextReplyButton>
          : <label key={id} className={style}>
            <input type={multiple ? 'checkbox' : 'radio'} name={group} className="mt-1 shrink-0 accent-primary"
              checked={active} onChange={() => onSelect(!multiple ? [id] : active ? selected.filter(v => v !== id) : [...selected, id])} />
            {copy}
          </label>;
      })}
      {selected.length > 0 && <button type="button" className="text-xs text-primary underline" onClick={() => onSelect([])}>
        {t('choiceClear')}
      </button>}
      <textarea aria-label={placeholder} placeholder={placeholder} value={text} maxLength={2000} rows={2}
        className={`block w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-base sm:text-sm ${variant === 'chat' ? '' : 'roz-question-note'}`}
        onChange={e => onText(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            submit();
          }
        }} />
      <div className="flex flex-nowrap items-center gap-2">
        <button type="submit" disabled={empty}
          className={'inline-flex min-h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border px-1 text-xs font-medium sm:text-sm ' +
            (clarify
              ? 'border-transparent bg-primary text-primary-foreground shadow-sm enabled:hover:bg-primary/90 disabled:border-border disabled:bg-muted disabled:text-muted-foreground disabled:shadow-none'
              : 'border-border bg-background hover:bg-accent disabled:opacity-50')}>
          {clarify && <Send aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />}
          {t(clarify ? 'choiceSubmit' : variant === 'draft' ? 'choiceFeedback' : 'choiceSend')}
        </button>
        {children}
      </div>
    </fieldset>
    {error && <p role="alert" ref={alert} tabIndex={-1} className="mt-2 text-xs text-destructive">{error}</p>}
  </form>;
}
