import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { OpenCodePermissionRule, OpenCodePermissionSettings, OpenCodeSavedPermission } from '@/shared/types';

/** Used by shared `OpenCodePermissionsContent` (rendered in `settings` and `chat`) to load native sources and save user rules with conflict detection. */
export function useOpenCodePermissions(workspacePath: string) {
  // Server snapshot tagged with its workspace so switching projects clears stale rules immediately.
  const [snapshot, setSnapshot] = useState<{ workspacePath: string; settings: OpenCodePermissionSettings } | null>(null);
  // Unsaved edits must survive validation or server errors.
  const [rules, setRules] = useState<OpenCodePermissionRule[]>([]);
  // Requests disable editing until the authoritative snapshot for the current workspace is available.
  const [status, setStatus] = useState<'loading' | 'saving' | 'ready'>('loading');
  // Errors tagged with workspace so stale errors never bleed into a newly selected project.
  const [errorState, setErrorState] = useState<{ workspacePath: string; message: string } | null>(null);
  // Explicit reload lets the user recover from a concurrent file change.
  const [reloadVersion, setReloadVersion] = useState(0);

  const settings = snapshot?.workspacePath === workspacePath ? snapshot.settings : null;
  const error = errorState?.workspacePath === workspacePath ? errorState.message : null;
  const effectiveStatus = settings === null && error === null ? 'loading' : status;

  const refreshSnapshot = useCallback((clearSnapshot: boolean) => {
    setStatus('loading');
    setErrorState(null);
    if (clearSnapshot) setSnapshot(null);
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
        setSnapshot({ workspacePath, settings: data });
        setRules(data.editable.rules);
        setErrorState(null);
      })
      .catch((failure: unknown) => {
        if (!cancelled) {
          setErrorState({ workspacePath, message: failure instanceof Error ? failure.message : String(failure) });
        }
      })
      .finally(() => { if (!cancelled) setStatus('ready'); });
    return () => { cancelled = true; };
  }, [workspacePath, reloadVersion]);

  const save = async () => {
    if (!settings || effectiveStatus !== 'ready') return;
    setStatus('saving');
    setErrorState(null);
    try {
      await readApiJson(await api.providers.saveOpenCodeSettingsPermissions({ rules, revision: settings.editable.revision }));
      refreshSnapshot(false);
    } catch (failure) {
      setErrorState({ workspacePath, message: failure instanceof Error ? failure.message : String(failure) });
      setStatus('ready');
    }
  };
  const changeSaved = async (approval: OpenCodeSavedPermission, rule: Pick<OpenCodeSavedPermission, 'action' | 'resource'> | null) => {
    if (!settings || effectiveStatus !== 'ready') return;
    setStatus('saving');
    setErrorState(null);
    try {
      await readApiJson(await api.providers.changeOpenCodeSavedPermission({
        id: approval.id, expected: { action: approval.action, resource: approval.resource },
        operation: rule ? 'update' : 'remove', rule, workspacePath: workspacePath || undefined,
      }));
      // Updating saved approvals must not discard unsaved user-rule edits.
      setSnapshot((previous) =>
        previous && previous.workspacePath === workspacePath
          ? {
            workspacePath,
            settings: {
              ...previous.settings,
              saved: previous.settings.saved.flatMap((entry) =>
                entry.id !== approval.id ? [entry] : rule ? [{ ...entry, ...rule }] : [],
              ),
            },
          }
          : previous,
      );
    } catch (failure) {
      setErrorState({ workspacePath, message: failure instanceof Error ? failure.message : String(failure) });
    } finally {
      setStatus('ready');
    }
  };
  return { settings, rules, setRules, status: effectiveStatus, error, reload, save, changeSaved };
}
