import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, PermissionMode } from '@/shared/types';

/** The provider-state hook uses native agent state without turning passive resume into an agent switch. */
export function useOpenCodeAgentMode(provider: LLMProvider, sessionId: string | undefined,
  setMode: Dispatch<SetStateAction<PermissionMode>>, permissionModes?: readonly PermissionMode[], savedMode?: string | null, draftKey = 'new') {
  const scope = `${provider}:${sessionId ?? draftKey}`;
  // Explicit intent belongs only to the currently open conversation; it is included in queued sends.
  const [intent, setIntent] = useState({ scope, explicit: false });
  if (intent.scope !== scope) setIntent({ scope, explicit: false });
  // A late native-state response must not overwrite a mode the user just selected.
  const selectionRevision = useRef(0);

  useEffect(() => {
    if (provider !== 'opencode' || !sessionId) return;
    if (intent.scope === scope && intent.explicit) return;
    // Restore this session's approval policy before the native agent lookup completes.
    const restoredMode = permissionModes?.find(mode => mode === savedMode) ?? 'default';
    setMode(restoredMode);
    let cancelled = false;
    const revision = selectionRevision.current;
    void api.providers.opencodeSessionAgent(sessionId).then(async (response) => {
      if (!response.ok) throw new Error('Could not read the OpenCode session agent.');
      const body = await response.json();
      const agent = body.data?.agent;
      if (cancelled || revision !== selectionRevision.current || typeof agent !== 'string') return;
      setMode(agent === 'plan' ? 'plan' : restoredMode === 'plan' ? 'default' : restoredMode);
    }).catch((error) => {
      if (!cancelled) console.error('Unable to synchronize OpenCode agent mode:', error);
    });
    return () => { cancelled = true; };
  }, [provider, sessionId, setMode, permissionModes, savedMode, intent.explicit, intent.scope, scope]);

  const markExplicit = useCallback(() => {
    selectionRevision.current += 1;
    setIntent({ scope, explicit: true });
  }, [scope]);

  return { permissionModeExplicit: provider === 'opencode' && intent.scope === scope && intent.explicit, markExplicit };
}
