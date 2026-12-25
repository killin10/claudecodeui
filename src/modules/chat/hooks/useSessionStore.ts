/**
 * Session-keyed message store.
 *
 * Holds per-session state in a Map keyed by sessionId.
 * Session switch = change activeSessionId pointer. No clearing. Old data stays.
 * WebSocket handler = store.appendRealtime(msg.sessionId, msg). One line.
 * No localStorage for messages. Backend JSONL is the source of truth.
 */

import { useCallback, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { LLMProvider, NormalizedMessage } from '@/shared/types';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { findServerEchoForLocalUser, removeOptimisticUserEchoes } from '@/modules/chat/utils/sessionMessageReconciliation';
import { serverNowIso } from '@/shared/serverClock';
import {
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  planLatestPageBridge,
  resolveLatestPagePagination,
  SESSION_MESSAGES_PAGE_SIZE,
} from '@/modules/chat/utils/sessionMessagePagination';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';

// ─── NormalizedMessage (mirrors server/adapters/types.js) ────────────────────


// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export type SessionSlot = {
  /** Scope reconnect cursors and ignore duplicate detached lifecycle events after REST takes over. */
  runId?: string;
  detachedSettled?: boolean;
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
  /** @internal Server user message IDs already claimed by reconciled/replayed Pi steer rows. */
  _claimedSteerServerIds: Set<string>;
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
    _claimedSteerServerIds: new Set<string>(),
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    // `undefined` means "no page has reported usage for this session yet", and
    // every consumer distinguishes that from a reported `null`. Initialising it
    // to `null` made the two indistinguishable, so a provider whose history
    // payload carries no usage looked like one reporting zero — and every
    // history refresh overwrote the value fetched from the token-usage
    // endpoint with it.
    tokenUsage: undefined,
    _historyMutationQueue: Promise.resolve(),
  };
}

