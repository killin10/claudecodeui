import { useEffect, useRef } from 'react';

type PolledSlot = {
  status?: string;
  merged?: unknown[];
  serverMessages?: unknown[];
} | undefined;

type UseSessionHistoryPollingOptions = {
  viewedSession: string | undefined;
  isProcessing: boolean;
  hasRows: boolean;
  reloadCount: number;
  loadFirstPage: (sessionId: string, signal: AbortSignal) => Promise<PolledSlot>;
  getSessionSlot: (sessionId: string) => PolledSlot;
  onPollingExhausted: (sessionId: string) => void;
};

// A CLI-created session can precede the native transcript on disk by over 90s.
const HISTORY_POLL_DELAYS_MS = [2000, 4000, 8000, 16000, 20000, 20000, 20000, 20000, 20000] as const;

/**
 * Used by `useChatSessionState` to poll an empty processing session with
 * exponential backoff until its first native transcript page lands or retries exhaust.
 */
export function useSessionHistoryPolling({
  viewedSession,
  isProcessing,
  hasRows,
  reloadCount,
  loadFirstPage,
  getSessionSlot,
  onPollingExhausted,
}: UseSessionHistoryPollingOptions): void {
  const waitingSession = useRef<string | null>(null);

  useEffect(() => {
    const wasWaiting = viewedSession !== undefined && waitingSession.current === viewedSession;
    waitingSession.current = null;
    if (!viewedSession) return;

    const controller = new AbortController();
    if (!isProcessing || hasRows) {
      if (wasWaiting && !getSessionSlot(viewedSession)?.serverMessages?.length) {
        void loadFirstPage(viewedSession, controller.signal);
      }
      return () => controller.abort();
    }

    waitingSession.current = viewedSession;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (attempt: number) => {
      timer = setTimeout(async () => {
        const slot = await loadFirstPage(viewedSession, controller.signal);
        if (!slot || controller.signal.aborted || slot.status === 'error' || slot.merged?.length) return;
        if (attempt + 1 === HISTORY_POLL_DELAYS_MS.length) {
          onPollingExhausted(viewedSession);
        } else {
          schedule(attempt + 1);
        }
      }, HISTORY_POLL_DELAYS_MS[attempt]);
    };
    schedule(0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [viewedSession, isProcessing, hasRows, reloadCount, loadFirstPage, getSessionSlot, onPollingExhausted]);
}
