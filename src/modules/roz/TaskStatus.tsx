import { useTranslation } from 'react-i18next';

import { ROZ_TASK_STATES, ROZ_TASK_STATUS_KEYS } from '@/shared/constants';
import type { RozTaskDisplayStatus } from '@shared/roz';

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
