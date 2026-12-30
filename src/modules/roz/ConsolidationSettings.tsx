import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { DEFAULT_ROZ_CONSOLIDATION, hasAuxiliaryModel } from '@shared/roz';
import type { RozConsolidationStatus, RozContextSnapshot, RozSettings, RozSnapshotDiff, RozTaskEvent } from '@shared/roz';
import { MemoryDiff } from '@/modules/roz/MemoryDiff';
import { api, readApiJson } from '@/shared/api';
import { formatDateTime24 } from '@/shared/utils';
import { Button, SettingsCard, SettingsRow, SettingsToggle } from '@/shared/ui';

function SnapshotChanges({ id }: { id: string }) {
  const { t } = useTranslation('roz');
  // Fetch on expansion only; closing discards the comparison against a possibly changing file.
  const [open, setOpen] = useState(false);
  // Undefined while loading, null if the snapshot expired or could not be read.
  const [result, setResult] = useState<RozSnapshotDiff | null>();
  useEffect(() => {
    if (!open) return;
    let active = true;
    void api.roz.contextHistoryDiff(id).then(readApiJson<RozSnapshotDiff>)
      .then(value => { if (active) setResult(value); })
      .catch(() => { if (active) setResult(null); });
    return () => { active = false; };
  }, [id,open]);
  return (
    <div className="mt-1">
      <button type="button" aria-expanded={open} className="py-1 text-primary underline"
        onClick={() => { setResult(undefined); setOpen(!open); }}>{t('consolidationDiff')}</button>
      {open && <div aria-live="polite" className="space-y-2 text-xs text-muted-foreground">
        {result === undefined ? '…' : !result?.target ? t('diffUnavailable') : <>
          <p>{t(result.target === 'next' ? 'snapshotToNext' : 'snapshotToCurrent')}</p>
          {result.diff ? <MemoryDiff text={result.diff} expanded /> : t('consolidation_unchanged')}
        </>}
      </div>}
    </div>
  );
}

/** IdentitySettings shares its draft for schedule edits; actions operate on saved files only. */
export function ConsolidationSettings({ draft, edit, blocked, reload }: {
  draft: RozSettings;
  edit: (patch: Partial<RozSettings>) => void;
  blocked: boolean;
  reload: () => Promise<void>;
}) {
  const { t } = useTranslation('roz');
  const id = useId();
  const [params] = useSearchParams();
  const eventId = Number(params.get('consolidation'));
  const review = useRef<HTMLDivElement>(null);
  // A card can outlive the last-run status. Fetch only its original owner-scoped Main event.
  const [linked, setLinked] = useState<RozTaskEvent | null>();
  useEffect(() => {
    if (!Number.isSafeInteger(eventId) || eventId <= 0) return;
    let active = true;
    void api.roz.events(eventId - 1, { through:eventId }).then(readApiJson<RozTaskEvent[]>)
      .then(([event]) => {
        if (active) setLinked(event?.kind === 'system' && event.id === eventId ? event : null);
      }).catch(() => { if (active) setLinked(null); });
    return () => { active = false; };
  }, [eventId]);
  useEffect(() => {
    if (linked?.id === eventId) review.current?.scrollIntoView?.({block:'start'});
  }, [eventId,linked]);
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
  const selected = linked?.id === eventId ? linked : undefined;
  const sameRun = !!selected && !!status && selected.time === status.lastChangeAt &&
    selected.body === status.lastSummary + '\n' + status.lastDiff;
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
      <div ref={review} className="min-w-0 space-y-3 p-4 text-sm [overflow-wrap:anywhere]">
        {eventId > 0 && linked === null && <p role="alert">{t('diffUnavailable')}</p>}
        {selected && !sameRun && <div className="space-y-2 border-b border-border pb-3">
          <p className="font-medium">{t('linkedConsolidation')} · {formatDateTime24(new Date(selected.time))}</p>
          {!selected.body.includes('\ndiff --git ') &&
            <p className="text-xs text-muted-foreground">{t('legacyDiffPreview')}</p>}
          <MemoryDiff key={selected.id} text={selected.body} expanded />
        </div>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={disabled || !configured}
            onClick={() => void act(api.roz.consolidate)}>{t(status?.running ? 'consolidationRunning' : 'consolidationRun')}</Button>
          {status?.canUndo && <Button type="button" size="sm" variant="outline" disabled={disabled}
            onClick={() => void act(api.roz.undoConsolidation)}>{t('consolidationUndo')}</Button>}
        </div>
        {error && <p role="alert" className="text-destructive">{error}</p>}
        {status?.lastOutcome && <div aria-live="polite" className="space-y-1">
          <p className="text-xs text-muted-foreground">{status.lastRunAt && formatDateTime24(new Date(status.lastRunAt))} · {t('consolidation_' + status.lastOutcome)}</p>
          {status.lastError && <p className="text-destructive">{status.lastError}</p>}
          {status.lastChangeAt && status.lastOutcome !== 'updated' &&
            <p className="pt-1 text-xs text-muted-foreground">{formatDateTime24(new Date(status.lastChangeAt))} · {t('consolidation_updated')}</p>}
          {status.lastSummary && <p className="whitespace-pre-wrap">{status.lastSummary}</p>}
          {status.lastDiff && <details key={String(status.lastChangeAt ?? status.lastRunAt) + sameRun} open={sameRun}>
            <summary className="cursor-pointer text-primary">{t('consolidationDiff')}</summary>
            <div className="mt-2">
              {!status.lastDiff.startsWith('diff --git ') &&
                <p className="mb-1 text-xs text-muted-foreground">{t('legacyDiffPreview')}</p>}
              <MemoryDiff text={status.lastDiff} expanded />
            </div>
          </details>}
        </div>}
        <details>
          <summary className="cursor-pointer font-medium">{t('consolidationHistory')} ({history.length})</summary>
          <ul className="mt-2 divide-y divide-border">
            {history.map(item => <li key={item.id} className="min-w-0 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <code dir="ltr" className="text-xs">{item.file}</code>
                  <p className="text-xs text-muted-foreground">{formatDateTime24(new Date(item.timestamp))} · {item.summary}</p>
                </div>
                <Button type="button" variant="outline" size="sm" disabled={disabled}
                  onClick={() => void act(() => api.roz.restoreContext(item.id))}>{t('consolidationRestore')}</Button>
              </div>
              <SnapshotChanges key={history[0]?.id} id={item.id} />
            </li>)}
          </ul>
        </details>
      </div>
    </SettingsCard>
  );
}
