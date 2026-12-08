import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api, readApiJson } from '@/shared/api';
import { createClientToken } from '@/shared/utils';
import type { AssistantWorkspaceSelection, ChatExecutionOverride, Project, ServerEvent } from '@/shared/types';
import type { AgentExecution } from '@shared/personal-agent';

type OpenedSession = {
  sessionId: string;
  execution: AgentExecution;
  initialTitle?: string;
  details: { project: Project | null; summary: string; createdAt: string | null; lastActivity: string | null };
};

/** Used by project-workspace/ProjectWorkspaceRoute to supply the assistant session binding without replacing the active tab URL. */
export function useAssistantSession(open: boolean, subscribe: (listener: (event: ServerEvent) => void) => () => void) {
  const { t } = useTranslation('common');
  // Keep the last id mounted while another tab is open. Recheck it before enabling input
  // on return, since a model change in Settings may have allocated a different binding.
  const [binding, setBinding] = useState<{
    id: string;
    selection?: AssistantWorkspaceSelection;
    ready: boolean;
    error: string;
    execution?: ChatExecutionOverride;
  }>({ id: '', ready: false, error: '' });
  // Monotonic trigger incremented on manual retry, focus, or settings-change events to re-open the binding.
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  // A menu pick must finish saving before the workspace accepts the next message.
  const savingDefaults = useRef(false);
  // Retains one idempotency token per logical execution-defaults patch across retries until inputs change or saving succeeds.
  const pendingDefaultsTokenRef = useRef<{ key: string; token: string } | null>(null);

  const updateDefaults = useCallback<ChatExecutionOverride['updateDefaults']>(async (patch) => {
    if (savingDefaults.current) return;
    savingDefaults.current = true;
    setBinding((previous) => ({ ...previous, ready: false, error: '' }));
    const patchKey = JSON.stringify({
      model: patch.model,
      effort: patch.effort,
      permissionMode: patch.permissionMode,
    });
    if (pendingDefaultsTokenRef.current?.key !== patchKey) {
      pendingDefaultsTokenRef.current = { key: patchKey, token: createClientToken() };
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    try {
      await readApiJson(
        await api.personalAgent.saveSettings(
          { ...patch, requestId: pendingDefaultsTokenRef.current.token },
          { signal: controller.signal },
        ),
      );
      pendingDefaultsTokenRef.current = null;
      retry();
    } catch (cause) {
      setBinding((previous) => ({
        ...previous,
        ready: false,
        error: controller.signal.aborted ? t('messages.networkError') : (cause as Error).message,
      }));
    } finally {
      window.clearTimeout(timeout);
      savingDefaults.current = false;
    }
  }, [retry, t]);

  useEffect(() => {
    if (!open) {
      setBinding((previous) =>
        previous.ready || previous.error ? { ...previous, ready: false, error: '' } : previous,
      );
      return;
    }
    // Keep the live chat mounted during background revalidation (focus / WS sync);
    // only clear error without flashing a full loading screen if a session is already ready.
    setBinding((previous) => (previous.error ? { ...previous, error: '' } : previous));
    let current = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    void api.personalAgent.openSession({ signal: controller.signal })
      .then((response) => readApiJson<OpenedSession>(response))
      .then(({ sessionId, execution, initialTitle, details }) => {
        if (!current || savingDefaults.current) return;
        const project = details?.project;
        if (!project?.projectId) throw new Error(t('messages.notFound'));
        const session = {
          id: sessionId,
          summary: details.summary,
          createdAt: details.createdAt ?? undefined,
          lastActivity: details.lastActivity ?? undefined,
          __provider: execution.provider,
          __projectId: project.projectId,
        };
        setBinding((previous) => {
          // Preserve object identities on no-op focus revalidation so chat contexts do not churn.
          if (
            previous.ready &&
            !previous.error &&
            previous.id === sessionId &&
            previous.selection?.project.projectId === project.projectId &&
            previous.selection?.session.summary === session.summary &&
            previous.execution?.provider === execution.provider &&
            previous.execution?.model === execution.model &&
            previous.execution?.effort === execution.effort &&
            previous.execution?.permissionMode === execution.permissionMode &&
            previous.execution?.initialTitle === initialTitle
          ) {
            return previous;
          }
          return {
            id: sessionId,
            selection: { project, session },
            execution: { ...execution, initialTitle, updateDefaults },
            ready: true,
            error: '',
          };
        });
      })
      .catch((cause: Error) => {
        if (!current || savingDefaults.current) return;
        setBinding((previous) => ({
          ...previous,
          error: controller.signal.aborted || cause instanceof TypeError ? t('messages.networkError') : cause.message,
        }));
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      current = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [open, attempt, t, updateDefaults]);

  useEffect(() => {
    if (!open) return;
    const unsubscribe = subscribe((event) => {
      if (event.kind === 'assistant_settings_changed') retry();
    });
    window.addEventListener('focus', retry);
    return () => {
      unsubscribe();
      window.removeEventListener('focus', retry);
    };
  }, [open, retry, subscribe]);

  return useMemo(() => ({ ...binding, retry }), [binding, retry]);
}
