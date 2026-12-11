import { FolderOpen, SlidersHorizontal, Sparkles, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { ExecutionSettings } from '@/modules/personal-agent/ExecutionSettings';
import { IdentitySettings } from '@/modules/personal-agent/IdentitySettings';
import { useAssistantSettingsDraft } from '@/modules/personal-agent/hooks/useAssistantSettingsDraft';
import { SessionDigestSettings } from '@/modules/personal-agent/SessionDigestSettings';
import { WorkspaceDirectory } from '@/modules/personal-agent/WorkspaceDirectory';
import { Button, Pill, PillBar, SettingsCard, SettingsSection } from '@/shared/ui';
import { cn } from '@/shared/utils';

const SECTIONS = [
  ['identity', 'identityTab', UserRound],
  ['execution', 'executionTab', SlidersHorizontal],
  ['digest', 'digestTitle', Sparkles],
  ['workspace', 'workDirectory', FolderOpen],
] as const;

type Section = typeof SECTIONS[number][0];

function SettingsNavigation({ active, select, changed }: {
  active: Section;
  select: (section: Section) => void;
  changed: Record<Section, boolean>;
}) {
  const { t } = useTranslation('assistant');
  const items = (mobile: boolean) => SECTIONS.map(([section, label, Icon]) => {
    const selected = active === section;
    const content = <>
      <Icon aria-hidden="true" size={mobile ? 14 : 16} className="shrink-0" />
      {t(label)}
      {changed[section] && <span role="img" aria-label={t('unsavedChanges')} className="ms-auto size-1.5 shrink-0 rounded-full bg-primary" />}
    </>;
    const props = {
      'aria-current': selected,
      'aria-label': t(label),
      'aria-description': changed[section] ? t('unsavedChanges') : undefined,
      onClick: () => select(section),
    };
    return mobile ? <Pill key={section} isActive={selected} {...props}>{content}</Pill> : (
      <button key={section} type="button" {...props} className={cn(
        'flex items-center gap-3 rounded-lg px-3 py-2.5 text-start text-sm font-medium transition-colors',
        selected ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
      )}>{content}</button>
    );
  });
  return (
    <>
      <nav aria-label={t('common:navigation.settings')} className="hidden w-56 flex-shrink-0 flex-col gap-1 overflow-y-auto border-r border-border bg-muted/30 p-3 md:flex">
        {items(false)}
      </nav>
      <nav aria-label={t('common:navigation.settings')} className="min-w-0 shrink-0 border-b border-border px-3 py-2 md:hidden">
        <PillBar className="scrollbar-hide w-full overflow-x-auto">{items(true)}</PillBar>
      </nav>
    </>
  );
}

/** Rendered by AssistantPage on `/assistant/settings` to edit execution defaults, personalization, and workspace directory. */
export function AssistantSettings() {
  const { t } = useTranslation('assistant');
  const [params, setParams] = useSearchParams();
  const section = SECTIONS.find(([id]) => id === params.get('section'))?.[0] ?? 'identity';
  const { saved, draft, saving, error, justSaved, changed, dirty, invalidField, edit, discard, submit, toggleSeparateTaskExecutor } = useAssistantSettingsDraft();

  const formError = error || (invalidField && `${t('common:messages.invalidInput')}: ${t(invalidField)}`);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <SettingsNavigation active={section} select={next => setParams(next === 'identity' ? {} : { section: next }, { replace: true })}
        changed={{ identity: changed.name || changed.context, execution: changed.execution, digest: changed.digest, workspace: false }} />
      <div key={section} className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        {section === 'workspace' ? (
          <div className="mx-auto max-w-3xl p-4 md:p-6">
            <SettingsSection title={t('workDirectory')}><SettingsCard><WorkspaceDirectory /></SettingsCard></SettingsSection>
          </div>
        ) : !draft || !saved ? (
          <p role={error ? 'alert' : 'status'} className={cn('p-4 text-sm text-muted-foreground md:p-6', error && 'text-destructive')}>
            {error || t('common:status.loading')}
          </p>
        ) : (
          <form className="flex min-h-full flex-col" onSubmit={event => { event.preventDefault(); void submit(); }}>
            <fieldset disabled={saving} className="mx-auto w-full min-w-0 max-w-3xl flex-1 space-y-7 p-4 md:p-6">
              {section === 'identity' && <IdentitySettings draft={draft} edit={edit} />}
              {section === 'execution' && <ExecutionSettings draft={draft} edit={edit} toggleSeparate={toggleSeparateTaskExecutor} />}
              {section === 'digest' && <SessionDigestSettings value={draft.digest} saved={saved.digest} dirty={changed.digest} change={digest => edit({ digest })} />}
            </fieldset>
            {(dirty || saving || justSaved || error) && (
              <div className="sticky bottom-0 z-10 border-t border-border bg-background/95 backdrop-blur">
                <div className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-3 px-4 py-3 md:px-6">
                  <p role={formError ? 'alert' : 'status'} className={cn('text-sm text-muted-foreground', formError && 'text-destructive')}>
                    {formError || t(saving ? 'saving' : justSaved ? 'common:messages.savedSuccessfully' : 'unsavedChanges')}
                  </p>
                  <div className="ms-auto flex gap-2">
                    <Button type="button" variant="outline" disabled={!dirty || saving} onClick={discard}>{t('discardChanges')}</Button>
                    <Button type="submit" disabled={!dirty || saving || Boolean(invalidField)}>{t(saving ? 'saving' : 'saveSettings')}</Button>
                  </div>
                </div>
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
