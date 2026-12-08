import { useCallback, useEffect, useRef, useState } from 'react';

import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';

const REFRESH_KINDS = new Set(['schedules_changed', 'session_submission_changed', 'websocket_reconnected']);

type PaginatedResult<T> = {
  items: T[];
  nextToken: string | null;
};

type UseScheduleFeedOptions = {
  /** Optional handler overriding which WebSocket events trigger a debounced refresh. */
  onEvent?: (event: ServerEvent, triggerRefresh: () => void) => void;
};

const defaultOnEvent = (event: ServerEvent, triggerRefresh: () => void) => {
  if (REFRESH_KINDS.has(String(event.kind))) {
    triggerRefresh();
  }
};

/**
 * Shared paginated live-feed hook for schedules and schedule execution history.
 * Re-reads all loaded pages on mutation, realtime WebSocket event (debounced),
 * or visibility-aware 60s safety poll while discarding stale out-of-order responses.
 */
export function useScheduleFeed<T>(
  fetchPage: (token?: string) => Promise<PaginatedResult<T>>,
  options?: UseScheduleFeedOptions,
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

  const loadPages = useCallback(
    async (targetPages: number, currentGeneration: number): Promise<PaginatedResult<T> | null> => {
      let nextToken: string | null = null;
      const items: T[] = [];
      for (let i = 0; i < targetPages; i++) {
        const result = await fetchPage(nextToken ?? undefined);
        if (generation.current !== currentGeneration) return null;
        items.push(...result.items);
        nextToken = result.nextToken;
        if (!nextToken) break;
      }
      return { items, nextToken };
    },
    [fetchPage],
  );

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const result = await loadPages(pages.current, current);
      if (!result) return;
      setPage(result);
      setError('');
    } catch (e) {
      if (generation.current === current) setError((e as Error).message);
    } finally {
      if (generation.current === current) setLoading(false);
    }
  }, [loadPages]);

  useEffect(() => {
    const requestEpoch = generation;
    pages.current = 1;
    void refresh();
    return () => {
      requestEpoch.current++;
    };
  }, [refresh]);

  useRealtimePolling({
    enabled: true,
    onRefresh: refresh,
    onEvent: options?.onEvent ?? defaultOnEvent,
    eventDebounceMs: 150,
    connectedPollMs: 60_000,
    disconnectedPollMs: 60_000,
    refreshOnFocus: false,
  });

  const more = useCallback(async () => {
    if (loadingMore.current) return;
    loadingMore.current = true;
    const previousPages = pages.current;
    pages.current = previousPages + 1;
    const current = ++generation.current;
    try {
      const result = await loadPages(pages.current, current);
      if (!result) return;
      setPage(result);
      setError('');
    } catch (e) {
      pages.current = previousPages;
      if (generation.current === current) setError((e as Error).message);
    } finally {
      loadingMore.current = false;
      if (generation.current === current) setLoading(false);
    }
  }, [loadPages]);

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
