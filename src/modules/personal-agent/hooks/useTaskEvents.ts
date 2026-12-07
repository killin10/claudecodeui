import { useContext, useEffect, useState } from 'react';

import { AssistantExecutionContext } from '@/modules/personal-agent/context/AssistantExecutionContext';
import { api, readPersonalAgentJson } from '@/shared/api';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { AgentTaskEvent } from '@shared/personal-agent';

/** The assistant's native transcript reads durable events on mount, reconnect and notification. */
export function useTaskEvents() {
  const enabled = Boolean(useContext(AssistantExecutionContext));
  const { subscribe, isConnected } = useWebSocket();
  // The cursor and displayed events advance together, including when multiple socket frames arrive.
  const [events, setEvents] = useState<AgentTaskEvent[]>([]);
  // Reload historical links and file locations when a task is removed on any device.
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let cursor = 0;
    let reading = false;
    let dirty = false;
    const rows: AgentTaskEvent[] = [];
    async function refresh() {
      dirty = true;
      if (reading) return;
      reading = true;
      try {
        while (active && dirty) {
          dirty = false;
          const page = await readPersonalAgentJson<AgentTaskEvent[]>(
            await api.personalAgent.events(cursor),
          );
          if (!active) return;
          rows.push(...page);
          cursor = page[page.length - 1]?.id ?? cursor;
          if (page.length === 100) dirty = true;
          if (page.length || !cursor) setEvents([...rows]);
        }
      } catch (error) {
        console.error('Could not load assistant task updates', error);
      } finally {
        reading = false;
      }
    }
    void refresh();
    const unsubscribe = subscribe(event => {
      if (event.kind === 'assistant_task_event') void refresh();
      if (event.kind === 'assistant_task_deleted') setRevision(value => value + 1);
    });
    const focus = () => void refresh();
    window.addEventListener('focus', focus);
    const retry = window.setInterval(() => { if (!document.hidden) void refresh(); }, 30000);
    return () => {
      active = false;
      unsubscribe();
      clearInterval(retry);
      window.removeEventListener('focus', focus);
    };
  }, [enabled, isConnected, subscribe, revision]);
  return enabled ? events : [];
}
