import { useCallback, useEffect, useState } from 'react';

import type { ServerEvent } from '@/shared/types';
import type { AgentExecution } from '@shared/personal-agent';
import { assistantApi } from '@/modules/personal-agent/assistant-api';

/** Supplies the workspace with the assistant binding without replacing the active tab URL. */
export function useAssistantSession(open: boolean, subscribe: (listener: (event: ServerEvent) => void) => () => void) {
  // Keep the last id mounted while another tab is open. Recheck it before enabling input
  // on return, since a model change in Settings may have allocated a different binding.
  const [binding, setBinding] = useState<{
    id: string;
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
    void assistantApi<{ sessionId: string; execution: AgentExecution; initialTitle?: string }>('/session', {})
      .then(({ sessionId, execution, initialTitle }) => {
        if (current) setBinding({ id: sessionId, execution: { ...execution, initialTitle }, ready: true, error: '' });
      })
      .catch((cause: Error) => {
        if (current) setBinding((previous) => ({ ...previous, error: cause.message }));
      });
    return () => {
      current = false;
    };
  }, [open, attempt]);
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
