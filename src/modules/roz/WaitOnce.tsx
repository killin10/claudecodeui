import { ClockPlus, Hourglass } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { createClientToken, extendedWaitDeadline, formatDateTime24 } from '@/shared/utils';
import type { RozDetail, RozTask, RozWaitOutcome } from '@shared/roz';

const AMBER = 'bg-amber-500/10 text-amber-800 dark:text-amber-300';
const GREEN = 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-300';
const VIOLET = 'bg-violet-500/10 text-violet-800 dark:text-violet-300';
const BUTTON = 'rounded-lg border bg-card px-3 py-2 text-xs font-medium hover:bg-muted disabled:opacity-50';

/** Shared by the list, detail and conversation to distinguish a match from a successful timeout report. */
export function WaitBadge({ outcome }: { outcome?: RozWaitOutcome | null }) {
  const { t } = useTranslation('roz');
  const tone = outcome === 'matched' ? GREEN : outcome === 'timed_out' ? AMBER : VIOLET;
  return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>
    <Hourglass size={12} aria-hidden />Wait-Once{outcome && ' · ' + t(outcome === 'matched' ? 'waitMatched'
      : outcome === 'timed_out' ? 'waitTimeout' : 'waitCancelled')}
  </span>;
}

/** Detail and list use the server clock from the existing task refresh. */
export function WaitDeadline({ deadline, now, timezone, compact }: {
  deadline: number; now: number; timezone?: string; compact?: boolean;
}) {
  const { t, i18n } = useTranslation('roz');
  const minutes = Math.ceil((deadline - now) / 60000);
  const remaining = minutes > 0 ? t('waitRemaining', { hours: Math.floor(minutes / 60), minutes: minutes % 60 }) : t('waitDue');
  const date = new Date(deadline);
  const full = formatDateTime24(date, i18n.language, { timeZone: timezone });
  return <span className="block text-xs font-normal tabular-nums text-muted-foreground" title={`${full} ${timezone ?? ''}`}>
    {t('waitDeadline')} <time dateTime={date.toISOString()}>{compact
      ? formatDateTime24(date, i18n.language, { timeZone: timezone, hour: '2-digit', minute: '2-digit' }) : full}</time>
    <span className={compact ? 'block' : 'ms-2 font-medium text-foreground'}>{remaining}</span>
  </span>;
}

// Read calendar fields in the task's zone, then correct the UTC guess using the offset at the
// target, not today's offset. The second pass covers a DST transition between guess and target.
function tomorrowMorning(timezone: string) {
  const clock = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: 'numeric', day: 'numeric',
    hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  const parts = (instant: number) => Object.fromEntries(clock.formatToParts(instant).map(p => [p.type, Number(p.value)]));
  const today = parts(Date.now());
  const target = Date.UTC(today.year, today.month - 1, today.day + 1, 9);
  let guess = target;
  for (let i = 0; i < 2; i++) {
    const p = parts(guess);
    guess += target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  }
  return new Date(guess).toISOString();
}

type TimeoutCommand = { revision: number } & ({ action: 'stop' } | { action: 'reschedule'; timezone: string; deadline: string });

/** The conversation sends task commands directly. Detail supplies its own mutation lock and refresh. */
export function WaitTimeoutActions({ id, timezone, revision, disabled, change, onResolved, onRefresh }: {
  id: string; timezone: string; revision: number; disabled?: boolean;
  change?: (command: TimeoutCommand) => Promise<boolean>;
  onResolved?: (status: 'answered' | 'cancelled') => void;
  onRefresh?: () => void;
}) {
  const { t } = useTranslation('roz');
  // Keep all three choices locked together until the receipt or an error arrives.
  const [sending, setSending] = useState(false);
  // Surface conflicts and transport failures next to the original decision.
  const [error, setError] = useState('');
  // Keep the computed deadline and request id stable across a lost receipt.
  const pending = useRef<{ choice: string; command: TimeoutCommand; requestId: string }>();
  async function send(choice: 'continue' | 'tomorrow' | 'stop') {
    if (sending || disabled) return;
    setSending(true);
    setError('');
    try {
      if (pending.current?.choice !== choice || pending.current.command.revision !== revision) {
        const command: TimeoutCommand = choice === 'stop' ? { action: 'stop', revision }
          : { action: 'reschedule', revision, timezone, deadline: choice === 'tomorrow'
            ? tomorrowMorning(timezone) : extendedWaitDeadline() };
        pending.current = { choice, command, requestId: createClientToken() };
      }
      const { command, requestId } = pending.current;
      if (change) await change(command);
      else {
        await readApiJson(await api.roz.taskCommand(id, { ...command, requestId }));
        onResolved?.(choice === 'stop' ? 'cancelled' : 'answered');
        onRefresh?.();
      }
    } catch (err) {
      setError(err instanceof RangeError ? t('waitZoneError') : (err as Error).message);
      onRefresh?.();
    } finally {
      setSending(false);
    }
  }
  return <div data-quote-ignore="true" className="flex flex-wrap items-center gap-2">
    <button type="button" disabled={disabled || sending} onClick={() => void send('continue')}
      className="rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">{t('waitContinue')}</button>
    <button type="button" disabled={disabled || sending} className={BUTTON} title={timezone} onClick={() => void send('tomorrow')}>{t('waitTomorrow')}</button>
    <button type="button" disabled={disabled || sending} className={BUTTON} onClick={() => void send('stop')}>{t('waitEnd')}</button>
    {error && <p role="alert" className="w-full text-xs text-destructive">{error}</p>}
  </div>;
}

