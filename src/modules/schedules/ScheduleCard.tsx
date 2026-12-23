import { ArrowUpRight, CalendarClock, ChevronDown, Loader2, MoreHorizontal, Pencil, Play, Repeat, RotateCw, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';

import { ActionMenu, Button, LLMProviderLogo } from '@/shared/ui';
import type { Schedule } from '@/shared/types';
import { cn, isCliDefaultSentinel } from '@/shared/utils';
import { ScheduleHistory } from '@/modules/schedules/ScheduleHistory';
import { ScheduleStatus } from '@/modules/schedules/ScheduleStatus';
import { ScheduleTime } from '@/modules/schedules/ScheduleTime';
import { describeCron, isRunInProgress, localTimeZone, scheduleTaskStatus } from '@/modules/schedules/utils/scheduleTiming';

// Only process the visible excerpt: a prompt can be up to a million characters.
function promptExcerpt(message: string) {
  return message.slice(0, 800)
    .replace(/^\s*(?:```|~~~).*$/gm, '')
    .replace(/^\s*(?:>\s*)*(?:#{1,6}|[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '')
    .replace(/^\s*>+\s*/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/(\*\*?|__|~~|`+)(.+?)\1/g, '$2')
    .replace(/\b_([^_\n]+)_\b/g, '$1')
    .replace(/\s+/g, ' ').trim();
}

const ACTION_STYLE = 'h-8 gap-1.5 bg-card px-2 text-xs shadow-none sm:h-7 [&_svg]:size-3.5';
const OVERRIDE_STYLE = 'max-w-full truncate rounded-md border bg-muted/30 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground';

/** SchedulesPage shows task controls and current configuration above the latest execution and its inline history. */
export function ScheduleCard({
  task, busy, expanded, historyKey, onEdit, onRotate, onDelete, onAction, onHistory,
}: {
  task: Schedule;
  busy: boolean;
  expanded: boolean;
  historyKey?: string;
  onEdit: () => void;
  onRotate: () => void;
  onDelete: () => void;
  onAction: (action: 'pause' | 'resume' | 'run') => void;
  onHistory: () => void;
}) {
  const { t, i18n } = useTranslation('schedules');
  const navigate = useNavigate();
  const status = scheduleTaskStatus(task);
  const runBlocked = isRunInProgress(task.lastState);
  const active = task.lastState === 'running' || task.lastState === 'queued';
  const failed = task.lastState === 'failed' || task.lastState === 'interrupted';
  const waiting = task.lastState === 'waiting-for-input';
  const sessionPath = `/session/${encodeURIComponent(task.sessionId)}`;
  const runTitle = t(runBlocked ? 'runNowBusy' : 'runNow');

  return (
    <article aria-busy={busy} className="relative overflow-hidden rounded-xl border bg-card transition-shadow hover:shadow-sm">
      <div aria-hidden="true" className={cn(
        'absolute inset-y-0 left-0 w-[3px]',
        { enabled: 'bg-emerald-600/80', paused: 'bg-amber-500/60', completed: 'bg-muted-foreground/35' }[status],
        failed && 'bg-red-600 dark:bg-red-500', active && 'bg-blue-500', waiting && 'bg-amber-500',
      )} />
      <div className="space-y-2 p-3 pl-4 sm:px-4 sm:py-3.5 sm:pl-[18px]">
        <div className="flex items-start justify-between gap-2 sm:gap-3">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <h2 className="min-w-0 break-words text-sm font-semibold">{task.name}</h2>
            <ScheduleStatus kind="task" status={status} state={task.lastState} />
            {task.model && !isCliDefaultSentinel(task.model) && (
              <span className={OVERRIDE_STYLE} title={task.model}>{task.model}</span>
            )}
            {task.permissionMode && (
              <span title={`${t('permission')}: ${t(`modes.${task.permissionMode}`)}`} className={cn(
                OVERRIDE_STYLE,
                task.permissionMode === 'bypass-permissions' && 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300',
              )}>{task.permissionMode}</span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {status !== 'completed' && (
              <button
                type="button"
                role="switch"
                aria-checked={task.enabled}
                aria-label={t('toggle', { name: task.name })}
                title={t(task.enabled ? 'pause' : 'resume')}
                disabled={busy}
                onClick={() => onAction(task.enabled ? 'pause' : 'resume')}
                className="group mr-1 flex h-8 items-center rounded-md focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:h-7"
              >
                <span className="flex h-5 w-[34px] items-center rounded-full bg-muted-foreground/40 px-[3px] transition-colors group-aria-checked:bg-emerald-600 dark:group-aria-checked:bg-emerald-500">
                  <span className="h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform group-aria-checked:translate-x-3.5" />
                </span>
              </button>
            )}
            <span title={runTitle}>
              <Button size="sm" variant="outline" className={ACTION_STYLE}
                disabled={busy || runBlocked} title={runTitle} aria-label={t('runNow')} onClick={() => onAction('run')}>
                <Play />
                <span className="hidden sm:inline">{t('runNow')}</span>
              </Button>
            </span>
            <Button size="sm" variant="outline" className={ACTION_STYLE}
              disabled={busy} title={t('edit')} aria-label={t('edit')} onClick={onEdit}>
              <Pencil />
              <span className="hidden sm:inline">{t('edit')}</span>
            </Button>
            {busy ? (
              <span role="status" aria-label={t('loading')} className="grid h-8 w-8 place-items-center sm:h-7 sm:w-7">
                <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
              </span>
            ) : (
              <ActionMenu
                label={t('more')}
                ariaLabel={t('more')}
                icon={MoreHorizontal}
                iconOnly
                portal
                variant="ghost"
                triggerClassName="h-8 w-8 px-0 text-muted-foreground sm:h-7 sm:w-7"
                items={[
                  { key: 'session', label: t('openSession'), icon: ArrowUpRight, onSelect: () => navigate(sessionPath) },
                  { key: 'rotate', label: t('rotate'), icon: RotateCw, onSelect: onRotate },
                  { key: 'delete', label: t('delete'), icon: Trash2, isDanger: true, showDividerBefore: true, onSelect: onDelete },
                ]}
              />
            )}
          </div>
        </div>

        <p className="line-clamp-2 break-words text-[13px] leading-relaxed text-foreground/80">{promptExcerpt(task.message)}</p>

        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground">
          <Link to={sessionPath} title={[t('openSession'), task.sessionTitle || task.sessionId, task.projectPath].filter(Boolean).join(' · ')}
            className="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/20 px-2 py-1 text-foreground/85 hover:text-primary sm:max-w-[280px]">
            {task.provider && <LLMProviderLogo provider={task.provider} className="h-3.5 w-3.5 shrink-0" />}
            <span className="truncate">{task.sessionTitle || task.sessionId}</span>
            {task.projectPath && <span className="max-w-[55%] truncate text-muted-foreground">· {task.projectPath}</span>}
            <ArrowUpRight className="h-3 w-3 shrink-0" />
          </Link>
          <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
            <Repeat className="h-3.5 w-3.5 shrink-0" />
            {task.cron ? (
              <span title={task.cron} className="min-w-0 break-words">{describeCron(task.cron, i18n.language)}</span>
            ) : task.runAt && (
              <>{t('once')} · <ScheduleTime value={task.runAt} timezone={task.timezone} /></>
            )}
            {task.timezone !== localTimeZone() && (
              <span className="rounded bg-violet-500/10 px-1.5 py-0.5 text-[11px] text-violet-700 dark:text-violet-300">{task.timezone}</span>
            )}
          </span>
          <span className="inline-flex items-center gap-1">
            <CalendarClock className="h-3.5 w-3.5 shrink-0" />
            {t('next')}
            <span className="font-medium text-foreground">
              {task.nextRunAt ? <ScheduleTime value={task.nextRunAt} timezone={task.timezone} /> : '—'}
            </span>
          </span>
          <button
            type="button"
            onClick={onHistory}
            aria-expanded={expanded}
            title={t('history')}
            className={cn(
              'ml-auto inline-flex items-center gap-1.5 rounded-lg border bg-muted/20 px-2 py-1 font-medium hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
              failed && 'border-red-500/30 bg-red-500/10 text-red-700 hover:bg-red-500/15 dark:text-red-300',
              active && 'border-blue-500/30 bg-blue-500/10 text-blue-700 hover:bg-blue-500/15 dark:text-blue-300',
              waiting && 'border-amber-500/30 bg-amber-500/10 text-amber-800 hover:bg-amber-500/15 dark:text-amber-300',
            )}
          >
            {task.lastState ? <>{t('last')} <ScheduleStatus kind="run" state={task.lastState} /></> : t('noRuns')}
            <ChevronDown className={cn('h-3 w-3 transition-transform', expanded && 'rotate-180')} />
          </button>
        </div>
      </div>
      {expanded && <ScheduleHistory key={historyKey} scheduleId={task.scheduleId} onCollapse={onHistory} />}
    </article>
  );
}
