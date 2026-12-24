import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FormAnswer, FormInfo } from '@opencode/client';

import { usePermissionPanelDecision } from '@/modules/chat/hooks/usePermissionPanelDecision';
import { Button } from '@/shared/ui/Button';
import type { PermissionPanelProps } from '@/shared/types';
import { safeHttpUrl } from '@/shared/utils';

type Field = FormInfo['fields'][number];
type ControlProps<T extends Field = Field> = {
  field: T;
  value: FormAnswer[string] | undefined;
  onChange(value: FormAnswer[string]): void;
};

const INPUT_CLASS = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function activeAnswer(form: FormInfo, values: FormAnswer): FormAnswer {
  let answer: FormAnswer = {};
  const maxPasses = Math.max(1, form.fields.length);
  for (let pass = 0; pass < maxPasses; pass++) {
    const next: FormAnswer = {};
    let changed = false;
    for (const field of form.fields) {
      if (!isActive(field, answer)) continue;
      const value = values[field.key];
      if (value === undefined || ((field.type === 'number' || field.type === 'integer') && value === '')) continue;
      next[field.key] = field.type === 'number' || field.type === 'integer' ? Number(value) : value;
    }
    const prevKeys = Object.keys(answer);
    const nextKeys = Object.keys(next);
    if (prevKeys.length !== nextKeys.length || nextKeys.some((key) => answer[key] !== next[key])) {
      changed = true;
    }
    answer = next;
    if (!changed) break;
  }
  return answer;
}

function isActive(field: Field, answer: FormAnswer): boolean {
  if (!('when' in field)) return true;
  return (field.when ?? []).every((condition) => {
    const value = answer[condition.key];
    if (value === undefined) return false;
    const matches = Array.isArray(value) ? value.includes(String(condition.value)) : value === condition.value;
    return condition.op === 'eq' ? matches : !matches;
  });
}

function MultiselectControl({ field, value, onChange }: ControlProps<Extract<Field, { type: 'multiselect' }>>) {
  const { t } = useTranslation('chat');
  const selected = Array.isArray(value) ? value : [];
  // Preserve unfinished lines while the submitted answer contains only nonempty values.
  const [customText, setCustomText] = useState(() => selected
    .filter((item) => !field.options.some((option) => option.value === item)).join('\n'));
  const toggleOption = (option: string, checked: boolean) => {
    onChange(checked ? [...selected, option] : selected.filter((item) => item !== option));
  };
  const updateCustom = (text: string) => {
    setCustomText(text);
    onChange([
      ...selected.filter((item) => field.options.some((option) => option.value === item)),
      ...text.split('\n').filter(Boolean),
    ]);
  };
  return (
    <div className="space-y-2">
      {field.options.map((option) => (
        <label key={option.value} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={selected.includes(option.value)} onChange={(event) => toggleOption(option.value, event.target.checked)} />
          <span className="min-w-0 whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
            {option.label}
            {option.description && <span className="ml-2 text-muted-foreground">{option.description}</span>}
          </span>
        </label>
      ))}
      {field.custom !== false && (
        <textarea
          aria-label={t('opencodeForm.additionalValuesLabel', {
            field: field.title || field.key,
            defaultValue: '{{field}}: additional values',
          })}
          className={INPUT_CLASS}
          placeholder={t('opencodeForm.additionalValuesPlaceholder', {
            defaultValue: 'Additional values, one per line',
          })}
          value={customText}
          onChange={(event) => updateCustom(event.target.value)}
        />
      )}
      {(field.minItems !== undefined || field.maxItems !== undefined) && (
        <p className="text-xs text-muted-foreground">
          {t('opencodeForm.selectionsRange', {
            min: field.minItems ?? 0,
            max: field.maxItems ?? '∞',
            defaultValue: 'Selections: {{min}}–{{max}}',
          })}
        </p>
      )}
    </div>
  );
}

function StringControl({ field, value, onChange }: ControlProps<Extract<Field, { type: 'string' }>>) {
  const { t } = useTranslation('chat');
  const groupName = useId();
  const label = field.title || field.key;
  const options = field.options ?? [];
  // A typed prefix can itself be an option value. Never clear the editor while typing it.
  const [editing, setEditing] = useState(false);
  const selected = !editing && options.some((option) => option.value === value);
  const allowText = options.length === 0 || field.custom !== false;
  return (
    <div className="space-y-2">
      {options.map((option) => {
        const checked = selected && value === option.value;
        return (
          <label key={option.value} className={`flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2 transition-colors focus-within:ring-2 focus-within:ring-ring ${
            checked ? 'border-primary bg-primary/10' : 'border-border hover:bg-muted/60'
          }`}>
            <input type="radio" name={groupName} className="mt-1 shrink-0 accent-primary"
              checked={checked} required={field.required && !allowText} value={option.value}
              onChange={() => { setEditing(false); onChange(option.value); }} />
            <span className="min-w-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
              <span className="block font-medium">{option.label}</span>
              {option.description && <span className="mt-0.5 block text-xs text-muted-foreground">{option.description}</span>}
            </span>
          </label>
        );
      })}
      {allowText && (
        <input aria-label={label} className={INPUT_CLASS} type={field.format === 'email' ? 'email' : field.format === 'uri' ? 'url' : 'text'}
          required={field.required && !selected} minLength={field.minLength} maxLength={field.maxLength} pattern={field.pattern}
          placeholder={field.placeholder ?? (options.length ? t('agentPrompts.other') : undefined)}
          value={selected ? '' : String(value ?? '')}
          onChange={(event) => { setEditing(true); onChange(event.target.value); }} />
      )}
    </div>
  );
}

