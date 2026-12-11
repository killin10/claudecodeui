import { useTranslation } from 'react-i18next';

import { ASSISTANT_TASK_STATES, ASSISTANT_TASK_STATUS_KEYS } from '@/shared/constants';
import type { AgentTaskDisplayStatus } from '@shared/personal-agent';

/** Used by AssistantTasksView and TaskDetailView to render one task's status icon and label. */
export function TaskStatus({ status }: { status: AgentTaskDisplayStatus }) {
  const { t } = useTranslation('assistant');
  const { icon: Icon, color } = ASSISTANT_TASK_STATES[status];
  return (
    <span className={'inline-flex items-center gap-1.5 text-xs font-medium ' + color}>
      <Icon aria-hidden="true" size={14} />
      {t(ASSISTANT_TASK_STATUS_KEYS[status])}
    </span>
  );
}
