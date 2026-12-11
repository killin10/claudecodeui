import { ChevronDown } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DEFAULT_AGENT_DIGEST, DIGEST_PROVIDERS } from '@shared/personal-agent';
import type { AgentDigestSettings } from '@shared/personal-agent';
import { api, readApiJson } from '@/shared/api';
import { ASSISTANT_DIGEST_BUDGET_FIELDS } from '@/shared/constants';
import { Button, Input, SettingsCard, SettingsRow, SettingsSection, SettingsToggle } from '@/shared/ui';
import { ExecutionSelect } from '@/modules/personal-agent/ExecutionSelect';

type Status = {
  readyCount: number;
  pendingCount: number;
  failedCount: number;
  skippedCount: number;
  hourlyUsed: number;
  maxPerHour: number;
  lastError: string | null;
};

/** AssistantSettings owns the unsaved draft; scans always run against the saved configuration. */
export function SessionDigestSettings({
  value = DEFAULT_AGENT_DIGEST,
  saved,
  dirty,
  change,
}: {
  value?: AgentDigestSettings;
  saved?: AgentDigestSettings;
  dirty: boolean;
  change: (next: AgentDigestSettings) => void;
}) {
  const { t } = useTranslation('assistant');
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
  useEffect(() => {
    let active = true;
    async function refresh() {
      try {
        const data = await readApiJson<Status>(await api.personalAgent.digestStatus());
        if (active) {
          setStatus(data);
          setStatusError('');
        }
      } catch (err) {
        if (active) setStatusError((err as Error).message);
      }
    }
    void refresh();
    const interval = saved?.enabled ? window.setInterval(() => void refresh(), 15000) : undefined;
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [saved]);
  async function scan(retry: boolean) {
    setWorking(true);
    try {
      await readApiJson(await api.personalAgent.digestBackfill(retry));
      setNotice(t('digestQueued'));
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
    ['hourlyQuota', status && `${status.hourlyUsed} / ${status.maxPerHour}`],
  ] as const;
  return (
    <>
      <SettingsSection title={t('autoIndex')}>
        <SettingsCard divided>
          {([['enabled', 'digestEnable'], ['includeTaskSessions', 'digestTasks']] as const).map(([key, label]) => (
            <SettingsRow key={key} label={t(label)}>
              <SettingsToggle ariaLabel={t(label)} checked={value[key]} onChange={enabled => change({ ...value, [key]: enabled })} />
            </SettingsRow>
          ))}
          {value.enabled && (
            <ExecutionSelect compact={false} draftProviders={DIGEST_PROVIDERS}
              value={{ ...value, permissionMode: 'default' }}
              change={({ provider, model, effort }) => change({ ...value, provider, model, effort })} />
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('indexStatus')}>
        <SettingsCard divided>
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
              {dirty ? t('saveDigestFirst') : notice}
            </div>
            <div className="ms-auto flex flex-wrap gap-2">
              {[false, true].map(retry => (
                <Button key={String(retry)} type="button" variant="outline" size="sm"
                  disabled={!saved?.enabled || dirty || working} onClick={() => void scan(retry)}>
                  {t(retry ? 'digestRetry' : 'digestScan')}
                </Button>
              ))}
            </div>
          </div>
        </SettingsCard>
      </SettingsSection>
      <SettingsCard>
        <button type="button" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}
          className="flex w-full items-center justify-between gap-2 rounded-xl p-4 text-start text-sm font-medium hover:bg-muted/30">
          {t('digestAdvanced')}
          <ChevronDown aria-hidden="true" size={16} className={expanded ? 'rotate-180' : ''} />
        </button>
        <div id={id} hidden={!expanded} className="divide-y divide-border border-t border-border">
          {ASSISTANT_DIGEST_BUDGET_FIELDS.map(([key, unit, min, max]) => (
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
