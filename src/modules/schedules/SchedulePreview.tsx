import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { ScheduleTime } from '@/modules/schedules/ScheduleTime';

/** Rendered by ScheduleForm to preview upcoming run times; discards stale responses when timing inputs change. */
export function SchedulePreview({
  cron,
  runAt,
  timezone,
}: {
  cron: string | null;
  runAt: string | null;
  timezone: string;
}) {
  const { t } = useTranslation('schedules');
  // The server is the scheduling authority; pending and failures remain distinct from no future dates.
  const [result, setResult] = useState<
    { times: string[] } | { error: string } | null
  >(null);
  useEffect(() => {
    let disposed = false;
    const timer = setTimeout(async () => {
      try {
        const data = await readApiJson<{ times: string[] }>(
          await api.schedules.preview({ cron, runAt, timezone }),
        );
        if (!disposed) setResult({ times: data.times });
      } catch (error) {
        if (!disposed) setResult({ error: (error as Error).message });
      }
    }, 300);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [cron, runAt, timezone]);
  return (
    <section
      aria-label={t('preview')}
      aria-live="polite"
      className="rounded-lg border border-border/60 bg-card px-3 py-2.5 text-xs text-muted-foreground"
    >
      <p className="mb-1 font-medium text-foreground">
        {t(cron !== null ? 'nextFive' : 'next')} · {timezone}
      </p>
      {!result ? (
        <p>{t('loading')}</p>
      ) : 'error' in result ? (
        <p role="alert" className="text-destructive">
          {result.error}
        </p>
      ) : result.times.length === 0 ? (
        <p>{t('noFuture')}</p>
      ) : (
        <ol className="mt-1.5 flex flex-wrap gap-1.5 tabular-nums">
          {result.times.map((time) => (
            <li key={time} className="rounded-md border bg-muted/20 px-2 py-0.5 text-[11px] text-foreground">
              <ScheduleTime value={time} timezone={timezone} compact={cron !== null} />
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
