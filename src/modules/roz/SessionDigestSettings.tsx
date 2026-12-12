import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DEFAULT_ROZ_DIGEST, DIGEST_PROVIDERS } from '@shared/roz';
import type { RozDigestItem, RozDigestJob, RozDigestEvent, RozDigestSettings } from '@shared/roz';
import { api, readApiJson } from '@/shared/api';
import { ROZ_DIGEST_BUDGET_FIELDS } from '@/shared/constants';
import { Button, Input, SettingsCard, SettingsRow, SettingsSection, SettingsToggle } from '@/shared/ui';
import { DigestProjectRules } from '@/modules/roz/DigestProjectRules';
import { DigestDetails } from '@/modules/roz/DigestDetails';
import { ExecutionSelect } from '@/modules/roz/ExecutionSelect';

type Status = {
  running: boolean; activeJob: RozDigestJob|null; recentEvents: RozDigestEvent[];
  lastRunAt: string|null; nextRunAt: string|null; coolingCount: number; retryingCount: number; excludedCount: number;
  readyCount: number;
  pendingCount: number;
  failedCount: number;
  skippedCount: number;
  hourlyUsed: number;
  maxPerHour: number;
  lastError: string | null;
};

/** RozSettings owns the unsaved draft; scans always run against the saved configuration. */
export function SessionDigestSettings({
  value = DEFAULT_ROZ_DIGEST,
  saved,
  dirty,
  change,
}: {
  value?: RozDigestSettings;
  saved?: RozDigestSettings;
  dirty: boolean;
  change: (next: RozDigestSettings) => void;
}) {
  const { t } = useTranslation('roz');
  const id = useId();
  // Leave budget controls out of the tab order until requested.
  const [expanded, setExpanded] = useState(false);
  // Status fetch failures should clear after a successful poll, independently of scan feedback.
  const [statusError, setStatusError] = useState('');
  // Keep the most recent server counts visible while a scan is running.
  const [status, setStatus] = useState<Status>();
  // Distinguish queued work from errors; never claim an accepted scan finished.
  const [notice, setNotice] = useState('');
  // Prevent duplicate backfill requests while awaiting acceptance.
  const [working, setWorking] = useState(false);
  // Only fetch detail rows while their panel is visible.
  const [details, setDetails] = useState(false);
  // Select either one queue filter or the in-memory event stream.
  const [filter, setFilter] = useState('all');
  // Preserve open row elements by refreshing data in place.
  const [items, setItems] = useState<RozDigestItem[]>([]);
  // A successful mutation invalidates both projections and briefly accelerates polling.
  const [refreshAt, setRefreshAt] = useState(0);
  useEffect(() => {
    let active = true, timer: number;
    async function refresh() {
      let fast = Date.now()-refreshAt < 15000;
      try {
        const data = await readApiJson<Status>(await api.roz.digestStatus());
        if (!active) return;
        setStatus(data);
        fast ||= data.running;
        if (details && filter!=='events') {
          const page = await readApiJson<{items:RozDigestItem[]}>(await api.roz.digestItems(filter));
          if (!active) return;
          setItems(page.items);
        }
        setStatusError('');
      } catch (err) {
        if (active) setStatusError((err as Error).message);
      } finally {
        if (active) timer = window.setTimeout(() => void refresh(),fast ? 3000 : 15000);
      }
    }
    void refresh();
    return () => {active=false; window.clearTimeout(timer);};
  }, [saved,details,filter,refreshAt]);
  async function perform(request: () => Promise<Response>, feedback: string) {
    setWorking(true);
    setNotice(t('saving'));
    try {
      await readApiJson(await request());
      setNotice(t(feedback));
      setRefreshAt(previous => Math.max(Date.now(), previous + 1));
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setWorking(false);
    }
  }
  const metrics = [
    ['indexReady', status?.readyCount],
    ['indexPending', status?.pendingCount],
    ['indexFailed', status?.failedCount],
    ['digestCooling', status?.coolingCount],
    ['digestRetrying', status?.retryingCount],
    ['digestExcluded', status?.excludedCount],
    ['hourlyQuota', status && `${status.hourlyUsed} / ${status.maxPerHour}`],
  ] as const;
  return (
    <>
      <SettingsSection title={t('autoIndex')}>
        <SettingsCard divided>
          {([['enabled', 'digestEnable'], ['includeTaskSessions', 'digestTasks']] as const).map(([key, label]) => (
            <SettingsRow key={key} label={t(label)} description={t(`${label}Hint`)}>
              <SettingsToggle ariaLabel={t(label)} checked={value[key]} onChange={enabled => change({ ...value, [key]: enabled })} />
            </SettingsRow>
          ))}
          <SettingsRow label={t('digestSkipScheduled')}>
            <SettingsToggle ariaLabel={t('digestSkipScheduled')} checked={value.excludeScheduledSessions ?? false}
              onChange={excludeScheduledSessions => change({...value, excludeScheduledSessions})} />
          </SettingsRow>
          <DigestProjectRules excluded={value.excludedProjects ?? []} change={excludedProjects => change({...value, excludedProjects})} />
          <ExecutionSelect compact={false} draftProviders={DIGEST_PROVIDERS}
            value={{ ...value, permissionMode: 'default' }}
            change={({ provider, model, effort }) => change({ ...value, provider, model, effort })} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('indexStatus')}>
        <SettingsCard divided>
          <div className="min-w-0 space-y-1 break-words p-4 text-sm">
            <strong>{t(status?.running ? 'running' : 'digestIdle')}</strong>
            {status?.running && status.activeJob ? <p>{status.activeJob.title} · {status.activeJob.provider} · {status.activeJob.cursor} / {status.activeJob.total} · {t('digestSlice')} {status.activeJob.slice}/{status.activeJob.maxSlices}</p> :
              <p>{t('digestLastScan')}: {status?.lastRunAt ? new Date(status.lastRunAt).toLocaleString() : '—'} · {t('digestNextScan')}: {status?.nextRunAt ? new Date(status.nextRunAt).toLocaleString() : '—'}</p>}
          </div>
          <dl className="grid grid-cols-2 gap-2 p-4 sm:grid-cols-4">
            {metrics.map(([label, count]) => (
              <div key={label} className="rounded-lg bg-muted/45 px-3 py-2.5">
                <dt className="text-xs text-muted-foreground">{t(label)}</dt>
                <dd className="mt-1 text-lg font-semibold tabular-nums">{count ?? '—'}</dd>
              </div>
            ))}
          </dl>
          <div className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div role="status" className="min-w-0 space-y-1 break-words text-sm text-muted-foreground">
              {(statusError || status?.lastError) && <p className="text-destructive">{statusError || status?.lastError}</p>}
              {dirty && <p>{t('saveDigestFirst')}</p>}
              {notice}
            </div>
            <div className="ms-auto flex flex-wrap gap-2">
              {[false, true].map(retry => (
                <Button key={String(retry)} type="button" variant="outline" size="sm"
                  disabled={!saved?.enabled || dirty || working} onClick={() => void perform(() => api.roz.digestBackfill(retry),'digestQueued')}>
                  {t(retry ? 'digestRetry' : 'digestScan')}
                </Button>
              ))}
            </div>
          </div>
          <button type="button" aria-expanded={details} onClick={() => setDetails(!details)}
            className="flex w-full items-center justify-between gap-2 p-4 text-start text-sm font-medium">
            {t('digestDetails')}<ChevronDown size={16} aria-hidden="true" className={details ? 'rotate-180' : ''}/>
          </button>
          {details && <DigestDetails items={items} events={status?.recentEvents ?? []} filter={filter}
            select={key => {setItems([]);setFilter(key);}} busy={working} canRun={!!saved?.enabled && !dirty}
            act={(id,action) => void perform(() => action==='rerun' ? api.roz.digestRerun(id) : api.roz.digestExclude(id,action),
              action==='rerun' ? 'digestQueued' : action === null ? 'digestFollowRules' : action ? 'digestExcluded' : 'digestRestored')} />}
        </SettingsCard>
      </SettingsSection>
      <SettingsCard>
        <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
          className="flex w-full items-center justify-between gap-2 rounded-xl p-4 text-start text-sm font-medium hover:bg-muted/30">
          {t('digestAdvanced')}
          <ChevronDown aria-hidden="true" size={16} className={expanded ? 'rotate-180' : ''} />
        </button>
        <div id={id} hidden={!expanded} className="divide-y divide-border border-t border-border">
          {ROZ_DIGEST_BUDGET_FIELDS.map(([key, unit, min, max]) => (
            <SettingsRow key={key} htmlFor={id + key} label={t(`digest_${key}`)}>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Input id={id + key} type="number" className="w-20" min={min} max={max} required value={value[key]}
                  onChange={event => change({ ...value, [key]: Number(event.target.value) })} />
                <span>{t(unit)}</span>
              </div>
            </SettingsRow>
          ))}
        </div>
      </SettingsCard>
    </>
  );
}
