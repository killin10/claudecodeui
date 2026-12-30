import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { RozPresence, RozThread } from '@shared/roz';
import { showCompletionTitleIndicator } from '@/modules/chat';
import { playSessionNotification } from '@/shared/spokenSessionNames';
import { useAuth } from '@/modules/auth';
import { RozPresenceContext as Presence } from '@/modules/roz/context/RozPresenceContext';
import { useOpenThreads } from '@/modules/roz/hooks/useThreadPages';
import { useRozUnread } from '@/modules/roz/hooks/useRozUnread';
import { api, readApiJson } from '@/shared/api';
import { useBackgroundSessionIdSet, useBusySessionIdSet } from '@/shared/context/SessionProtectionContext';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';

type PresenceProps = { chatOpen: boolean; bindingId?: string; children: ReactNode };

function AccountPresence({ owner, chatOpen, bindingId, children }: PresenceProps & { owner: string }) {
  const busy = useBusySessionIdSet();
  const background = useBackgroundSessionIdSet();
  const { unreadIds, cursors, acknowledge, observe } = useRozUnread(owner);
  const { listing, observeThreads, invalidate, applyThread, unavailable } = useOpenThreads();
  // The server includes all active Side Chats, even those outside the first switcher page.
  const [threads, setThreads] = useState<RozPresence['threads']>();
  // Keep cross-conversation jumps current even when the target event is outside the loaded transcript.
  const [needsInput, setNeedsInput] = useState<RozPresence['needsInput']>();
  // Cache the current binding even outside the chat, without opening/allocating a native session.
  const [sessionId, setSessionId] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const refresh = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await api.roz.presence({ signal: controller.signal });
      const snapshot = await readApiJson<RozPresence>(response);
      if (controller.signal.aborted) return;
      setSessionId(snapshot.sessionId);
      setNeedsInput(snapshot.needsInput);
      observe(snapshot);
      if (Array.isArray(snapshot.threads)) {
        setThreads(snapshot.threads);
        observeThreads(snapshot.threads);
      }
    } catch {
      if (!controller.signal.aborted) unavailable();
      // Preserve last known presence when offline. Reconnect/focus will catch up.
    }
  }, [observe, observeThreads, unavailable]);

  const threadChanged = useCallback((thread: RozThread) => {
    applyThread(thread);
    void refresh();
  }, [applyThread, refresh]);

  useEffect(() => {
    void refresh();
    return () => request.current?.abort();
  }, [bindingId, refresh]);

  useRealtimePolling({
    eventDebounceMs: 100,
    onRefresh: refresh,
    connectedPollMs: 30_000,
    disconnectedPollMs: 15_000,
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
      if (event.kind === 'roz_thread_changed') invalidate(event);
      // Unlocated legacy frames are invalidations only, never evidence of a Main message.
      if (['roz_main_turn_settled', 'roz_task_event', 'roz_task_deleted', 'roz_session_bound',
        'roz_thread_changed', 'websocket_reconnected'].includes(event.kind ?? '')) reload();
    },
  });

  const mainSessionRunning = Boolean(sessionId && busy.has(sessionId) && !background.has(sessionId));
  const statuses = useMemo(() => new Map(threads?.map(row => [row.threadId, row])), [threads]);
  const active = useMemo(() => ({ ...listing, load: threads ? listing.load : refresh }), [listing, threads, refresh]);
  const value = useMemo(() => ({
    active, statuses, threadChanged, needsInput,
    owner, mainSessionRunning, unread: unreadIds.size > 0, threads, unreadIds, cursors,
    acknowledge: chatOpen ? acknowledge : undefined, refreshPresence: refresh,
  }), [active, statuses, threadChanged, needsInput, owner, mainSessionRunning, unreadIds, threads, cursors, chatOpen, acknowledge, refresh]);
  return <Presence.Provider value={value}>{children}</Presence.Provider>;
}

/** Mounted once by the project workspace so collapsed, mobile and hidden views share one observer. */
export function RozPresenceProvider(props: PresenceProps) {
  const { user } = useAuth();
  const owner = user ? String(user.id ?? user.username) : '';
  return owner ? <AccountPresence key={owner} owner={owner} {...props} /> : <>{props.children}</>;
}
