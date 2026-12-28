import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { RozPresence, RozThread } from '@shared/roz';
import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';

async function readPages(state: 'open' | 'archived', signal: AbortSignal) {
  const items = new Map<string, RozThread>();
  let offset = 0;
  while (!signal.aborted) {
    const page = await readApiJson<{ items: RozThread[]; nextOffset: number | null }>(
      await api.roz.threads(state, offset, { signal }));
    for (const item of page.items) items.set(item.id, item);
    if (page.nextOffset === null) break;
    if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error();
    offset = page.nextOffset;
  }
  return [...items.values()];
}

function useThreadPages(state: 'open' | 'archived', onStaleChange?: (stale: boolean) => void) {
  // Publish whole snapshots only. Refresh failures leave the last good order on screen.
  const [items, setItems] = useState<RozThread[]>();
  // A retry remains available even when the initial request has no titles to show.
  const [failed, setFailed] = useState(false);
  const flight = useRef<AbortController>();
  const queued = useRef(false);
  const cancel = useCallback(() => {
    flight.current?.abort();
    flight.current = undefined;
    queued.current = false;
  }, []);
  useLayoutEffect(() => cancel, [cancel]);
  const load = useCallback(async () => {
    onStaleChange?.(false);
    if (flight.current) {
      queued.current = true;
      return;
    }
    const controller = new AbortController();
    flight.current = controller;
    do {
      queued.current = false;
      try {
        const rows = await readPages(state, controller.signal);
        if (controller.signal.aborted) return;
        if (!queued.current) {
          setItems(rows);
          setFailed(false);
        }
      } catch {
        if (controller.signal.aborted) return;
        if (!queued.current) {
          // Retry on the next snapshot even when no thread versions have changed.
          onStaleChange?.(true);
          setFailed(true);
        }
      }
    } while (queued.current);
    flight.current = undefined;
  }, [state, onStaleChange]);
  return { items, setItems, failed, setFailed, load, cancel };
}

/** Archive reads are private to the explicitly opened archive menu. */
export function useArchivedThreads(enabled: boolean) {
  const { items, failed, load } = useThreadPages('archived');
  useLayoutEffect(() => { if (enabled) void load(); }, [enabled, load]);
  useRealtimePolling({ enabled, onRefresh: load, eventDebounceMs: 150, onEvent(event, refresh) {
    if (event.kind === 'roz_thread_changed' || event.kind === 'websocket_reconnected') refresh();
  } });
  return { items, failed, load };
}

/** One observer per account. Presence polls compare membership/versions, never activity counters. */
export function useOpenThreads() {
  const versions = useRef<Map<string, number>>();
  const dirty = useRef(false);
  const setStale = useCallback((stale: boolean) => { dirty.current = stale; }, []);
  const { items, setItems, failed, setFailed, load, cancel } = useThreadPages('open', setStale);
  const observeThreads = useCallback((threads: RozPresence['threads']) => {
    const previous = versions.current;
    const changed = !previous || previous.size !== threads.length ||
      threads.some(row => previous.get(row.threadId) !== row.version);
    if (!dirty.current && !changed) return;
    const next = new Map(threads.map(row => [row.threadId, row.version]));
    versions.current = next;
    if (!next.size) {
      dirty.current = false;
      cancel();
      setItems([]);
      setFailed(false);
      return;
    }
    if (previous && [...previous.keys()].some(id => !next.has(id))) {
      setItems(rows => rows?.filter(row => next.has(row.id)));
    }
    void load();
  }, [cancel, load, setFailed, setItems]);

  const invalidate = useCallback((event: ServerEvent) => {
    const { threadId, change, version } = event;
    if (typeof threadId === 'string' && typeof version === 'number'
      && (versions.current?.get(threadId) ?? -1) >= version) return;
    dirty.current = true;
    if (change === 'archive' && typeof threadId === 'string') {
      cancel();
      setItems(rows => rows?.filter(row => row.id !== threadId));
      return threadId;
    }
  }, [cancel, setItems]);

  const applyThread = useCallback((thread: RozThread) => {
    cancel();
    dirty.current = true;
    setItems(rows => {
      const rest = (rows ?? []).filter(row => row.id !== thread.id);
      return thread.archivedAt ? rest : [thread, ...rest];
    });
  }, [cancel, setItems]);
  const unavailable = useCallback(() => {
    if (!versions.current) setFailed(true);
  }, [setFailed]);
  const listing = useMemo(() => ({ items, failed, load }), [items, failed, load]);
  return { listing, observeThreads, invalidate, applyThread, unavailable };
}
