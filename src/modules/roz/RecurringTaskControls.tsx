import { Clock } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDateTime24 } from '@/shared/utils';
import type { RozDetail, RozTask } from '@shared/roz';

type Command =
  | { action: 'reschedule'; cron: string; timezone: string }
  | { action: 'update_requirement'; requirement: string }
  | { action: 'run_now' };

const BUTTON = 'rounded-lg border bg-card px-3 py-2 hover:bg-muted disabled:opacity-50';
const FIELD = 'min-w-0 rounded-lg border bg-background p-2 font-mono text-sm';

/** TaskDetailView keeps recurring changes separate from replies and execution settings. */
export function RecurringTaskControls({ task, detail, busy, hasOpenRun, queued, change, clearError }: {
  task: RozTask;
  detail: RozDetail;
  busy: boolean;
  hasOpenRun: boolean;
  queued: boolean;
  change: (command: Command) => Promise<boolean>;
  clearError: () => void;
}) {
  const { t, i18n } = useTranslation('roz');
  // Pin both edits and manual confirmation to the revision the user inspected, even across polling.
  const [draft, setDraft] = useState<(Command & { revision: number })>();
  const cron = detail.triggers?.find(trigger => trigger.enabled && trigger.kind === 'cron');
  const blocked = hasOpenRun || !!task.questionId || !!task.deletion || !['running', 'paused'].includes(task.status);
  const paused = task.status === 'paused' || detail.schedulingPaused;
  const stale = draft && draft.revision !== task.revision;
  const manual = draft?.action === 'run_now';
  const dirty = draft?.action === 'update_requirement' ? draft.requirement !== task.requirement
    : draft?.action === 'reschedule' && (draft.cron !== task.trackingCron || draft.timezone !== task.trackingZone);
  const valid = draft?.action === 'update_requirement' ? draft.requirement.trim() && draft.requirement.length <= 50000
    : draft?.action === 'reschedule' && draft.timezone.trim() && draft.cron.trim().split(/\s+/).length === 5;
  const time = (value: number) => formatDateTime24(new Date(value), i18n.language, { timeZone: task.trackingZone });

  function open(command?: Command) {
    clearError();
    setDraft(command && { ...command, revision: task.revision });
  }

  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 text-xs sm:px-5">
      <h3 className="flex flex-wrap items-center gap-2 font-semibold">
        <Clock aria-hidden size={14} />{t('nextCheck')}
        {!!task.nextCheck && <time>{time(task.nextCheck)} · {task.trackingZone}</time>}
        <code className="break-all rounded-md bg-muted px-2 py-1 font-normal" dir="ltr">{task.trackingCron}</code>
      </h3>
      {!!cron?.lastSucceededAt && <p className="text-muted-foreground">{t('lastCronSuccess')}: {time(cron.lastSucceededAt)}</p>}
      {cron?.lastError && <p className="break-words text-red-700 dark:text-red-300">{t('lastCronError')}: {cron.lastError}</p>}
      {blocked && !queued && <p className="text-muted-foreground">{t('recurringBusy')}</p>}
      {paused && <p className="text-muted-foreground">{t('recurringPaused')}</p>}
      {queued && <p role="status">{t('runQueued')}</p>}
      {!draft ? (
        <div className="flex flex-wrap gap-2">
          <button className={BUTTON} disabled={busy || blocked}
            onClick={() => open({ action: 'reschedule', cron: task.trackingCron ?? '', timezone: task.trackingZone ?? '' })}>
            {t('editSchedule')}
          </button>
          <button className={BUTTON} disabled={busy || blocked}
            onClick={() => open({ action: 'update_requirement', requirement: task.requirement })}>{t('editRequirement')}</button>
          <button className={BUTTON} disabled={busy || blocked || paused}
            onClick={() => open({ action: 'run_now' })}>{t('runNow')}</button>
        </div>
      ) : (
        <fieldset className="min-w-0 space-y-3" disabled={busy}>
          {draft.action === 'reschedule' && <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1">{t('cronExpression')}
              <input dir="ltr" className={FIELD} value={draft.cron} maxLength={256}
                onChange={event => setDraft({ ...draft, cron: event.target.value })} />
            </label>
            <label className="grid min-w-0 gap-1">{t('timezone')}
              <input dir="ltr" className={FIELD} value={draft.timezone} maxLength={100} placeholder="Asia/Shanghai"
                onChange={event => setDraft({ ...draft, timezone: event.target.value })} />
            </label>
          </div>}
          {draft.action === 'update_requirement' && <label className="grid gap-2">{t('editRequirement')}
            <textarea className={FIELD} rows={10} dir="auto" value={draft.requirement}
              onChange={event => setDraft({ ...draft, requirement: event.target.value })} />
            <span className={draft.requirement.length > 50000 ? 'text-destructive' : 'text-muted-foreground'}>
              {t('futureRequirement')} {draft.requirement.length} / 50000
            </span>
          </label>}
          {manual && <p>{t('confirmRunNow')}</p>}
          {stale && <p role="alert" className="text-destructive">{t('taskChanged')}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {dirty && <span className="me-auto text-muted-foreground">{t('unsavedChanges')}</span>}
            <button className={BUTTON} onClick={() => open()}>{t('common:buttons.cancel')}</button>
            <button className="rounded-lg bg-primary px-3 py-2 text-primary-foreground disabled:opacity-50"
              disabled={blocked || stale || (manual ? paused : !valid || !dirty)}
              onClick={async () => {
                const command = draft.action === 'reschedule'
                  ? { ...draft, cron: draft.cron.trim(), timezone: draft.timezone.trim() } : draft;
                if (await change(command)) setDraft(undefined);
              }}>{t(manual ? 'common:buttons.confirm' : 'common:buttons.save')}</button>
          </div>
        </fieldset>
      )}
    </section>
  );
}
