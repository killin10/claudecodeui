import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider } from '@/shared/types';

export { resolveOpenCodeSessionMode } from '@/modules/chat/utils/providerPermissionPolicy';

type FetchedAgentState = {
  sessionId: string;
  agent: string | null;
};

/**
 * Pure read-only hook that fetches the native OpenCode agent name for the
 * currently open session. Used by `useChatProviderState` to keep native-agent
 * data loading decoupled from permission-mode state mutations.
 */
export function useOpenCodeAgentMode(
  provider: LLMProvider,
  sessionId: string | undefined,
): { nativeAgent: string | null; loading: boolean } {
  // Tracks the last completed fetch along with its sessionId so switching sessions never exposes stale data.
  const [fetched, setFetched] = useState<FetchedAgentState | null>(null);
  const enabled = provider === 'opencode' && Boolean(sessionId);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    let cancelled = false;
    void api.providers.opencodeSessionAgent(sessionId).then(async (response) => {
      if (!response.ok) throw new Error('Could not read the OpenCode session agent.');
      const body = (await response.json()) as { data?: { agent?: unknown } };
      const agent = typeof body.data?.agent === 'string' ? body.data.agent : null;
      if (!cancelled) setFetched({ sessionId, agent });
    }).catch((error) => {
      if (!cancelled) {
        console.error('Unable to synchronize OpenCode agent mode:', error);
        setFetched({ sessionId, agent: null });
      }
    });
    return () => { cancelled = true; };
  }, [enabled, sessionId]);

  if (!enabled || !sessionId) {
    return { nativeAgent: null, loading: false };
  }
  const isCurrent = fetched?.sessionId === sessionId;
  return {
    nativeAgent: isCurrent ? fetched.agent : null,
    loading: !isCurrent,
  };
}
