import { AlertTriangle, ArrowUpRight, CheckCircle2, ChevronDown, CircleMinus, CircleX, History, Radar } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { TaskEditButton } from '@/modules/roz/TaskEditButton';
import { Dialog, DialogContent, DialogTrigger } from '@/shared/ui/Dialog';
import { formatDateTime24 } from '@/shared/utils';
import { sensorFields, validSensorConfig } from '@shared/roz';
import type { RozDetail, RozSensorCheck, RozSensorConfig, RozTask } from '@shared/roz';

type Props = {
  task: RozTask;
  detail: RozDetail;
  busy: boolean;
  paused: boolean;
  blocked: boolean;
  revision?: number;
  edit: (revision?: number) => void;
  clearError: () => void;
  openRun: (id: string) => void;
  change: (command: { action: 'sensor'; revision: number; sensor: RozSensorConfig | null }) => Promise<boolean>;
};

const FIELD = 'mt-1 w-full min-w-0 rounded-lg border bg-background p-2 font-mono text-sm text-foreground';
const BUTTON = 'rounded-lg border px-3 py-2 hover:bg-muted disabled:opacity-50';
const PRIMARY = 'rounded-lg bg-primary px-3 py-2 font-medium text-primary-foreground disabled:opacity-50';
const CARD = 'min-w-0 rounded-xl border bg-card text-xs [overflow-wrap:anywhere]';
const HEADING = 'flex flex-wrap items-center gap-2 border-b px-4 py-3';

function parseCommand(value: string): unknown {
  try { return JSON.parse(value); } catch { return null; }
}

function Editor({ task, detail, busy, blocked, change, revision, edit, clearError }: Props & { revision: number }) {
  const { t } = useTranslation('roz');
  const config = detail.sensor?.config;
  // Local strings preserve invalid JSON and incomplete numeric input across refreshes.
  const [draft, setDraft] = useState(() => ({
    command: config ? JSON.stringify(config.command) : '', cwd: config?.cwd ?? '', timeout: String(config?.timeoutSec ?? ''),
  }));
  const command = parseCommand(draft.command);
  const cwd = draft.cwd.trim();
  const timeout = draft.timeout === '' ? undefined : Number(draft.timeout);
  const value = { command, ...(cwd && { cwd }), ...(timeout !== undefined && { timeoutSec: timeout }) };
  const badCommand = !sensorFields.command(command);
  const badCwd = !sensorFields.cwd(cwd || task.cwd);
  const badTime = timeout !== undefined && (!/^\d+$/.test(draft.timeout) || !sensorFields.timeoutSec(timeout));
  const stale = revision !== task.revision;
  const dirty = JSON.stringify(command) !== JSON.stringify(config?.command) || cwd !== (config?.cwd ?? '') || timeout !== config?.timeoutSec;
  const disabled = blocked || busy || stale || detail.sensor?.probing || badCwd || badTime || badCommand || !dirty;
  return <section className={CARD}>
    <div className={HEADING}>
      <Radar size={16} aria-hidden /><h3 className="text-sm font-semibold">{t(config ? 'sensorEdit' : 'sensorConfigure')}</h3>
      <span className="ms-auto text-muted-foreground">{t('sensorEffective')}</span>
    </div>
    <form onSubmit={async event => {
      event.preventDefault();
      if (!disabled && validSensorConfig(value) && await change({ action: 'sensor', revision, sensor: value })) edit();
    }}>
      <fieldset disabled={busy} className="min-w-0 space-y-4 p-4 text-muted-foreground">
        <label className="block">
          <strong className="text-foreground">{t('sensorCommand')}</strong> · command
          <textarea required autoFocus aria-label={t('sensorCommand')} aria-invalid={!!draft.command && badCommand}
            rows={3} dir="ltr" spellCheck={false} className={FIELD} value={draft.command} placeholder='["python3","-m","branch_sensor"]'
            onChange={event => setDraft({ ...draft, command: event.target.value })} />
          <span className="mt-1 block">{t('sensorCommandHint')}</span>
          {!!draft.command && badCommand && <span className="text-destructive">{t('sensorInvalid')}</span>}
        </label>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem]">
          <label><strong className="text-foreground">{t('workDirectory')}</strong> · cwd
            <input aria-label="cwd" dir="ltr" className={FIELD} value={draft.cwd} placeholder={task.cwd} aria-invalid={badCwd}
              onChange={event => setDraft({ ...draft, cwd: event.target.value })} />
            <span className={badCwd ? 'text-destructive' : ''}>{t(badCwd ? 'sensorCwdRequired' : 'sensorCwd')}</span>
          </label>
          <label><strong className="text-foreground">timeoutSec</strong>
            <input aria-label="timeoutSec" inputMode="numeric" dir="ltr" placeholder="30" className={FIELD} value={draft.timeout}
              aria-invalid={badTime} onChange={event => setDraft({ ...draft, timeout: event.target.value })} />
            <span className={badTime ? 'text-destructive' : ''}>{t('sensorLimit')}</span>
          </label>
        </div>
        <p>{t(config ? 'sensorSource' : 'sensorTip')}</p>
        {stale && !busy && <p role="alert" className="text-destructive">{t('taskChanged')}</p>}
        <div className="flex items-center justify-end gap-2 border-t pt-3">
          {dirty && <span className="me-auto">{t('unsavedChanges')}</span>}
          <button type="button" className={BUTTON} onClick={() => { clearError(); edit(); }}>{t('common:buttons.cancel')}</button>
          <button type="submit" className={PRIMARY} disabled={disabled}>{t(config ? 'common:buttons.save' : 'sensorBind')}</button>
        </div>
      </fieldset>
    </form>
  </section>;
}

