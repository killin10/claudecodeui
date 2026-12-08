import { FolderOpen, BookOpen, Brain, ContactRound, Save, SlidersHorizontal, UserRound, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { api, readApiJson } from '@/shared/api';
import { Button, SettingsCard, SettingsRow } from '@/shared/ui';
import { useProviderCapabilities } from '@/shared/hooks/useProviderCapabilities';
import { WorkspaceDirectory } from '@/modules/personal-agent/WorkspaceDirectory';
import { createClientToken } from '@/shared/utils';
import type { ProviderModelsDefinition } from '@/shared/types';
import { assistantProviders, type AgentExecution, type AgentSettings } from '@shared/personal-agent';

const FIELD_STYLE =
  'block w-full min-w-0 rounded-lg border border-input bg-card p-2.5 text-sm text-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-60';

function ExecutionField({
  id,
  label,
  compact,
  children,
}: {
  id: string;
  label: string;
  compact: boolean;
  children: ReactNode;
}) {
  if (compact)
    return (
      <div className="min-w-0 space-y-1">
        <label htmlFor={id}>{label}</label>
        {children}
      </div>
    );
  return (
    <SettingsRow
      label={<label htmlFor={id}>{label}</label>}
      className="flex-col items-stretch gap-2 sm:flex-row sm:items-center"
      controlClassName="min-w-0 sm:w-3/5"
    >
      {children}
    </SettingsRow>
  );
}

/** Used by AssistantSettings and AssistantTasksView to pick an executor, model, effort level, and permission mode. */
export function ExecutionSelect({
  value,
  change,
  compact = true,
}: {
  compact?: boolean;
  value: AgentExecution;
  change: (value: AgentExecution) => void;
}) {
  const { t } = useTranslation('assistant');
  const id = useId();
  const capabilities = useProviderCapabilities();
  const modes = capabilities?.[value.provider]?.permissionModes ?? [];
  // Tracks loaded model catalog and errors tagged by provider so switching providers never flashes stale options.
  const [catalogState, setCatalogState] = useState<{
    provider: AgentExecution['provider'];
    catalog?: ProviderModelsDefinition;
    error: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    void api.personalAgent.models(value.provider)
      .then((response) => readApiJson<ProviderModelsDefinition>(response))
      .then((result) => {
        if (active) setCatalogState({ provider: value.provider, catalog: result, error: '' });
      })
      .catch((err) => {
        if (active) setCatalogState({ provider: value.provider, error: err.message });
      });
    return () => {
      active = false;
    };
  }, [value.provider]);

  const catalog = catalogState?.provider === value.provider ? catalogState.catalog : undefined;
  const error = catalogState?.provider === value.provider ? catalogState.error : '';
  const { provider, model: modelId, effort, permissionMode } = value;
  const selection = { provider, model: modelId, effort, permissionMode };
  const model = catalog?.OPTIONS.find((item) => item.value === (value.model || catalog.DEFAULT));
  const efforts = model?.effort?.values.filter((level) => level.value !== 'default') ?? [];
  return (
    <div className={compact ? 'grid gap-3 text-sm sm:grid-cols-2' : 'divide-y divide-border'}>
      <ExecutionField id={id + 'provider'} label={t('executor')} compact={compact}>
        <select
          id={id + 'provider'}
          className={FIELD_STYLE}
          value={value.provider}
          onChange={(event) => {
            const nextProvider = event.target.value as AgentExecution['provider'];
            change({
              provider: nextProvider,
              permissionMode: capabilities?.[nextProvider]?.defaultPermissionMode ?? 'default',
              model: '',
              effort: '',
            });
          }}
        >
          {Object.entries(assistantProviders).map(([providerId, label]) => (
            <option key={providerId} value={providerId}>
              {label}
            </option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'model'} label={t('model')} compact={compact}>
        <select
          id={id + 'model'}
          className={FIELD_STYLE}
          disabled={!catalog}
          value={value.model}
          onChange={(event) => change({ ...selection, model: event.target.value, effort: '' })}
        >
          <option value="">
            {catalog ? t('executorDefault', { model: catalog.DEFAULT }) : error ? t('noModels') : t('loadingModels')}
          </option>
          {value.model && !catalog?.OPTIONS.some((item) => item.value === value.model) && (
            <option>{value.model}</option>
          )}
          {catalog?.OPTIONS.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label || item.value}
            </option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'effort'} label={t('effort')} compact={compact}>
        <select
          id={id + 'effort'}
          className={FIELD_STYLE}
          disabled={!efforts.length}
          value={value.effort}
          onChange={(event) =>
            change({ ...selection, effort: event.target.value })
          }
        >
          <option value="">{t('modelDefault')}</option>
          {value.effort && !efforts.some((level) => level.value === value.effort) && (
            <option>{value.effort}</option>
          )}
          {efforts.map((level) => (
            <option key={level.value} value={level.value}>{level.value}</option>
          ))}
        </select>
      </ExecutionField>
      <ExecutionField id={id + 'mode'} label={t('chat:codex.permissionMode')} compact={compact}>
        <select
          id={id + 'mode'}
          className={FIELD_STYLE}
          disabled={!modes.length}
          value={value.permissionMode}
          onChange={(event) => change({ ...selection, permissionMode: event.target.value })}
        >
          {(modes.length ? modes : [value.permissionMode]).map((mode) => (
            <option key={mode} value={mode}>{t('chat:codex.modes.' + mode)}</option>
          ))}
        </select>
      </ExecutionField>
      {error && (
        <span className="block p-3 text-sm text-destructive" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

const PERSONAL_FIELDS = [
  { key: 'instructions', icon: BookOpen },
  { key: 'profile', icon: ContactRound },
  { key: 'memory', icon: Brain },
] as const;

function PreferenceSection({ title, description, icon: Icon, accent, children }: {
  title: string;
  description?: string;
  icon: LucideIcon;
  accent: string;
  children: ReactNode;
}) {
  return (
    <SettingsCard className="overflow-hidden bg-card">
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
    </SettingsCard>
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

  const dirty = (Object.keys(saved) as (keyof AgentSettings)[]).some((key) => saved[key] !== draft[key]);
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
          <PreferenceSection title={t('defaults')} description={t('defaultsHint')} icon={SlidersHorizontal}
            accent="bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300">
            <ExecutionSelect value={draft} change={edit} compact={false} />
          </PreferenceSection>
          <PreferenceSection title={t('personalization')} icon={UserRound}
            accent="bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300">
            <div className="grid grid-cols-1 gap-4 p-4 sm:px-5">
              {PERSONAL_FIELDS.map(({ key, icon: Icon }) => (
                <label key={key} className="min-w-0 space-y-2">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <Icon size={16} className="text-muted-foreground" aria-hidden="true" />
                    {t(key)}
                  </span>
                  <textarea
                    className={FIELD_STYLE + ' resize-y bg-background placeholder:text-muted-foreground'}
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
      <PreferenceSection title={t('workDirectory')} icon={FolderOpen} accent="bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
        <WorkspaceDirectory />
      </PreferenceSection>
    </div>
  );
}
