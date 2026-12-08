import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ServerEvent } from '@/shared/types';
import type { AgentTaskEvent } from '@shared/personal-agent';

/** The assistant's native transcript reads durable events on mount, reconnect and notification. */
export function useTaskEvents(enabled: boolean) {
  // The cursor and displayed events advance together, including when multiple socket frames arrive.
  const [events, setEvents] = useState<AgentTaskEvent[]>([]);
  // Reload historical links and file locations from cursor 0 when a task is removed on any device.
  const [revision, setRevision] = useState(0);
  const cursorRef = useRef(0);
  const rowsRef = useRef<AgentTaskEvent[]>([]);
  const generationRef = useRef(0);
  const inFlightGenRef = useRef(0);
  const dirtyRef = useRef(false);

  const fetchEvents = useCallback(async () => {
    const gen = generationRef.current;
    dirtyRef.current = true;
    if (inFlightGenRef.current === gen) return;
    inFlightGenRef.current = gen;
    try {
      while (generationRef.current === gen && dirtyRef.current) {
        dirtyRef.current = false;
        const page = await readApiJson<AgentTaskEvent[]>(
          await api.personalAgent.events(cursorRef.current),
        );
        if (generationRef.current !== gen) return;
        if (page.length) {
          rowsRef.current = [...rowsRef.current, ...page];
          cursorRef.current = page[page.length - 1].id;
          setEvents(rowsRef.current);
        } else if (cursorRef.current === 0) {
          setEvents([]);
        }
        if (page.length === 100) dirtyRef.current = true;
      }
    } catch (error) {
      console.error('Could not load assistant task updates', error);
    } finally {
      if (inFlightGenRef.current === gen) {
        inFlightGenRef.current = 0;
      }
    }
  }, []);

  useEffect(() => {
    generationRef.current += 1;
    if (!enabled) return;
    cursorRef.current = 0;
    rowsRef.current = [];
    void fetchEvents();
    return () => {
      generationRef.current += 1;
    };
  }, [enabled, revision, fetchEvents]);

  const handleEvent = useCallback((event: ServerEvent, triggerRefresh: () => void) => {
    if (event.kind === 'assistant_task_deleted') {
      setRevision((value) => value + 1);
      return;
    }
    if (event.kind === 'assistant_task_event' || event.kind === 'websocket_reconnected') {
      triggerRefresh();
    }
  }, []);

  useRealtimePolling({
    enabled,
    onRefresh: fetchEvents,
    onEvent: handleEvent,
    connectedPollMs: 30_000,
    disconnectedPollMs: 30_000,
    refreshOnFocus: true,
  });

  return enabled ? events : [];
}
