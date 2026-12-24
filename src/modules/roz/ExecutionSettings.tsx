import { useId } from 'react';
import { useTranslation } from 'react-i18next';

import { DEFAULT_ROZ_AUXILIARY, DIGEST_PROVIDERS, rozProviders } from '@shared/roz';
import type { RozSettings } from '@shared/roz';
import { ExecutionSelect } from '@/modules/roz/ExecutionSelect';
import { Input, SettingsCard, SettingsRow, SettingsSection, SettingsToggle } from '@/shared/ui';
import { isCliDefaultSentinel } from '@/shared/utils';

/** Execution and scheduler controls for the roz settings form. */
export function ExecutionSettings({ draft, edit, toggleSeparate }: {
  draft: RozSettings;
  edit: (patch: Partial<RozSettings>) => void;
  toggleSeparate: (enabled: boolean) => void;
}) {
  const { t } = useTranslation('roz');
  const id = useId();
  // A legacy disabled digest could store an unsupported executor. Let the owner replace it.
  const auxiliary = draft.auxiliary && DIGEST_PROVIDERS.includes(draft.auxiliary.provider)
    ? draft.auxiliary : DEFAULT_ROZ_AUXILIARY;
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
              {t('taskExecutorInheritHint', { executor: rozProviders[draft.provider], model: mainModel })}
            </p>
          )}
          <SettingsRow label={t('parallelTaskLimit')} htmlFor={id}>
            <Input id={id} className="w-24" type="number" min={1} max={Number.MAX_SAFE_INTEGER}
              value={draft.maxConcurrentRuns || ''} onChange={e => edit({ maxConcurrentRuns: Number(e.target.value) })} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('reviewDefaults')} description={t('reviewReadOnly')}>
        <SettingsCard divided>
          <SettingsRow label={t('reviewSeparate')}>
            <SettingsToggle ariaLabel={t('reviewSeparate')} checked={Boolean(draft.reviewExecution)}
              onChange={enabled => edit({ reviewExecution: enabled
                ? { provider: draft.provider, model: draft.model, effort: draft.effort, permissionMode: draft.permissionMode }
                : null })} />
          </SettingsRow>
          {draft.reviewExecution ? (
            <ExecutionSelect value={draft.reviewExecution} change={reviewExecution => edit({ reviewExecution })} compact={false} />
          ) : (
            <p className="bg-muted/30 px-4 py-3 text-sm text-muted-foreground">
              {t('reviewInherit', { executor: rozProviders[draft.provider], model: mainModel })}
            </p>
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('auxiliaryTitle')} description={t('auxiliaryHint')}>
        <SettingsCard>
          <ExecutionSelect compact={false} draftProviders={DIGEST_PROVIDERS}
            value={{ ...auxiliary, permissionMode: 'default' }}
            change={({ provider, model, effort }) => edit({ auxiliary: { provider, model, effort } })} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t('schedulerControl')} description={t('schedulerControlHint')}>
        <SettingsCard>
          <SettingsRow label={t('pauseScheduling')}>
            <SettingsToggle ariaLabel={t('pauseScheduling')} checked={Boolean(draft.paused)} onChange={paused => edit({ paused })} />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
