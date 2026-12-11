import { useEffect, useRef, useState } from 'react';

import { DEFAULT_AGENT_DIGEST } from '@shared/personal-agent';
import type { AgentExecution, AgentSettings } from '@shared/personal-agent';
import { applySavedAssistantName } from '@/modules/personal-agent/hooks/useAssistantOverview';
import { api, readApiJson } from '@/shared/api';
import { ASSISTANT_DIGEST_BUDGET_FIELDS } from '@/shared/constants';
import { createClientToken, isCliDefaultSentinel } from '@/shared/utils';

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

function findInvalidField(draft?: AgentSettings) {
  const limit = draft?.maxConcurrentRuns ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 0) return 'parallelTaskLimit';
  const digest = draft?.digest ?? DEFAULT_AGENT_DIGEST;
  for (const [key, , min, max] of ASSISTANT_DIGEST_BUDGET_FIELDS) {
    const n = digest[key];
    if (!Number.isInteger(n) || n < min || n > max) return `digest_${key}`;
  }
  return '';
}

function changedSections(saved?: AgentSettings, draft?: AgentSettings) {
  if (!saved || !draft) return { name: false, context: false, execution: false, digest: false };
  return {
    name: (saved.name ?? '') !== (draft.name ?? ''),
    context: saved.instructions !== draft.instructions || saved.profile !== draft.profile || saved.memory !== draft.memory,
    execution: !executionsEqual(saved, draft) || !executionsEqual(saved.taskExecution, draft.taskExecution)
      || Boolean(saved.paused) !== Boolean(draft.paused) || saved.dailyRunLimit !== draft.dailyRunLimit
      || (saved.maxConcurrentRuns ?? 0) !== (draft.maxConcurrentRuns ?? 0),
    digest: JSON.stringify(saved.digest ?? DEFAULT_AGENT_DIGEST) !== JSON.stringify(draft.digest ?? DEFAULT_AGENT_DIGEST),
  };
}

/** Shares one draft, rollback point and retry token across the assistant's form sections. */
export function useAssistantSettingsDraft() {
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

  useEffect(() => {
    if (!justSaved) return;
    const timer = window.setTimeout(() => setJustSaved(false), 2500);
    return () => window.clearTimeout(timer);
  }, [justSaved]);

  const changed = changedSections(saved, draft);
  const otherSettingsChanged = changed.context || changed.execution || changed.digest;
  const dirty = changed.name || otherSettingsChanged;
  const invalidField = findInvalidField(draft);

  function edit(patch: Partial<AgentSettings>) {
    saveTokenRef.current = null;
    setDraft((previous) => previous && { ...previous, ...patch });
    setError('');
    setJustSaved(false);
  }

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
    if (!dirty || invalidField || saving || !draft) return;
    setSaving(true);
    setError('');
    saveTokenRef.current ??= createClientToken();
    try {
      const payload: Record<string, unknown> = otherSettingsChanged ? { ...draft } : {};
      payload.requestId = saveTokenRef.current;
      if (changed.name) payload.name = draft.name;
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

  function discard() {
    lastTaskExecutionRef.current = saved?.taskExecution ?? null;
    saveTokenRef.current = null;
    setDraft(saved);
    setError('');
    setJustSaved(false);
  }

  return { saved, draft, saving, error, justSaved, changed, dirty, invalidField, edit, discard, submit, toggleSeparateTaskExecutor };
}
