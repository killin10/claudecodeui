import { ChevronRight, Clock, ListChecks, Play, Radar, RefreshCw, Square } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { TaskEditButton } from '@/modules/roz/TaskEditButton';
import { Dialog, DialogContent, DialogTrigger } from '@/shared/ui/Dialog';
import { formatDateTime24 } from '@/shared/utils';
import type { RozDetail, RozSensorConfig, RozTask } from '@shared/roz';

type Command = { revision: number } & (
  | { action: 'reschedule'; cron: string; timezone: string }
  | { action: 'update_requirement'; requirement: string; criteria: string }
  | { action: 'sensor'; sensor: RozSensorConfig | null }
  | { action: 'run_now' | 'stop' }
  | { action: 'reschedule'; deadline: string; timezone: string }
  | { action: 'rotate_session'; archivePrevious: boolean }
);

type Controls = {
  task: RozTask;
  busy: boolean;
  blocked: boolean;
  change: (command: Command) => Promise<boolean>;
  clearError: () => void;
};

const BUTTON = 'rounded-lg border bg-card px-3 py-2 hover:bg-muted disabled:opacity-50';
const PRIMARY = 'rounded-lg bg-primary px-3 py-2 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50';
const FIELD = 'min-w-0 w-full rounded-lg border bg-background p-2 font-mono text-sm';
const REQUIREMENT_FIELDS = [
  { key: 'requirement', label: 'executionRequirement', limit: 50000, rows: 10 },
  { key: 'criteria', label: 'acceptanceCriteria', limit: 8000, rows: 5 },
] as const;

