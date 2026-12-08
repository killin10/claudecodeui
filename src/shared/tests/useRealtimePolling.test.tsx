import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';

const wsState = vi.hoisted(() => ({
  isConnected: true,
  listeners: new Set<(event: ServerEvent) => void>(),
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useOptionalWebSocket: () => ({
    isConnected: wsState.isConnected,
    subscribe: (listener: (event: ServerEvent) => void) => {
      wsState.listeners.add(listener);
      return () => {
        wsState.listeners.delete(listener);
      };
    },
  }),
}));

describe('useRealtimePolling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    wsState.isConnected = true;
    wsState.listeners.clear();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('coalesces rapid visibilitychange and window.focus events into a single refresh', () => {
    const onRefresh = vi.fn();
    renderHook(() =>
      useRealtimePolling({
        enabled: true,
        onRefresh,
        refreshOnFocus: true,
      }),
    );

    // Initial mount refresh is owned by the caller, not the hook.
    expect(onRefresh).not.toHaveBeenCalled();

    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // Another focus event within 250ms stays coalesced.
    act(() => {
      vi.advanceTimersByTime(100);
      window.dispatchEvent(new Event('focus'));
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    // After the coalesce window passes, focus triggers a fresh refresh.
    act(() => {
      vi.advanceTimersByTime(200);
      window.dispatchEvent(new Event('focus'));
    });
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('invokes explicit onEvent handler with debounced triggerRefresh and allows non-refresh side effects', () => {
    const onRefresh = vi.fn();
    const deletedEvents: ServerEvent[] = [];

    renderHook(() =>
      useRealtimePolling({
        enabled: true,
        onRefresh,
        eventDebounceMs: 150,
        refreshOnFocus: false,
        onEvent: (event, triggerRefresh) => {
          if (event.kind === 'deleted') {
            deletedEvents.push(event);
            return;
          }
          if (event.kind === 'updated') {
            triggerRefresh();
          }
        },
      }),
    );

    act(() => {
      for (const listener of wsState.listeners) {
        listener({ kind: 'deleted' });
        listener({ kind: 'updated' });
        listener({ kind: 'updated' });
      }
    });
    expect(deletedEvents).toHaveLength(1);
    expect(onRefresh).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('polls on connected/disconnected intervals and skips hidden tabs', () => {
    const onRefresh = vi.fn();
    const { rerender } = renderHook(() =>
      useRealtimePolling({
        enabled: true,
        onRefresh,
        connectedPollMs: 10_000,
        disconnectedPollMs: 2_000,
        refreshOnFocus: false,
      }),
    );

    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    wsState.isConnected = false;
    rerender();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(onRefresh).toHaveBeenCalledTimes(2);
  });
});
