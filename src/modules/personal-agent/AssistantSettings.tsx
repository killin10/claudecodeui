import { BookOpen, Brain, ContactRound, FolderOpen, ListTodo, Save, SlidersHorizontal, UserRound } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { Button } from '@/shared/ui';
import { applySavedAssistantName } from '@/modules/personal-agent/hooks/useAssistantOverview';
import { ExecutionSelect } from '@/modules/personal-agent/ExecutionSelect';
import { SessionDigestSettings } from '@/modules/personal-agent/SessionDigestSettings';
import { WorkspaceDirectory } from '@/modules/personal-agent/WorkspaceDirectory';
import { createClientToken, isCliDefaultSentinel } from '@/shared/utils';
import { assistantProviders } from '@shared/personal-agent';
import type { AgentExecution, AgentSettings } from '@shared/personal-agent';

const TEXTAREA_STYLE =
  'block w-full min-w-0 resize-y rounded-lg border border-input bg-background p-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-60';

const PERSONAL_FIELDS = [
  { key: 'instructions', icon: BookOpen },
  { key: 'profile', icon: ContactRound },
  { key: 'memory', icon: Brain },
] as const;

function normalizeExecutionModel(model: string): string {
  return isCliDefaultSentinel(model) ? '' : model;
}

function executionsEqual(
  left: AgentExecution | null | undefined,
  right: AgentExecution | null | undefined,
): boolean {
  if (!left && !right) return true;
  if (!left || !right) return false;
  return (
    left.provider === right.provider
    && normalizeExecutionModel(left.model) === normalizeExecutionModel(right.model)
    && left.effort === right.effort
    && left.permissionMode === right.permissionMode
  );
}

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
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex items-center gap-3 border-b border-border bg-muted/30 px-4 py-3 sm:px-5">
        <span className={'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ' + accent}>
          <Icon size={18} aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h3 id={headingId} className="text-base font-semibold normal-case text-foreground">{title}</h3>
          {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
        </div>
      </div>
      {children}
    </section>
  );
}

