import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import type { useArchivedMainTurns } from '@/modules/roz/hooks/useArchivedMainTurns';
import { followupSourceId, normalizeRozEventHash, rozEventHash } from '@/modules/roz/utils/rozNavigation';
import { api, readApiJson } from '@/shared/api';
import type { ChatHostExtension, ChatMessage } from '@/shared/types';
import { MAX_OLDER_PAGES } from '@/shared/constants';
import type { FollowupSource, RozTaskEvent } from '@shared/roz';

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
  events: RozTaskEvent[],
): ChatHostExtension['messageJump'] {
  const { key, search, hash: rawHash } = useLocation();
  const hash = normalizeRozEventHash(rawHash);
  const navigate = useNavigate();
  const { session, items, mode, failed: listFailed, previewSource, preview } = useContext(FollowupsContext)!;
  const query = followupSourceId(search);
  // Shared event links have no router state. Match the event ref, not the Follow-up id.
  const card = !query && /^#roz-event-\d+$/.test(hash);
  const item = items.find(row => query ? row.id === query
    : card && row.anchor.kind === 'task_delivery' && hash === rozEventHash(row.anchor.ref));
  const id = query ?? item?.id ?? 0;
  const ref = item?.source.available ? item.anchor.ref : undefined;
  // Responses belong to a router visit, never to another click on the same item.
  const [resolved, setResolved] = useState<{ key: string; source: FollowupSource }>();
  // A delivery card centers itself. Fetch its excerpt only if Chat could not mount it.
  const [missedCard, setMissedCard] = useState<string>();
  const eventExcerpt = card && !id && missedCard === key
    ? events.find(row => !row.deleted && rozEventHash(row.id) === hash)?.body.slice(0, 600) : undefined;
  // Do not replay a completed delivery on a tab switch while its hash remains.
  const [completed, setCompleted] = useState<string>();
  const pending = visible && (card || Boolean(query)) && completed !== key;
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
  const fallback = useCallback((excerpt = source?.excerpt) => {
    const frame = requestAnimationFrame(() => finish(false, excerpt));
    return () => cancelAnimationFrame(frame);
  }, [finish, source]);

  useEffect(() => {
    if (!pending || (!mode && !listFailed) || source || (card && missedCard !== key)) return;
    if (card && !id) {
      // An unsaved event has no Follow-up endpoint. Use only the already visible-to-owner feed.
      return fallback(eventExcerpt);
    }
    if (!ref || id <= 0) return fallback();
    if (card && preview?.id === id && preview.excerpt) return fallback(preview.excerpt);
    let current = true;
    void api.roz.followupSource(id).then(readApiJson<FollowupSource>).then(row => {
      if (!current) return;
      if (card || row.anchor.ref !== ref || row.anchor.kind !== 'main_message') return finish(false, row.excerpt);
      setResolved({ key, source: row });
    }).catch(() => { if (current) finish(false); });
    return () => { current = false; };
  }, [pending, mode, listFailed, ref, card, eventExcerpt, preview, source, missedCard, key, id, finish, fallback]);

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
    if (!pending || !eventsLoaded) return;
    if (card && missedCard !== key) return {
      key, anchorId: hash.slice(1), selfCentering: true,
      onResult: (found: boolean) => found ? finish(true) : setMissedCard(key),
    };
    if (!ref || !source || loading || (!archived && !native?.unique)) return;
    return {
      key, anchorId: `roz-message-${ref}`,
      matches: archived ? undefined : nativeMatcher(source),
      onResult: (found: boolean) => finish(found, source.excerpt),
    };
  }, [pending, ref, eventsLoaded, card, missedCard, key, hash, source, loading, archived, native, finish]);
}