function EditActions({ stale, busy, dirty, disabled, cancel, save }: {
  stale: boolean;
  busy: boolean;
  dirty: boolean;
  disabled: boolean;
  cancel: () => void;
  save: () => void;
}) {
  const { t } = useTranslation('roz');
  return (
    <>
      {/* The receipt advances the revision before refresh finishes and closes the editor. */}
      {stale && !busy && <p role="alert" className="text-destructive">{t('taskChanged')}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {dirty && <span className="me-auto text-muted-foreground">{t('unsavedChanges')}</span>}
        <button className={BUTTON} onClick={cancel}>{t('common:buttons.cancel')}</button>
        <button className={PRIMARY} disabled={disabled || stale || !dirty} onClick={save}>{t('common:buttons.save')}</button>
      </div>
    </>
  );
}

/** TaskDetailView keeps the same reading panel for one-off tasks and editable recurring tasks. */
export function TaskRequirements({ task, busy, blocked, change, clearError, children }: Controls & { children: ReactNode }) {
  const { t } = useTranslation('roz');
  // Collapse only the reading view; entering edit mode always reveals both inputs.
  const [expanded, setExpanded] = useState(true);
  // Preserve both fields at the inspected revision even if polling replaces the task.
  const [draft, setDraft] = useState<Pick<RozTask, 'revision' | 'requirement' | 'criteria'>>();
  const invalid = REQUIREMENT_FIELDS.filter(({ key, limit }) => draft && (!draft[key].trim() || draft[key].length > limit));
  return (
    <section className="rounded-xl border bg-card">
      <div className={`flex items-center gap-2 px-4 py-3 ${expanded ? 'border-b' : ''}`}>
        <h3 className="min-w-0 flex-1 text-sm font-semibold">
          <button className="flex w-full items-center gap-2 py-1 text-start" aria-expanded={expanded} disabled={!!draft}
            onClick={() => setExpanded(!expanded)}>
            <ListChecks aria-hidden size={15} className="shrink-0" />{t('requirements')}
            {!draft && <ChevronRight aria-hidden size={15} className={`ms-auto shrink-0 text-muted-foreground ${expanded ? 'rotate-90' : 'rtl:rotate-180'}`} />}
          </button>
        </h3>
        {task.trackingCron && !draft && <TaskEditButton label={t('editRequirement')} disabled={busy || blocked} onClick={() => {
          clearError();
          setExpanded(true);
          setDraft({ revision: task.revision, requirement: task.requirement, criteria: task.criteria });
        }} />}
      </div>
      {draft ? (
        <fieldset disabled={busy} className="min-w-0 space-y-3 p-4 text-xs">
          {REQUIREMENT_FIELDS.map(field => {
            const { key, label, rows, limit } = field;
            return (
              <label key={key} className="grid grid-cols-1 gap-2">
                <span className="flex flex-wrap justify-between gap-1 font-semibold">{t(label)}
                  <span aria-hidden dir="ltr" className="font-normal tabular-nums text-muted-foreground">
                    {draft[key].length} / {limit}
                  </span>
                </span>
                <textarea className={FIELD} rows={rows} dir="auto" required aria-label={t(label)} value={draft[key]}
                  aria-invalid={invalid.includes(field)} onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
                {invalid.includes(field) && <span className="text-destructive">{t('invalidField', { field: t(label), max: limit })}</span>}
              </label>
            );
          })}
          <p className="text-muted-foreground">{t('futureRequirement')}</p>
          <EditActions busy={busy} stale={draft.revision !== task.revision} dirty={REQUIREMENT_FIELDS.some(({ key }) => draft[key] !== task[key])}
            disabled={blocked || invalid.length > 0}
            cancel={() => { clearError(); setDraft(undefined); }}
            save={async () => { if (await change({ action: 'update_requirement', ...draft })) setDraft(undefined); }} />
        </fieldset>
      ) : expanded && children}
    </section>
  );
}

/** TaskDetailView inserts this single-column schedule in TaskDashboard before management. */
export function TaskSchedule({ task, busy, blocked, change, clearError, triggers, paused, queued, configure }: Controls & {
  configure?: () => void;
  triggers: RozDetail['triggers'];
  paused: boolean;
  queued: boolean;
}) {
  const { t, i18n } = useTranslation('roz');
  // Pin the schedule to its opening revision instead of overwriting a concurrent reschedule.
  const [draft, setDraft] = useState<{ revision: number; cron: string; timezone: string }>();
  const cron = triggers?.find(trigger => trigger.kind === 'cron' && (trigger.enabled || task.waitOnce));
  const zone = task.trackingZone || cron?.timezone;
  const deadline = triggers?.find(trigger => trigger.kind === 'deadline')?.waitDeadline;
  const time = (value: number) => formatDateTime24(new Date(value), i18n.language, { timeZone: zone });
  return (
    <section className="rounded-xl border bg-card text-xs [overflow-wrap:anywhere]">
      <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold"><Clock aria-hidden size={15} className="shrink-0" />{t('taskSchedule')}</h3>
        {task.trackingCron && !draft && <TaskEditButton label={t('editSchedule')} disabled={busy || blocked} onClick={() => {
          clearError();
          setDraft({ revision: task.revision, cron: task.trackingCron ?? '', timezone: task.trackingZone ?? '' });
        }} />}
      </div>
      <div className="space-y-2.5 p-4">
        {draft && task.trackingCron ? (
          <fieldset className="min-w-0 space-y-3" disabled={busy}>
            <label className="grid grid-cols-1 gap-1">{t('cronExpression')}
              <input dir="ltr" className={FIELD} value={draft.cron} maxLength={256}
                onChange={event => setDraft({ ...draft, cron: event.target.value })} />
            </label>
            <label className="grid grid-cols-1 gap-1">{t('timezone')}
              <input dir="ltr" className={FIELD} value={draft.timezone} maxLength={100} placeholder="Asia/Shanghai"
                onChange={event => setDraft({ ...draft, timezone: event.target.value })} />
            </label>
            <EditActions busy={busy} stale={draft.revision !== task.revision}
              dirty={draft.cron.trim() !== task.trackingCron || draft.timezone.trim() !== task.trackingZone}
              disabled={blocked || !draft.timezone.trim() || draft.cron.trim().split(/\s+/).length !== 5}
              cancel={() => { clearError(); setDraft(undefined); }}
              save={async () => {
                const saved = await change({ action: 'reschedule', revision: draft.revision, cron: draft.cron.trim(), timezone: draft.timezone.trim() });
                if (saved) setDraft(undefined);
              }} />
          </fieldset>
        ) : (
          <>
            <div className="space-y-1">
              <h4 className="text-muted-foreground">{t('nextCheck')}</h4>
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                {task.nextCheck ? <time className="font-medium tabular-nums">{time(task.nextCheck)}</time> : '—'}
                <bdi className="text-muted-foreground">{zone}</bdi>
              </div>
            </div>
            <code className="inline-block max-w-full rounded-md bg-muted px-2 py-1" dir="ltr">{task.trackingCron || cron?.cron}</code>
            {task.waitOnce && !!deadline && <p>{t('waitDeadline')}: <time>{time(task.deadline || deadline)}</time></p>}
            {!!cron?.lastSucceededAt && <p className="text-muted-foreground">{t('lastCronSuccess')}: <time>{time(cron.lastSucceededAt)}</time></p>}
            {cron?.lastError && <p className="text-red-700 dark:text-red-300">{t('lastCronError')}: {cron.lastError}</p>}
          </>
        )}
        {task.trackingCron && blocked && !queued && <p className="text-muted-foreground">{t('recurringBusy')}</p>}
        {task.trackingCron && paused && <p className="text-muted-foreground">{t('recurringPaused')}</p>}
        {queued && <p role="status" className="font-medium text-primary">{t('runQueued')}</p>}
      </div>
      {task.trackingCron && configure && <button className="flex w-full items-center justify-center gap-1.5 border-t p-3 font-medium text-primary hover:bg-muted disabled:opacity-50"
        disabled={busy || blocked} onClick={configure}><Radar aria-hidden size={14} />{t('sensorConfigure')}</button>}
    </section>
  );
}

/** TaskDetailView confirms recurring toolbar actions against the revision the user inspected. */
export function RecurringActionButton({ task, busy, blocked, change, clearError, action, className }: Controls & {
  action: 'run_now' | 'rotate_session' | 'stop';
  className: string;
}) {
  const { t } = useTranslation('roz');
  // Pin the revision and reset the archive choice each time the dialog opens.
  const [draft, setDraft] = useState<{ revision: number; archivePrevious: boolean }>();
  const rotate = action === 'rotate_session';
  const stop = action === 'stop';
  const label = t(rotate ? 'rotateSession' : stop ? 'waitCancel' : task.sensorBound ? 'probeNow' : task.waitOnce ? 'waitCheck' : 'runNow');
  const Icon = rotate ? RefreshCw : stop ? Square : task.sensorBound ? Radar : Play;
  const disabled = busy || blocked;
  const stale = draft?.revision !== task.revision;
  return (
    <Dialog open={!!draft} onOpenChange={open => {
      if (open) clearError();
      setDraft(open ? { revision: task.revision, archivePrevious: true } : undefined);
    }}>
      <DialogTrigger className={className} disabled={disabled} aria-haspopup="dialog"><Icon aria-hidden size={13} />{label}</DialogTrigger>
      <DialogContent aria-label={label} className="w-[calc(100%-2rem)] max-w-sm space-y-4 p-4 text-sm">
        <p>{t(rotate ? 'confirmRotateSession' : stop ? 'waitConfirmCancel' : task.waitOnce
          ? task.sensorBound ? 'waitConfirmProbe' : 'waitConfirmCheck'
          : task.sensorBound ? 'confirmProbeNow' : 'confirmRunNow')}</p>
        {rotate && draft && <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-primary" checked={draft.archivePrevious}
            onChange={event => setDraft({ ...draft, archivePrevious: event.target.checked })} />
          {t('archivePrevious')}
        </label>}
        {stale && <p role="alert" className="text-destructive">{t('taskChanged')}</p>}
        <div className="flex flex-wrap justify-end gap-2 text-xs">
          <button className={BUTTON} onClick={() => setDraft(undefined)}>{t('common:buttons.cancel')}</button>
          <button className={PRIMARY} disabled={disabled || stale} onClick={() => {
            setDraft(undefined);
            if (draft) void change(rotate ? { action, ...draft } : { action, revision: draft.revision });
          }}>{t('common:buttons.confirm')}</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
