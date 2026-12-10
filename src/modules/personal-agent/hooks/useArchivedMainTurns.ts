import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { ArchivedMainPage } from '@shared/personal-agent';

function mergePage(previous: ArchivedMainPage, page: ArchivedMainPage, older: boolean): ArchivedMainPage {
  if (older) return { before: page.before, turns: [...page.turns, ...previous.turns] };
  // A late settlement from an old executor can change the newest archive page.
  // Preserve paged-in rows only when the two windows overlap (never leave a gap).
  const first = page.turns[0]?.id;
  const overlap = previous.turns.findIndex(turn => turn.id === first);
  if (overlap < 0 || page.before === null) return page;
  return { before: previous.before, turns: [...previous.turns.slice(0, overlap), ...page.turns] };
}

/** The bridge is keyed by native session. Archive pages never enter the chat store. */
export function useArchivedMainTurns(session: string) {
  // A new request object retries the same exclusive cursor without skipping a failed page.
  const [request, setRequest] = useState<{ before?: number }>({});
  // Commit each page, its next cursor, and the completed request as a single state update.
  const [result, setResult] = useState<{
    archive: ArchivedMainPage;
    completed?: typeof request;
    failed: boolean;
  }>({ archive: { turns: [], before: null }, failed: false });

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const page = await readApiJson<ArchivedMainPage>(
          await api.personalAgent.archive(session, request.before, { signal: controller.signal }),
        );
        if (!controller.signal.aborted) {
          setResult(previous => ({
            archive: mergePage(previous.archive, page, request.before !== undefined),
            completed: request,
            failed: false,
          }));
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.error('Could not load assistant conversation history', error);
          setResult(previous => ({ ...previous, completed: request, failed: true }));
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [request, session]);

  useRealtimePolling({
    onRefresh: () => setRequest({}),
    disconnectedPollMs: 30_000,
    onEvent(event, refresh) {
      if (event.kind === 'websocket_reconnected' ||
          (event.kind === 'assistant_main_turn_settled' && event.sessionId !== session)) refresh();
    },
  });

  const loading = result.completed !== request;
  const { archive, failed } = result;
  const loadOlder = useCallback(() => {
    if (!loading && (failed || archive.before !== null)) {
      setRequest({ before: failed ? request.before : archive.before ?? undefined });
    }
  }, [archive.before, failed, loading, request.before]);
  return { archive, failed, loading, loadOlder };
}
