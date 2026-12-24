import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DEFAULT_ROZ_CONSOLIDATION, hasAuxiliaryModel } from '@shared/roz';
import type { RozConsolidationStatus, RozContextSnapshot, RozSettings } from '@shared/roz';
import { MemoryDiff } from '@/modules/roz/MemoryDiff';
import { api, readApiJson } from '@/shared/api';
import { formatDateTime24 } from '@/shared/utils';
import { Button, SettingsCard, SettingsRow, SettingsToggle } from '@/shared/ui';

/** IdentitySettings shares its draft for schedule edits; actions operate on saved files only. */
export function ConsolidationSettings({ draft, edit, blocked, reload }: {
  draft: RozSettings;
  edit: (patch: Partial<RozSettings>) => void;
  blocked: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useTranslation('roz');
  const id = useId();
  const value = draft.consolidation ?? DEFAULT_ROZ_CONSOLIDATION;
  const configured = hasAuxiliaryModel(draft.auxiliary);
  // Keep the last completed result visible while a manual run is queued.
  const [status, setStatus] = useState<RozConsolidationStatus>();
  // Snapshots can change independently of the daily schedule, e.g. after a topic save.
  const [history, setHistory] = useState<RozContextSnapshot[]>([]);
  // Prevent duplicate writes until the server acknowledges the action.
  const [busy, setBusy] = useState(false);
  // Show request failures inline without replacing the user's form.
  const [error, setError] = useState('');
  // A completed POST invalidates any in-flight status fetch.
  const [revision, setRevision] = useState(0);
  // A manual run must refresh the editors even when the socket was disconnected.
  const refreshEditors = useRef(false);
  const latest = useRef({ blocked, reload });
  useEffect(() => { latest.current = { blocked, reload }; }, [blocked, reload]);

  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    async function refresh() {
      try {
        const result = await readApiJson<RozConsolidationStatus>(await api.roz.consolidationStatus());
        if (!active) return;
        setStatus(result);
        setError('');
        if (result.running) {
          timer = window.setTimeout(refresh, 1200);
          return;
        }
        if (refreshEditors.current) {
          refreshEditors.current = false;
          if (!latest.current.blocked) await latest.current.reload();
        }
        if (!active) return;
        const entries = await readApiJson<RozContextSnapshot[]>(await api.roz.contextHistory());
        if (active) setHistory(entries);
      } catch (err) {
        if (active) setError((err as Error).message);
      }
    }
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [revision, draft.contextVersion, draft.memoryTopics, draft.workspacePath]);

  async function act(action: () => Promise<Response>) {
    setBusy(true);
    try {
      await readApiJson(await action());
      setStatus(undefined);
      refreshEditors.current = true;
      setRevision(n => n + 1);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const disabled = blocked || busy || !status || status.running;
  return (
    <SettingsCard divided className="mt-4">
      <SettingsRow label={t('consolidationTitle')} description={configured ? 'profile.md · memory.md · memory/*.md' : t('auxiliaryRequired')}>
        <SettingsToggle ariaLabel={t('consolidationTitle')} checked={value.enabled} disabled={!value.enabled && !configured}
          onChange={on => edit({consolidation:{...value,enabled:on}})} />
      </SettingsRow>
      <SettingsRow label={t('consolidationHour')} htmlFor={id}>
        <select id={id} value={value.hour} disabled={!configured} dir="ltr"
          className="rounded-md border border-input bg-background px-3 py-2 text-sm tabular-nums text-foreground disabled:opacity-60"
          onChange={e => edit({consolidation:{...value,hour:Number(e.target.value)}})}>
          {Array.from({length:24}, (_, h) => <option key={h} value={h}>{String(h).padStart(2,'0')}:00</option>)}
        </select>
      </SettingsRow>
      <div className="space-y-3 p-4 text-sm [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={disabled || !configured}
            onClick={() => void act(api.roz.consolidate)}>{t(status?.running ? 'consolidationRunning' : 'consolidationRun')}</Button>
          {status?.canUndo && <Button type="button" size="sm" variant="outline" disabled={disabled}
            onClick={() => void act(api.roz.undoConsolidation)}>{t('consolidationUndo')}</Button>}
        </div>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {status?.lastOutcome && <div aria-live="polite" className="space-y-1">
          <p className="text-xs text-muted-foreground">{status.lastRunAt && formatDateTime24(new Date(status.lastRunAt))} · {t('consolidation_' + status.lastOutcome)}</p>
          {status.lastSummary && <p>{status.lastSummary}</p>}
          {status.lastError && <p className="text-destructive">{status.lastError}</p>}
          {status.lastDiff && <details>
            <summary className="cursor-pointer text-primary">{t('consolidationDiff')}</summary>
            <div className="mt-2 max-h-60 overflow-auto">
              <MemoryDiff text={status.lastDiff} />
            </div>
          </details>}
        </div>}
        <details>
          <summary className="cursor-pointer font-medium">{t('consolidationHistory')} ({history.length})</summary>
          <ul className="mt-2 divide-y divide-border">
            {history.map(item => <li key={item.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <code dir="ltr" className="text-xs">{item.file}</code>
                <p className="text-xs text-muted-foreground">{formatDateTime24(new Date(item.timestamp))} · {item.summary}</p>
              </div>
              <Button type="button" variant="outline" size="sm" disabled={disabled}
                onClick={() => void act(() => api.roz.restoreContext(item.id))}>{t('consolidationRestore')}</Button>
            </li>)}
          </ul>
        </details>
      </div>
    </SettingsCard>
  );
}
