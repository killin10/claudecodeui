import { useEffect, useRef, useState } from 'react';

import { DEFAULT_ROZ_AUXILIARY, DEFAULT_ROZ_CONSOLIDATION, DEFAULT_ROZ_DIGEST, hasAuxiliaryModel } from '@shared/roz';
import type { RozExecution, RozSettings } from '@shared/roz';
import { applySavedRozName } from '@/modules/roz/hooks/useRozOverview';
import { api, readApiJson } from '@/shared/api';
import { ROZ_DIGEST_BUDGET_FIELDS } from '@/shared/constants';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import { createClientToken, isCliDefaultSentinel } from '@/shared/utils';

function normalizeExecutionModel(model: string): string {
  return isCliDefaultSentinel(model) ? '' : model;
}

function executionsEqual(
  left: RozExecution | null | undefined,
  right: RozExecution | null | undefined,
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

function findInvalidField(draft?: RozSettings) {
  for (const key of ['instructions', 'profile', 'memory'] as const) {
    if (new TextEncoder().encode(draft?.[key] ?? '').length > (key === 'memory' ? 16384 : 8192)) return key;
  }
  const limit = draft?.maxConcurrentRuns ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 0) return 'parallelTaskLimit';
  const digest = draft?.digest ?? DEFAULT_ROZ_DIGEST;
  if ((digest.enabled || draft?.consolidation?.enabled) && !hasAuxiliaryModel(draft?.auxiliary)) return 'auxiliaryRequired';
  for (const [key, , min, max] of ROZ_DIGEST_BUDGET_FIELDS) {
    const n = digest[key];
    if (!Number.isInteger(n) || n < min || n > max) return `digest_${key}`;
  }
  return '';
}

function changedSections(saved?: RozSettings, draft?: RozSettings) {
  if (!saved || !draft) return { name: false, context: false, execution: false, auxiliary: false, digest: false, consolidation: false };
  return {
    name: (saved.name ?? '') !== (draft.name ?? ''),
    context: saved.instructions !== draft.instructions || saved.profile !== draft.profile || saved.memory !== draft.memory,
    execution: !executionsEqual(saved, draft) || !executionsEqual(saved.taskExecution, draft.taskExecution)
      || !executionsEqual(saved.reviewExecution, draft.reviewExecution)
      || Boolean(saved.paused) !== Boolean(draft.paused) || saved.dailyRunLimit !== draft.dailyRunLimit
      || (saved.maxConcurrentRuns ?? 0) !== (draft.maxConcurrentRuns ?? 0),
    auxiliary: JSON.stringify(saved.auxiliary ?? DEFAULT_ROZ_AUXILIARY) !== JSON.stringify(draft.auxiliary ?? DEFAULT_ROZ_AUXILIARY),
    consolidation: JSON.stringify(saved.consolidation ?? DEFAULT_ROZ_CONSOLIDATION) !== JSON.stringify(draft.consolidation ?? DEFAULT_ROZ_CONSOLIDATION),
    digest: JSON.stringify(saved.digest ?? DEFAULT_ROZ_DIGEST) !== JSON.stringify(draft.digest ?? DEFAULT_ROZ_DIGEST),
  };
}

