import { useCallback, useEffect, useState } from 'react';

import { assistantApi } from '@/modules/personal-agent/assistant-api';

/** Supplies the workspace with the assistant binding without replacing the active tab URL. */
export function useAssistantSession(open: boolean) {
  // Keep the last id mounted while another tab is open. Recheck it before enabling input
  // on return, since a model change in Settings may have allocated a different binding.
  const [binding, setBinding] = useState({ id: '', ready: false, error: '' });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  useEffect(() => {
    setBinding((previous) =>
      previous.ready || previous.error ? { ...previous, ready: false, error: '' } : previous,
    );
    if (!open) return;
    let current = true;
    void assistantApi<{ sessionId: string }>('/session', {})
      .then(({ sessionId }) => {
        if (current) setBinding({ id: sessionId, ready: true, error: '' });
      })
      .catch((cause: Error) => {
        if (current) setBinding((previous) => ({ ...previous, error: cause.message }));
      });
    return () => {
      current = false;
    };
  }, [open, attempt]);
  return { ...binding, retry };
}
