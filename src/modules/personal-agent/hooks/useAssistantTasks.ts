import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';
import type { AgentDetail, AgentTask } from '@shared/personal-agent';

const handleAssistantTaskEvent = (event: ServerEvent, triggerRefresh: () => void) => {
  if (event.kind === 'assistant_task_event' || event.kind === 'assistant_task_deleted') {
    triggerRefresh();
  }
};

/**
 * Loads either the personal-agent task list or one task's detail view and keeps
 * it synchronized via WebSocket notifications, focus refresh, and visibility-aware polling.
 */
export function useAssistantTasks(taskId?: string) {
  // Latest task list snapshot for the overview route (`/assistant/tasks`).
  const [tasks, setTasks] = useState<AgentTask[]>([]);
  // Latest detail snapshot for a selected task route (`/assistant/tasks/:id`).
  const [detail, setDetail] = useState<AgentDetail>();
  // Most recent fetch error, displayed without wiping already-loaded data on transient failures.
  const [error, setError] = useState('');
  // Distinguishes the initial fetch for the current route from an empty task list.
  const [loaded, setLoaded] = useState(false);
  const ticket = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++ticket.current;
    try {
      if (taskId) {
        const current = await readApiJson<AgentDetail>(await api.personalAgent.taskDetail(taskId));
        if (ticket.current !== seq) return;
        setDetail(current);
      } else {
        const items = await readApiJson<AgentTask[]>(await api.personalAgent.tasks());
        if (ticket.current !== seq) return;
        setTasks(items);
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
    onEvent: handleAssistantTaskEvent,
    connectedPollMs: 30_000,
    disconnectedPollMs: 5_000,
    refreshOnFocus: true,
  });

  return { tasks, detail, error, loaded, refresh };
}
