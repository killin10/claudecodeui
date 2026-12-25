import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useTaskListOverview } from '@/modules/roz/hooks/useRozOverview';
import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';
import type { RozDetail, RozTaskPage, RozTaskScope } from '@shared/roz';

const PAGE_SIZE = 30;
const handleRozTaskEvent = (event: ServerEvent, triggerRefresh: () => void) => {
  if (event.kind === 'roz_task_event' || event.kind === 'roz_task_deleted' || event.kind === 'websocket_reconnected') {
    triggerRefresh();
  }
};

// Re-read the loaded prefix on refresh: prepends, removals and reordered timestamps shift every offset.
async function readPages(scope: RozTaskScope, query: string, depth: number, signal: AbortSignal, previous?: RozTaskPage) {
  let items = previous?.items ?? [];
  let restarted = false;
  while (true) {
    const params = { scope, query, offset: items.length, limit: Math.min(300, depth - items.length) };
    const page = await readApiJson<RozTaskPage>(await api.roz.taskList(params, { signal }));
    signal.throwIfAborted();
    if (previous) {
      const seen = new Set(items.map(item => item.id));
      if (page.total !== previous.total || page.items.some(item => seen.has(item.id))) {
        // Data changed between clicks, before a socket notification reached us.
        // Bound retries under continuous writes; keep the last good snapshot until the next refresh.
        if (restarted) return undefined;
        restarted = true;
        previous = undefined;
        items = [];
        continue;
      }
    }
    items = items.concat(page.items);
    if (page.nextOffset === null || items.length >= depth) return { ...page, items };
    previous = page;
  }
}

function useTaskPages(scope: RozTaskScope, query: string, enabled: boolean) {
  const key = enabled ? `${scope}:${query}` : '';
  // Keep data tagged with the filter that produced it, including during debounce and route changes.
  const [result, setResult] = useState<{ key: string; page?: RozTaskPage; loading: boolean; error?: string }>();
  const request = useRef<AbortController>();
  const depth = useRef(PAGE_SIZE);
  const read = useCallback(async (previous?: RozTaskPage) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (previous) depth.current = previous.items.length + PAGE_SIZE;
    setResult(old => ({ key, page: old?.key === key ? old.page : undefined, loading: true }));
    try {
      const page = await readPages(scope, query, depth.current, controller.signal, previous);
      if (!controller.signal.aborted) {
        setResult(old => ({ key, page: page ?? old?.page, loading: false }));
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setResult(old => ({ key, page: old?.page, loading: false, error: (err as Error).message }));
      }
    }
  }, [key, scope, query]);

  // A command started under an old filter must refresh the current one, not resurrect the old page.
  const refreshPage = useRef<() => Promise<void>>();
  useLayoutEffect(() => {
    if (!key) return;
    depth.current = PAGE_SIZE;
    const start = () => {
      refreshPage.current = read;
      void read();
    };
    const timer = query ? window.setTimeout(start, 250) : undefined;
    if (!query) start();
    return () => {
      window.clearTimeout(timer);
      request.current?.abort();
      refreshPage.current = undefined;
    };
  }, [key, read, query]);

  const current = key && key === result?.key ? result : undefined;
  return {
    page: current?.page,
    pageError: current?.error,
    loading: enabled && (!current || current.loading),
    loadMore: () => {
      if (current?.page && !current.loading && current.page.nextOffset !== null) void read(current.page);
    },
    refreshPage,
  };
}

/** Keeps RozTasksView's live snapshot independent of optional history/search pages and task details. */
export function useRozTasks(taskId: string | undefined, scope: RozTaskScope, showClosed: boolean, query: string) {
  // The unfiltered live snapshot stays available while searching and feeds the workspace header.
  const [live, setLive] = useState<RozTaskPage>();
  // Latest detail snapshot for a selected task route (`/roz/tasks/:id`).
  const [detail, setDetail] = useState<RozDetail>();
  // Keep previously loaded data visible on transient failures.
  const [failure, setFailure] = useState<{ taskId?: string; message: string }>();
  const request = useRef<AbortController>();
  useTaskListOverview(live?.items, !taskId);
  const paging = !taskId && (!!query || scope === 'closed' || (scope === 'all' && showClosed));
  const { refreshPage, ...pages } = useTaskPages(query ? scope : 'closed', query, paging);

  const read = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    try {
      if (taskId) {
        const current = await readApiJson<RozDetail>(await api.roz.taskDetail(taskId, { signal }));
        if (!signal.aborted) setDetail(current);
      } else {
        const snapshot = await readApiJson<RozTaskPage>(await api.roz.taskList({}, { signal }));
        if (!signal.aborted) setLive(snapshot);
      }
      if (!signal.aborted) setFailure(undefined);
    } catch (err) {
      if (!signal.aborted) setFailure({ taskId, message: (err as Error).message });
    }
  }, [taskId]);

  useEffect(() => {
    void read();
    return () => request.current?.abort();
  }, [read]);

  const refresh = useCallback(async () => {
    await Promise.all([read(), refreshPage.current?.()]);
  }, [read, refreshPage]);
  useRealtimePolling({
    onRefresh: refresh,
    onEvent: handleRozTaskEvent,
    connectedPollMs: 30_000,
    disconnectedPollMs: 5_000,
    refreshOnFocus: true,
  });

  const error = failure && failure.taskId === taskId ? failure.message : pages.pageError;
  return { live, detail: detail?.task.id === taskId ? detail : undefined, error, refresh, ...pages };
}
