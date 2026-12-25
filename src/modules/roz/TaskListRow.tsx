import { memo } from 'react';
import type { CSSProperties, Dispatch, SetStateAction } from 'react';
import { CircleAlert, CircleCheck, CirclePause, Clock, Reply } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import type { useTaskListCommand } from '@/modules/roz/hooks/useTaskListCommand';
import { TaskDependencies } from '@/modules/roz/TaskDependencies';
import { TaskRowMenu } from '@/modules/roz/TaskRowMenu';
import { TaskReviewStatus } from '@/modules/roz/TaskStatus';
import { ROZ_CONVERSATION_PATH, rozReplyLink, rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { ROZ_TASK_STATES, ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import { formatDateTime24, isCliDefaultSentinel } from '@/shared/utils';
import { rozProviders, taskDisplayStatus } from '@shared/roz';
import type { RozTask } from '@shared/roz';

function UpdatedTime({ updated, now }: { updated: number; now: number }) {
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
  task: RozTask;
  now: number;
  preview: string;
  group: 'active' | 'scheduled' | 'attention' | 'closed';
  depth: number;
  branch: boolean;
  rails: number[];
  levels: number;
  related: boolean;
  hover?: Dispatch<SetStateAction<string | undefined>>;
  focus?: Dispatch<SetStateAction<string | undefined>>;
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
  </Link>;
}

function ExecutionMeta({ task }: { task: RozTask }) {
  const { t } = useTranslation('roz');
  const model = task.model && !isCliDefaultSentinel(task.model) ? task.model : undefined;
  const directory = task.cwd?.split(/[\\/]/).filter(Boolean).at(-1) || task.cwd;
  return <>
    <span title={model}>{rozProviders[task.provider]} · {model?.split('/').at(-1) || t('defaultModel')}</span>
    {directory && <span title={task.cwd}>{directory}</span>}
  </>;
}

function ScheduleRow({ task, now, preview }: Pick<RowProps, 'task' | 'now' | 'preview'>) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const paused = status === 'paused';
  const Icon = paused ? CirclePause : Clock;
  const state = task.latestSessionRunState;
  const failed = state === 'failed' || state === 'interrupted';
  const idle = paused || status === 'scheduled';
  const result = failed ? t(ROZ_TASK_STATUS_KEYS[state]) : preview || (state === 'succeeded' ? t('common:status.completed') : '—');
  return <>
    <div className="roz-schedule-name">
      <Icon aria-hidden size={17} className="shrink-0 text-muted-foreground" />
      <Link className="roz-hit" aria-label={task.title} to={rozTaskLink(task.id)}>
        <span dir="auto">{task.title}</span>
        <span className="roz-meta text-xs font-normal text-muted-foreground"><ExecutionMeta task={task} /></span>
      </Link>
    </div>
    <span className="flex min-w-0 items-center gap-2">
      {idle && failed && <CircleAlert aria-hidden size={15} className="shrink-0 text-destructive" />}
      {idle && state === 'succeeded' && <CircleCheck aria-hidden size={15} className={paused ? 'shrink-0' : 'shrink-0 text-emerald-700 dark:text-emerald-400'} />}
      <span className="truncate">{idle ? result : t(ROZ_TASK_STATUS_KEYS[status])}</span>
      {status === 'scheduled' && <span className="sr-only">{t('scheduled')}</span>}
    </span>
    <NextRun task={task} now={now} />
  </>;
}

function WorkRow({ task, now, preview, group, depth }: RowProps) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const attention = group === 'attention';
  const joined = !depth && !!task.dependsOn?.length;
  const waiting = status === 'queued' && !!task.dependsOn?.length;
  const running = status === 'running';
  const label = t(waiting ? 'waitingForDeps' : running && task.activeSessionRole === 'reviewer' ? 'reviewing' : ROZ_TASK_STATUS_KEYS[status]);
  const { icon: Icon, color } = ROZ_TASK_STATES[status];
  const parent = depth ? task.dependencies?.[0] : null;
  return <>
    <Icon aria-hidden size={attention ? 20 : 18} className={`mt-0.5 shrink-0 self-start ${color}`} />
    <div className="min-w-0 flex-1">
      <Link className="roz-hit" aria-label={attention && preview ? preview : task.title} to={rozTaskLink(task.id)}>
        <span dir="auto" className={`line-clamp-2 font-semibold ${attention ? 'text-base leading-6' : 'text-[14.5px] leading-[21px]'}`}>
          {attention && preview ? preview : task.title}
        </span>
        {!attention && preview && <span className="mt-1 line-clamp-2 text-[13px] leading-5 text-foreground/80">{preview}</span>}
        <span className="roz-meta">
          {attention && <span className={`font-semibold ${color}`}>{label}</span>}
          {attention && preview && <span>{task.title}</span>}
          {waiting && parent && <span>{t('waitForTask', { title: parent.title })}</span>}
          <ExecutionMeta task={task} />
          {running && task.reviewPolicy?.enabled && <TaskReviewStatus policy={task.reviewPolicy} />}
          {!waiting && <UpdatedTime updated={task.updated} now={now} />}
        </span>
      </Link>
      {joined && <TaskDependencies compact task={task} className="roz-parents mt-1 leading-[18px]" />}
    </div>
    {status === 'waiting' && (
      <Link className="roz-reply" to={task.questionEvent ? rozReplyLink(task.questionEvent) : ROZ_CONVERSATION_PATH}
        state={task.questionEvent ? undefined : { replyTask: { id: task.id, title: task.title } }}>
        <Reply aria-hidden size={14} />{t('quickReply')}
      </Link>
    )}
    {!attention && !(waiting && joined) && (
      <span className={`roz-state ${running ? 'text-blue-700 dark:text-blue-300' : 'text-muted-foreground'}`}>{label}</span>
    )}
  </>;
}

