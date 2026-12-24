import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import type { useArchivedMainTurns } from '@/modules/roz/hooks/useArchivedMainTurns';
import { followupSourceId, rozEventHash } from '@/modules/roz/utils/rozNavigation';
import { api, readApiJson } from '@/shared/api';
import type { ChatHostExtension, ChatMessage } from '@/shared/types';
import type { FollowupSource } from '@shared/roz';

const MAX_OLDER_PAGES = 5;

function nativeMatcher(source: FollowupSource) {
  const { role, truncated } = source.native!;
  const fragment = (truncated ? source.excerpt.slice(0, -1) : source.excerpt).replace(/\r/g, '').trim();
  return (row: ChatMessage) => {
    if (!fragment || row.type !== role || row.sideQuestion || row.isThinking || row.isToolUse || row.isTaskNotification
      || row.compact || row.isCompactSummary || row.commandName || String(row.id).startsWith('local_')) return false;
    const body = row.content?.replace(/\r/g, '').trim();
    return truncated ? Boolean(body?.startsWith(fragment)) : body === fragment;
  };
}

/** Resolve the route in Roz, but leave native pagination, lazy rows and scroll ownership to Chat. */
export function useFollowupNavigation(
  visible: boolean,
  { archive, loading, failed, loadOlder }: ReturnType<typeof useArchivedMainTurns>,
  eventsLoaded: boolean,
): ChatHostExtension['messageJump'] {
  const { key, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const { session, items, mode, failed: listFailed, previewSource } = useContext(FollowupsContext)!;
  const query = followupSourceId(search);
  const id = query ?? (typeof state?.rozFollowup === 'number' ? state.rozFollowup : 0);
  const item = items.find(row => row.id === id);
  const delivery = item?.anchor.kind === 'task_delivery' && hash === rozEventHash(item.anchor.ref);
  const ref = item?.source.available ? item.anchor.ref : undefined;
  // Responses belong to a router visit, never to another click on the same item.
  const [resolved, setResolved] = useState<{ key: string; source: FollowupSource }>();
  // A delivery card centers itself. Fetch its excerpt only if Chat could not mount it.
  const [missedCard, setMissedCard] = useState<string>();
  // Do not replay a completed delivery on a tab switch while its hash remains.
  const [completed, setCompleted] = useState<string>();
  const pending = visible && Number.isSafeInteger(id) && id > 0 && completed !== key;
  const source = resolved?.key === key ? resolved.source : undefined;
  const native = source?.native?.session === session ? source.native : undefined;
  const archived = pending && archive.turns.some(turn => String(turn.id) === ref);

  const finish = useCallback((found: boolean, excerpt?: string) => {
    setCompleted(key);
    setResolved(undefined);
    if (!found) previewSource(id, excerpt);
    if (query) {
      const params = new URLSearchParams(search);
      params.delete('followupSource');
      navigate({ search: params.toString() }, { replace: true });
    }
  }, [id, key, navigate, previewSource, query, search]);

  // Defer reopening the popover until the route and its focus transition have
  // committed. A newer navigation in the same frame supersedes this miss.
  const fallback = useCallback(() => {
    const frame = requestAnimationFrame(() => finish(false, source?.excerpt));
    return () => cancelAnimationFrame(frame);
  }, [finish, source]);

  useEffect(() => {
    if (!pending || (!mode && !listFailed)) return;
    if (!ref || (!query && !delivery)) return fallback();
    if (source || (delivery && missedCard !== key)) return;
    let current = true;
    void api.roz.followupSource(id).then(readApiJson<FollowupSource>).then(row => {
      if (!current) return;
      if (row.anchor.ref !== ref || row.anchor.kind !== 'main_message') return finish(false, row.excerpt);
      setResolved({ key, source: row });
    }).catch(() => { if (current) finish(false); });
    return () => { current = false; };
  }, [pending, mode, listFailed, ref, query, delivery, source, missedCard, key, id, finish, fallback]);

  // An exclusive cursor must move backwards on every automatic request.
  const pages = useRef({ key: '', count: 0, before: Infinity });
  useEffect(() => {
    if (!pending || !ref || !source || archived || loading) return;
    if (native) return native.unique ? undefined : fallback();
    if (pages.current.key !== key) pages.current = { key, count: 0, before: Infinity };
    const { before } = archive;
    if (failed || before === null || Number(ref) >= before || before >= pages.current.before
      || pages.current.count >= MAX_OLDER_PAGES) return fallback();
    pages.current = { key, before, count: pages.current.count + 1 };
    loadOlder();
  }, [archive, archived, failed, fallback, key, loadOlder, loading, native, pending, ref, source]);

  return useMemo(() => {
    if (!pending || !ref || !eventsLoaded) return;
    if (delivery && missedCard !== key) return {
      key, anchorId: hash.slice(1), selfCentering: true,
      onResult: (found: boolean) => found ? finish(true) : setMissedCard(key),
    };
    if (!source || loading || (!archived && !native?.unique)) return;
    return {
      key, anchorId: `roz-message-${ref}`,
      matches: archived ? undefined : nativeMatcher(source),
      onResult: (found: boolean) => finish(found, source.excerpt),
    };
  }, [pending, ref, eventsLoaded, delivery, missedCard, key, hash, source, loading, archived, native, finish]);
}
