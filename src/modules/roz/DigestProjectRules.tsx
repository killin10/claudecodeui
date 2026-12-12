import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, readApiJson } from '@/shared/api';
import type { Project } from '@/shared/types';

/** Directory choices for SessionDigestSettings. Saved paths stay removable even after a project disappears. */
export function DigestProjectRules({excluded, change}: {excluded: string[]; change: (paths: string[]) => void}) {
  const { t } = useTranslation('roz');
  // The list of known projects is independent of the unsaved rule selection.
  const [paths, setPaths] = useState<string[]>([]);
  // A project fetch failure must not hide the owner's saved rules.
  const [error,setError] = useState('');
  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const projects = await readApiJson<Project[]>(await api.projects());
        if (active) setPaths(projects.map(p => p.fullPath || p.path).filter((p): p is string => !!p));
      } catch (err) { if (active) setError((err as Error).message); }
    }
    void load();
    return () => { active = false; };
  }, []);
  return <fieldset className="min-w-0 p-4 text-sm">
    <legend className="font-medium">{t('digestExcludeProjects')}</legend>
    {error && <p role="alert">{error}</p>}
    <div className="max-h-48 space-y-1 overflow-y-auto">
      {[...new Set([...excluded,...paths])].map(path => <label key={path} className="flex items-start gap-2 break-all">
        <input type="checkbox" checked={excluded.includes(path)} onChange={e => change(e.target.checked
          ? [...excluded,path] : excluded.filter(p => p !== path))} />{path}
      </label>)}
    </div>
  </fieldset>;
}
