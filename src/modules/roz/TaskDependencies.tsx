import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { CircleAlert, CircleCheck, CircleDashed } from 'lucide-react';

import { rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { ROZ_TASK_STATES, ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import type { RozTaskListItem } from '@shared/roz';

/** TaskListRow shows compact progress; TaskDashboard always exposes the full list of parents. */
export function TaskDependencies({ task, className = '', compact = false }: {
  task: RozTaskListItem; className?: string; compact?: boolean;
}) {
  const { t } = useTranslation('roz');
  // Let the reader inspect longer joins without leaving the list.
  const [expanded, setExpanded] = useState(false);
  const ids = task.dependsOn;
  if (!ids?.length) return null;
  const parents = new Map(task.dependencies?.map(row => [row.id, row]));
  const done = ids.filter(id => parents.get(id)?.status === 'completed').length;
  const waiting = task.status === 'queued' && done < ids.length;
  return (
    <div className={`flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground ${className}`}>
      {compact ? (
        <span className="font-medium text-foreground">{t(waiting ? 'waitingForDeps' : 'dependsOn')} {done}/{ids.length}</span>
      ) : <span>{t('dependsOn')}</span>}
      {ids.slice(0, compact && !expanded ? 3 : ids.length).map(id => {
        const parent = parents.get(id);
        if (!parent) return <span key={id} className={compact ? 'before:me-2 before:content-["·"]' : 'rounded-full border px-2 py-1'}>
          {t('deletedTask')}
        </span>;
        const label = `${parent.title} · ${t(ROZ_TASK_STATUS_KEYS[parent.status])}`;
        const blocked = ['failed', 'stopped', 'interrupted'].includes(parent.status);
        const Icon = blocked ? CircleAlert : parent.status === 'completed' ? CircleCheck : CircleDashed;
        return (
          <Link key={id} to={rozTaskLink(id)} aria-label={label} title={label}
            className={`inline-flex max-w-full items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-primary ${compact
              ? 'relative before:me-1 before:content-["·"] hover:text-primary'
              : 'rounded-full border bg-card px-2 py-1 text-foreground hover:bg-muted'}`}>
            {compact ? (
              <Icon aria-hidden size={13} className={`shrink-0 rounded-full ${blocked ? 'text-destructive' : ROZ_TASK_STATES[parent.status].color}`} />
            ) : <span aria-hidden className={`size-2 shrink-0 rounded-full bg-current ${ROZ_TASK_STATES[parent.status].color}`} />}
            <span dir="auto" className={compact ? 'max-w-32 truncate' : 'max-w-56 truncate'}>{parent.title}</span>
          </Link>
        );
      })}
      {compact && ids.length > 3 && <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
        className="relative px-1 font-medium text-blue-700 hover:underline dark:text-blue-300">
        {expanded ? t('collapseDelivery') : '+' + (ids.length - 3)}
      </button>}
    </div>
  );
}
