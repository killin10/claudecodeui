import { Columns2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { TaskReviewStatus } from '@/modules/roz/TaskStatus';
import { TaskExecutionLabel } from '@/modules/roz/TaskExecutionLabel';
import { ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import { rozTaskLink } from '@/modules/roz/utils/rozNavigation';
import { useRozWorkspace } from '@/modules/roz/context/RozWorkspaceContext';
import { taskDisplayStatus } from '@shared/roz';
import type { RozTask, RozTaskDisplayStatus } from '@shared/roz';

function stripDotTone(status: RozTaskDisplayStatus): string {
  if (status === 'waiting') return 'bg-amber-500';
  if (status === 'failed' || status === 'interrupted') return 'bg-destructive';
  if (status === 'running') return 'bg-teal-600/80 motion-safe:animate-pulse dark:bg-teal-400/85';
  return 'bg-muted-foreground/60';
}

function stripStatusTone(status: RozTaskDisplayStatus): string {
  if (status === 'waiting') return 'text-amber-700 dark:text-amber-300';
  if (status === 'failed' || status === 'interrupted') return 'text-destructive';
  return 'text-muted-foreground';
}

/** RozPage keeps executing and attention-worthy tasks within one scrollable line. */
export function ActiveTaskStrip({ tasks }: { tasks: RozTask[] }) {
  const { t } = useTranslation('roz');
  const workspace = useRozWorkspace();
  if (!tasks.length) return null;
  const selected = workspace?.selected;
  const rows = tasks.map(task => ({ task, target: workspace?.observation?.target(task.id) }));
  const first = rows.find(row => row.target?.open)?.target?.open;
  return (
    <section aria-label={t('inProgress')} className="flex h-10 shrink-0 items-center gap-2 border-b bg-muted/30 px-3 text-xs">
      <span className="hidden shrink-0 font-medium text-muted-foreground xl:inline">{t('activeTasksLabel')}</span>
      <div className="scrollbar-hide flex min-w-0 flex-1 gap-2 overflow-x-auto">
        {rows.map(({ task, target }) => {
          const status = taskDisplayStatus(task);
          const active = Boolean(target?.selected);
          const isAttention = status === 'waiting' || status === 'failed' || status === 'interrupted';
          const style = 'inline-flex h-7 max-w-96 shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-2.5 transition-colors ' +
            (active
              ? 'border-teal-600/40 bg-teal-600/[0.08] text-foreground dark:border-teal-400/40 dark:bg-teal-400/10'
              : isAttention
                ? 'border-amber-500/35 bg-card hover:border-amber-500/55'
                : 'border-border/80 bg-card hover:border-teal-600/30 dark:hover:border-teal-400/30');
          const label = <>
            <span aria-hidden className={'size-1.5 shrink-0 rounded-full ' + stripDotTone(status)} />
            <strong title={task.title} className="max-w-40 truncate font-medium text-foreground">{task.title}</strong>
            <TaskExecutionLabel provider={task.provider} model={task.model} />
            <TaskReviewStatus policy={task.reviewPolicy} />
            <span className={'shrink-0 text-[11px] ' + stripStatusTone(status)}>{t(ROZ_TASK_STATUS_KEYS[status])}</span>
          </>;
          return target?.open
            ? <button key={task.id} type="button" aria-pressed={active} className={style} onClick={target.open}>{label}</button>
            : <Link key={task.id} className={style} to={target?.href ?? rozTaskLink(task.id)}>{label}</Link>;
        })}
      </div>
      {workspace?.observation?.enabled && <button type="button" aria-pressed={Boolean(selected)} disabled={!selected && !first}
        className={'inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 transition-colors disabled:opacity-50 ' +
          (selected
            ? 'border-teal-600/35 bg-teal-600/[0.08] text-teal-700 dark:border-teal-400/35 dark:bg-teal-400/12 dark:text-teal-300'
            : 'border-border/80 bg-card text-muted-foreground hover:bg-muted/60 hover:text-foreground')}
        onClick={selected ? workspace.close : first}>
        <Columns2 size={13} />{t(selected ? 'splitOn' : 'splitOff')}
      </button>}
    </section>
  );
}
