import { useCallback, useEffect, useRef, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { RozTaskSessionContext } from '@shared/roz';

/** WorkspaceMain checks direct session routes before enabling the ordinary composer. */
export function useTaskSession(sessionId?: string | null) {
  // Key results by route so navigation cannot briefly unlock a task's composer
  // or put the previous task behind the Stop button.
  const [result, setResult] = useState<{ id: string; context?: RozTaskSessionContext | null; error?: string }>();
  const refreshCurrent = useRef<() => Promise<void>>(async () => {});
  const refresh = useCallback(() => refreshCurrent.current(), []);
  useEffect(() => {
    if (!sessionId) return;
    let request: AbortController | undefined;
    async function load(id: string) {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const response = await api.roz.taskSession(id, { signal: controller.signal });
        const context = response.status === 404 ? null : await readApiJson<RozTaskSessionContext | null>(response);
        if (!controller.signal.aborted) setResult({ id, context });
      } catch (cause) {
        if (!controller.signal.aborted) setResult({ id, error: (cause as Error).message });
      }
    }
    refreshCurrent.current = () => load(sessionId);
    void load(sessionId);
    return () => {
      request?.abort();
      refreshCurrent.current = async () => {};
    };
  }, [sessionId]);
  const current = result?.id === sessionId ? result : undefined;
  useRealtimePolling({
    enabled: Boolean(sessionId),
    onRefresh: refresh,
    onEvent: (event, trigger) => {
      if (['roz_task_event', 'roz_task_deleted', 'websocket_reconnected'].includes(event.kind ?? '')) trigger();
    },
    eventDebounceMs: 120,
    connectedPollMs: current?.context === null ? 0 : 30_000,
    disconnectedPollMs: current?.context === null ? 0 : 5_000,
  });
  return { context: current?.context, error: current?.error, checking: Boolean(sessionId) && current?.context === undefined, refresh };
}
