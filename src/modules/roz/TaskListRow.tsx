import { Clock, FileText, MessageCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { TaskDependencies } from '@/modules/roz/TaskDependencies';
import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { TaskReviewStatus, TaskStatus } from '@/modules/roz/TaskStatus';
import {
  ROZ_CONVERSATION_PATH,
  createRozOutputLocationState,
  rozReplyLink,
  rozSessionLink,
  rozTaskLink,
} from '@/modules/roz/utils/rozNavigation';
import { ROZ_TASK_STATES } from '@/shared/constants';
import { formatDateTime24 } from '@/shared/utils';
import { taskDisplayStatus } from '@shared/roz';
import type { RozTask } from '@shared/roz';

const ACTION = 'relative inline-flex min-h-[27px] items-center gap-1.5 rounded-[7px] border px-2.5 text-xs font-medium focus-visible:ring-2 focus-visible:ring-primary';
const SECONDARY = `${ACTION} bg-card hover:bg-muted`;

function TaskActions({ task }: { task: RozTask }) {
  const { t } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const reply = status === 'waiting' && task.questionEvent ? task.questionEvent : null;
  const output = task.status === 'completed' && (task.latestArtifact || task.latestFile);
  if (!reply && !output && !task.latestSessionId && !task.latestReviewSessionId) return null;
  const live = task.latestReviewSessionId ? task.activeSessionRole === 'executor'
    : task.latestSessionRunState === 'active' && status === 'running';
  const dot = <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-emerald-500" />;
  return (
    <div className="ms-auto flex max-w-full flex-wrap items-center gap-1.5">
      {reply != null && <Link className={`${ACTION} border-transparent bg-amber-700 text-white hover:bg-amber-800`} to={rozReplyLink(reply)}>
        <MessageCircle aria-hidden size={12} />{t('replyInChat')}
      </Link>}
      {output && <Link className={SECONDARY}
        to={task.latestArtifact ? rozTaskLink(task.id, task.latestArtifact) : ROZ_CONVERSATION_PATH}
        state={task.latestArtifact || !task.latestFile ? undefined : createRozOutputLocationState(task.latestFile)}>
        <FileText aria-hidden size={12} />{t('outputs')}
      </Link>}
      {task.latestSessionId && <Link className={SECONDARY} to={rozSessionLink(task.latestSessionId)}>
        {live && dot}{t(live ? 'liveSession' : 'viewSession')}
      </Link>}
      {task.latestReviewSessionId && <Link className={SECONDARY} to={rozSessionLink(task.latestReviewSessionId)}>
        {task.activeSessionRole === 'reviewer' && dot}{t('reviewSession')}
      </Link>}
    </div>
  );
}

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

/** RozTasksView uses a stretched detail link with independent dependency and action links. */
export function TaskListRow({ task, now, preview, accent }: { task: RozTask; now: number; preview: string; accent: string }) {
  const { t, i18n } = useTranslation('roz');
  const status = taskDisplayStatus(task);
  const group = ROZ_TASK_STATES[status].group;
  const next = task.nextCheck && group !== 'closed' && group !== 'paused' ? new Date(task.nextCheck) : null;
  const zone = task.trackingZone || undefined;
  const tone = status === 'failed' || status === 'interrupted' ? 'bg-destructive/10'
    : status === 'waiting' ? 'bg-amber-500/15' : status === 'completed' ? 'bg-emerald-500/10'
      : group === 'active' || group === 'scheduled' ? 'bg-blue-500/10' : 'bg-muted';
  return (
    <article className="relative isolate flex flex-wrap items-center gap-2 py-[13px] pe-3.5 ps-4 transition-colors [overflow-wrap:anywhere] hover:bg-muted/30 sm:pe-[18px] sm:ps-5">
      <span aria-hidden className={`absolute inset-y-0 start-0 w-[3px] ${accent}`} />
      {/* The pseudo-element covers gaps; positioned content keeps its own hover titles and hit targets. */}
      <Link to={rozTaskLink(task.id)} aria-label={task.title}
        className="flex w-full min-w-0 flex-col gap-2 before:absolute before:inset-0 focus-visible:outline-none focus-visible:before:ring-2 focus-visible:before:ring-inset focus-visible:before:ring-primary">
        <div className="relative flex w-full min-w-0 flex-col items-start justify-between gap-1.5 sm:flex-row sm:gap-3">
          <strong dir="auto" className="min-w-0 text-[14.5px] font-semibold leading-snug hover:text-primary">{task.title}</strong>
          <div className="flex max-w-full flex-wrap items-center gap-2 sm:max-w-[60%] sm:shrink-0 sm:justify-end">
            {task.reviewPolicy?.enabled && <span className="inline-flex rounded-full bg-muted px-2 py-0.5">
              <TaskReviewStatus policy={task.reviewPolicy} />
            </span>}
            <span className={`inline-flex rounded-full px-2 py-0.5 ${tone}`}><TaskStatus status={status} /></span>
            <UpdatedTime updated={task.updated} now={now} />
          </div>
        </div>
        {preview && <p className={`relative line-clamp-2 w-full text-[13px] leading-normal ${group === 'attention' ? 'text-foreground/90' : 'text-muted-foreground'}`}>
          {preview}
        </p>}
      </Link>
      {/* Same destination, one tab stop. Keep metadata tooltips above the stretched surface. */}
      <Link to={rozTaskLink(task.id)} tabIndex={-1} className="relative flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <span className="max-w-full rounded-md border bg-muted/30 px-1.5 py-0.5 empty:hidden">
          <TaskExecutionLabel provider={task.provider} model={task.model} />
        </span>
        <code dir="auto" title={task.cwd} className="max-w-[min(240px,100%)] truncate text-[11.5px] text-muted-foreground">
          {task.cwd || t('inheritDirectory')}
        </code>
        {next && <span className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-md bg-blue-500/10 px-2 py-1 text-[11.5px] text-blue-700 dark:text-blue-300">
          <Clock aria-hidden size={12} /><span>{t('nextRun')}</span>
          <time title={formatDateTime24(next, i18n.language, { timeZone: zone })}>
            {formatDateTime24(next, i18n.language, { timeZone: zone, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
          </time>
          {task.trackingCron && <bdi dir="ltr">· {task.trackingCron}</bdi>}
        </span>}
      </Link>
      <TaskDependencies task={task} className="max-w-full [&_a]:relative" />
      <TaskActions task={task} />
    </article>
  );
}
