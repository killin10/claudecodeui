import { memo } from 'react';
import { CircleAlert, CircleCheck, Reply } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import type { useTaskListCommand } from '@/modules/roz/hooks/useTaskListCommand';
import { WaitBadge, WaitDeadline } from '@/modules/roz/WaitOnce';
import { TaskRowMenu } from '@/modules/roz/TaskRowMenu';
import { TaskReviewStatus } from '@/modules/roz/TaskStatus';
import { ROZ_CONVERSATION_PATH, rozReplyLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { ROZ_TASK_STATES, ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import { formatDateTime24, isCliDefaultSentinel } from '@/shared/utils';
import { rozProviders, taskDisplayStatus } from '@shared/roz';
import type { RozTaskListItem } from '@shared/roz';

/** Roz list rows and topology previews use the same snapshot time. */
export function UpdatedTime({ updated, now }: { updated: number; now: number }) {
  const { i18n } = useTranslation('roz');
  const minutes = Math.max(0, Math.floor((now - updated) / 60000));
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
  const date = new Date(updated);
  return (
    <time dateTime={date.toISOString()} title={formatDateTime24(date, i18n.language)}
      className="text-xs tabular-nums text-muted-foreground">
      {minutes === 0 ? relative.format(0, 'second')
        : minutes < 60 ? relative.format(-minutes, 'minute')
        : minutes < 1440 ? relative.format(-Math.floor(minutes / 60), 'hour')
          : relative.format(-Math.floor(minutes / 1440), 'day')}
    </time>
  );
}

type RowProps = {
  task: RozTaskListItem;
  now: number;
  preview: string;
  group: 'active' | 'scheduled' | 'attention' | 'closed';
  command: ReturnType<typeof useTaskListCommand>;
};

function NextRun({ task, now }: Pick<RowProps, 'task' | 'now'>) {
  const { t, i18n } = useTranslation('roz');
  const timeZone = task.trackingZone || undefined;
  const next = task.nextCheck ? new Date(task.nextCheck) : null;
  const title = [next && formatDateTime24(next, i18n.language, { timeZone }), timeZone, task.trackingCron].filter(Boolean).join(' · ');
  let label = '—';
  if (next) {
    // Compare calendar dates, not elapsed hours across a daylight-saving change.
    const day = (date: Date) => Date.parse(formatDateTime24(date, 'sv-SE', { timeZone, dateStyle: 'short' }));
    const days = (day(next) - day(new Date(now))) / 86400000;
    const date = days === 0 || days === 1
      ? new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' }).format(days, 'day')
      : formatDateTime24(next, i18n.language, { timeZone, day: 'numeric', month: 'numeric' });
    label = date + ' ' + formatDateTime24(next, i18n.language, { timeZone, hour: '2-digit', minute: '2-digit' });
  }
  return <Link tabIndex={-1} to={rozTaskLink(task.id)} className="roz-next" title={title}>
    {taskDisplayStatus(task) === 'paused' ? t('paused') : label}
    {task.waitOnce && !!task.deadline && <WaitDeadline compact deadline={task.deadline} now={now} timezone={timeZone} />}
  </Link>;
}

/** Roz rows use short labels, topology cards omit the path and previews show it in full. */
export function ExecutionMeta({ task, mode = 'row' }: { task: RozTaskListItem; mode?: 'row' | 'node' | 'preview' }) {
  const { t } = useTranslation('roz');
  const model = task.model && !isCliDefaultSentinel(task.model) ? task.model : undefined;
  if (mode === 'preview') {
    return <bdi>{[rozProviders[task.provider], model || t('defaultModel'), task.cwd || t('inheritDirectory')].join(' · ')}</bdi>;
  }
  const directory = task.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || task.cwd;
  return <>
    <span title={mode === 'node' ? undefined : model}>{rozProviders[task.provider]} · {model?.split('/').at(-1) || t('defaultModel')}</span>
    {mode === 'row' && directory && <span title={task.cwd}>{directory}</span>}
  </>;
}

function TaskOrigin({ task }: { task: RozTaskListItem }) {
  const { t } = useTranslation('roz');
  if (!task.originUrl) return null;
  return <Link className="relative z-10 shrink-0 rounded text-xs text-muted-foreground hover:text-primary"
    to={task.originUrl + (task.questionEvent ? '#roz-event-' + task.questionEvent : '')}>
    {t(task.originThreadId ? 'threadSide' : 'threadMain')}
  </Link>;
}

function ScheduleRow({ task, now, preview }: Pick<RowProps, 'task' | 'now' | 'preview'>) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const paused = status === 'paused';
  const running = status === 'running';
  const { icon: Icon, color } = ROZ_TASK_STATES[status];
  const state = task.latestSessionRunState;
  const failed = state === 'failed' || state === 'interrupted';
  const idle = paused || status === 'scheduled';
  const result = task.waitOnce && !paused ? t(failed || task.waitRetrying ? 'waitRetry' : 'waitPending') : failed ? t(ROZ_TASK_STATUS_KEYS[state]) : preview || (state === 'succeeded' ? t('common:status.completed') : '—');
  return <>
    <div className="roz-schedule-name">
      <Icon aria-hidden size={17} className={`shrink-0 ${color}`} />
      <Link className="roz-hit" aria-label={task.title} to={rozTaskLink(task.id)}>
        <span dir="auto">{task.title}</span>
        <span className="roz-meta text-xs font-normal text-muted-foreground">{task.waitOnce && <WaitBadge />}<ExecutionMeta task={task} /></span>
      </Link>
      <TaskOrigin task={task} />
    </div>
    {idle ? (
      <span className="flex min-w-0 items-center gap-2">
        {failed && <CircleAlert aria-hidden size={15} className="shrink-0 text-destructive" />}
        {state === 'succeeded' && <CircleCheck aria-hidden size={15} className={paused ? 'shrink-0' : 'shrink-0 text-emerald-700 dark:text-emerald-400'} />}
        <span dir="auto" className="line-clamp-2">{result}</span>
        {status === 'scheduled' && <span className="sr-only">{t('scheduled')}</span>}
      </span>
    ) : (
      <span className={`flex min-w-0 items-center gap-1.5 font-medium ${running ? 'text-blue-700 dark:text-blue-300' : 'text-muted-foreground'}`}>
        <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${running ? 'bg-current motion-safe:animate-pulse' : 'bg-blue-500/60 dark:bg-blue-400/60'}`} />
        <span className="truncate"><TaskStateLabel task={task} /></span>
      </span>
    )}
    <NextRun task={task} now={now} />
  </>;
}

/** Work rows, schedules and topology nodes distinguish review and blocked work from ordinary runs. */
export function TaskStateLabel({ task }: { task: RozTaskListItem }) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const waiting = status === 'queued' && !!task.dependsOn?.length;
  return <>{t(waiting ? 'waitingForDeps' : status === 'running' && task.activeSessionRole === 'reviewer'
    ? 'reviewing' : ROZ_TASK_STATUS_KEYS[status])}</>;
}

function WorkRow({ task, now, preview, group }: RowProps) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const attention = group === 'attention';
  const running = status === 'running';
  const { icon: Icon, color } = ROZ_TASK_STATES[status];
  return <>
    <Icon aria-hidden size={attention ? 20 : 18} className={`mt-0.5 shrink-0 self-start ${color}`} />
    <div className="min-w-0 flex-1">
      <Link className="roz-hit" aria-label={attention && preview ? preview : task.title} to={rozTaskLink(task.id)}>
        <span dir="auto" className={`line-clamp-2 font-semibold ${attention ? 'text-base leading-6' : 'text-[14.5px] leading-[21px]'}`}>
          {attention && preview ? preview : task.title}
        </span>
        {!attention && preview && <span dir="auto" className="mt-1 line-clamp-2 text-[13px] leading-5 text-foreground/80">{preview}</span>}
        <span className="roz-meta">
          {task.waitOnce && <WaitBadge outcome={task.waitOutcome} />}
          {attention && <span className={`font-semibold ${color}`}><TaskStateLabel task={task} /></span>}
          {attention && preview && <span>{task.title}</span>}
          <ExecutionMeta task={task} />
          {running && task.reviewPolicy?.enabled && <TaskReviewStatus policy={task.reviewPolicy} />}
          {attention && <UpdatedTime updated={task.updated} now={now} />}
        </span>
      </Link>
      <TaskOrigin task={task} />
    </div>
    {status === 'waiting' && (
      <Link className="roz-reply" to={task.questionEvent ? rozReplyLink(task.questionEvent, task.originUrl) : task.originUrl ?? ROZ_CONVERSATION_PATH}
        state={task.questionEvent ? undefined : { replyTask: { id: task.id, title: task.title } }}>
        <Reply aria-hidden size={14} />{t('quickReply')}
      </Link>
    )}
    {!attention && (
      <span className="roz-state">
        <span className={running ? 'text-blue-700 dark:text-blue-300' : 'text-muted-foreground'}><TaskStateLabel task={task} /></span>
        <UpdatedTime updated={task.updated} now={now} />
      </span>
    )}
  </>;
}

function HistoryRow({ task, now, preview }: RowProps) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const { icon: Icon, color } = ROZ_TASK_STATES[status];
  return <>
    <span role="img" aria-label={t(ROZ_TASK_STATUS_KEYS[status])} className={`mt-0.5 shrink-0 self-start ${color}`}>
      <Icon size={17} aria-hidden />
    </span>
    <Link className="roz-hit flex-1" aria-label={task.title} to={rozTaskLink(task.id)}>
      <span dir="auto" className="line-clamp-2 text-sm font-medium">{task.title}</span>
      {preview && <span dir="auto" className="mt-0.5 line-clamp-2 text-[13px] leading-5 text-foreground/80">{preview}</span>}
      <span className="roz-meta">{task.waitOnce && <WaitBadge outcome={task.waitOutcome} />}<ExecutionMeta task={task} /></span>
    </Link>
    <TaskOrigin task={task} />
    <UpdatedTime updated={task.updated} now={now} />
  </>;
}

/** RozTasksView and ActiveTaskGroup render flat rows with separate reply and menu targets. */
export const TaskListRow = memo(function TaskListRow(props: RowProps) {
  const { task, group, command } = props;
  return (
    <article className="roz-row group" data-status={taskDisplayStatus(task)}>
      {group === 'closed' ? <HistoryRow {...props} /> : group === 'scheduled' ? <ScheduleRow {...props} /> : <WorkRow {...props} />}
      <TaskRowMenu task={task} command={command} />
    </article>
  );
});
