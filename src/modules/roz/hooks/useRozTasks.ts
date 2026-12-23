import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';
import type { RozDetail, RozTask } from '@shared/roz';

const handleRozTaskEvent = (event: ServerEvent, triggerRefresh: () => void) => {
  if (event.kind === 'roz_task_event' || event.kind === 'roz_task_deleted') {
    triggerRefresh();
  }
};

/**
 * Loads either the roz task list or one task's detail view and keeps
 * it synchronized via WebSocket notifications, focus refresh, and visibility-aware polling.
 */
export function useRozTasks(taskId?: string) {
  // Use the same clock for relative times and scheduled filters until the next list refresh.
  const [list, setList] = useState<{ tasks: RozTask[]; receivedAt: number }>({ tasks: [], receivedAt: 0 });
  // Latest detail snapshot for a selected task route (`/roz/tasks/:id`).
  const [detail, setDetail] = useState<RozDetail>();
  // Most recent fetch error, displayed without wiping already-loaded data on transient failures.
  const [error, setError] = useState('');
  // Distinguishes the initial fetch for the current route from an empty task list.
  const [loaded, setLoaded] = useState(false);
  const ticket = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++ticket.current;
    try {
      if (taskId) {
        const current = await readApiJson<RozDetail>(await api.roz.taskDetail(taskId));
        if (ticket.current !== seq) return;
        setDetail(current);
      } else {
        const items = await readApiJson<RozTask[]>(await api.roz.tasks());
        if (ticket.current !== seq) return;
        setList({ tasks: items, receivedAt: Date.now() });
      }
      setLoaded(true);
      setError('');
    } catch (err) {
      if (seq === ticket.current) setError((err as Error).message);
    }
  }, [taskId]);

  useEffect(() => {
    // Only reset the loading gate when navigating between list and task detail (or different tasks),
    // not when WebSocket reconnects in the background.
    setLoaded(false);
    void refresh();
    return () => {
      ++ticket.current;
    };
  }, [taskId, refresh]);

  useRealtimePolling({
    enabled: true,
    onRefresh: refresh,
    onEvent: handleRozTaskEvent,
    connectedPollMs: 30_000,
    disconnectedPollMs: 5_000,
    refreshOnFocus: true,
  });

  return { ...list, detail, error, loaded, refresh };
}