/** Shares one draft, rollback point and retry token across Roz's form sections. */
export function useRozSettingsDraft() {
  // Compare edits with the last server-confirmed settings, including server normalization.
  const [saved, setSaved] = useState<RozSettings>();
  // Controlled form draft edited locally before saving back to the server.
  const [draft, setDraft] = useState<RozSettings>();
  // Disables form controls and prevents duplicate save submissions while a write is in flight.
  const [saving, setSaving] = useState(false);
  // Displays load or save failure messages without discarding the user's draft.
  const [error, setError] = useState('');
  // A conflict needs an explicit reload, not an automatic retry over newer disk edits.
  const [conflict, setConflict] = useState(false);
  // Shows transient saved confirmation feedback until the user makes another edit.
  const [justSaved, setJustSaved] = useState(false);
  // Retains one idempotency token across retries of the same unsaved draft; rotated on edit or after success.
  const saveTokenRef = useRef<string | null>(null);
  // Preserves unsaved task-executor edits if the user toggles inheritance off and back on before saving.
  const lastTaskExecutionRef = useRef<RozExecution | null>(null);

  useEffect(() => {
    let active = true;
    void api.roz.settings()
      .then((response) => readApiJson<RozSettings>(response))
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
  const otherSettingsChanged = changed.context || changed.execution || changed.auxiliary || changed.digest || changed.consolidation;
  const dirty = changed.name || otherSettingsChanged;
  const invalidField = findInvalidField(draft);
  const subscribe = useOptionalWebSocket()?.subscribe;

  // Live MCP edits or workspace moves may refresh a pristine form, never an in-progress draft.
  useEffect(() => {
    if (!saved || dirty || saving || conflict) return;
    let active = true;
    const unsubscribe = subscribe?.(event => {
      if (event.kind !== 'roz_settings_changed') return;
      void api.roz.settings().then(response => readApiJson<RozSettings>(response)).then(result => {
        if (!active) return;
        lastTaskExecutionRef.current = result.taskExecution ?? null;
        setSaved(result);
        setDraft(result);
      }).catch(err => { if (active) setError(err.message); });
    });
    return () => { active = false; unsubscribe?.(); };
  }, [saved, dirty, saving, conflict, subscribe]);

  async function reload() {
    setSaving(true);
    try {
      const result = await readApiJson<RozSettings>(await api.roz.settings());
      lastTaskExecutionRef.current = result.taskExecution ?? null;
      saveTokenRef.current = null;
      setSaved(result);
      setDraft(result);
      setError('');
      setConflict(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function updateTopics(memoryTopics: RozSettings['memoryTopics']) {
    setSaved(current => current && { ...current, memoryTopics });
    setDraft(current => current && { ...current, memoryTopics });
  }

  function edit(patch: Partial<RozSettings>) {
    saveTokenRef.current = null;
    setDraft(previous => previous && { ...previous, ...patch });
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
    const seed: RozExecution = lastTaskExecutionRef.current ?? {
      provider: draft.provider,
      model: draft.model,
      effort: draft.effort,
      permissionMode: draft.permissionMode,
    };
    lastTaskExecutionRef.current = seed;
    edit({ taskExecution: seed });
  }

  async function submit() {
    if (!dirty || invalidField || saving || conflict || !draft) return;
    setSaving(true);
    setError('');
    saveTokenRef.current ??= createClientToken();
    try {
      // Never resend a stale schedule or model when editing another section.
      const { auxiliary, digest, consolidation, ...rest } = draft;
      const payload: Record<string, unknown> = changed.execution ? rest : {};
      if (changed.auxiliary) payload.auxiliary = auxiliary;
      if (changed.digest) payload.digest = digest;
      if (changed.consolidation) payload.consolidation = consolidation;
      delete payload.workspacePath;
      delete payload.memoryTopics;
      for (const key of ['instructions', 'profile', 'memory'] as const) {
        if (saved?.[key] !== draft[key]) payload[key] = draft[key];
        else delete payload[key];
      }
      if (changed.context) payload.contextVersion = draft.contextVersion;
      else delete payload.contextVersion;
      payload.requestId = saveTokenRef.current;
      if (changed.name) payload.name = draft.name;
      else delete payload.name;
      if (draft.maxConcurrentRuns === saved?.maxConcurrentRuns) delete payload.maxConcurrentRuns;
      if (changed.execution && (draft.taskExecution !== undefined || saved?.taskExecution !== undefined)) {
        payload.taskExecution = draft.taskExecution ?? null;
      }
      if (changed.execution && (draft.reviewExecution !== undefined || saved?.reviewExecution !== undefined)) {
        payload.reviewExecution = draft.reviewExecution ?? null;
      }
      // Warn before sending a known-stale draft. The PUT still checks for edits during this request.
      if (changed.context && draft.contextVersion) {
        const latest = await readApiJson<RozSettings>(await api.roz.settings());
        if (latest.contextVersion !== draft.contextVersion) {
          setConflict(true);
          return;
        }
      }
      const response = await api.roz.saveSettings(payload);
      if (response.status === 409 && changed.context) {
        setConflict(true);
        return;
      }
      const result = await readApiJson<RozSettings>(response);
      saveTokenRef.current = null;
      lastTaskExecutionRef.current = result.taskExecution ?? null;
      applySavedRozName(result.name ?? '');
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
    setConflict(false);
    setError('');
    setJustSaved(false);
  }

  return { conflict, reload, updateTopics, saved, draft, saving, error, justSaved, changed, dirty, invalidField, edit, discard, submit, toggleSeparateTaskExecutor };
}