/** Detail toolbar extends an active window from its current deadline, not from the time of the click. */
export function ExtendWait({ task, disabled, change }: {
  task: RozTask; disabled: boolean; change: (command: TimeoutCommand) => Promise<boolean>;
}) {
  const { t } = useTranslation('roz');
  const { deadline, trackingZone: timezone } = task;
  if (!deadline || !timezone) return null;
  return <button type="button" className={`${BUTTON} inline-flex items-center gap-1.5`} disabled={disabled} onClick={() => void change({
    action: 'reschedule', revision: task.revision, timezone, deadline: extendedWaitDeadline(deadline),
  })}><ClockPlus size={13} aria-hidden />{t('waitExtend')}</button>;
}

/** Detail keeps the last window and probe totals visible after the scheduler has stopped. */
export function WaitOverview({ task, detail }: { task: RozTask; detail: RozDetail }) {
  const { t, i18n } = useTranslation('roz');
  const cron = detail.triggers?.find(row => row.kind === 'cron');
  const window = detail.triggers?.find(row => row.kind === 'deadline');
  const start = window?.waitStartedAt;
  const end = task.deadline || window?.waitDeadline;
  const zone = task.trackingZone || cron?.timezone;
  const now = detail.serverNow ?? task.updated;
  const outcome = task.waitOutcome;
  const progress = start && end && end > start ? Math.min(100, Math.max(0,
    Math.round(((cron?.waitResolvedAt ?? now) - start) * 100 / (end - start)))) : 0;
  const retry = !outcome && (detail.sensor ? detail.sensor.failures > 0 : detail.runs[0]?.state === 'failed');
  const tone = outcome === 'matched' ? GREEN : outcome === 'timed_out' || retry ? AMBER : VIOLET;
  return <section aria-label={t('waitOverview')} className="space-y-3 rounded-xl border bg-card p-4 text-sm sm:px-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>{t('waitOverview')}</strong>
      <span className={`rounded-full px-2 py-1 text-xs font-medium ${tone}`}>{t(outcome ? 'waitStopped' : retry ? 'waitRetry' : 'waitPending')}</span>
    </div>
    <div role="progressbar" aria-label={t('waitOverview')} aria-valuenow={progress} className="h-1.5 overflow-hidden rounded-full bg-muted">
      <div className={`h-full rounded-full ${outcome === 'matched' ? 'bg-emerald-500' : outcome === 'timed_out' || retry ? 'bg-amber-500' : 'bg-violet-500'}`}
        style={{ width: `${progress}%` }} />
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums text-muted-foreground">
      {!!end && (outcome ? <span>{t('waitDeadline')} {formatDateTime24(new Date(end), i18n.language, { timeZone: zone })}</span>
        : <WaitDeadline deadline={end} timezone={zone} now={now} />)}
      <span>{detail.sensor && t('waitProbes', { count: cron?.waitProbes ?? detail.sensor.recent.length }) + ' · '}
        {t('waitRuns', { count: detail.runCount ?? detail.runs.length })}</span>
    </div>
    {!outcome && <p className="text-xs text-muted-foreground">{t(detail.sensor ? 'waitProbeHint' : 'waitPollHint')}</p>}
    {retry && <p role="alert" className={`rounded-lg p-3 text-xs ${AMBER}`}>{t(detail.sensor ? 'waitProbeRetry' : 'waitPollRetry')}</p>}
  </section>;
}
