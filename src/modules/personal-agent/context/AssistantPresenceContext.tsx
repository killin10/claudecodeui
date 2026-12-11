import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useAuth } from '@/modules/auth';
import { useAssistantUnread } from '@/modules/personal-agent/hooks/useAssistantUnread';
import { api, readApiJson } from '@/shared/api';
import { useBackgroundSessionIdSet, useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';

const Presence = createContext({ mainSessionRunning: false, unread: false });

export const useMainPresence = () => useContext(Presence);

type PresenceProps = { chatOpen: boolean; bindingId?: string; children: ReactNode };

function AccountPresence({ owner, chatOpen, bindingId, children }: PresenceProps & { owner: string }) {
  const busy = useBusySessionIdSet();
  const background = useBackgroundSessionIdSet();
  const { unread, observe } = useAssistantUnread(owner, chatOpen);
  // Cache the current binding even outside the chat, without opening/allocating a native session.
  const [sessionId, setSessionId] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await api.personalAgent.presence({ signal: controller.signal });
      const snapshot = await readApiJson<{ sessionId: string | null; latestId: number }>(response);
      if (controller.signal.aborted) return;
      setSessionId(snapshot.sessionId);
      observe(snapshot.latestId);
    } catch {
      // Preserve last known presence when offline. Reconnect/focus will catch up.
    }
  }, [observe]);

  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, [bindingId, refresh]);

  useRealtimePolling({
    eventDebounceMs: 100,
    onRefresh: refresh,
    disconnectedPollMs: 30_000,
    onEvent(event, reload) {
      if (event.kind === 'assistant_main_turn_settled' || event.kind === 'assistant_task_event') {
        if (typeof event.eventId === 'number') observe(event.eventId, true);
        else reload(); // Some invalidations carry no ID: compare the durable cursor, not the frame count.
      } else if (event.kind === 'assistant_session_bound' || event.kind === 'websocket_reconnected') {
        reload();
      }
    },
  });

  const mainSessionRunning = Boolean(sessionId && busy.has(sessionId) && !background.has(sessionId));
  const value = useMemo(() => ({ mainSessionRunning, unread }), [mainSessionRunning, unread]);
  return <Presence.Provider value={value}>{children}</Presence.Provider>;
}

/** Mounted once by the project workspace so collapsed, mobile and hidden views share one observer. */
export function AssistantPresenceProvider(props: PresenceProps) {
  const { user } = useAuth();
  const owner = user ? String(user.id ?? user.username) : '';
  return owner ? <AccountPresence key={owner} owner={owner} {...props} /> : <>{props.children}</>;
}