/** Rendered by AssistantPage on `/assistant/settings` to edit execution defaults, personalization, and workspace directory. */
export function AssistantSettings() {
  const { t } = useTranslation('assistant');
  const taskToggleId = useId();
  const nameId = useId();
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
  // Preserves unsaved task-executor edits if the user toggles inheritance off and back on before saving.
  const lastTaskExecutionRef = useRef<AgentExecution | null>(null);

  useEffect(() => {
    let active = true;
    void api.personalAgent.settings()
      .then((response) => readApiJson<AgentSettings>(response))
      .then((result) => {
        if (active) {
          lastTaskExecutionRef.current = result.taskExecution ?? null;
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

  const nameChanged = (saved.name ?? '') !== (draft.name ?? '');
  const otherSettingsChanged =
    !executionsEqual(saved, draft)
    || !executionsEqual(saved.taskExecution ?? null, draft.taskExecution ?? null)
    || JSON.stringify(saved.digest) !== JSON.stringify(draft.digest)
    || saved.instructions !== draft.instructions
    || saved.profile !== draft.profile
    || saved.memory !== draft.memory
    || saved.paused !== draft.paused
    || saved.dailyRunLimit !== draft.dailyRunLimit
    || saved.maxConcurrentRuns !== draft.maxConcurrentRuns;

  const dirty = nameChanged || otherSettingsChanged;

  function edit(patch: Partial<AgentSettings>) {
    saveTokenRef.current = null;
    setDraft((previous) => previous && { ...previous, ...patch });
    setError('');
    setJustSaved(false);
  }

  const hasSeparateTaskExecutor = Boolean(draft.taskExecution);
  const mainModelSummary = draft.model && !isCliDefaultSentinel(draft.model)
    ? draft.model
    : t('defaultModel');

  function toggleSeparateTaskExecutor(enabled: boolean) {
    if (!draft) return;
    if (!enabled) {
      if (draft.taskExecution) {
        lastTaskExecutionRef.current = draft.taskExecution;
      }
      edit({ taskExecution: null });
      return;
    }
    const seed: AgentExecution = lastTaskExecutionRef.current ?? {
      provider: draft.provider,
      model: draft.model,
      effort: draft.effort,
      permissionMode: draft.permissionMode,
    };
    lastTaskExecutionRef.current = seed;
    edit({ taskExecution: seed });
  }

  async function submit() {
    if (!dirty || saving || !draft) return;
    setSaving(true);
    setError('');
    saveTokenRef.current ??= createClientToken();
    try {
      const payload: Record<string, unknown> = otherSettingsChanged ? { ...draft } : {};
      payload.requestId = saveTokenRef.current;
      if (nameChanged) payload.name = draft.name;
      else delete payload.name;
      if (draft.maxConcurrentRuns === saved?.maxConcurrentRuns) delete payload.maxConcurrentRuns;
      if (otherSettingsChanged && (draft.taskExecution !== undefined || saved?.taskExecution !== undefined)) {
        payload.taskExecution = draft.taskExecution ?? null;
      }
      const result = await readApiJson<AgentSettings>(
        await api.personalAgent.saveSettings(payload),
      );
      saveTokenRef.current = null;
      lastTaskExecutionRef.current = result.taskExecution ?? null;
      applySavedAssistantName(result.name ?? '');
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
            title={t('mainDefaults')}
            description={t('mainDefaultsHint')}
            icon={SlidersHorizontal}
            accent="bg-blue-100 text-blue-700 dark:bg-blue-900/40 dark:text-blue-300"
          >
            <div className="space-y-1 border-b border-border px-4 py-3 sm:px-5">
              <label htmlFor={nameId} className="text-sm font-medium">{t('name')}</label>
              <input
                id={nameId}
                type="text"
                className="block w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                aria-describedby={nameId + '-hint'}
                placeholder={t('title')}
                value={draft.name ?? ''}
                onChange={(event) => edit({ name: event.target.value })}
              />
              <p id={nameId + '-hint'} className="text-xs text-muted-foreground">{t('nameHint')}</p>
            </div>
            <ExecutionSelect value={draft} change={edit} compact={false} />
          </PreferenceSection>
          <PreferenceSection
            title={t('taskDefaults')}
            description={t('taskDefaultsHint')}
            icon={ListTodo}
            accent="bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300"
          >
            <div className="divide-y divide-border">
              <div className="flex items-center justify-between gap-4 px-4 py-3 sm:px-5">
                <label htmlFor={taskToggleId} className="cursor-pointer text-sm font-medium text-foreground">
                  {t('taskExecutorSeparate')}
                </label>
                <input
                  id={taskToggleId}
                  type="checkbox"
                  role="switch"
                  aria-checked={hasSeparateTaskExecutor}
                  checked={hasSeparateTaskExecutor}
                  onChange={(event) => toggleSeparateTaskExecutor(event.target.checked)}
                  className="h-4 w-4 cursor-pointer rounded border-input accent-primary"
                />
              </div>
              <label className="flex items-center justify-between gap-4 px-4 py-3 text-sm font-medium sm:px-5">
                {t('parallelTaskLimit')}
                <input
                  type="number"
                  min={1}
                  step={1}
                  max={Number.MAX_SAFE_INTEGER}
                  value={draft.maxConcurrentRuns || ''}
                  onChange={(event) => edit({ maxConcurrentRuns: Number(event.target.value) })}
                  className="w-24 rounded-md border border-input bg-background px-2 py-1"
                />
              </label>
              {draft.taskExecution ? (
                <ExecutionSelect
                  value={draft.taskExecution}
                  change={(next) => {
                    lastTaskExecutionRef.current = next;
                    edit({ taskExecution: next });
                  }}
                  compact={false}
                />
              ) : (
                <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">
                  {t('taskExecutorInheritHint', {
                    executor: assistantProviders[draft.provider],
                    model: mainModelSummary,
                  })}
                </p>
              )}
            </div>
          </PreferenceSection>
          <PreferenceSection title={t('digestTitle')} icon={Brain} accent="bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300">
            <SessionDigestSettings value={draft.digest} saved={saved.digest} change={digest => edit({digest})} />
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