/** RozTasksView uses a stretched detail link with independent dependency, reply and menu targets. */
export const TaskListRow = memo(function TaskListRow(props: RowProps) {
  const { task, group, preview, now, depth, branch, rails, levels, related, hover, focus, command } = props;
  const clearOwn = (current?: string) => current === task.id ? undefined : current;
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  return (
    <article className="roz-row group" data-depth={depth} data-branch={branch || undefined}
      data-related={related || undefined} data-status={status}
      style={{ '--depth': depth, '--levels': levels } as CSSProperties}
      onPointerEnter={hover && (event => {
        if (event.pointerType !== 'touch' && !window.matchMedia?.('(hover: none)').matches) hover(task.id);
      })}
      onPointerLeave={hover && (() => hover(clearOwn))}
      onPointerDown={focus && (() => focus(clearOwn))}
      onFocus={focus && (event => {
        // Menu/dialog portals bubble through React but are not part of the row surface.
        const inRow = event.currentTarget.contains(event.target);
        if (!inRow || event.target.matches(':focus-visible')) hover?.(undefined);
        focus(inRow && event.target.matches(':focus-visible') ? task.id : undefined);
      })}
      onBlur={focus && (event => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        focus(clearOwn);
      })}>
      {rails.map(column => <span key={column} aria-hidden className="roz-rail" style={{ '--column': column } as CSSProperties} />)}
      {group === 'closed' ? <>
        <span className={`size-1.5 shrink-0 rounded-full bg-current ${ROZ_TASK_STATES[status].color}`}
          role="img" aria-label={t(ROZ_TASK_STATUS_KEYS[status])} />
        <Link className="roz-hit me-auto truncate" aria-label={task.title} to={rozTaskLink(task.id)} dir="auto">{task.title}</Link>
        {preview && <span className="max-w-[42%] truncate">{preview}</span>}
        <UpdatedTime updated={task.updated} now={now} />
      </> : group === 'scheduled' ? <ScheduleRow {...props} /> : <WorkRow {...props} />}
      <TaskRowMenu task={task} command={command} />
    </article>
  );
});