function FormControl({ field, value, onChange }: ControlProps) {
  const { t } = useTranslation('chat');
  const label = field.title || field.key;
  if (field.type === 'multiselect') return <MultiselectControl field={field} value={value} onChange={onChange} />;
  if (field.type === 'string') return <StringControl field={field} value={value} onChange={onChange} />;
  if (field.type === 'external') {
    const href = safeHttpUrl(field.url);
    return (
      <div className="space-y-2">
        {href && <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-500 underline">{label}</a>}
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={value === true} required onChange={(event) => onChange(event.target.checked)} />
          {t('opencodeForm.continue', { defaultValue: 'Continue' })}
        </label>
      </div>
    );
  }
  if (field.type === 'boolean') {
    return (
      <select aria-label={label} className={INPUT_CLASS} value={value === undefined ? '' : String(value)} required={field.required}
        onChange={(event) => onChange(event.target.value === 'true')}>
        <option value="" disabled>{t('opencodeForm.choose', { defaultValue: 'Choose…' })}</option>
        <option value="true">{t('opencodeForm.true', { defaultValue: 'true' })}</option>
        <option value="false">{t('opencodeForm.false', { defaultValue: 'false' })}</option>
      </select>
    );
  }
  if (field.type === 'number' || field.type === 'integer') {
    return <input aria-label={label} className={INPUT_CLASS} type="number" required={field.required} min={field.minimum} max={field.maximum}
      step={field.type === 'integer' ? 1 : 'any'} value={String(value ?? '')} onChange={(event) => onChange(event.target.value)} />;
  }
  return null;
}

/** PermissionRequestsBanner delegates V2 forms here via permissionPanelRegistry to preserve native types, constraints and retryable answers. */
export function OpenCodeFormPanel({ request, onDecision, agentLabel }: PermissionPanelProps) {
  const { t } = useTranslation('chat');
  const { pending, decide, validationError } = usePermissionPanelDecision({ request, onDecision });
  const form = (request.input as { form?: FormInfo } | undefined)?.form;
  // Answers survive a server validation error because retries retain the request id and mounted panel.
  const [values, setValues] = useState<FormAnswer>(() => {
    const defaults: FormAnswer = {};
    if (!form) return defaults;
    for (const field of form.fields) {
      if ('default' in field && field.default !== undefined) defaults[field.key] = field.default;
    }
    return defaults;
  });
  if (!form) return null;
  const answer = activeAnswer(form, values);
  return (
    <form className="space-y-4 rounded-xl border border-border bg-card p-4 text-card-foreground shadow-sm"
      aria-busy={pending} onSubmit={(event) => {
        event.preventDefault();
        decide({ allow: true, updatedInput: { answer } });
      }}>
      <header>
        <p className="text-sm font-semibold">{t('agentPrompts.needsInput', { agent: agentLabel || 'OpenCode' })}</p>
        {form.title && form.title !== 'Questions' && <p className="whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{form.title}</p>}
      </header>
      <fieldset disabled={pending} className="m-0 min-w-0 space-y-4 border-0 p-0 disabled:opacity-60">
        {form.fields.filter((field) => isActive(field, answer) && !('hidden' in field && field.hidden)).map((field) => (
          <div key={field.key} role="group" aria-label={'options' in field && field.options?.length ? field.title || field.key : undefined} className="space-y-1.5">
            <p className="whitespace-pre-wrap text-sm font-medium leading-relaxed [overflow-wrap:anywhere]">{field.title || field.key}{'required' in field && field.required ? ' *' : ''}</p>
            {field.description && <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{field.description}</p>}
            <FormControl field={field} value={values[field.key]} onChange={(value) => setValues((previous) => ({ ...previous, [field.key]: value }))} />
          </div>
        ))}
      </fieldset>
      {validationError && <p role="alert" className="text-sm text-destructive">{validationError}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-3">
        <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => decide({ allow: false })}>
          {t('opencodeForm.dismiss')}
        </Button>
        <Button type="submit" size="sm" disabled={pending}>
          {t('opencodeForm.submit')}
        </Button>
      </div>
    </form>
  );
}
