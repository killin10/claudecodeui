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

/** Used by RozTasksView and TaskDetailView to render one task's status icon and label. */
export function TaskStatus({ status }: { status: RozTaskDisplayStatus }) {
  const { t } = useTranslation('roz');
  const { icon: Icon, color } = ROZ_TASK_STATES[status];
  return (
    <span className={'inline-flex items-center gap-1.5 text-xs font-medium ' + color}>
      <Icon aria-hidden="true" size={14} />
      {t(ROZ_TASK_STATUS_KEYS[status])}
    </span>
  );
}
