import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { ROZ_TASK_STATES, ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import type { RozTask } from '@shared/roz';

/** RozTasksView and TaskDetailView link accessible parents without fetching each task separately. */
export function TaskDependencies({ task, className = '' }: { task: RozTask; className?: string }) {
  const { t } = useTranslation('roz');
  if (!task.dependsOn?.length) return null;
  return (
    <div className={`flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground ${className}`}>
      <span>{t('dependsOn')}</span>
      {task.dependsOn.map(id => {
        const parent = task.dependencies?.find(row => row.id === id);
        if (!parent) return <span key={id} className="rounded-full border px-2 py-1">{t('deletedTask')}</span>;
        const label = `${parent.title} · ${t(ROZ_TASK_STATUS_KEYS[parent.status])}`;
        return (
          <Link key={id} to={rozTaskLink(id)} aria-label={label} title={label}
            className="inline-flex max-w-full items-center gap-1.5 rounded-full border bg-card px-2 py-1 text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary">
            <span aria-hidden className={`size-2 shrink-0 rounded-full bg-current ${ROZ_TASK_STATES[parent.status].color}`} />
            <span dir="auto" className="max-w-56 truncate">{parent.title}</span>
          </Link>
        );
      })}
    </div>
  );
}
