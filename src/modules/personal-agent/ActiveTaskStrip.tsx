import { Columns2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { TaskExecutionLabel } from '@/modules/personal-agent/TaskExecutionLabel';
import { ASSISTANT_TASK_STATUS_KEYS, ASSISTANT_TASK_STATES } from '@/shared/constants';
import { assistantSessionLink, assistantTaskLink } from '@/modules/personal-agent/utils/assistantNavigation';
import { taskDisplayStatus } from '@shared/personal-agent';
import type { AgentTask } from '@shared/personal-agent';

/** AssistantPage keeps executing and attention-worthy tasks within one scrollable line. */
export function ActiveTaskStrip({ tasks, selected, onObserve, onClose }: {
  tasks: AgentTask[]; selected?: string | null; onObserve?: (id: string) => void; onClose?: () => void;
}) {
  const { t } = useTranslation('assistant');
  if (!tasks.length) return null;
  const first = tasks.find(task => task.latestSessionId)?.latestSessionId;
  return (
    <section aria-label={t('inProgress')} className="flex h-10 shrink-0 items-center gap-2 border-b bg-muted/30 px-3 text-xs">
      <span className="hidden shrink-0 font-medium text-muted-foreground xl:inline">{t('activeTasksLabel')}</span>
      <div className="scrollbar-hide flex min-w-0 flex-1 gap-2 overflow-x-auto">
        {tasks.map(task => {
          const status = taskDisplayStatus(task);
          const id = task.latestSessionId;
          const active = Boolean(id && id === selected);
          const style = 'inline-flex h-7 max-w-96 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-2.5 hover:border-primary/55 ' +
            (active ? 'border-primary/55 bg-primary/10 text-primary' : 'bg-card');
          const label = <>
            <span aria-hidden className={'size-2 shrink-0 rounded-full bg-current ' + ASSISTANT_TASK_STATES[status].color} />
            <strong title={task.title} className="max-w-40 truncate">{task.title}</strong>
            <TaskExecutionLabel provider={task.provider} model={task.model} />
            <span className={'shrink-0 text-[11px] ' + ASSISTANT_TASK_STATES[status].color}>{t(ASSISTANT_TASK_STATUS_KEYS[status])}</span>
          </>;
          return id && onObserve
            ? <button key={task.id} type="button" aria-pressed={active} className={style} onClick={() => onObserve(id)}>{label}</button>
            : <Link key={task.id} className={style} to={id ? assistantSessionLink(id) : assistantTaskLink(task.id)}>{label}</Link>;
        })}
      </div>
      {onObserve && <button type="button" aria-pressed={Boolean(selected)} disabled={!selected && !first}
        className="inline-flex shrink-0 items-center gap-1 rounded border bg-card px-2 py-1 text-primary disabled:opacity-50"
        onClick={() => selected ? onClose?.() : first && onObserve(first)}>
        <Columns2 size={13} />{t(selected ? 'splitOn' : 'splitOff')}
      </button>}
    </section>
  );
}
