import { useTranslation } from 'react-i18next';

import { ROZ_TASK_STATES, ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import type { RozTask, RozTaskDisplayStatus } from '@shared/roz';

/** List, detail, node preview and inspector show the current budget independently of historical review links. */
export function TaskReviewStatus({ policy }: { policy: RozTask['reviewPolicy'] }) {
  const { t } = useTranslation('roz');
  if (!policy?.enabled) return null;
  return <span className="shrink-0 text-xs text-muted-foreground" title={policy.focus}>
    {t('reviewerRole')} {policy.round}/{policy.maxRounds}
  </span>;
}

/** Roz task views show the full status. Session headers keep the icon and accessible label in narrow panes. */
export function TaskStatus({ status, compact }: { status: RozTaskDisplayStatus; compact?: boolean }) {
  const { t } = useTranslation('roz');
  const { icon: Icon, color } = ROZ_TASK_STATES[status];
  const label = t(ROZ_TASK_STATUS_KEYS[status]);
  const badge = compact ? 'min-w-6 rounded-full border bg-muted/35 px-1 py-0.5 ' : '';
  return (
    <span title={compact ? label : undefined} className={'inline-flex items-center gap-1.5 text-xs font-medium ' + badge + color}>
      <Icon aria-hidden="true" size={14} className={compact ? 'shrink-0' : undefined} />
      {compact ? <span className="truncate [@container(max-width:24rem)]:sr-only">{label}</span> : label}
    </span>
  );
}
