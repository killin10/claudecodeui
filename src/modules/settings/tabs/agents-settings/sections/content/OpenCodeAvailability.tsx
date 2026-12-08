import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOpenCodeAvailability } from '@/modules/settings/hooks/useOpenCodeAvailability';
import type { AgentSettingsProject } from '@/shared/types';
import { Button } from '@/shared/ui';

/** Rendered by `AccountContent` to check native model availability separately from saved account credentials. */
export function OpenCodeAvailability({ projects }: { projects: AgentSettingsProject[] }) {
  const { t } = useTranslation('settings');
  // Availability belongs to the directory selected in this account panel.
  const [directory, setDirectory] = useState('');
  const { state, retry } = useOpenCodeAvailability(directory);
  const errorText = state.phase === 'error'
    ? (state.message || t('opencodeAvailability.failed', 'Could not check project models. Retry the check.'))
    : '';
  return (
    <section className="space-y-2 rounded border p-3">
      <h4 className="text-sm font-medium">{t('opencodeAvailability.title', 'Project model availability')}</h4>
      <select aria-label={t('opencodeAvailability.project', 'Check project')} value={directory}
        onChange={(event) => setDirectory(event.target.value)} className="w-full rounded border bg-background p-2 text-sm">
        <option value="">{t('opencodePermissions.home', 'Home directory')}</option>
        {projects.map((project) => (
          <option key={project.fullPath || project.path || project.name} value={project.fullPath || project.path}>
            {project.displayName || project.name}
          </option>
        ))}
      </select>
      <p role={state.phase === 'error' ? 'alert' : 'status'} className="text-sm">
        {state.phase === 'loading'
          ? t('opencodeAvailability.checking', 'Checking project models…')
          : state.phase === 'error'
            ? errorText
            : state.count > 0
              ? t('opencodeAvailability.available', '{{count}} models available', { count: state.count })
              : t('opencodeAvailability.empty', 'No models available in this project.')}
      </p>
      <p className="text-xs text-muted-foreground">{t('opencodeAvailability.description', 'Uses the project’s native OpenCode configuration, including custom providers and environment credentials. Model availability does not verify a request to the model provider.')}</p>
      <Button variant="outline" size="sm" disabled={state.phase === 'loading'} onClick={retry}>
        {t('opencodePermissions.reload', 'Reload')}
      </Button>
    </section>
  );
}
