import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useMatch } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';

import { useAssistantTasks } from '@/modules/personal-agent/hooks/useAssistantTasks';
import {
  TASK_STATES,
  TaskDetailView,
  TaskStatus,
} from '@/modules/personal-agent/TaskDetailView';
import {
  ASSISTANT_CONVERSATION_PATH,
  assistantReplyLink,
  assistantTaskLink,
  createAssistantOutputLocationState,
} from '@/modules/personal-agent/utils/assistantNavigation';
import { taskDisplayStatus } from '@shared/personal-agent';
import type { AgentTask } from '@shared/personal-agent';

function TaskLink({ task }: { task: AgentTask }) {
  const { t, i18n } = useTranslation('assistant');
  const minutes = Math.max(0, Math.floor((Date.now() - task.updated) / 60000));
  const relative = new Intl.RelativeTimeFormat(i18n.language, { numeric: 'auto' });
  const date = new Date(task.updated);
  const preview = (taskDisplayStatus(task) === 'waiting' && task.question) || task.summary || task.requirement;
  return (
    <div>
      <Link
        to={assistantTaskLink(task.id)}
        className="group flex items-center gap-3 px-4 py-3.5 hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary sm:px-5"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <strong className="min-w-0 break-words text-sm font-semibold">{task.title}</strong>
            <TaskStatus task={task} />
          </div>
          {preview && <p className="mt-1 line-clamp-2 break-words text-sm text-muted-foreground">{preview}</p>}
          <time
            dateTime={date.toISOString()}
            title={date.toLocaleString(i18n.language)}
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
      {taskDisplayStatus(task) === 'waiting' && task.questionEvent && (
        <Link
          className="mx-4 mb-3 inline-block text-sm text-primary hover:underline"
          to={assistantReplyLink(task.questionEvent)}
        >
          {t('replyInChat')}
        </Link>
      )}
      {task.status === 'completed' && (task.latestArtifact || task.latestFile) && (
        <Link
          className="mx-4 mb-3 inline-block text-sm text-primary hover:underline"
          to={task.latestArtifact ? assistantTaskLink(task.id, task.latestArtifact) : ASSISTANT_CONVERSATION_PATH}
          state={task.latestArtifact || !task.latestFile ? undefined : createAssistantOutputLocationState(task.latestFile)}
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
  tasks: AgentTask[];
  showClosed?: boolean;
  setShowClosed: (open: boolean) => void;
}) {
  const { t } = useTranslation('assistant');
  const groups = { attention: 'attentionTasks', active: 'inProgress', closed: 'closedTasks' } as const;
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
        const rows = tasks.filter((task) => TASK_STATES[taskDisplayStatus(task)].group === group);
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

/** Rendered by AssistantPage on the `/assistant/tasks` and `/assistant/tasks/:id` routes. */
export function AssistantTasksView() {
  const { t } = useTranslation('assistant');
  const id = useMatch('/assistant/tasks/:id')?.params.id;
  const { tasks, detail, error, loaded, refresh } = useAssistantTasks(id);
  // Keep the reader's history group open after returning from task details.
  const [showClosed, setShowClosed] = useState<boolean>();

  return (
    <div className="flex-1 overflow-y-auto bg-muted/30">
      <div className="mx-auto max-w-3xl space-y-5 px-4 py-5 sm:px-6 sm:py-7">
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
          <TaskList tasks={tasks} showClosed={showClosed} setShowClosed={setShowClosed} />
        )}
      </div>
    </div>
  );
}
