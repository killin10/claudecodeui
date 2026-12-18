import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DEFAULT_ROZ_DIGEST, DIGEST_PROVIDERS } from '@shared/roz';
import type { RozDigestEvent, RozDigestItem, RozDigestJob, RozDigestSettings } from '@shared/roz';
import { DigestDetails } from '@/modules/roz/DigestDetails';
import { DigestDisclosure } from '@/modules/roz/DigestDisclosure';
import { DigestProjectRules } from '@/modules/roz/DigestProjectRules';
import { ExecutionSelect } from '@/modules/roz/ExecutionSelect';
import { api, readApiJson } from '@/shared/api';
import { ROZ_DIGEST_BUDGET_FIELDS, ROZ_DIGEST_CONTROL } from '@/shared/constants';
import { Badge, Button, Input, SettingsCard, SettingsRow, SettingsSection, SettingsToggle } from '@/shared/ui';
import { cn, formatDateTime24 } from '@/shared/utils';

type Status = {
  running: boolean;
  activeJob: RozDigestJob | null;
  recentEvents: RozDigestEvent[];
  lastRunAt: string | null;
  nextRunAt: string | null;
  coolingCount: number;
  retryingCount: number;
  excludedCount: number;
  readyCount: number;
  pendingCount: number;
  failedCount: number;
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

  return (
    <>
      <SettingsSection title={t('autoIndex')}>
        <SettingsCard divided>
          {([['enabled', 'digestEnable'], ['includeTaskSessions', 'digestTasks']] as const).map(([key, label]) => (
            <SettingsRow key={key} label={t(label)} description={t(`${label}Hint`)}>
              <SettingsToggle ariaLabel={t(label)} checked={value[key]} onChange={enabled => change({ ...value, [key]: enabled })} />
            </SettingsRow>
          ))}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('digestScope')} description={!value.enabled ? t('digestDisabledHint') : undefined}>
        <SettingsCard divided>
          <SettingsRow label={t('digestSkipScheduled')} description={t('digestSkipScheduledHint')}>
            <SettingsToggle ariaLabel={t('digestSkipScheduled')} checked={value.excludeScheduledSessions ?? false}
              onChange={excludeScheduledSessions => change({ ...value, excludeScheduledSessions })} />
          </SettingsRow>
          <DigestProjectRules excluded={value.excludedProjects ?? []} change={excludedProjects => change({ ...value, excludedProjects })} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('digestExecution')}>
        <SettingsCard divided className="overflow-hidden">
          <ExecutionSelect compact={false} draftProviders={DIGEST_PROVIDERS}
            value={{ ...value, permissionMode: 'default' }}
            change={({ provider, model, effort }) => change({ ...value, provider, model, effort })} />
          <DigestDisclosure title={t('digestAdvanced')} expanded={expanded} toggle={() => setExpanded(!expanded)}>
            <div className="divide-y divide-border">
              {ROZ_DIGEST_BUDGET_FIELDS.map(([key, unit, min, max]) => (
                <SettingsRow key={key} htmlFor={id + key} label={t(`digest_${key}`)} className="[overflow-wrap:anywhere]"
                  description={`${min}–${max} ${t(unit)}`}>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Input id={id + key} aria-describedby={id + key + '-hint'} type="number" min={min} max={max} required
                      className={cn(ROZ_DIGEST_CONTROL, 'w-20 text-right tabular-nums invalid:border-destructive')}
                      value={Number.isFinite(value[key]) ? value[key] : ''}
                      onChange={event => change({ ...value, [key]: event.target.valueAsNumber })} />
                    <span className="w-16">{t(unit)}</span>
                  </div>
                </SettingsRow>
              ))}
            </div>
          </DigestDisclosure>
        </SettingsCard>
      </SettingsSection>
      <DigestMonitor saved={saved} dirty={dirty} />
    </>
  );
}

