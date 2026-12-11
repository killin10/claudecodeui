import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { TaskExecutionLabel } from '@/modules/personal-agent/TaskExecutionLabel';
import { ASSISTANT_TASK_STATUS_KEYS, ASSISTANT_TASK_STATES } from '@/shared/constants';
import { assistantSessionLink, assistantTaskLink } from '@/modules/personal-agent/utils/assistantNavigation';
import { taskDisplayStatus } from '@shared/personal-agent';
import type { AgentTask } from '@shared/personal-agent';

/** AssistantPage keeps currently executing and attention-worthy tasks above the conversation. */
export function ActiveTaskStrip({ tasks }: { tasks: AgentTask[] }) {
  const { t } = useTranslation('assistant');
  if (!tasks.length) return null;
  return (
    <section aria-label={t('inProgress')} className="flex shrink-0 gap-2 overflow-x-auto border-b bg-muted/25 px-3 py-2">
      {tasks.map(task => {
        const status = taskDisplayStatus(task);
        const label = t(ASSISTANT_TASK_STATUS_KEYS[status]);
        return (
          <div key={task.id} className="grid w-64 shrink-0 gap-1 rounded-lg border bg-card px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2">
              <span title={label} aria-label={label} role="img" className={'size-2 shrink-0 rounded-full bg-current ' + ASSISTANT_TASK_STATES[status].color} />
              <strong title={task.title} className="truncate">{task.title}</strong>
            </div>
            <TaskExecutionLabel provider={task.provider} model={task.model} />
            <div className="flex gap-3">
              {task.latestSessionId
                ? <Link className="text-primary hover:underline" to={assistantSessionLink(task.latestSessionId)}>{t('openSession')}</Link>
                : <button disabled className="text-muted-foreground opacity-60">{t('openSession')}</button>}
              <Link className="hover:underline" to={assistantTaskLink(task.id)}>{t('taskDetails')}</Link>
            </div>
          </div>
        );
      })}
    </section>
  );
}