const RESULTS = {
  error: ['sensorError', CircleX, 'text-red-700 dark:text-red-300', 'bg-red-500'],
  noop: ['sensorSkipped', CircleMinus, 'text-muted-foreground', 'bg-muted-foreground/40'],
  queued: ['sensorQueued', CheckCircle2, 'text-emerald-700 dark:text-emerald-300', 'bg-emerald-500'],
} as const;

/** TaskDetailView shows only committed summaries, not cursors or event bodies. */
export function SensorPanel(props: Props) {
  const { task, detail, busy, paused, blocked, revision, change, edit, clearError, openRun } = props;
  const { t, i18n } = useTranslation('roz');
  // Confirmation must not remove a different binding saved by another tab.
  const [confirm, setConfirm] = useState<number>();
  if (revision !== undefined) return <Editor {...props} revision={revision} />;
  const sensor = detail.sensor;
  if (!sensor) return null;
  const { failures, recent, config, probing } = sensor;
  const latest = recent[0];
  const status = !task.trackingCron ? 'stopped' : paused ? 'paused' : task.questionId ? 'waiting'
    : sensor.budgetBlocked ? 'sensorBudget' : probing ? 'sensorProbing' : failures ? 'sensorFailure'
    : latest ? 'sensorHealthy' : 'sensorFirst';
  const time = (at: string | number) => formatDateTime24(new Date(at), i18n.language, { timeZone: task.trackingZone || detail.triggers?.find(row => row.kind === 'cron')?.timezone });
  const duration = (row: RozSensorCheck) => t('sensorSeconds', { value: row.durationMs / 1000 });
  const reason = (row: RozSensorCheck) => {
    switch (row.reason) {
      case 'new_events': return t('sensorNew');
      case 'all_duplicates': return t('sensorDuplicates');
      case 'TIMEOUT': return t('sensorTimeout');
      default: return row.reason;
    }
  };
  function result(row: RozSensorCheck) {
    const [label, Icon, color] = RESULTS[row.status];
    return <span className={'inline-flex items-center gap-1 whitespace-nowrap ' + color}><Icon aria-hidden size={13} />{t(label)}</span>;
  }
  return <section aria-label="Sensor" className={CARD}>
    <div className={HEADING}>
      <Radar aria-hidden size={16} /><h3 className="text-sm font-semibold">Sensor</h3>
      <span className={'rounded-full px-2 py-1 ' + (status === 'sensorFailure' ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300'
        : status === 'sensorHealthy' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-muted text-muted-foreground')}>● {t(status)}</span>
      {task.trackingCron && <div className="ms-auto flex items-center gap-2">
        <TaskEditButton label={t('sensorEdit')} disabled={busy || blocked || probing}
          onClick={() => { clearError(); edit(task.revision); }} />
        <Dialog open={confirm !== undefined} onOpenChange={open => setConfirm(open ? task.revision : undefined)}>
          <DialogTrigger className="rounded px-2 py-1 text-muted-foreground hover:bg-muted disabled:opacity-50"
            disabled={busy || blocked}>{t('sensorUnbind')}</DialogTrigger>
          <DialogContent aria-label={t('sensorUnbind')} className="max-w-sm space-y-4 p-5 text-sm">
            <strong>{t('sensorUnbind')} Sensor</strong>
            <p>{t('sensorDetached')}</p>
            {confirm !== task.revision && !busy && <p role="alert">{t('taskChanged')}</p>}
            <div className="flex justify-end gap-2">
              <button className={BUTTON} onClick={() => setConfirm(undefined)}>{t('common:buttons.cancel')}</button>
              <button className={PRIMARY} disabled={busy || blocked || confirm !== task.revision} onClick={async () => {
                if (confirm !== undefined && await change({ action: 'sensor', revision: confirm, sensor: null })) setConfirm(undefined);
              }}>{t('sensorDetach')}</button>
            </div>
          </DialogContent>
        </Dialog>
      </div>}
    </div>
    <div className="space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <span>{t('sensorNext')} <time className="font-medium">{task.nextCheck ? time(task.nextCheck) : '—'}</time></span>
        <span>{t('sensorFailures', { count: failures })}</span>
        <code className="ms-auto text-muted-foreground">{task.trackingCron}</code>
      </div>
      {sensor.alerted && !task.waitOnce && <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-amber-800 dark:text-amber-300">
        <AlertTriangle size={15} aria-hidden className="shrink-0" />{t('sensorAlert')}
      </div>}
      <dl dir="ltr" className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-lg bg-muted p-3 font-mono [&_dt]:text-muted-foreground">
        <dt>command</dt><dd>{JSON.stringify(config.command)}</dd>
        <dt>cwd</dt><dd>{config.cwd ?? task.cwd}</dd>
        <dt>timeoutSec</dt><dd>{t('sensorSeconds',{ value: config.timeoutSec ?? 30 })}</dd>
      </dl>
      {latest && <div className="flex flex-wrap items-center gap-2">
        <span className="text-muted-foreground">{t('sensorLatest')}</span><time>{time(latest.at)}</time>
        {result(latest)} · {reason(latest)} <span className="text-muted-foreground">{duration(latest)}</span>
      </div>}
    </div>
    {!latest ? <p className="border-t p-4 text-muted-foreground">{t('sensorEmpty')}</p> :
      <details className="group border-t">
        <summary className="flex cursor-pointer flex-wrap items-center gap-2 p-4">
          <History aria-hidden size={14} /><strong>{t('sensorHistory', { count: recent.length })}</strong>
          <span className="text-muted-foreground">{Object.entries(RESULTS).map(([key, [label]]) =>
            recent.filter(row => row.status === key).length + ' ' + t(label)).join(' · ')}</span>
          <span aria-hidden className="ms-auto flex gap-0.5">{[...recent].reverse().map((row, i) =>
            <span key={i} className={'h-3 w-1 rounded-sm ' + RESULTS[row.status][3]} />)}</span>
          <ChevronDown size={14} className="group-open:rotate-180" aria-hidden />
        </summary>
        <div className="overflow-x-auto">
          <table className="w-full text-start tabular-nums [&_td]:px-3 [&_td]:py-2.5 [&_th]:whitespace-nowrap [&_th]:p-3 [&_th]:text-start">
            <thead className="bg-muted/50 text-muted-foreground"><tr>
              {['sensorTime','sensorDuration','sensorResult','sensorReason','sensorCount','sensorRun'].map(label =>
                <th key={label} scope="col">{t(label)}</th>)}
            </tr></thead>
            <tbody>{recent.map((row, i) => {
              const index = detail.runs.findIndex(run => run.id === row.runId);
              return <tr className="border-t hover:bg-muted/40" key={row.at + i}>
                <td className="whitespace-nowrap">{time(row.at)}</td>
                <td className="whitespace-nowrap">{duration(row)}</td><td>{result(row)}</td>
                <td className="min-w-24">{reason(row)}</td><td>{row.newEvents}</td>
                <td>{row.runId ? <button className="inline-flex items-center whitespace-nowrap text-primary hover:underline"
                  title={row.runId} onClick={() => openRun(row.runId!)}>
                  {index < 0 ? t('sensorRun') : '#' + ((detail.runCount ?? detail.runs.length) - index)}
                  <ArrowUpRight aria-hidden size={13} /></button> : '—'}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </details>}
  </section>;
}
