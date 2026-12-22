import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { showCompletionTitleIndicator } from '@/modules/chat';
import { playSessionNotification } from '@/shared/spokenSessionNames';
import { useAuth } from '@/modules/auth';
import { RozPresenceContext as Presence } from '@/modules/roz/context/RozPresenceContext';
import { useRozUnread } from '@/modules/roz/hooks/useRozUnread';
import { api, readApiJson } from '@/shared/api';
import { useBackgroundSessionIdSet, useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';

type PresenceProps = { chatOpen: boolean; bindingId?: string; children: ReactNode };

function AccountPresence({ owner, chatOpen, bindingId, children }: PresenceProps & { owner: string }) {
  const busy = useBusySessionIdSet();
  const background = useBackgroundSessionIdSet();
  const { unread, observe } = useRozUnread(owner, chatOpen);
  // Cache the current binding even outside the chat, without opening/allocating a native session.
  const [sessionId, setSessionId] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await api.roz.presence({ signal: controller.signal });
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
      // Only live semantic frames alert. Cursor catch-up, internal review and main chat
      // completion must not replay or duplicate a chime.
      if (event.kind === 'roz_task_event' && typeof event.eventId === 'number') {
        const kind = event.rozEventKind;
        if (kind === 'question' || kind === 'issue' || kind === 'delivery') {
          showCompletionTitleIndicator(kind !== 'delivery');
          void playSessionNotification({
            event: kind === 'delivery' ? 'finished' : 'attention', eventKey: `roz:${owner}:${event.eventId}`,
          });
        }
      }
      if (event.kind === 'roz_main_turn_settled' || event.kind === 'roz_task_event') {
        if (typeof event.eventId === 'number') observe(event.eventId, true);
        else reload(); // Some invalidations carry no ID: compare the durable cursor, not the frame count.
      } else if (event.kind === 'roz_session_bound' || event.kind === 'websocket_reconnected') {
        reload();
      }
    },
  });

  const mainSessionRunning = Boolean(sessionId && busy.has(sessionId) && !background.has(sessionId));
  const value = useMemo(() => ({ owner, mainSessionRunning, unread }), [owner, mainSessionRunning, unread]);
  return <Presence.Provider value={value}>{children}</Presence.Provider>;
}

/** Mounted once by the project workspace so collapsed, mobile and hidden views share one observer. */
export function RozPresenceProvider(props: PresenceProps) {
  const { user } = useAuth();
  const owner = user ? String(user.id ?? user.username) : '';
  return owner ? <AccountPresence key={owner} owner={owner} {...props} /> : <>{props.children}</>;
}
