import { useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { getActiveAuthUserKey } from '@/shared/authToken';
import type { LLMProvider, ProviderModelActions, ProviderModelOption } from '@/shared/types';
import { isCliDefaultOption } from '@/shared/utils';

type Draft = { ids?: string[]; failed?: boolean };
type Batch = { timer?: ReturnType<typeof setTimeout>; running?: boolean; next?: () => Promise<void>; draft: Draft };
// A reopened editor can keep editing an in-flight batch. Serialize writes for the same provider only.
const batches = new Map<string, Batch>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };

async function flush(key: string) {
  const batch = batches.get(key);
  if (!batch) return;
  clearTimeout(batch.timer);
  batch.timer = undefined;
  if (batch.running || !batch.next) return;
  batch.running = true;
  const save = batch.next;
  batch.next = undefined;
  try {
    await save();
    if (!batch.next) batches.delete(key);
  } catch {
    if (!batch.next) batch.draft = { failed: true }; // Fall back to the last confirmed catalog.
  } finally {
    batch.running = false;
    notify();
    if (!batch.timer && batch.next) void flush(key);
  }
}

/** ModelLibraryPanel's searchable native choices, shared by the settings and chat editors. */
export function BuiltinModelFilter({ provider, options, saved, hidden, hasCustom, save }: {
  provider: LLMProvider; options: ProviderModelOption[]; saved: string[]; hidden: boolean; hasCustom: boolean;
  save: ProviderModelActions['setVisibleBuiltinModels'];
}) {
  const { t } = useTranslation();
  const account = getActiveAuthUserKey();
  const key = JSON.stringify([account, provider]);
  const draft = useSyncExternalStore(subscribe, () => batches.get(key)?.draft);
  const ids = draft?.ids ?? saved;
  // Query is local to the visible provider; switching providers remounts this editor.
  const [query, setQuery] = useState('');
  useEffect(() => () => { void flush(key); }, [key]);
  function change(values: string[]) {
    const batch = batches.get(key) ?? { draft: {} };
    batches.set(key, batch);
    batch.draft = { ids: values };
    batch.next = async () => { if (account === getActiveAuthUserKey()) await save(provider, values); };
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => { void flush(key); }, 300);
    notify();
  }
  const needle = query.trim().toLowerCase();
  const selected = new Set(ids);
  const matches = options.filter(o => o.label.toLowerCase().includes(needle) || o.value.toLowerCase().includes(needle));
  const count = options.filter(o => selected.has(o.value)).length;
  const rows = <div className="space-y-2">
    <p className="text-xs text-muted-foreground">{t('chat:modelLibrary.filterHint')}</p>
    <div className="flex items-center gap-2">
      <input type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label={t('chat:modelLibrary.filterSearch')} placeholder={t('chat:modelLibrary.filterSearch')} className="min-w-0 flex-1 rounded-lg border border-input bg-background px-3 py-2 text-sm" />
      {query && <button type="button" onClick={() => setQuery('')} aria-label={t('common:buttons.clear')} className="px-2">×</button>}
    </div>
    <div className="max-h-80 overflow-auto rounded-xl border border-border/70">
      {matches.map(option => <label key={option.value} className="flex cursor-pointer items-center gap-3 border-b border-border/60 px-3 py-2 last:border-b-0 hover:bg-muted/40">
        <input type="checkbox" checked={selected.has(option.value)} onChange={e => change(e.target.checked ? [...ids, option.value] : ids.filter(id => id !== option.value))} />
        <span className="min-w-0"><span className="block break-words text-xs font-medium">{option.label}</span>
          {!isCliDefaultOption(option) && <span className="block break-all font-mono text-[10px] text-muted-foreground">{option.value}</span>}
        </span>
      </label>)}
      {!matches.length && <p className="p-3 text-sm text-muted-foreground">{t('chat:modelLibrary.filterNoMatch')}</p>}
    </div>
  </div>;
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span>{t(ids.length && (count || hasCustom) ? 'chat:modelLibrary.filterSelected' : 'chat:modelLibrary.filterAll', { selected: count, total: options.length })}</span>
      <button type="button" disabled={!ids.length} onClick={() => change([])} className="text-primary disabled:opacity-50">{t('chat:modelLibrary.filterReset')}</button>
      {draft?.ids && <span role="status">{t('chat:modelLibrary.filterSaving')}</span>}
    </div>
    {ids.length > 0 && count === 0 && <p className="text-xs text-muted-foreground">{t('chat:modelLibrary.filterUnavailable')}</p>}
    {draft?.failed && <p role="alert" className="text-xs text-destructive">{t('chat:modelLibrary.customModelsOnlyFailed')}</p>}
    {hidden ? <details><summary className="cursor-pointer py-2 text-xs text-muted-foreground">{t('chat:modelLibrary.builtInModelsHidden')}</summary>{rows}</details> : rows}
  </div>;
}
