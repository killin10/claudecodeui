import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DEFAULT_AGENT_DIGEST, DIGEST_PROVIDERS } from '@shared/personal-agent';
import type { AgentDigestSettings } from '@shared/personal-agent';
import { api, readApiJson } from '@/shared/api';
import { Button } from '@/shared/ui';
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
  change,
}: {
  value?: AgentDigestSettings;
  saved?: AgentDigestSettings;
  change: (next: AgentDigestSettings) => void;
}) {
  const { t } = useTranslation('assistant');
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
        if (active) setStatus(data);
      } catch (err) {
        if (active) setNotice((err as Error).message);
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
  return (
    <div className="space-y-3 p-4 text-sm">
      {(['enabled', 'includeTaskSessions'] as const).map((key, i) => (
        <label key={key} className="flex items-center justify-between gap-2">
          {t(i ? 'digestTasks' : 'digestEnable')}
          <input
            type="checkbox"
            checked={value[key]}
            onChange={(e) => change({ ...value, [key]: e.target.checked })}
          />
        </label>
      ))}
      {value.enabled && (
        <ExecutionSelect
          draftProviders={DIGEST_PROVIDERS}
          value={{ ...value, permissionMode: 'default' }}
          change={({ provider, model, effort }) => change({ ...value, provider, model, effort })}
        />
      )}
      <details>
        <summary className="cursor-pointer">{t('digestAdvanced')}</summary>
        {(
          [
            ['idleMinutes', 5, 240],
            ['backfillDays', 1, 365],
            ['maxPerHour', 1, 120],
          ] as const
        ).map(([key, min, max]) => (
          <label key={key} className="mt-2 flex items-center justify-between gap-2">
            {t(`digest_${key}`)}
            <input
              className="w-20 rounded border bg-background px-2"
              type="number"
              min={min}
              max={max}
              required
              value={value[key]}
              onChange={(e) => change({ ...value, [key]: Number(e.target.value) })}
            />
          </label>
        ))}
      </details>
      {status && (
        <p className="text-muted-foreground">
          {t('digestCounts', status)} {status.lastError}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {[false, true].map((retry) => (
          <Button
            type="button"
            variant="outline"
            key={String(retry)}
            disabled={!saved?.enabled || working}
            onClick={() => void scan(retry)}
          >
            {t(retry ? 'digestRetry' : 'digestScan')}
          </Button>
        ))}
      </div>
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
