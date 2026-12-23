import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useMatch, useSearchParams } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';

import { useRozTasks } from '@/modules/roz/hooks/useRozTasks';
import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { TaskDetailView } from '@/modules/roz/TaskDetailView';
import { ROZ_TASK_STATES } from '@/shared/constants';
import { formatDateTime24 } from '@/shared/utils';
import { TaskDependencies } from '@/modules/roz/TaskDependencies';
import { TaskReviewStatus, TaskStatus } from '@/modules/roz/TaskStatus';
import {
  ROZ_CONVERSATION_PATH,
  rozReplyLink,
  rozSessionLink,
  rozTaskLink,
  createRozOutputLocationState,
} from '@/modules/roz/utils/rozNavigation';
import { taskDisplayStatus } from '@shared/roz';
import type { RozTask } from '@shared/roz';

function TaskLink({ task }: { task: RozTask }) {
  const { t, i18n } = useTranslation('roz');
  const minutes = Math.max(0, Math.floor((Date.now() - task.updated) / 60000));
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
  const date = new Date(task.updated);
  const live = task.latestReviewSessionId ? task.activeSessionRole === 'executor'
    : task.latestSessionRunState === 'active' && taskDisplayStatus(task) === 'running';
  const preview = (taskDisplayStatus(task) === 'waiting' && task.question) || task.summary || task.requirement;
  return (
    <div>
      <Link
        to={rozTaskLink(task.id)}
        className="group flex items-center gap-3 px-4 py-3.5 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:px-5"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <strong className="min-w-0 break-words text-sm font-semibold">{task.title}</strong>
            <span className="inline-flex items-center gap-2">
              <TaskReviewStatus policy={task.reviewPolicy} />
              <TaskStatus status={taskDisplayStatus(task)} />
            </span>
          </div>
          {preview && <p className="mt-1 line-clamp-2 break-words text-sm text-muted-foreground">{preview}</p>}
          <div className="mt-2 flex min-w-0 items-center gap-3">
            <TaskExecutionLabel provider={task.provider} model={task.model} />
            <code title={task.cwd} dir="auto" className="max-w-[55%] truncate text-xs text-muted-foreground">{task.cwd || t('inheritDirectory')}</code>
          </div>
          <time
            dateTime={date.toISOString()}
            title={formatDateTime24(date, i18n.language)}
            className="mt-1 block text-xs text-muted-foreground"
          >
            {minutes < 60
              ? relative.format(-minutes, 'minute')
              : minutes < 1440
                ? relative.format(-Math.floor(minutes / 60), 'hour')
                : date.toLocaleDateString(i18n.language)}
          </time>
        </div>
        <ChevronRight aria-hidden="true" size={15} className="shrink-0 text-muted-foreground" />
      </Link>
      <TaskDependencies task={task} className="mx-4 mb-3 sm:mx-5" />
      {task.latestSessionId && <Link className="mx-4 mb-3 inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted" to={rozSessionLink(task.latestSessionId)}>
        {live && <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />}
        {t(live ? 'liveSession' : 'viewSession')}
      </Link>}
      {task.latestReviewSessionId && <Link className="mb-3 me-4 inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted" to={rozSessionLink(task.latestReviewSessionId)}>
        {task.activeSessionRole === 'reviewer' && <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />}
        {t('reviewSession')}
      </Link>}
      {taskDisplayStatus(task) === 'waiting' && task.questionEvent && (
        <Link
          className="mx-4 mb-3 inline-block text-sm text-primary hover:underline"
          to={rozReplyLink(task.questionEvent)}
        >
          {t('replyInChat')}
        </Link>
      )}
      {task.status === 'completed' && (task.latestArtifact || task.latestFile) && (
        <Link
          className="mx-4 mb-3 inline-block text-sm text-primary hover:underline"
          to={task.latestArtifact ? rozTaskLink(task.id, task.latestArtifact) : ROZ_CONVERSATION_PATH}
          state={task.latestArtifact || !task.latestFile ? undefined : createRozOutputLocationState(task.latestFile)}
        >
          {t('outputs')}
        </Link>
      )}
    </div>
  );
}

function TaskList({
  tasks,
  showClosed,
  setShowClosed,
}: {
  tasks: RozTask[];
  showClosed?: boolean;
  setShowClosed: (open: boolean) => void;
}) {
  const { t } = useTranslation('roz');
  const groups = { attention: 'attentionTasks', active: 'inProgress', scheduled: 'scheduled', paused: 'paused', closed: 'closedTasks' } as const;
  if (!tasks.length) {
    return (
      <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
        {t('empty')}
      </p>
    );
  }
  return (
    <>
      {(Object.keys(groups) as (keyof typeof groups)[]).map((group) => {
        const rows = tasks.filter((task) => ROZ_TASK_STATES[taskDisplayStatus(task)].group === group);
        if (!rows.length) return null;
        const expanded = group !== 'closed' || (showClosed ?? rows.length === tasks.length);
        const heading = (
          <>
            {t(groups[group])}
            <span className="ml-2 text-xs font-normal tabular-nums text-muted-foreground">{rows.length}</span>
          </>
        );
        return (
          <section key={group} className="space-y-2">
            <h2 className="text-sm font-semibold">
              {group === 'closed' ? (
                <button
                  className="flex items-center py-1"
                  aria-expanded={expanded}
                  onClick={() => setShowClosed(!expanded)}
                >
                  {heading}
                  <ChevronRight aria-hidden="true" size={14} className={expanded ? 'ml-1 rotate-90' : 'ml-1'} />
                </button>
              ) : (
                heading
              )}
            </h2>
            {expanded && (
              <div className="divide-y divide-border/60 overflow-hidden rounded-xl border bg-card">
                {rows.map((task) => (
                  <TaskLink key={task.id} task={task} />
                ))}
              </div>
            )}
          </section>
        );
      })}
    </>
  );
}

/** Rendered by RozPage on the `/roz/tasks` and `/roz/tasks/:id` routes. */
export function RozTasksView() {
  const { t } = useTranslation('roz');
  const id = useMatch('/roz/tasks/:id')?.params.id;
  const [params] = useSearchParams();
  const scope = params.get('view');
  const { tasks, detail, error, loaded, refresh } = useRozTasks(id);
  // Keep the reader's history group open after returning from task details.
  const [showClosed, setShowClosed] = useState<boolean>();

  return (
    <div className="flex-1 overflow-y-auto bg-muted/30">
      <div className={`mx-auto px-4 py-5 sm:px-6 sm:py-7 ${id ? 'max-w-6xl space-y-4 [overflow-wrap:anywhere]' : 'max-w-3xl space-y-5'}`}>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {!loaded ? (
          !error && <p role="status">{t('common:status.loading')}</p>
        ) : id ? (
          detail && <TaskDetailView key={id} detail={detail} refresh={refresh} />
        ) : (
          <TaskList tasks={tasks.filter(task => {
            const status = taskDisplayStatus(task);
            if (scope === 'attention' || scope === 'active') return ROZ_TASK_STATES[status].group === scope;
            if (scope === 'scheduled') return Boolean(task.nextCheck && task.nextCheck > Date.now() && !['stopped', 'completed', 'paused'].includes(task.status));
            return true;
          })} showClosed={showClosed} setShowClosed={setShowClosed} />
        )}
      </div>
    </div>
  );
}
