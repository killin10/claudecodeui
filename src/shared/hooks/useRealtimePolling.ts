import { useEffect, useRef } from 'react';

import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';

type UseRealtimePollingOptions = {
  /** Whether polling and subscriptions are active. */
  enabled?: boolean;
  /** Callback invoked on initial mount (when enabled), matching WS frames, focus/visibility, and polling intervals. */
  onRefresh: () => void | Promise<void>;
  /** Predicate deciding whether a WebSocket server event should trigger a refresh. */
  shouldRefreshOnEvent?: (event: ServerEvent) => boolean;
  /** Optional debounce window (ms) for coalescing bursty WebSocket events. */
  eventDebounceMs?: number;
  /** Polling interval (ms) while the WebSocket is connected. Omit or 0 to disable connected polling. */
  connectedPollMs?: number;
  /** Polling interval (ms) while the WebSocket is disconnected. Defaults to `connectedPollMs`. */
  disconnectedPollMs?: number;
  /** Refresh immediately when the browser window gains focus or the document becomes visible. */
  refreshOnFocus?: boolean;
};

/**
 * Unified realtime synchronization hook used by schedules and personal-agent views.
 * Combines WebSocket event subscription (with optional debounce), visibility-aware
 * connected/disconnected polling, and window focus/visibility refresh in one place.
 */
export function useRealtimePolling({
  enabled = true,
  onRefresh,
  shouldRefreshOnEvent,
  eventDebounceMs = 0,
  connectedPollMs = 0,
  disconnectedPollMs = connectedPollMs,
  refreshOnFocus = true,
}: UseRealtimePollingOptions): void {
  const socket = useOptionalWebSocket();
  const subscribe = socket?.subscribe;
  const isConnected = socket?.isConnected ?? false;

  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const eventPredicateRef = useRef(shouldRefreshOnEvent);
  eventPredicateRef.current = shouldRefreshOnEvent;

  useEffect(() => {
    if (!enabled) return;

    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    const trigger = () => {
      void refreshRef.current();
    };

    const scheduleDebounced = () => {
      if (eventDebounceMs <= 0) {
        trigger();
        return;
      }
      if (pendingTimer) return;
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        trigger();
      }, eventDebounceMs);
    };

    const unsubscribe = subscribe?.((event: ServerEvent) => {
      if (eventPredicateRef.current?.(event)) {
        scheduleDebounced();
      }
    });

    const intervalMs = isConnected ? connectedPollMs : disconnectedPollMs;
    const pollTimer = intervalMs > 0
      ? window.setInterval(() => {
          if (!document.hidden) {
            trigger();
          }
        }, intervalMs)
      : null;

    const handleFocus = () => trigger();
    const handleVisibilityChange = () => {
      if (!document.hidden) trigger();
    };

    if (refreshOnFocus) {
      window.addEventListener('focus', handleFocus);
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      unsubscribe?.();
      if (pendingTimer) clearTimeout(pendingTimer);
      if (pollTimer !== null) window.clearInterval(pollTimer);
      if (refreshOnFocus) {
        window.removeEventListener('focus', handleFocus);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [enabled, subscribe, isConnected, eventDebounceMs, connectedPollMs, disconnectedPollMs, refreshOnFocus]);
}