type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
};

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function requestSessionHistoryPage(
  sessionId: string,
  options: SessionMessagesRequestOptions,
  signal?: AbortSignal,
): Promise<SessionHistoryPage> {
  const deadline = AbortSignal.timeout(SESSION_HISTORY_REQUEST_TIMEOUT_MS);
  const response = await api.providers.sessionMessages(sessionId, options, {
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);

  const body = await response.json();
  signal?.throwIfAborted();
  const data = body?.data ?? body;
  const messages: NormalizedMessage[] = Array.isArray(data.messages) ? data.messages : [];

  // The server sends the session's whole side-question list on every page
  // (not just the page's own rows), so the store is replaced here rather
  // than merged, regardless of which page this request fetched.
  if (Array.isArray(data.sideQuestions)) {
    sideQuestionStore.replaceForSession(sessionId, data.sideQuestions);
  }

  return {
    messages,
    total: typeof data.total === 'number' ? data.total : messages.length,
    hasMore: Boolean(data.hasMore),
    ...(
      data && typeof data === 'object' && 'tokenUsage' in data
        ? { tokenUsage: data.tokenUsage }
        : {}
    ),
  };
}

/**
 * Compute merged messages: server + realtime, deduped by id and adjacent
 * assistant echo (same trimmed text), so finalized stream rows do not stack
 * on top of the persisted copy before realtime is cleared.
 */
function readMessageTime(m: NormalizedMessage): number | null {
  const time = Date.parse(m.timestamp);
  return Number.isFinite(time) ? time : null;
}

function compareMessagesChronologically(a: NormalizedMessage, b: NormalizedMessage): number {
  const timeA = readMessageTime(a) ?? 0;
  const timeB = readMessageTime(b) ?? 0;
  if (timeA !== timeB) {
    return timeA - timeB;
  }
  return 0;
}

/**
 * The time a row sorts by, which is its own except for one case.
 *
 * The optimistic echo of an edited message is the row whose clock cannot be
 * trusted against the rows around it. Providers that rewind by branching —
 * Codex has no way to resume a transcript partway, so an edit copies the kept
 * history into a new one — write the copy with the timestamps of the copy. So
 * every turn that survived the cut comes back from the next refresh stamped a
 * moment *after* the replacement was typed, and the message the user just sent
 * jumps to the top of the conversation.
 *
 * A replacement is by definition the newest thing in the conversation, so it
 * is sorted as such instead of by what the clock said when it was typed.
 */
function readSortTime(message: NormalizedMessage, replacementFloor: number): number {
  const time = readMessageTime(message) ?? 0;
  return message.replacesAnchorId ? Math.max(time, replacementFloor) : time;
}

function isUnpersistedSlashCommand(message: NormalizedMessage): boolean {
  return message.role === 'user'
    && (message.id.startsWith('local_') || Boolean(message.steerMessageId))
    && (message.content || '').trim().startsWith('/');
}

/**
 * Count how many user turns precede `message` in a chronologically merged view
 * of server + realtime rows. Used to match a realtime row to the correct turn
 * on disk when several turns share identical assistant text.
 */
function getUserTurnOrdinalBefore(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
): number {
  const messageTime = readMessageTime(message);
  const serverIds = new Set(serverMessages.map((entry) => entry.id));
  let latestServerUserTimeBeforeMessage: number | null = null;
  for (const serverMessage of serverMessages) {
    if (serverMessage.kind !== 'text' || serverMessage.role !== 'user') {
      continue;
    }
    const serverTime = readMessageTime(serverMessage);
    if (
      serverTime !== null
      && (messageTime === null || serverTime <= messageTime)
      && (latestServerUserTimeBeforeMessage === null || serverTime > latestServerUserTimeBeforeMessage)
    ) {
      latestServerUserTimeBeforeMessage = serverTime;
    }
  }

  let userCount = 0;

  for (const candidate of [...serverMessages, ...realtimeMessages].sort(compareMessagesChronologically)) {
    if (candidate.id === message.id) {
      break;
    }

    const candidateTime = readMessageTime(candidate);
    if (
      messageTime !== null
      && candidateTime !== null
      && candidateTime > messageTime
    ) {
      break;
    }

    if (candidate.kind === 'text' && candidate.role === 'user') {
      if (serverIds.has(candidate.id)) {
        userCount++;
        continue;
      }
      // Unpersisted slash commands (e.g. failed `/compact` or `handled` extension
      // commands/steers) and stale unpersisted realtime user rows older than a newer
      // persisted user turn must not shift turn ordinals in `serverMessages`.
      if (isUnpersistedSlashCommand(candidate)) {
        continue;
      }
      if (
        candidateTime !== null
        && latestServerUserTimeBeforeMessage !== null
        && candidateTime < latestServerUserTimeBeforeMessage
      ) {
        continue;
      }
      userCount++;
    }
  }

  return Math.max(0, userCount - 1);
}

function findServerTurnRangeByOrdinal(
  serverMessages: NormalizedMessage[],
  turnOrdinal: number,
): { start: number; end: number } | null {
  let userCount = -1;
  let start = -1;

  for (let index = 0; index < serverMessages.length; index++) {
    const message = serverMessages[index];
    if (message.kind === 'text' && message.role === 'user') {
      userCount++;
      if (userCount === turnOrdinal) {
        start = index;
        break;
      }
    }
  }

  if (start < 0) {
    return null;
  }

  let end = serverMessages.length;
  for (let index = start + 1; index < serverMessages.length; index++) {
    if (serverMessages[index].kind === 'text' && serverMessages[index].role === 'user') {
      end = index;
      break;
    }
  }

  return { start, end };
}

function isAssistantBlockEchoedInSameTurnOnServer(
  message: NormalizedMessage,
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  targetKind: 'text' | 'thinking',
): boolean {
  const blockText = (message.content || '').trim();
  if (!blockText) {
    return false;
  }

  const turnOrdinal = getUserTurnOrdinalBefore(message, serverMessages, realtimeMessages);
  const turnRange = findServerTurnRangeByOrdinal(serverMessages, turnOrdinal);
  if (!turnRange) {
    return false;
  }

  return serverMessages
    .slice(turnRange.start + 1, turnRange.end)
    .some((serverMessage) => {
      if (targetKind === 'thinking') {
        return serverMessage.kind === 'thinking'
          && (serverMessage.content || '').trim() === blockText;
      }
      return serverMessage.kind === 'text'
        && serverMessage.role === 'assistant'
        && (serverMessage.content || '').trim() === blockText;
    });
}

/**
 * After `finalizeStreaming`, the client holds a synthetic assistant `text` row
 * while the sessions API soon returns the same reply with a different id.
 * Those sit back-to-back in merged order and look like duplicate bubbles until
 * A persisted-tail refresh reconciles realtime. Collapse same-text assistant rows,
 * adjacent duplicate thinking blocks, and stream_placeholder → text when content matches.
 */
function dedupeAdjacentAssistantEchoes(merged: NormalizedMessage[]): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  for (const m of merged) {
    const prev = out[out.length - 1];
    if (prev) {
      if (prev.kind === 'stream_delta' && m.kind === 'text' && m.role === 'assistant') {
        const ps = (prev.content || '').trim();
        const ms = (m.content || '').trim();
        if (ps.length > 0 && ps === ms) {
          out[out.length - 1] = m;
          continue;
        }
      }
      if (
        prev.kind === 'text'
        && m.kind === 'text'
        && prev.role === 'assistant'
        && m.role === 'assistant'
      ) {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
      if (prev.kind === 'thinking' && m.kind === 'thinking') {
        const ms = (m.content || '').trim();
        if (ms.length > 0 && ms === (prev.content || '').trim()) {
          continue;
        }
      }
    }
    out.push(m);
  }
  return out;
}

/** Matches an optimistic local user bubble created for a `/compact` slash command. */
function isOptimisticCompactCommand(message: NormalizedMessage): boolean {
  return message.role === 'user'
    && message.id.startsWith('local_')
    && /^\/compact(?:\s|$)/i.test((message.content || '').trim());
}

/**
 * After a server refresh, drop only the realtime rows the persisted transcript
 * already owns. Anything not yet on disk (common right after `complete`, while
 * JSONL indexing lags) stays in `realtimeMessages` so the chat pane never
 * flashes the empty "Continue your conversation" state.
 */
function pruneRealtimeSupersededByServer(
  previousServerMessages: NormalizedMessage[],
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  options: { allowCompactionPrune?: boolean; claimedSteerServerIds?: Set<string> } = {},
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const { allowCompactionPrune = true, claimedSteerServerIds } = options;
  const serverById = new Map(serverMessages.map((message) => [message.id, message]));
  // A previously seen native row must not acknowledge a second send of the same text.
  const knownIds = new Set(previousServerMessages.map((message) => message.id));
  for (const message of realtimeMessages) {
    if (message.provider === 'opencode' && message.role === 'user') knownIds.add(message.id);
  }
  const reconciledRealtimeMessages = removeOptimisticUserEchoes(
    serverMessages,
    realtimeMessages,
    knownIds,
    (serverId) => {
      claimedSteerServerIds?.add(serverId);
    },
  );
  // Only retire live compaction rows and optimistic `/compact` bubbles once a
  // brand-new persisted compaction boundary arrives on a tail refresh (never on
  // `fetchMore` loading older historical pages).
  const hasNewServerCompaction = allowCompactionPrune && serverMessages.some(
    (message) => Boolean(message.compact) && !knownIds.has(message.id),
  );

  return reconciledRealtimeMessages.filter((message) => {
    // A refresh started before OpenCode finished may still report the running
    // snapshot. Keep the newer live pair until persisted history catches up.
    if (message.provider === 'opencode' && (message.compact || message.isCompactSummary)) {
      const headerId = message.isCompactSummary ? message.id.replace(/:summary$/, '') : message.id;
      if (serverById.get(headerId)?.compact?.phase === 'running' && message.compact?.phase !== 'running') {
        return true;
      }
    }
    if (serverById.has(message.id)) {
      return false;
    }

    if (
      hasNewServerCompaction
      && (Boolean(message.compact) || Boolean(message.isCompactSummary) || isOptimisticCompactCommand(message))
    ) {
      return false;
    }

    if (message.kind === 'stream_delta' || message.id === `__streaming_${message.sessionId}`) {
      if (isAssistantBlockEchoedInSameTurnOnServer(message, serverMessages, reconciledRealtimeMessages, 'text')) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'assistant') {
      if (isAssistantBlockEchoedInSameTurnOnServer(message, serverMessages, reconciledRealtimeMessages, 'text')) {
        return false;
      }
      return true;
    }

    if (message.kind === 'thinking') {
      if (isAssistantBlockEchoedInSameTurnOnServer(message, serverMessages, reconciledRealtimeMessages, 'thinking')) {
        return false;
      }
      return true;
    }

    if (message.kind === 'text' && message.role === 'user') {
      return true;
    }

    if (message.kind === 'tool_use' && message.toolId) {
      if (serverMessages.some((serverMessage) => serverMessage.kind === 'tool_use' && serverMessage.toolId === message.toolId)) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Providers whose live streaming snapshots share stable IDs with in-progress
 * server history rows, so `computeMerged` overlays the matching server row with
 * the live snapshot. Codex is intentionally excluded here so persisted server
 * history rows stay authoritative during merge.
 */
const LIVE_HISTORY_OVERLAY_PROVIDERS: ReadonlySet<LLMProvider> = new Set([
  'opencode',
  'antigravity',
  'pi',
]);

/**
 * Providers that publish evolving realtime snapshots with stable item IDs, so
 * `appendRealtime` replaces an existing realtime row in place instead of
 * appending duplicate streaming entries. Includes Codex in addition to
 * `LIVE_HISTORY_OVERLAY_PROVIDERS`.
 */
const REALTIME_SNAPSHOT_PROVIDERS: ReadonlySet<LLMProvider> = new Set([
  ...LIVE_HISTORY_OVERLAY_PROVIDERS,
  'codex',
]);

function computeMerged(server: NormalizedMessage[], realtime: NormalizedMessage[]): NormalizedMessage[] {
  if (realtime.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }
  if (server.length === 0) {
    return dedupeAdjacentAssistantEchoes(realtime);
  }

  const liveSnapshots = new Map(
    realtime
      .filter((message) => LIVE_HISTORY_OVERLAY_PROVIDERS.has(message.provider))
      .map((message) => [message.id, message]),
  );
  server = server.map((message) => liveSnapshots.get(message.id) ?? message);
  const serverIds = new Set(server.map((message) => message.id));
  const extra = realtime.filter((message) => !serverIds.has(message.id));

  if (extra.length === 0) {
    return dedupeAdjacentAssistantEchoes(server);
  }

  // Interleave by timestamp so live rows stay with their turn instead of
  // piling up at the bottom after every refresh. Sorting is stable and the
  // live rows come second, so a replacement that ties with the newest server
  // row still lands after it.
  const newestServerTime = server.reduce(
    (newest, message) => Math.max(newest, readMessageTime(message) ?? 0),
    0,
  );
  return dedupeAdjacentAssistantEchoes(
    [...server, ...extra].sort(
      (a, b) => readSortTime(a, newestServerTime) - readSortTime(b, newestServerTime),
    ),
  );
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  slot.merged = computeMerged(slot.serverMessages, slot.realtimeMessages);
  return true;
}

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

/**
 * Fetches and atomically applies a bounded persisted-tail reconciliation.
 * Every request is finite. Claude/Codex bridge discovery may use more than one
 * bounded chunk because their response `total` omits paginated tool results.
 */
async function refreshLatestSlotFromServer(
  sessionId: string,
  slot: SessionSlot,
  limit: number,
  canRequest: CanRequestHistory = () => true,
): Promise<LatestHistoryRefreshResult> {
  if (!canRequest()) {
    return { applied: false, changed: false, deferred: true };
  }

  const previousServerMessages = slot.serverMessages;
  const previousTotal = slot.total;
  const previousHasMore = slot.hasMore;
  const latestPage = await requestSessionHistoryPage(sessionId, {
    limit,
    offset: 0,
  });

  let nextServerMessages: NormalizedMessage[] | null = null;
  let nextHasMore = previousHasMore;

  // A page with no older rows is the complete authoritative transcript. This
  // also removes cached rows after a provider-side truncation.
  if (!latestPage.hasMore) {
    nextServerMessages = latestPage.messages;
    nextHasMore = false;
  } else if (previousServerMessages.length === 0) {
    nextServerMessages = latestPage.messages;
    nextHasMore = true;
  } else {
    let fetchedWindow = latestPage.messages;
    let oldestFetchedPage = latestPage;
    let bridgeRowsFetched = 0;
    let reachedStartOfHistory = false;
    let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

    while (
      mergedPage.overlapLength === 0
      && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
    ) {
      const bridgeRequest = planLatestPageBridge(
        previousServerMessages,
        latestPage.messages,
        previousTotal,
        latestPage.total,
        bridgeRowsFetched,
      );
      if (!bridgeRequest) break;
      if (!canRequest()) {
        return { applied: false, changed: false, deferred: true };
      }

      const bridgePage = await requestSessionHistoryPage(sessionId, bridgeRequest);
      if (bridgePage.total !== latestPage.total) {
        console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }
      if (bridgePage.messages.length === 0) break;

      const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
      if (
        bridgeMerge.overlapLength > 0
        || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
      ) {
        console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
        return { applied: false, changed: false, deferred: false };
      }

      fetchedWindow = bridgeMerge.messages;
      oldestFetchedPage = bridgePage;
      bridgeRowsFetched += bridgePage.messages.length;
      mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      if (!bridgePage.hasMore) {
        reachedStartOfHistory = true;
        break;
      }
    }

    if (reachedStartOfHistory) {
      nextServerMessages = fetchedWindow;
      nextHasMore = false;
    } else if (mergedPage.overlapLength > 0) {
      nextServerMessages = mergedPage.messages;
      nextHasMore = resolveLatestPagePagination(
        previousServerMessages.length,
        nextServerMessages.length,
        previousHasMore,
        oldestFetchedPage.hasMore,
      ).hasMore;
    }
  }

  let changed = false;
  if (
    latestPage.tokenUsage !== undefined
    && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
  ) {
    slot.tokenUsage = latestPage.tokenUsage;
    changed = true;
  }

  if (!nextServerMessages) {
    console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
    return { applied: false, changed, deferred: false };
  }

  slot.serverMessages = nextServerMessages;
  slot.total = latestPage.total;
  slot.offset = nextServerMessages.length;
  slot.hasMore = nextHasMore;
  slot.fetchedAt = Date.now();
  slot.realtimeMessages = pruneRealtimeSupersededByServer(
    previousServerMessages,
    slot.serverMessages,
    slot.realtimeMessages,
    { claimedSteerServerIds: slot._claimedSteerServerIds },
  );
  recomputeMergedIfNeeded(slot);

  return { applied: true, changed: true, deferred: false };
}

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

// ─── Hook ────────────────────────────────────────────────────────────────────

export function useSessionStore() {
  const storeRef = useRef(new Map<string, SessionSlot>());
  const activeSessionIdRef = useRef<string | null>(null);
  // Bump to force re-render — only when the active session's data changes.
  // Session ids are stable for the whole conversation lifetime (the backend
  // allocates them before the first send), so slots are keyed directly with
  // no alias/redirect indirection.
  const [, setTick] = useState(0);
  const notify = useCallback((sessionId: string) => {
    if (sessionId === activeSessionIdRef.current) {
      setTick(n => n + 1);
    }
  }, []);

  const setActiveSession = useCallback((sessionId: string | null) => {
    activeSessionIdRef.current = sessionId;
  }, []);

  const getSlot = useCallback((sessionId: string): SessionSlot => {
    const store = storeRef.current;
    if (!store.has(sessionId)) {
      store.set(sessionId, createEmptySlot());
    }
    return store.get(sessionId)!;
  }, []);

  /**
   * Fetch messages from the provider sessions endpoint and populate serverMessages.
   *
   * Provider and project metadata are resolved server-side from `sessionId`.
   * The endpoint returns the standard `{ success, data }` envelope.
   */
  const fetchFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      canRequest?: CanRequestHistory;
      beforePublish?: () => void;
      signal?: AbortSignal;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    slot.status = 'loading';
    notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, signal, beforePublish, ...requestOptions } = opts;
      if (signal?.aborted || !canRequest()) {
        slot.status = 'idle';
        notify(sessionId);
        return null;
      }

      try {
        const data = await requestSessionHistoryPage(sessionId, requestOptions, signal);
        signal?.throwIfAborted();
        const previousServerMessages = slot.serverMessages;
        slot.serverMessages = data.messages;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          previousServerMessages,
          slot.serverMessages,
          slot.realtimeMessages,
          { claimedSteerServerIds: slot._claimedSteerServerIds },
        );
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        beforePublish?.();
        notify(sessionId);
        return slot;
      } catch (error) {
        if (opts.signal?.aborted) {
          slot.status = 'idle';
          notify(sessionId);
          return null;
        }
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        notify(sessionId);
        return slot;
      }
    });
  }, [getSlot, notify]);

  /**
   * Load older (paginated) messages and prepend to serverMessages.
   */
  const fetchMore = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      /** Automatic restoration budgets each older page separately, including live-only pages. */
      singlePage?: boolean;
      signal?: AbortSignal;
      canRequest?: CanRequestHistory;
      beforePublish?: () => void;
    } = {},
  ) => {
    const slot = getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        let refreshedTail = false;
        while (slot.hasMore && canRequest()) {
          const cachedMessages = slot.serverMessages;
          const offset = slot.offset;
          const data = await requestSessionHistoryPage(sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset,
          }, opts.signal);
          if (!canRequest() || opts.signal?.aborted) break;
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          // Even if the tail grows again after a refresh, a matching suffix
          // on the returned page proves its new rows join the cached prefix.
          const anchoredGrowth = data.total > slot.total && olderMerge.overlapLength > 0 && olderMerge.prependedCount > 0;
          const shiftedWhileFetching = (
            data.total !== slot.total
            || olderMerge.overlapLength > 0
            || !olderPagePrecedesCachedHistory(data.messages, cachedMessages)
          );

          if (shiftedWhileFetching && !(refreshedTail && anchoredGrowth)) {
            if (refreshedTail || opts.singlePage) break;
            refreshedTail = true;
            const latestResult = await refreshLatestSlotFromServer(
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          // A live turn may already be on screen for several pages before
          // the cached history starts. Adopt those pages but keep paging
          // until the reader actually gains history or reaches its start.
          const liveIds = new Set(slot.realtimeMessages.map(message => message.id));
          prependedCount = data.messages.slice(0, olderMerge.prependedCount)
            .filter(message => !liveIds.has(message.id)).length;
          slot.realtimeMessages = pruneRealtimeSupersededByServer(
            cachedMessages,
            olderMerge.messages,
            slot.realtimeMessages,
            { allowCompactionPrune: false, claimedSteerServerIds: slot._claimedSteerServerIds },
          );
          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.offset = offset + data.messages.length;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          if (opts.singlePage || prependedCount > 0 || olderMerge.prependedCount === 0) break;
        }

        // A store subscriber can render before the caller's await resumes.
        if (prependedCount > 0) opts.beforePublish?.();
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        if (!opts.signal) console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        if (changed) notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }, [getSlot, notify]);

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  /**
   * Drops the message carrying `anchorId` and everything after it.
   *
   * Sent when an already-sent message is edited: the replacement streams in
   * from the provider, so the rows it supersedes have to go first or the
   * transcript shows the question twice. Runs on every subscribed client, not
   * just the one that made the edit.
   */
  const truncateAt = useCallback((sessionId: string, anchorId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    // Anything already streamed belonged to the turn being replaced — except
    // the replacement itself. The client that made the edit appends its
    // optimistic echo before the server acknowledges, so clearing live rows
    // outright took the message the user had just sent with it, and it only
    // came back when the run finished and the transcript was re-read.
    // Only the last one: a send that was refused leaves its echo behind, so a
    // second attempt at the same message would otherwise survive the cut
    // alongside the abandoned first and show the user both.
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    slot.realtimeMessages = replacements.length > 0
      // Stamped here because this is the only place that knows how much of the
      // conversation survived, which is what tells the echo apart from the
      // turns it now sits after.
      ? [{ ...replacements[replacements.length - 1], replacesAfterRowCount: cutIndex }]
      : EMPTY;
    // `total` counts what the server would serve; it is about to be re-fetched
    // anyway, but leaving it high makes the pager offer pages that do not exist.
    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify]);

  // After a missed complete, never promote a partial delta into a second
  // permanent reply. Only withdraw speculative rows; REST stays authoritative.
  const discardIncomplete = useCallback((slot: SessionSlot, sessionId: string, failed = false) => {
    const live = slot.realtimeMessages.filter(row =>
      row.id !== `__streaming_${sessionId}` && !(failed && row.id === `local_detached_${slot.runId}`));
    if (live.length === slot.realtimeMessages.length) return;
    slot.realtimeMessages = live;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [notify]);

  // Lifecycle metadata does not render. A run's local prompt may already have
  // been replaced by history when a second subscription ack arrives.
  const beginRun = useCallback((sessionId: string, runId: string) => {
    const slot = getSlot(sessionId);
    if (slot.runId === runId) return false;
    if (slot.runId) discardIncomplete(slot, sessionId);
    slot.runId = runId;
    slot.detachedSettled = false;
    return true;
  }, [discardIncomplete, getSlot]);

  const settleDetached = useCallback((sessionId: string, runId: string, failed: boolean) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot || slot.runId !== runId || slot.detachedSettled) return false;
    slot.detachedSettled = true;
    discardIncomplete(slot, sessionId, failed);
    return true;
  }, [discardIncomplete]);

  const appendRealtime = useCallback((sessionId: string, msg: NormalizedMessage) => {
    const slot = getSlot(sessionId);
    const normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    // A tail read or reconnect can win the race against the detached wakeup.
    if (normalizedMessage.id.startsWith('local_detached_')
      && findServerEchoForLocalUser(normalizedMessage, slot.serverMessages, new Set())) return;
    // Providers that publish evolving snapshots with stable item ids update in place.
    const previous = REALTIME_SNAPSHOT_PROVIDERS.has(normalizedMessage.provider)
      ? slot.realtimeMessages.findIndex((message) => message.id === normalizedMessage.id)
      : -1;
    let updated = [...slot.realtimeMessages];
    if (previous >= 0) updated[previous] = normalizedMessage;
    else {
      if (normalizedMessage.kind === 'text' && normalizedMessage.role === 'user' && normalizedMessage.id.startsWith('local_')) {
        // Any persisted user row already on screen before a brand-new turn starts
        // belongs to a prior turn and must never claim a future steer from this turn.
        for (const row of slot.serverMessages) {
          if (row.kind === 'text' && row.role === 'user') {
            slot._claimedSteerServerIds.add(row.id);
          }
        }
      }
      if (normalizedMessage.provider === 'pi' && normalizedMessage.kind === 'text'
        && normalizedMessage.role === 'user' && Boolean(normalizedMessage.steerMessageId)) {
        // Mid-run reload / second-tab subscribe replays buffered steer echoes
        // after `fetchFromServer` already loaded the persisted `pi:<entryId>` row.
        // Drop the replayed echo if its persisted counterpart is already present.
        const existingServerEcho = findServerEchoForLocalUser(
          normalizedMessage,
          slot.serverMessages,
          slot._claimedSteerServerIds,
        );
        if (existingServerEcho) {
          slot._claimedSteerServerIds.add(existingServerEcho.id);
          return;
        }
      }
      if (normalizedMessage.provider === 'opencode' && normalizedMessage.kind === 'text'
        && normalizedMessage.role === 'user' && !normalizedMessage.id.startsWith('local_')
        && !slot.serverMessages.some((row) => row.id === normalizedMessage.id)) {
        // Inbox delivery can arrive before the history refresh. Reconcile just
        // this new row, while respecting an edited turn's history boundary.
        updated = removeOptimisticUserEchoes([...slot.serverMessages, normalizedMessage], updated,
          slot.serverMessages.map((row) => row.id));
      }
      updated.push(normalizedMessage);
    }
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
   */
  const refreshLatestFromServer = useCallback(async (
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ) => {
    const slot = getSlot(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      try {
        const result = await refreshLatestSlotFromServer(
          sessionId,
          slot,
          opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
          opts.canRequest,
        );
        if (result.changed) notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        return { slot, applied: false, changed: false, deferred: false };
      }
    });
  }, [getSlot, notify]);

  /**
   * Check if a session's data is stale (>30s old).
   */
  const isStale = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }, []);

  /**
   * Update or create a streaming message (accumulated text so far).
   * Uses a well-known ID so subsequent calls replace the same message.
   */
  const updateStreaming = useCallback((sessionId: string, accumulatedText: string, msgProvider: LLMProvider) => {
    const slot = getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      // On the server's timeline, like the saved rows it is sorted among.
      timestamp: serverNowIso(),
      provider: msgProvider,
      kind: 'stream_delta',
      content: accumulatedText,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    notify(sessionId);
  }, [getSlot, notify]);

  /**
   * Finalize streaming: convert the streaming message to a regular text message.
   * The well-known streaming ID is replaced with a unique text message ID.
   */
  const finalizeStreaming = useCallback((sessionId: string) => {
    const slot = storeRef.current.get(sessionId);
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: `text_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        kind: 'text',
        role: 'assistant',
      };
      recomputeMergedIfNeeded(slot);
      notify(sessionId);
    }
  }, [notify]);

  /**
   * Get merged messages for a session (for rendering).
   */
  const getMessages = useCallback((sessionId: string): NormalizedMessage[] => {
    return storeRef.current.get(sessionId)?.merged ?? EMPTY;
  }, []);

  /**
   * Get session slot (for status, pagination info, etc.).
   */
  const getSessionSlot = useCallback((sessionId: string): SessionSlot | undefined => {
    return storeRef.current.get(sessionId);
  }, []);

  // Export needs a full snapshot including unpersisted stream rows, but must not
  // advance the reader's page cursor or prepend those rows into the viewport.
  const readFullTranscript = useCallback(async (sessionId: string) => {
    const { messages } = await requestSessionHistoryPage(sessionId, { limit: null, offset: 0 });
    const slot = getSlot(sessionId);
    const live = pruneRealtimeSupersededByServer(slot.serverMessages, messages, slot.realtimeMessages);
    return computeMerged(messages, live);
  }, [getSlot]);

  return useMemo(() => ({
    readFullTranscript,
    fetchFromServer,
    fetchMore,
    appendRealtime,
    beginRun,
    settleDetached,
    truncateAt,
    refreshLatestFromServer,
    setActiveSession,
    isStale,
    updateStreaming,
    finalizeStreaming,
    getMessages,
    getSessionSlot,
  }), [
    readFullTranscript, fetchFromServer, fetchMore, appendRealtime, beginRun, settleDetached, truncateAt, refreshLatestFromServer,
    setActiveSession, isStale, updateStreaming, finalizeStreaming,
    getMessages, getSessionSlot,
  ]);
}

/** Full store API returned by useSessionStore; chat hooks take it as a parameter. */
export type SessionStore = ReturnType<typeof useSessionStore>;
