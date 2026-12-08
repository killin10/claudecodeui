import { useCallback, useEffect, useRef, useState } from 'react';

import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { ServerEvent } from '@/shared/types';

const REFRESH_KINDS = new Set(['schedules_changed', 'session_submission_changed', 'websocket_reconnected']);

type PaginatedResult<T> = {
  items: T[];
  nextToken: string | null;
};

/**
 * Shared paginated live-feed hook for schedules and schedule execution history.
 * Re-reads all loaded pages on mutation, realtime WebSocket event (debounced),
 * or 60s safety poll while discarding stale out-of-order responses.
 */
export function useScheduleFeed<T>(
  fetchPage: (token?: string) => Promise<PaginatedResult<T>>,
) {
  // Loaded server records and continuation cursor; null until the first fetch succeeds.
  const [page, setPage] = useState<PaginatedResult<T> | null>(null);
  // Distinguishes a failed fetch from a valid empty feed.
  const [error, setError] = useState('');
  // Initial loading flag hides empty-state copy until a response arrives.
  const [loading, setLoading] = useState(true);
  const pages = useRef(1);
  const generation = useRef(0);
  const loadingMore = useRef(false);
  // Optional so schedule views also render cleanly outside WebSocketProvider in tests.
  const socket = useOptionalWebSocket();
  const subscribe = socket?.subscribe;

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      let nextToken: string | null = null;
      const items: T[] = [];
      for (let i = 0; i < pages.current; i++) {
        const result = await fetchPage(nextToken ?? undefined);
        if (generation.current !== current) return;
        items.push(...result.items);
        nextToken = result.nextToken;
        if (!nextToken) break;
      }
      setPage({ items, nextToken });
      setError('');
    } catch (e) {
      if (generation.current === current) setError((e as Error).message);
    } finally {
      if (generation.current === current) setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => {
    const requestEpoch = generation;
    pages.current = 1;
    void refresh();
    const timer = setInterval(() => void refresh(), 60_000);
    return () => {
      clearInterval(timer);
      requestEpoch.current++;
    };
  }, [refresh]);

  useEffect(() => {
    if (!subscribe) return;
    let pending: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribe((event: ServerEvent) => {
      if (!REFRESH_KINDS.has(String(event.kind)) || pending) return;
      pending = setTimeout(() => {
        pending = null;
        void refresh();
      }, 150);
    });
    return () => {
      unsubscribe();
      if (pending) clearTimeout(pending);
    };
  }, [refresh, subscribe]);

  const more = useCallback(async () => {
    if (loadingMore.current) return;
    loadingMore.current = true;
    const previousPages = pages.current;
    pages.current = previousPages + 1;
    const current = ++generation.current;
    try {
      let nextToken: string | null = null;
      const items: T[] = [];
      for (let i = 0; i < pages.current; i++) {
        const result = await fetchPage(nextToken ?? undefined);
        if (generation.current !== current) return;
        items.push(...result.items);
        nextToken = result.nextToken;
        if (!nextToken) break;
      }
      setPage({ items, nextToken });
      setError('');
    } catch (e) {
      pages.current = previousPages;
      if (generation.current === current) setError((e as Error).message);
    } finally {
      loadingMore.current = false;
      if (generation.current === current) setLoading(false);
    }
  }, [fetchPage]);

  return {
    page,
    items: page?.items ?? [],
    nextToken: page?.nextToken ?? null,
    error,
    loading,
    refresh,
    more,
  };
}
