import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { FollowupsContext } from '@/modules/roz/context/FollowupsContext';
import type { useArchivedMainTurns } from '@/modules/roz/hooks/useArchivedMainTurns';
import { followupSourceId, normalizeRozEventHash, rozEventHash } from '@/modules/roz/utils/rozNavigation';
import { api, readApiJson } from '@/shared/api';
import type { ChatHostExtension, ChatMessage } from '@/shared/types';
import { rozReplyBody, type RozMessageReply, FOLLOWUP_LIMITS, type FollowupSource, type FollowupResolution, type RozThreadDetail, type RozTaskEvent } from '@shared/roz';

// Pi and OpenCode can replace both the streaming id and its timestamp on reload.
function replyMatcher(reply: RozMessageReply) {
  const exact = (row: ChatMessage) => Boolean(reply.nativeId && row.id === reply.nativeId);
  const distance = (row: ChatMessage) => reply.time == null ? 0 : Math.abs(new Date(row.timestamp).getTime() - reply.time);
  return {
    matches(row: ChatMessage) {
      if (row.type !== 'assistant' || row.isThinking || row.isToolUse || row.sideQuestion
        || row.isTaskNotification || row.compact || row.isCompactSummary || row.commandName) return false;
      return exact(row) || (distance(row) <= 5 * 60_000 && rozReplyBody(row.content ?? '') === reply.body);
    },
    chooseMatch(rows: ChatMessage[], oldest?: ChatMessage) {
      const original = rows.find(exact);
      if (original) return original;
      if (reply.time == null) return rows.length === 1 ? rows[0] : undefined;
      const [first, second] = rows.sort((a, b) => distance(a) - distance(b));
      // A newer repetition can appear before the source page has been loaded.
      if (oldest && new Date(oldest.timestamp).getTime() > reply.time - distance(first)) return;
      return !second || distance(first) < distance(second) ? first : undefined;
    },
  };
}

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
) {
  const { key, search, state, hash: rawHash } = useLocation();
  const hash = normalizeRozEventHash(rawHash);
  const navigate = useNavigate();
  const { session, items, mode, failed: listFailed, previewSource, preview, panel, lookupInterrupted } = useContext(FollowupsContext)!;
  const params = new URLSearchParams(search);
  // A reply is already a local snapshot. Reuse the visit, pagination and highlighting
  // machinery without requiring a Follow-up or sending the excerpt in the URL.
  const reply = state?.rozMessageReply as RozMessageReply | undefined;
  const query = followupSourceId(search);
  const message = !query && !hash && typeof state?.rozSource === 'string'
    ? params.get('message') : null;
  const sourceThread = message ? state.rozSource as string : '';
  // Shared event links have no router state. Match the event ref, not the Follow-up id.
  const card = !query && /^#roz-event-\d+$/.test(hash);
  const item = items.find(row => query ? row.id === query
    : card && row.anchor.kind === 'task_delivery' && hash === rozEventHash(row.anchor.ref));
  const id = query ?? item?.id ?? 0;
  const replyEntry = reply?.entryId ?? (reply?.session !== session ? reply?.archiveId : undefined);
  const ref = reply ? String(replyEntry ?? 'native') : message ?? (item?.source.available ? item.anchor.ref : undefined);
  // Responses belong to a router visit, never to another click on the same item.
  const [resolved, setResolved] = useState<{ key: string; source: FollowupSource }>();
  // A delivery card centers itself. Fetch its excerpt only if Chat could not mount it.
  const [missedCard, setMissedCard] = useState<string>();
  const eventExcerpt = card && !id && missedCard === key
    ? events.find(row => !row.deleted && rozEventHash(row.id) === hash)?.body.slice(0, FOLLOWUP_LIMITS.excerpt) : undefined;
  // Do not replay a completed delivery on a tab switch while its hash remains.
  const [completed, setCompleted] = useState<string>();
  const pending = (card || Boolean(query || message || reply)) && completed !== key;
  // A located archive row can predate the native window. Keep it mounted after clearing the URL.
  const [locatedArchive, setLocatedArchive] = useState<string>();
  // Count requests across both stores; a new visit starts at zero even for the same source.
  const [visit, updateVisit] = useReducer((
    current: { key: string; controller: AbortController; page: number } | null,
    start: { key: string; controller: AbortController } | 'page',
  ) => start === 'page' ? current && { ...current, page: current.page + 1 } : { ...start, page: 0 }, null);
  useLayoutEffect(() => {
    if (!pending || !visible) return;
    const controller = new AbortController();
    updateVisit({ key, controller });
    return () => controller.abort();
  }, [key, pending, visible]);
  const page = visit?.page ?? 0;
  const controller = visit?.key === key ? visit.controller : undefined;
  const active = pending && visible && controller && !controller.signal.aborted;
  const source = useMemo<FollowupSource | undefined>(() => {
    if (!reply) return resolved?.key === key ? resolved.source : undefined;
    return {
      anchor: { kind: 'main_message', ref: ref! }, excerpt: reply.body, href: null,
      ...(!reply.entryId && reply.session === session && {
        native: { session, role: 'assistant', unique: true, truncated: false },
      }),
    };
  }, [resolved, key, ref, reply, session]);
  const native = source?.native?.session === session ? source.native : undefined;
  const archived = active && archive.turns.some(turn => String(turn.id) === ref);
  const onPage = useCallback(() => updateVisit('page'), []);

  const clearRoute = useCallback(() => {
    // A cancelled event hash could otherwise center itself later on a manual scroll.
    const params = new URLSearchParams(search);
    params.delete('followupSource');
    params.delete('message');
    navigate({ search: params.toString() }, { replace: true });
  }, [navigate, search]);

  const finish = useCallback((result: 'hit' | 'miss' | 'interrupted', excerpt?: string) => {
    if (!controller || controller.signal.aborted) return;
    controller.abort();
    setCompleted(key);
    setResolved(undefined);
    if (result === 'miss') previewSource(id, excerpt);
    if (result === 'interrupted') lookupInterrupted();
    if (query || message || reply || result === 'interrupted') clearRoute();
  }, [clearRoute, controller, id, key, lookupInterrupted, previewSource, query, message, reply]);

  const cancel = useCallback(() => {
    controller?.abort();
    clearRoute();
  }, [controller, clearRoute]);
  const interrupt = useCallback(() => finish('interrupted'), [finish]);
  useEffect(() => {
    if (!pending || !controller) return;
    if (!visible || panel) return cancel();
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') cancel(); };
    const hide = () => { if (document.hidden) cancel(); };
    document.addEventListener('keydown', escape);
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('keydown', escape);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [pending, controller, visible, panel, cancel]);

  // Wait for the route's focus transition before reopening the preview.
  const fallback = useCallback((excerpt = source?.excerpt) => {
    const frame = requestAnimationFrame(() => finish('miss', excerpt));
    return () => cancelAnimationFrame(frame);
  }, [finish, source]);

  useEffect(() => {
    if (!active || (!mode && !listFailed) || source || (card && missedCard !== key)) return;
    // A direct Side Chat source need not have a Follow-up. Verify its durable id and
    // current access again. Only a unique native match may replace an archive-id jump.
    if (message) {
      const { signal } = controller;
      let current = true;
      async function locate() {
        const detail = await readApiJson<RozThreadDetail>(await api.roz.thread(sourceThread, { signal }));
        if (!current || signal.aborted) return;
        if (detail.source?.kind !== 'main_message' || detail.source.ref !== message || !detail.material) return finish('miss');
        const { excerpt, href } = detail.material;
        const row: FollowupSource = { anchor: { kind: 'main_message', ref: detail.source.ref }, excerpt, href };
        if (mode !== 'off' && excerpt) {
          for (const role of ['user', 'assistant'] as const) {
            const match = await readApiJson<FollowupResolution>(
              await api.roz.resolveFollowup({ session, role, body: excerpt }, { signal }));
            if (!current || signal.aborted) return;
            if (match.exact && match.candidates[0]?.anchor.ref === message) {
              row.native = { session, role, unique: true, truncated: false };
              break;
            }
          }
        }
        setResolved({ key, source: row });
      }
      void locate().catch(() => { if (current) interrupt(); });
      return () => { current = false; };
    }
    if (card && !id) return fallback(eventExcerpt);
    if (!ref || id <= 0) return fallback();
    if (card && preview?.id === id && preview.excerpt) return fallback(preview.excerpt);
    let current = true;
    void api.roz.followupSource(id, controller.signal).then(readApiJson<FollowupSource>).then(row => {
      if (!current || controller.signal.aborted) return;
      if (card || row.anchor.ref !== ref || row.anchor.kind !== 'main_message') return finish('miss', row.excerpt);
      setResolved({ key, source: row });
    }).catch(() => { if (current) interrupt(); });
    return () => { current = false; };
  }, [active, controller, mode, listFailed, message, sourceThread, session, ref, card, eventExcerpt, preview, source, missedCard, key, id, finish, interrupt, fallback]);

  // Never repeat an exclusive cursor, including after a concurrent archive refresh.
  const cursor = useRef<{ key: string; before: number }>();
  useEffect(() => {
    if (!active || !ref || !source || archived || loading) return;
    if (ref === 'native' && !native) return fallback();
    if (native) return native.unique ? undefined : fallback();
    const { before } = archive;
    if (cursor.current?.key === key && (failed || (before !== null && before >= cursor.current.before))) return interrupt();
    // Only an explicit new visit may retry the failed cursor.
    if (!failed && (before === null || Number(ref) >= before)) return fallback();
    cursor.current = { key, before: before ?? Infinity };
    onPage();
    loadOlder(controller.signal);
  }, [active, archive, archived, controller, failed, fallback, interrupt, key, loadOlder, loading, native, onPage, ref, source]);

  const messageJump = useMemo<ChatHostExtension['messageJump']>(() => {
    if (!active || !eventsLoaded) return;
    const visitOptions = { key, signal: controller.signal, onPage, onInterrupted: interrupt };
    if (card && missedCard !== key) return {
      ...visitOptions, anchorId: hash.slice(1), selfCentering: true,
      onResult: found => found ? finish('hit') : setMissedCard(key),
    };
    if (!ref || !source || loading || (!archived && !native?.unique)) return;
    return {
      ...visitOptions, anchorId: `roz-message-${ref}`,
      ...(!archived && (reply ? replyMatcher(reply) : { matches: nativeMatcher(source) })),
      onResult: found => {
        if (found && archived) setLocatedArchive(ref);
        finish(found ? 'hit' : 'miss', source.excerpt);
      },
    };
  }, [active, controller, onPage, interrupt, ref, eventsLoaded, card, missedCard, key, hash, source, loading, archived, native, finish, reply]);

  return {
    messageJump, cancel,
    revealedArchive: archived ? ref : locatedArchive,
    progress: active && (page > 0 || state?.followupLocate) ? page : null,
  };
}
