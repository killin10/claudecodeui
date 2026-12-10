import { FolderOpen, BookOpen, Brain, ContactRound, Save, SlidersHorizontal, UserRound } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { Button } from '@/shared/ui';
import { ExecutionSelect } from '@/modules/personal-agent/ExecutionSelect';
import { WorkspaceDirectory } from '@/modules/personal-agent/WorkspaceDirectory';
import { createClientToken, isCliDefaultSentinel } from '@/shared/utils';
import type { AgentSettings } from '@shared/personal-agent';

const TEXTAREA_STYLE =
  'block w-full min-w-0 resize-y rounded-lg border border-input bg-background p-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-60';

const PERSONAL_FIELDS = [
  { key: 'instructions', icon: BookOpen },
  { key: 'profile', icon: ContactRound },
  { key: 'memory', icon: Brain },
] as const;

function PreferenceSection({
  title,
  description,
  icon: Icon,
  accent,
  children,
}: {
  title: string;
  description?: string;
  icon: LucideIcon;
  accent: string;
  children: ReactNode;
}) {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-center gap-3 border-b border-border bg-muted/30 px-4 py-3 sm:px-5">
        <span className={'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ' + accent}>
          <Icon size={18} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h3 className="text-base font-semibold normal-case text-foreground">{title}</h3>
          {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
        </div>
      </div>
      {children}
    </div>
  );
}

/** Rendered by AssistantPage on `/assistant/settings` to edit execution defaults, personalization, and workspace directory. */
export function AssistantSettings() {
  const { t } = useTranslation('assistant');
  // Compare edits with the last server-confirmed settings, including server normalization.
  const [saved, setSaved] = useState<AgentSettings>();
  // Controlled form draft edited locally before saving back to the server.
  const [draft, setDraft] = useState<AgentSettings>();
  // Disables form controls and prevents duplicate save submissions while a write is in flight.
  const [saving, setSaving] = useState(false);
  // Displays load or save failure messages without discarding the user's draft.
  const [error, setError] = useState('');
  // Shows transient saved confirmation feedback until the user makes another edit.
  const [justSaved, setJustSaved] = useState(false);
  // Retains one idempotency token across retries of the same unsaved draft; rotated on edit or after success.
  const saveTokenRef = useRef<string | null>(null);

  useEffect(() => {
    let active = true;
    void api.personalAgent.settings()
      .then((response) => readApiJson<AgentSettings>(response))
      .then((result) => {
        if (active) {
          setSaved(result);
          setDraft(result);
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, []);

  if (!draft || !saved)
    return error ? (
      <p role="alert" className="text-sm text-destructive">
        {error}
      </p>
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        {t('common:status.loading')}
      </p>
    );

  const normalizeSettingValue = <K extends keyof AgentSettings>(key: K, value: AgentSettings[K]) => (
    key === 'model' && typeof value === 'string' && isCliDefaultSentinel(value) ? '' : value
  );
  const dirty = (Object.keys(saved) as (keyof AgentSettings)[]).some(
    (key) => normalizeSettingValue(key, saved[key]) !== normalizeSettingValue(key, draft[key]),
  );
  function edit(patch: Partial<AgentSettings>) {
    saveTokenRef.current = null;
    setDraft((previous) => previous && { ...previous, ...patch });
    setError('');
    setJustSaved(false);
  }
  async function submit() {
    if (!dirty || saving) return;
    setSaving(true);
    setError('');
    saveTokenRef.current ??= createClientToken();
    try {
      const result = await readApiJson<AgentSettings>(
        await api.personalAgent.saveSettings({
          ...draft,
          requestId: saveTokenRef.current,
        }),
      );
      saveTokenRef.current = null;
      setSaved(result);
      setDraft(result);
      setJustSaved(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="min-w-0 space-y-5">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <fieldset disabled={saving} className="min-w-0 space-y-5">
          <PreferenceSection
            title={t('defaults')}
            description={t('defaultsHint')}
            icon={SlidersHorizontal}
            accent="bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
          >
            <ExecutionSelect value={draft} change={edit} compact={false} />
          </PreferenceSection>
          <PreferenceSection
            title={t('personalization')}
            icon={UserRound}
            accent="bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300"
          >
            <div className="grid grid-cols-1 gap-4 p-4 sm:px-5">
              {PERSONAL_FIELDS.map(({ key, icon: Icon }) => (
                <label key={key} className="min-w-0 space-y-2">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Icon size={16} className="text-muted-foreground" aria-hidden="true" />
                    {t(key)}
                  </span>
                  <textarea
                    className={TEXTAREA_STYLE}
                    rows={3}
                    placeholder={t(key + 'Hint')}
                    value={draft[key]}
                    onChange={(event) => edit({ [key]: event.target.value })}
                  />
                </label>
              ))}
            </div>
          </PreferenceSection>
          <div className="flex flex-wrap items-center justify-end gap-3 pb-2">
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : (
              <p role="status" className="text-sm text-muted-foreground">
                {justSaved && t('common:messages.savedSuccessfully')}
              </p>
            )}
            <Button type="submit" disabled={!dirty || saving}>
              <Save size={16} aria-hidden="true" />
              {saving ? t('saving') : t('saveSettings')}
            </Button>
          </div>
        </fieldset>
      </form>
      <PreferenceSection
        title={t('workDirectory')}
        icon={FolderOpen}
        accent="bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300"
      >
        <WorkspaceDirectory />
      </PreferenceSection>
    </div>
  );
}