function DigestOverview({ status }: { status?: Status }) {
  const { t } = useTranslation('roz');
  const job = status?.running && status.activeJob;
  const metrics = [
    ['indexReady', status?.readyCount],
    ['indexPending', status?.pendingCount],
    ['indexFailed', status?.failedCount, 'bg-destructive/10 text-destructive'],
    ['digestCooling', status?.coolingCount],
    ['digestRetrying', status?.retryingCount, 'bg-amber-500/10 text-amber-900 dark:text-amber-200'],
    ['digestExcluded', status?.excludedCount],
  ] as const;
  return (
    <>
      <div className="min-w-0 space-y-2 p-4 text-sm [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Badge variant="secondary" className="gap-2 py-1">
            <span aria-hidden="true" className={cn('size-2 rounded-full', status?.running ? 'bg-primary' : 'bg-muted-foreground')} />
            {status ? t(status.running ? 'running' : 'digestIdle') : t('common:status.loading')}
          </Badge>
          <Badge variant="outline" className="gap-2 rounded-full py-1 font-normal">
            {t('hourlyQuota')}
            <span className="font-semibold tabular-nums">{status ? `${status.hourlyUsed} / ${status.maxPerHour}` : '—'}</span>
          </Badge>
        </div>
        {job && (
          <div className="space-y-1">
            <p>{job.title} · {job.provider}</p>
            <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
              <progress aria-label={job.title} max={job.total || 1} value={job.cursor}
                className="h-1.5 min-w-20 flex-1 appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary" />
              <span>{job.cursor} / {job.total}</span>
              <span>{t('digestSlice')} {job.slice} / {job.maxSlices}</span>
            </div>
          </div>
        )}
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs leading-5 text-muted-foreground">
          {([['digestLastScan', status?.lastRunAt], ['digestNextScan', status?.nextRunAt]] as const).map(([label, date]) => (
            <span key={label}>{t(label)} <span className="tabular-nums">{date ? formatDateTime24(new Date(date)) : '—'}</span></span>
          ))}
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-2 p-4 sm:grid-cols-3">
        {metrics.map(([label, count, highlight]) => (
          <div key={label} className={cn('rounded-lg px-3 py-2.5', count && highlight ? highlight : 'bg-muted/50')}>
            <dt className="text-xs font-medium [overflow-wrap:anywhere]">{t(label)}</dt>
            <dd className="mt-1 text-lg font-semibold tabular-nums">{count ?? '—'}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function DigestMonitor({ saved, dirty }: { saved?: RozDigestSettings; dirty: boolean }) {
  const { t } = useTranslation('roz');
  // Status fetch failures should clear after a successful poll, independently of scan feedback.
  const [statusError, setStatusError] = useState('');
  // Keep the most recent server counts visible while a scan is running.
  const [status, setStatus] = useState<Status>();
  // Mutations have a separate lifetime from polling; successful polls must not clear action failures.
  const [feedback, setFeedback] = useState<{ kind: 'busy' | 'success' | 'error'; message: string }>();
  const working = feedback?.kind === 'busy';
  const canRun = !!saved?.enabled && !dirty;
  // Only fetch detail rows while their panel is visible.
  const [details, setDetails] = useState(false);
  // Select either one queue filter or the in-memory event stream.
  const [filter, setFilter] = useState('all');
  // Undefined while switching filters; don't flash an empty result before the first page arrives.
  const [items, setItems] = useState<RozDigestItem[]>();
  // A successful mutation invalidates both projections and briefly accelerates polling.
  const [refreshAt, setRefreshAt] = useState(0);
  useEffect(() => {
    let active = true, timer: number;
    async function refresh() {
      let fast = Date.now() - refreshAt < 15000;
      try {
        const data = await readApiJson<Status>(await api.roz.digestStatus());
        if (!active) return;
        setStatus(data);
        fast ||= data.running;
        if (details && filter !== 'events') {
          const page = await readApiJson<{ items: RozDigestItem[] }>(await api.roz.digestItems(filter));
          if (!active) return;
          setItems(page.items);
        }
        setStatusError('');
      } catch (err) {
        if (active) setStatusError((err as Error).message);
      } finally {
        if (active) timer = window.setTimeout(() => void refresh(), fast ? 3000 : 15000);
      }
    }
    void refresh();
    return () => { active = false; window.clearTimeout(timer); };
  }, [saved, details, filter, refreshAt]);

  async function perform(request: () => Promise<Response>, pending: string, success: string) {
    setFeedback({ kind: 'busy', message: t(pending) });
    try {
      await readApiJson(await request());
      setFeedback({ kind: 'success', message: t(success) });
      setRefreshAt(previous => Math.max(Date.now(), previous + 1));
    } catch (err) {
      setFeedback({ kind: 'error', message: (err as Error).message });
    }
  }

  function selectFilter(key: string) {
    if (key === filter) return;
    setItems(undefined);
    setFilter(key);
  }

  function actOnSession(id: string, action: 'rerun' | boolean | null) {
    if (action === 'rerun') {
      void perform(() => api.roz.digestRerun(id), 'digestRerunning', 'digestQueued');
      return;
    }
    const success = action === null ? 'digestFollowRules' : action ? 'digestExcluded' : 'digestRestored';
    void perform(() => api.roz.digestExclude(id, action), 'digestUpdatingRule', success);
  }

  return (
    <SettingsSection title={t('indexStatus')}>
      <SettingsCard divided className="overflow-hidden">
        <DigestOverview status={status} />
        <div className="flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0 space-y-1 text-sm [overflow-wrap:anywhere]">
            {(statusError || status?.lastError) && <p role="alert" className="text-destructive">{statusError || status?.lastError}</p>}
            {!canRun && <p className="text-muted-foreground">{t(dirty ? 'saveDigestFirst' : 'digestEnableToRun')}</p>}
            {feedback?.kind === 'error' ? <p role="alert" className="text-destructive">{feedback.message}</p> :
              <p role="status" className="text-muted-foreground">{feedback?.message}</p>}
          </div>
          <div className="ms-auto flex min-w-0 flex-wrap gap-2">
            {[false, true].map(retry => (
              <Button key={String(retry)} type="button" variant="outline" size="sm"
                className="h-auto min-h-9 whitespace-normal [overflow-wrap:anywhere]" disabled={!canRun || working}
                onClick={() => void perform(() => api.roz.digestBackfill(retry), retry ? 'digestRetrySubmitting' : 'digestScanning', 'digestQueued')}>
                {t(retry ? 'digestRetry' : 'digestScan')}
              </Button>
            ))}
          </div>
        </div>
        <DigestDisclosure title={t('digestDetails')} expanded={details} toggle={() => setDetails(!details)}>
          {details && <DigestDetails items={items ?? []} events={status?.recentEvents ?? []} filter={filter}
            select={selectFilter} busy={working} canRun={canRun} act={actOnSession} loading={!items && !statusError} />}
        </DigestDisclosure>
      </SettingsCard>
    </SettingsSection>
  );
}
