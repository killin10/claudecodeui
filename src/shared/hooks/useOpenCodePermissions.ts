import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import type { OpenCodePermissionRule, OpenCodePermissionSettings, OpenCodeSavedPermission } from '@/shared/types';

type WorkspacePermissionsState =
  | {
    workspacePath: string;
    phase: 'loading';
    settings: OpenCodePermissionSettings | null;
    rules: OpenCodePermissionRule[];
    error: null;
  }
  | {
    workspacePath: string;
    phase: 'ready';
    settings: OpenCodePermissionSettings;
    rules: OpenCodePermissionRule[];
    error: string | null;
  }
  | {
    workspacePath: string;
    phase: 'saving';
    settings: OpenCodePermissionSettings;
    rules: OpenCodePermissionRule[];
    error: null;
  }
  | {
    workspacePath: string;
    phase: 'error';
    settings: null;
    rules: OpenCodePermissionRule[];
    error: string;
  };

const EMPTY_RULES: OpenCodePermissionRule[] = [];

const createLoadingState = (
  workspacePath: string,
  settings: OpenCodePermissionSettings | null = null,
  rules: OpenCodePermissionRule[] = EMPTY_RULES,
): WorkspacePermissionsState => ({
  workspacePath,
  phase: 'loading',
  settings,
  rules,
  error: null,
});

/** Used by `OpenCodePermissionsEditor` (shared UI rendered by the chat and settings modules) to load native sources and save user rules with conflict detection. */
export function useOpenCodePermissions(workspacePath: string) {
  // Cohesive workspace-scoped state ensures switching projects clears unsaved rules and errors immediately,
  // and post-save reload failures cannot leave a stale `editable.revision` in `'ready'`.
  const [state, setState] = useState<WorkspacePermissionsState>(() => createLoadingState(workspacePath));
  // Explicit reload lets the user recover from a concurrent file change or a failed post-save refresh.
  const [reloadVersion, setReloadVersion] = useState(0);
  const requestSeqRef = useRef(0);

  const current: WorkspacePermissionsState = state.workspacePath === workspacePath
    ? state
    : createLoadingState(workspacePath);

  const refreshSnapshot = useCallback((clearSnapshot: boolean) => {
    setState((previous) => (
      !clearSnapshot && previous.workspacePath === workspacePath && previous.settings
        ? createLoadingState(workspacePath, previous.settings, previous.rules)
        : createLoadingState(workspacePath)
    ));
    setReloadVersion((value) => value + 1);
  }, [workspacePath]);

  const reload = useCallback(() => {
    refreshSnapshot(true);
  }, [refreshSnapshot]);

  const setRules = useCallback((nextRules: OpenCodePermissionRule[]) => {
    setState((previous) => (
      previous.workspacePath === workspacePath && previous.phase === 'ready'
        ? { ...previous, rules: nextRules }
        : previous
    ));
  }, [workspacePath]);

  useEffect(() => {
    const requestSeq = ++requestSeqRef.current;
    void api.providers.opencodeSettingsPermissions(workspacePath || undefined)
      .then((response) => readApiJson<{ data: OpenCodePermissionSettings }>(response))
      .then(({ data }) => {
        if (requestSeqRef.current !== requestSeq) return;
        setState({
          workspacePath,
          phase: 'ready',
          settings: data,
          rules: data.editable.rules,
          error: null,
        });
      })
      .catch((failure: unknown) => {
        if (requestSeqRef.current !== requestSeq) return;
        // Clear any pre-save snapshot on reload failure so a subsequent save cannot submit an outdated revision.
        setState({
          workspacePath,
          phase: 'error',
          settings: null,
          rules: EMPTY_RULES,
          error: failure instanceof Error ? failure.message : String(failure),
        });
      });
    return () => {
      requestSeqRef.current += 1;
    };
  }, [workspacePath, reloadVersion]);

  const save = async () => {
    if (current.phase !== 'ready') return;
    const { settings, rules } = current;
    setState({ workspacePath, phase: 'saving', settings, rules, error: null });
    try {
      await readApiJson(await api.providers.saveOpenCodeSettingsPermissions({
        rules,
        revision: settings.editable.revision,
      }));
      // Drop the pre-save snapshot before reloading so the outdated revision cannot be resubmitted if reload fails.
      refreshSnapshot(true);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      setState((previous) => (
        previous.workspacePath === workspacePath && previous.settings
          ? { workspacePath, phase: 'ready', settings: previous.settings, rules: previous.rules, error: message }
          : previous
      ));
    }
  };

  const changeSaved = async (
    approval: OpenCodeSavedPermission,
    rule: Pick<OpenCodeSavedPermission, 'action' | 'resource'> | null,
  ) => {
    if (current.phase !== 'ready') return;
    const { settings, rules } = current;
    setState({ workspacePath, phase: 'saving', settings, rules, error: null });
    try {
      await readApiJson(await api.providers.changeOpenCodeSavedPermission({
        id: approval.id,
        expected: { action: approval.action, resource: approval.resource },
        operation: rule ? 'update' : 'remove',
        rule,
        workspacePath: workspacePath || undefined,
      }));
      // Updating saved approvals must not discard unsaved user-rule edits.
      setState((previous) => (
        previous.workspacePath === workspacePath && previous.settings
          ? {
            workspacePath,
            phase: 'ready',
            rules: previous.rules,
            error: null,
            settings: {
              ...previous.settings,
              saved: previous.settings.saved.flatMap((entry) =>
                entry.id !== approval.id ? [entry] : rule ? [{ ...entry, ...rule }] : [],
              ),
            },
          }
          : previous
      ));
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      setState((previous) => (
        previous.workspacePath === workspacePath && previous.settings
          ? { workspacePath, phase: 'ready', settings: previous.settings, rules: previous.rules, error: message }
          : previous
      ));
    }
  };

  return {
    settings: current.settings,
    rules: current.rules,
    setRules,
    status: current.phase,
    error: current.error,
    reload,
    save,
    changeSaved,
  };
}
