import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { assistantProviders } from '@shared/personal-agent';
import type { AgentSettings } from '@shared/personal-agent';
import { ExecutionSelect } from '@/modules/personal-agent/ExecutionSelect';
import { Input, SettingsCard, SettingsRow, SettingsSection, SettingsToggle } from '@/shared/ui';
import { isCliDefaultSentinel } from '@/shared/utils';

/** Execution and scheduler controls for the personal-agent settings form. */
export function ExecutionSettings({ draft, edit, toggleSeparate }: {
  draft: AgentSettings;
  edit: (patch: Partial<AgentSettings>) => void;
  toggleSeparate: (enabled: boolean) => void;
}) {
  const { t } = useTranslation('assistant');
  const id = useId();
  const mainModel = draft.model && !isCliDefaultSentinel(draft.model) ? draft.model : t('defaultModel');
  return (
    <>
      <SettingsSection title={t('mainDefaults')} description={t('mainDefaultsHint')}>
        <SettingsCard><ExecutionSelect value={draft} change={edit} compact={false} /></SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('taskDefaults')} description={t('taskDefaultsHint')}>
        <SettingsCard divided>
          <SettingsRow label={t('taskExecutorSeparate')}>
            <SettingsToggle ariaLabel={t('taskExecutorSeparate')} checked={Boolean(draft.taskExecution)} onChange={toggleSeparate} />
          </SettingsRow>
          {draft.taskExecution ? (
            <ExecutionSelect value={draft.taskExecution} change={taskExecution => edit({ taskExecution })} compact={false} />
          ) : (
            <p className="bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
              {t('taskExecutorInheritHint', { executor: assistantProviders[draft.provider], model: mainModel })}
            </p>
          )}
          <SettingsRow label={t('parallelTaskLimit')} htmlFor={id}>
            <Input id={id} className="w-24" type="number" min={1} max={Number.MAX_SAFE_INTEGER}
              value={draft.maxConcurrentRuns || ''} onChange={e => edit({ maxConcurrentRuns: Number(e.target.value) })} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('schedulerControl')}>
        <SettingsCard>
          <SettingsRow label={t('pauseScheduling')}>
            <SettingsToggle ariaLabel={t('pauseScheduling')} checked={Boolean(draft.paused)} onChange={paused => edit({ paused })} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
