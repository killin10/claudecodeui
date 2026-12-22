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
    const controller = new AbortController();
    let inFlight: Promise<void> | undefined;
    let trailing = false;
    async function load(id: string) {
      try {
        const response = await api.roz.taskSession(id, { signal: controller.signal });
        const context = response.status === 404 ? null : await readApiJson<RozTaskSessionContext | null>(response);
        if (!controller.signal.aborted) setResult({ id, context });
      } catch (cause) {
        if (!controller.signal.aborted) setResult({ id, error: (cause as Error).message });
      }
    }
    // Publish each response even under constant traffic, then cover the entire burst once.
    refreshCurrent.current = () => {
      if (inFlight) {
        trailing = true;
        return inFlight;
      }
      inFlight = (async () => {
        do {
          trailing = false;
          await load(sessionId);
        } while (trailing && !controller.signal.aborted);
        inFlight = undefined;
      })();
      return inFlight;
    };
    void refreshCurrent.current();
    return () => {
      controller.abort();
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
