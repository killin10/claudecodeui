import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import type { Project } from '@/shared/types';
import { Badge } from '@/shared/ui';

/** Directory choices for SessionDigestSettings, including saved paths that no longer exist. */
export function DigestProjectRules({ excluded, change }: { excluded: string[]; change: (paths: string[]) => void }) {
  const { t } = useTranslation('roz');
  const titleId = useId();
  // Distinguish a pending request from an empty project list.
  const [paths, setPaths] = useState<string[]>();
  // A project fetch failure must not hide the owner's saved rules.
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const projects = await readApiJson<Project[]>(await api.projects());
        if (active) setPaths(projects.map(p => p.fullPath || p.path).filter((p): p is string => !!p));
      } catch (err) {
        if (active) setError((err as Error).message);
      }
    }
    void load();
    return () => { active = false; };
  }, []);

  // Keep the current row under the pointer when its checkbox changes.
  const choices = [...new Set([...(paths ?? []), ...excluded])];
  return (
    <div role="group" aria-labelledby={titleId} className="min-w-0 space-y-3 p-4 text-sm">
      <div className="flex items-center justify-between gap-2">
        <span id={titleId} className="font-medium">{t('digestExcludeProjects')}</span>
        <Badge variant="secondary" className="shrink-0 tabular-nums">{excluded.length}</Badge>
      </div>
      {error && <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">{error}</p>}
      {choices.length > 0 ? (
        <div className="max-h-56 divide-y divide-border overflow-y-auto rounded-lg border border-input bg-card">
          {choices.map(path => (
            <label key={path} className="flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors focus-within:bg-muted/30 hover:bg-muted/50">
              <input type="checkbox" aria-label={path} checked={excluded.includes(path)}
                className="mt-0.5 size-4 shrink-0 cursor-pointer rounded border-input accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
                onChange={event => change(event.target.checked ? [...excluded, path] : excluded.filter(p => p !== path))} />
              <span className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
                <bdi className="block font-medium">{path.split(/[\\/]/).filter(Boolean).at(-1) || path}</bdi>
                <bdi dir="ltr" className="block font-mono text-xs leading-5 text-muted-foreground">{path}</bdi>
              </span>
            </label>
          ))}
        </div>
      ) : !error && <p className="text-sm text-muted-foreground">{t(paths ? 'digestNoProjects' : 'common:status.loading')}</p>}
    </div>
  );
}
