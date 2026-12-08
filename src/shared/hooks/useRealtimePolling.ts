import { useEffect, useLayoutEffect, useRef } from 'react';

import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';

/** Coalesces back-to-back `visibilitychange` and `window.focus` events when returning to a tab. */
const FOCUS_COALESCE_MS = 250;

type UseRealtimePollingOptions = {
  /** Whether polling and subscriptions are active. */
  enabled?: boolean;
  /**
   * Callback invoked on matching WebSocket events, coalesced focus/visibility events,
   * and polling intervals. Callers own their initial mount fetch and loading state.
   */
  onRefresh: () => void | Promise<void>;
  /**
   * Handler invoked for each WebSocket server event. Call `triggerRefresh()` to
   * schedule a (possibly debounced) refresh, or perform explicit event side effects.
   */
  onEvent?: (event: ServerEvent, triggerRefresh: () => void) => void;
  /** Optional debounce window (ms) for coalescing bursty WebSocket events. */
  eventDebounceMs?: number;
  /** Polling interval (ms) while the WebSocket is connected. Omit or 0 to disable connected polling. */
  connectedPollMs?: number;
  /** Polling interval (ms) while the WebSocket is disconnected. Defaults to `connectedPollMs`. */
  disconnectedPollMs?: number;
  /** Refresh when the browser window gains focus or the document becomes visible. */
  refreshOnFocus?: boolean;
};

/**
 * Unified realtime synchronization hook used by schedules and personal-agent views.
 * Combines WebSocket event subscription (with optional debounce), visibility-aware
 * connected/disconnected polling, and coalesced focus/visibility refresh in one place.
 * Initial mount fetching remains the caller's responsibility.
 */
export function useRealtimePolling({
  enabled = true,
  onRefresh,
  onEvent,
  eventDebounceMs = 0,
  connectedPollMs = 0,
  disconnectedPollMs = connectedPollMs,
  refreshOnFocus = true,
}: UseRealtimePollingOptions): void {
  const socket = useOptionalWebSocket();
  const subscribe = socket?.subscribe;
  const isConnected = socket?.isConnected ?? false;

  const refreshRef = useRef(onRefresh);
  const onEventRef = useRef(onEvent);

  useLayoutEffect(() => {
    refreshRef.current = onRefresh;
    onEventRef.current = onEvent;
  }, [onRefresh, onEvent]);

  useEffect(() => {
    if (!enabled) return;

    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    let lastFocusRefreshAt = -Infinity;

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
      onEventRef.current?.(event, scheduleDebounced);
    });

    const intervalMs = isConnected ? connectedPollMs : disconnectedPollMs;
    const pollTimer = intervalMs > 0
      ? window.setInterval(() => {
          if (!document.hidden) {
            trigger();
          }
        }, intervalMs)
      : null;

    const triggerFocusRefresh = () => {
      const now = Date.now();
      if (now - lastFocusRefreshAt < FOCUS_COALESCE_MS) return;
      lastFocusRefreshAt = now;
      trigger();
    };

    const handleFocus = () => triggerFocusRefresh();
    const handleVisibilityChange = () => {
      if (!document.hidden) triggerFocusRefresh();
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
