import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { OpenCodePermissionRule, OpenCodePermissionSettings, OpenCodeSavedPermission } from '@/shared/types';

/** Used by shared `OpenCodePermissionsContent` (rendered in `settings` and `chat`) to load native sources and save user rules with conflict detection. */
export function useOpenCodePermissions(workspacePath: string) {
  // Server snapshot includes the revision used to detect external config edits.
  const [settings, setSettings] = useState<OpenCodePermissionSettings | null>(null);
  // Unsaved edits must survive validation or server errors.
  const [rules, setRules] = useState<OpenCodePermissionRule[]>([]);
  // Requests disable editing until the authoritative snapshot is available.
  const [status, setStatus] = useState<'loading' | 'saving' | 'ready'>('loading');
  // Errors stay visible until retry or a successful save.
  const [error, setError] = useState<string | null>(null);
  // Explicit reload lets the user recover from a concurrent file change.
  const [reloadVersion, setReloadVersion] = useState(0);

  const refreshSnapshot = useCallback((clearSnapshot: boolean) => {
    setStatus('loading');
    setError(null);
    if (clearSnapshot) setSettings(null);
    setReloadVersion((value) => value + 1);
  }, []);
  const reload = useCallback(() => {
    refreshSnapshot(true);
  }, [refreshSnapshot]);
  useEffect(() => {
    let cancelled = false;
    void api.providers.opencodeSettingsPermissions(workspacePath || undefined)
      .then((response) => readApiJson<{ data: OpenCodePermissionSettings }>(response))
      .then(({ data }) => {
        if (cancelled) return;
        setSettings(data);
        setRules(data.editable.rules);
      })
      .catch((failure: unknown) => {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => { if (!cancelled) setStatus('ready'); });
    return () => { cancelled = true; };
  }, [workspacePath, reloadVersion]);

  const save = async () => {
    if (!settings || status !== 'ready') return;
    setStatus('saving');
    setError(null);
    try {
      await readApiJson(await api.providers.saveOpenCodeSettingsPermissions({ rules, revision: settings.editable.revision }));
      refreshSnapshot(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      setStatus('ready');
    }
  };
  const changeSaved = async (approval: OpenCodeSavedPermission, rule: Pick<OpenCodeSavedPermission, 'action' | 'resource'> | null) => {
    if (!settings || status !== 'ready') return;
    setStatus('saving');
    setError(null);
    try {
      await readApiJson(await api.providers.changeOpenCodeSavedPermission({
        id: approval.id, expected: { action: approval.action, resource: approval.resource },
        operation: rule ? 'update' : 'remove', rule, workspacePath: workspacePath || undefined,
      }));
      // Updating saved approvals must not discard unsaved user-rule edits.
      setSettings((previous) => previous && ({ ...previous, saved: previous.saved.flatMap((entry) =>
        entry.id !== approval.id ? [entry] : rule ? [{ ...entry, ...rule }] : []) }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStatus('ready');
    }
  };
  return { settings, rules, setRules, status, error, reload, save, changeSaved };
}
