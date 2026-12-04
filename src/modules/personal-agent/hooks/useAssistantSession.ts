import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AssistantWorkspaceSelection, Project, ServerEvent } from '@/shared/types';
import type { AgentExecution } from '@shared/personal-agent';
import { assistantApi } from '@/modules/personal-agent/assistant-api';

type OpenedSession = {
  sessionId: string;
  execution: AgentExecution;
  initialTitle?: string;
  details: { project: Project | null; summary: string; createdAt: string | null; lastActivity: string | null };
};

/** Supplies the workspace with the assistant binding without replacing the active tab URL. */
export function useAssistantSession(open: boolean, subscribe: (listener: (event: ServerEvent) => void) => () => void) {
  const { t } = useTranslation('common');
  // Keep the last id mounted while another tab is open. Recheck it before enabling input
  // on return, since a model change in Settings may have allocated a different binding.
  const [binding, setBinding] = useState<{
    id: string;
    selection?: AssistantWorkspaceSelection;
    ready: boolean;
    error: string;
    execution?: AgentExecution & { initialTitle?: string };
  }>({ id: '', ready: false, error: '' });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  useEffect(() => {
    setBinding((previous) =>
      previous.ready || previous.error ? { ...previous, ready: false, error: '' } : previous,
    );
    if (!open) return;
    let current = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    void assistantApi<OpenedSession>('/session', {}, controller.signal)
      .then(({ sessionId, execution, initialTitle, details }) => {
        if (!current) return;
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
        setBinding({
          id: sessionId,
          selection: { project, session },
          execution: { ...execution, initialTitle },
          ready: true,
          error: '',
        });
      })
      .catch((cause: Error) => {
        if (!current) return;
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
  }, [open, attempt, t]);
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
  return { ...binding, retry };
}
