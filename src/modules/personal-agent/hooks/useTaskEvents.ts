import { useContext, useEffect, useRef, useState } from 'react';

import { AssistantExecutionContext } from '@/modules/personal-agent/context/AssistantExecutionContext';
import { api, readApiJson } from '@/shared/api';
import { useOptionalWebSocket } from '@/shared/context/WebSocketContext';
import type { AgentTaskEvent } from '@shared/personal-agent';

/** The assistant's native transcript reads durable events on mount, reconnect and notification. */
export function useTaskEvents() {
  const enabled = Boolean(useContext(AssistantExecutionContext));
  const ws = useOptionalWebSocket();
  const subscribe = ws?.subscribe;
  // The cursor and displayed events advance together, including when multiple socket frames arrive.
  const [events, setEvents] = useState<AgentTaskEvent[]>([]);
  // Reload historical links and file locations when a task is removed on any device.
  const [revision, setRevision] = useState(0);
  const cursorRef = useRef(0);
  const rowsRef = useRef<AgentTaskEvent[]>([]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    cursorRef.current = 0;
    rowsRef.current = [];
    let reading = false;
    let dirty = false;
    async function refresh() {
      dirty = true;
      if (reading) return;
      reading = true;
      try {
        while (active && dirty) {
          dirty = false;
          const page = await readApiJson<AgentTaskEvent[]>(
            await api.personalAgent.events(cursorRef.current),
          );
          if (!active) return;
          if (page.length) {
            rowsRef.current = [...rowsRef.current, ...page];
            cursorRef.current = page[page.length - 1].id;
            setEvents(rowsRef.current);
          } else if (cursorRef.current === 0) {
            setEvents([]);
          }
          if (page.length === 100) dirty = true;
        }
      } catch (error) {
        console.error('Could not load assistant task updates', error);
      } finally {
        reading = false;
      }
    }
    void refresh();
    const unsubscribe = subscribe?.(event => {
      if (event.kind === 'assistant_task_event' || event.kind === 'websocket_reconnected') void refresh();
      if (event.kind === 'assistant_task_deleted') setRevision(value => value + 1);
    });
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    const retry = window.setInterval(() => { if (!document.hidden) void refresh(); }, 30000);
    return () => {
      active = false;
      unsubscribe?.();
      clearInterval(retry);
      window.removeEventListener('focus', focus);
    };
  }, [enabled, subscribe, revision]);
  return enabled ? events : [];
}
