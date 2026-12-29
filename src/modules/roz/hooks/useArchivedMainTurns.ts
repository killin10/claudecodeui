import { useCallback, useEffect, useState } from 'react';

import { api, readApiJson } from '@/shared/api';
import { useRealtimePolling } from '@/shared/hooks/useRealtimePolling';
import type { RozArchivedMainPage } from '@shared/roz';

function mergePage(previous: RozArchivedMainPage, page: RozArchivedMainPage, older: boolean): RozArchivedMainPage {
  if (older) return { tail: previous.tail, native: previous.native, before: page.before, turns: [...page.turns, ...previous.turns] };
  // A late settlement from an old executor can change the newest archive page.
  // Preserve paged-in rows only when the two windows overlap (never leave a gap).
  const first = page.turns[0]?.id;
  const overlap = previous.turns.findIndex(turn => turn.id === first);
  if (overlap < 0 || page.before === null) return page;
  return { tail: page.tail, native: page.native, before: previous.before, turns: [...previous.turns.slice(0, overlap), ...page.turns] };
}

/** The bridge is keyed by native session. Archive pages never enter the chat store. */
export function useArchivedMainTurns(session: string, threadId?: string) {
  // A new request object retries the same exclusive cursor without skipping a failed page.
  const [request, setRequest] = useState<{ before?: number; signal?: AbortSignal }>({});
  // Commit each page, its next cursor, and the completed request as a single state update.
  const [result, setResult] = useState<{
    archive: RozArchivedMainPage;
    completed?: typeof request;
    failed: boolean;
  }>({ archive: { turns: [], before: null }, failed: false });

  useEffect(() => {
    const controller = new AbortController();
    // A cancelled jump leaves the last committed cursor available for another visit.
    const cancel = () => {
      controller.abort();
      setResult(previous => ({ ...previous, completed: request }));
    };
    if (request.signal?.aborted) return cancel();
    request.signal?.addEventListener('abort', cancel, { once: true });
    async function load() {
      try {
        const page = await readApiJson<RozArchivedMainPage>(
          await api.roz.archive(session, request.before, { signal: controller.signal }),
        );
        if (!controller.signal.aborted) {
          // A non-terminal page must contain rows and name its oldest id as
          // the next exclusive cursor. Do not poison manual retry with a bad page.
          if ((page.before !== null && (!Number.isSafeInteger(page.before) || page.before <= 0
              || page.turns[0]?.id !== page.before))
            || (request.before !== undefined && page.turns.some(turn => turn.id >= request.before!))) {
            throw new Error('Invalid archive page');
          }
          setResult(previous => ({
            archive: mergePage(previous.archive, page, request.before !== undefined),
            completed: request,
            failed: false,
          }));
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          if (!request.signal) console.error('Could not load Roz conversation history', error);
          setResult(previous => ({ ...previous, completed: request, failed: true }));
        }
      }
    }
    const cleanup = () => request.signal?.removeEventListener('abort', cancel);
    void load().finally(cleanup);
    return () => {
      cleanup();
      controller.abort();
    };
  }, [request, session]);

  // Do not let a late archive read resurrect an already accepted question.
  const [accepted, setAccepted] = useState(0);
  const refreshHistory = useCallback(() => setRequest({}), []);
  useRealtimePolling({
    onRefresh: refreshHistory,
    disconnectedPollMs: 30_000,
    onEvent(event, refresh) {
      if (event.kind === 'roz_message_reply_accepted' && event.sessionId === session && typeof event.eventId === 'number') {
        setAccepted(previous => Math.max(previous, Number(event.eventId)));
        if (!event.quoted) return;
      }
      if (event.kind === 'websocket_reconnected' || event.kind === 'roz_followups_changed' ||
          (event.kind === 'roz_message_reply_accepted' && event.sessionId === session) ||
          (event.kind === 'roz_main_turn_settled' && (event.threadId === undefined || event.threadId === (threadId ?? null)))) refresh();
    },
  });

  const loading = result.completed !== request;
  const { archive, failed } = result;
  const loadOlder = useCallback((signal?: AbortSignal) => {
    if (!loading && (failed || archive.before !== null)) {
      setRequest({ before: failed ? request.before : archive.before ?? undefined, signal });
    }
  }, [archive.before, failed, loading, request.before]);
  return { archive, failed, loading, loadOlder, accepted, refreshHistory };
}
