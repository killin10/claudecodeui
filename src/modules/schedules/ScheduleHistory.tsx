import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { api, readApiJson } from '@/shared/api';
import { Badge, Button, Shimmer } from '@/shared/ui';
import type { ScheduleRun } from '@/shared/types';
import { useScheduleFeed } from '@/modules/schedules/hooks/useScheduleFeed';
import { ScheduleTime } from '@/modules/schedules/ScheduleTime';
import { ScheduleStatus } from '@/modules/schedules/ScheduleStatus';
import { cn } from '@/shared/utils';
import { isRunInProgress, localTimeZone } from '@/modules/schedules/utils/scheduleTiming';

/** Task history lists each run's state and failure reason; the reply itself is read in the session. */
export function ScheduleHistory({ scheduleId, onCollapse }: { scheduleId: string; onCollapse: () => void }) {
  const { t } = useTranslation('schedules');
  // Action errors stay separate from feed fetch errors so a background refresh never hides a cancel failure.
  const [error, setError] = useState('');
  // Prevents simultaneous cancel actions in this history view.
  const [busy, setBusy] = useState(false);

  const fetchRuns = useCallback(
    async (token?: string) =>
      readApiJson<{ items: ScheduleRun[]; nextToken: string | null }>(
        await api.schedules.runs(scheduleId, token),
      ),
    [scheduleId],
  );
  const { page, error: fetchError, refresh, more } = useScheduleFeed(fetchRuns);

  async function cancel(run: ScheduleRun) {
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      await readApiJson(await api.schedules.cancel(scheduleId, run.runId));
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-2.5 border-t bg-muted/20 px-4 py-3" aria-label={t('history')}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h3 className="text-[13px] font-semibold">{t('history')}</h3>
          <p className="text-[11px] text-muted-foreground">{t('historyRetention')}</p>
        </div>
        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onCollapse}>{t('collapse')}</Button>
      </div>
      {(error || fetchError) && (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error || fetchError}
        </p>
      )}
      {!page && !fetchError && (
        <p className="text-xs"><Shimmer>{t('loading')}</Shimmer></p>
      )}
      {page && page.items.length === 0 && (
        <p className="rounded-lg border border-dashed border-border/70 bg-muted/15 px-4 py-6 text-center text-xs text-muted-foreground">
          {t('noRuns')}
        </p>
      )}
      <div className="space-y-2">
        {page?.items.map((run) => (
          <div key={run.runId} className="space-y-1.5 rounded-lg border border-border/60 bg-card px-3 py-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <ScheduleTime value={run.scheduledFor} timezone={run.snapshot.timezone} />
              {run.snapshot.timezone !== localTimeZone() && <span className="text-muted-foreground">{run.snapshot.timezone}</span>}
              <ScheduleStatus kind="run" state={run.state} />
              <Badge variant="secondary" className="px-1.5 py-0 text-[11px] font-medium">{t(run.source)}</Badge>
              <Link
                className="ml-auto text-xs text-primary hover:underline"
                to={`/session/${encodeURIComponent(run.sessionId)}`}
              >
                {t('openSession')}
              </Link>
              {isRunInProgress(run.state) && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                  onClick={() => void cancel(run)}
                >
                  {t('cancelRun')}
                </Button>
              )}
            </div>
            {run.reason && (
              <p className={cn(
                'break-words text-xs text-muted-foreground',
                (run.state === 'failed' || run.state === 'interrupted')
                  && 'rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-red-800 dark:text-red-300',
              )}>{run.reason}</p>
            )}
          </div>
        ))}
      </div>
      {page?.nextToken && (
        <Button size="sm" variant="ghost" onClick={() => void more()}>
          {t('loadMore')}
        </Button>
      )}
    </section>
  );
}
