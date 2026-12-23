import { useCallback, useEffect, useRef, useState } from 'react';

import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';

const REFRESH_KINDS = new Set(['schedules_changed', 'session_submission_changed', 'websocket_reconnected']);

type PaginatedResult<T> = {
  items: T[];
  nextToken: string | null;
};

type UseScheduleFeedOptions = {
  /** Task filters and counters need the whole list, while history is paged on demand. */
  allPages?: boolean;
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
 * Re-reads loaded pages on mutation, realtime WebSocket event (debounced), or
 * visibility-aware 60s safety poll while appending incrementally on Load More
 * and discarding stale out-of-order responses.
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
  const allPages = options?.allPages;
  const pageRef = useRef<PaginatedResult<T> | null>(null);
  const pages = useRef(1);
  const generation = useRef(0);
  const loadingMoreGeneration = useRef(-1);

  const loadPages = useCallback(
    async (
      targetPages: number,
      currentGeneration: number,
    ): Promise<{ result: PaginatedResult<T>; loadedPages: number } | null> => {
      let nextToken: string | null = null;
      const items: T[] = [];
      let loadedPages = 0;
      for (let i = 0; i < targetPages; i++) {
        const result = await fetchPage(nextToken ?? undefined);
        if (generation.current !== currentGeneration) return null;
        loadedPages += 1;
        items.push(...result.items);
        nextToken = result.nextToken;
        if (!nextToken) break;
      }
      return { result: { items, nextToken }, loadedPages };
    },
    [fetchPage],
  );

  const refresh = useCallback(async () => {
    const current = ++generation.current;
    try {
      const loaded = await loadPages(allPages ? Infinity : pages.current, current);
      if (!loaded) return;
      pages.current = Math.max(1, loaded.loadedPages);
      pageRef.current = loaded.result;
      setPage(loaded.result);
      setError('');
    } catch (e) {
      if (generation.current === current) setError((e as Error).message);
    } finally {
      if (generation.current === current) setLoading(false);
    }
  }, [allPages, loadPages]);

  useEffect(() => {
    const requestEpoch = generation;
    pages.current = 1;
    pageRef.current = null;
    loadingMoreGeneration.current = -1;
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
    const token = pageRef.current?.nextToken;
    if (!token || loadingMoreGeneration.current === generation.current) return;
    const current = ++generation.current;
    loadingMoreGeneration.current = current;
    try {
      const next = await fetchPage(token);
      if (generation.current !== current) return;
      const previous = pageRef.current;
      const merged: PaginatedResult<T> = {
        items: [...(previous?.items ?? []), ...next.items],
        nextToken: next.nextToken,
      };
      pages.current += 1;
      pageRef.current = merged;
      setPage(merged);
      setError('');
    } catch (e) {
      if (generation.current === current) setError((e as Error).message);
    } finally {
      if (loadingMoreGeneration.current === current) loadingMoreGeneration.current = -1;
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
