import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { RozTaskEvent } from '@shared/roz';

// The timeline contract calls failures "issue". Normalize alternate wire names
// before either the notification or the expanded card looks up its styling.
function normalizeEventKind(kind: RozTaskEvent['kind'] | 'alert' | 'error'): RozTaskEvent['kind'] {
  return kind === 'alert' || kind === 'error' ? 'issue' : kind;
}

/** Each owner/thread/binding bridge owns one REST cursor. A replay never modifies either read watermark. */
export function useTaskEvents(enabled: boolean, threadId?: string, latest = 0) {
  // Publish merged rows with the presence snapshot covered by a complete catch-up.
  const [feed, setFeed] = useState<{ rows: RozTaskEvent[]; through?: number }>({ rows: [] });
  // A rename or deletion can change cards before the REST cursor.
  const [revision, setRevision] = useState(0);
  const refresh = useRef<(latest?: number) => void>(() => {});
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    let cursor = 0;
    let through = 0;
    let flight = false;
    let dirty = false;
    const rows = new Map<number, RozTaskEvent>();
    async function load(watermark = through) {
      through = Math.max(through, watermark);
      dirty = true;
      if (flight) return;
      flight = true;
      try {
        while (dirty && !signal.aborted) {
          dirty = false;
          const page = await readApiJson<RozTaskEvent[]>(await api.roz.events(cursor, { threadId, signal }));
          if (signal.aborted) return;
          const previous = cursor;
          for (const event of page) {
            const kind = normalizeEventKind(event.kind);
            rows.set(event.id, kind === event.kind ? event : { ...event, kind });
            cursor = Math.max(cursor, event.id);
          }
          if (page.length === 100) {
            if (cursor === previous) throw new Error('Stalled event cursor');
            dirty = true;
          }
          if (!dirty) setFeed({ rows: [...rows.values()].sort((a, b) => a.id - b.id), through });
        }
      } catch {
        // Never acknowledge an incomplete replay. The next invalidation retries this cursor.
      } finally {
        flight = false;
      }
    }
    refresh.current = load;
    return () => {
      controller.abort();
      refresh.current = () => {};
    };
  }, [enabled, revision, threadId]);

  useEffect(() => { refresh.current(latest); }, [enabled, revision, threadId, latest]);
  const fetchEvents = useCallback(() => refresh.current(), []);
  useRealtimePolling({
    enabled,
    onRefresh: fetchEvents,
    onEvent(event, trigger) {
      if (event.kind === 'websocket_reconnected') return trigger();
      if (event.kind !== 'roz_task_deleted' && event.kind !== 'roz_task_event') return;
      if (event.threadId !== undefined && event.threadId !== (threadId ?? null)) return;
      if (event.kind === 'roz_task_deleted' || event.titleChanged) setRevision(value => value + 1);
      else trigger();
    },
    connectedPollMs: 30_000,
    disconnectedPollMs: 15_000,
  });
  return { events: enabled ? feed.rows : [], loaded: enabled && feed.through !== undefined, through: feed.through };
}
