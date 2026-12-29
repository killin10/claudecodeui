import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { mergeHostTimelineEvents } from '@/modules/chat/utils/hostTimelineMerge';
import { findRenderedMessageElement, highlightTranscriptTarget, isChatTurnStart, transcriptRowKeys } from '@/shared/utils';
import { useWorkspaceHost } from '@/shared/context/WorkspaceHostContext';
import type { ChatAssistantReply, ChatExecutionOverride, ChatMessage } from '@/shared/types';

type UseChatHostIntegrationParams = {
  sendHostText?: ChatAssistantReply['sendText'];
  reloadHistory?: () => void;
  processing?: boolean;
  visibleMessages: ChatMessage[];
  timelineEvents?: ChatMessage[];
  chatMessages: ChatMessage[];
  hasMoreMessages: boolean;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  isLoadingSessionMessages: boolean;
  historySettled?: boolean;
  historyFailed?: boolean;
  historyOffsetRef?: RefObject<number>;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  isLoadingMoreMessages: boolean;
  loadOlderMessages: (pane: HTMLDivElement, current: () => boolean, signal?: AbortSignal) => Promise<boolean>;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onFileOpen?: (filePath: string) => void;
};

function replyTarget(chatMessages: ChatMessage[]) {
  let optimistic = false;
  let failed = false;
  for (let i = chatMessages.length - 1; i >= 0; i--) {
    const row = chatMessages[i];
    if (row.hostEvent || row.sideQuestion || row.isTaskNotification || row.taskResult || row.isThinking ||
        row.isToolUse || row.toolResult || row.isSubagentContainer || row.isLocalCommand || row.isLocalCommandStdout) continue;
    if (row.type === 'error') failed = true;
    if (row.type === 'user') {
      if (!String(row.id).startsWith('local_') || String(row.id).startsWith('local_detached_')) return;
      optimistic = true;
    }
    if (row.type !== 'assistant') continue;
    if (row.isStreaming || !row.id || row.compact || row.isCompactSummary) return;
    return { message: row, busy: optimistic && !failed };
  }
}

/**
 * Resolves the active host execution override from `ChatHostExtensionContext`
 * or `WorkspaceHostContext`. Used by `ChatInterface`, `useChatProviderState`,
 * and `ProviderSelectionEmptyState` to detect when chat is embedded in Roz.
 */
export function useChatHostExecution(): ChatExecutionOverride | undefined {
  const hostExtension = useContext(ChatHostExtensionContext);
  const workspaceHost = useWorkspaceHost();
  return hostExtension?.execution ?? workspaceHost.execution;
}

/**
 * Wires `ChatHostExtensionContext` into `ChatInterface`: merges host timeline
 * events into the visible transcript, expands older history when a host anchor
 * points behind the currently loaded window, binds `renderHostEvent`, and
 * applies pending host composer transforms.
 */
export function useChatHostIntegration({
  sendHostText,
  reloadHistory,
  processing,
  visibleMessages,
  timelineEvents,
  chatMessages,
  hasMoreMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  isLoadingSessionMessages,
  historySettled,
  historyFailed,
  historyOffsetRef,
  scrollContainerRef,
  isLoadingMoreMessages,
  loadOlderMessages,
  setInput,
  textareaRef,
  onFileOpen,
}: UseChatHostIntegrationParams) {
  const hostExtension = useContext(ChatHostExtensionContext);

  // Inspect the complete native tail, not a paged or host-augmented render window.
  // Local echoes lock a question until the host acknowledges it or the send fails.
  const hasSlot = !!hostExtension?.renderAssistantBody;
  const target = useMemo(() => {
    if (!hasSlot || !sendHostText || historyFailed || !historySettled || isLoadingSessionMessages) return;
    const row = replyTarget(chatMessages);
    if (row) return { message: row.message, busy: !!processing || row.busy, sendHostText };
  }, [chatMessages, historyFailed, historySettled, hasSlot, isLoadingSessionMessages, processing, sendHostText]);
  const latest = useRef(target);
  useLayoutEffect(() => {
    latest.current = target;
    return () => { latest.current = undefined; };
  }, [target]);
  const assistantReply = useMemo<ChatAssistantReply | undefined>(() => target && ({
    message: target.message, busy: target.busy,
    sendText: async (...args) => latest.current === target && !target.busy ? target.sendHostText(...args) : 'failed',
  }), [target]);

  const reference = hostExtension?.draftReference;
  // Cards, inspector quotes and task deep links all enter the composer here.
  const replaceReference = reference?.removePrefix ? reference.accepted : undefined;
  const quoteIntoComposer = useCallback((transform: (current: string) => string) => {
    replaceReference?.();
    setInput(transform);
    textareaRef.current?.focus();
  }, [replaceReference, setInput, textareaRef]);

  useEffect(() => {
    if (!reference) return;
    if (reference.removePrefix) setInput(reference.removePrefix);
    textareaRef.current?.focus();
  }, [reference, setInput, textareaRef]);

  const pendingComposerTransform = hostExtension?.pendingComposerTransform;
  const onComposerTransformApplied = hostExtension?.onComposerTransformApplied;
  useEffect(() => {
    if (!pendingComposerTransform) return;
    quoteIntoComposer(pendingComposerTransform.apply);
    onComposerTransformApplied?.(pendingComposerTransform.id);
  }, [onComposerTransformApplied, pendingComposerTransform, quoteIntoComposer]);

  const hostRenderTimelineEvent = hostExtension?.renderTimelineEvent;
  const pendingEcho = useMemo(() => !!hostRenderTimelineEvent && chatMessages.some(row =>
    row.type === 'user' && !row.hostEvent && !row.sideQuestion && String(row.id).startsWith('local_') &&
    !String(row.id).startsWith('local_detached_') && !row.hostReference?.rozDeliveryReplyId),
  [chatMessages, hostRenderTimelineEvent]);
  const timelineBusy = !sendHostText || !!processing || !historySettled || !!historyFailed ||
    isLoadingSessionMessages || isLoadingAllMessages || isLoadingMoreMessages || pendingEcho;
  // A retained card cannot use a callback from an old binding or a superseded feed.
  const sender = useMemo(() => !timelineBusy && ({ sendHostText, hostRenderTimelineEvent }),
    [timelineBusy, sendHostText, hostRenderTimelineEvent]);
  const currentSender = useRef<typeof sender | null>(null);
  useLayoutEffect(() => {
    currentSender.current = sender;
    return () => { currentSender.current = null; };
  }, [sender]);
  const renderHostTimelineEvent = useCallback((message: ChatMessage) => (
    hostRenderTimelineEvent ? hostRenderTimelineEvent(message, {
      onFileOpen, quoteIntoComposer, busy: timelineBusy, reloadHistory,
      sendText: sender ? async (...args) => currentSender.current === sender ? sender.sendHostText(...args) : 'failed' : undefined,
    }) : null
  ), [hostRenderTimelineEvent, onFileOpen, quoteIntoComposer, sender, timelineBusy, reloadHistory]);

  const request = hostExtension?.messageJump;
  const activeTimelineAnchorId = hostExtension?.activeTimelineAnchorId ?? null;
  // A deep-linked card centers itself on mount. If the event feed wins the
  // race, inserting the native history above it would invalidate that scroll.
  // Cached rows can render before the first loading flag. Keep mounted cards on tab reactivation.
  const [hydrated, setHydrated] = useState(false);
  if (hostExtension && historySettled && !hydrated) setHydrated(true);
  const waitingForHistory = isLoadingSessionMessages || (historySettled === false && !hydrated);
  const hostTimelineEvents = activeTimelineAnchorId && waitingForHistory
    ? undefined : timelineEvents ?? hostExtension?.timelineEvents;
  const visibleCount = visibleMessages?.length ?? 0;
  const hasHiddenEarlierMessages = Boolean(hasMoreMessages && !allMessagesLoaded)
    || (chatMessages?.length ?? 0) > visibleCount;

  const { timeline, needsOlderHistoryForAnchor } = useMemo(
    () => {
      // A long streaming answer can outgrow the local display window.
      // Its cards still belong below it even when its user row scrolls out.
      let firstTurnStart: ChatMessage | undefined;
      if (hostTimelineEvents?.length && visibleCount && !isChatTurnStart(visibleMessages[0])) {
        const cut = chatMessages.length - visibleCount;
        if (cut > 0 && chatMessages[cut] === visibleMessages[0]) {
          let i = cut - 1;
          while (i > 0 && !isChatTurnStart(chatMessages[i])) i--;
          firstTurnStart = chatMessages[i];
        }
      }
      return mergeHostTimelineEvents({
        visibleMessages: visibleMessages ?? [],
        firstTurnStart,
        hostTimelineEvents,
        hasHiddenEarlierMessages,
        targetAnchorId: activeTimelineAnchorId,
      });
    },
    [activeTimelineAnchorId, chatMessages, hasHiddenEarlierMessages, hostTimelineEvents, visibleCount, visibleMessages],
  );

  // Resolve by the same stable row keys as transcript search. A streaming tail
  // should not restart the lazy-row timer if the resolved key has not changed.
  const matches = request?.matches;
  const chooseMatch = request?.chooseMatch;
  const { nativeKey, outsideWindow } = useMemo(() => {
    if (!matches) return {};
    const candidates = chatMessages.filter(matches);
    if (candidates.length > 1 && !chooseMatch) return {};
    const target = chooseMatch && candidates.length
      ? chooseMatch(candidates, hasHiddenEarlierMessages ? chatMessages[0] : undefined)
      : candidates[0];
    return {
      nativeKey: target && transcriptRowKeys(chatMessages)[chatMessages.indexOf(target)],
      outsideWindow: hasHiddenEarlierMessages && (!target || !visibleMessages.includes(target)),
    };
  }, [chatMessages, hasHiddenEarlierMessages, matches, chooseMatch, visibleMessages]);

  const key = hostExtension?.timelineNavigationKey ?? request?.key ?? activeTimelineAnchorId;
  // A retained event hash must not restart a completed lookup.
  const lookup = useRef<{
    key: string; stalled: boolean; busy: boolean; done: boolean;
    cursor?: { offset: number; visible: number };
  }>();
  // Recheck the committed window even when the store returned no new rows or only advanced its cursor.
  const [pageRevision, recheck] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    if (lookup.current?.key !== key) lookup.current = undefined;
    if (!activeTimelineAnchorId || !key || pendingComposerTransform || request?.signal?.aborted) return;
    // Wait for the route owner to supply cancellation before paging a partial feed.
    if (hostExtension?.timelineNavigationKey && !request) return;
    lookup.current ??= { key, stalled: false, busy: false, done: false };
    const visit = lookup.current;
    if (visit.done || visit.busy || isLoadingMoreMessages || isLoadingAllMessages || isLoadingSessionMessages
      || historySettled === false) return;

    const current = () => lookup.current === visit && !request?.signal?.aborted;
    const finish = (found: boolean, interrupted = false) => {
      if (!request || !current()) return;
      visit.done = true;
      if (interrupted && request.onInterrupted) request.onInterrupted();
      else request.onResult(found);
    };
    if (historyFailed && (matches || needsOlderHistoryForAnchor)) return finish(false, true);
    const pane = scrollContainerRef?.current;
    if (needsOlderHistoryForAnchor || outsideWindow) {
      // Cached pages widen the window; live-only pages advance just the server offset.
      const offset = historyOffsetRef?.current ?? 0;
      const previous = visit.cursor;
      if (!pane || visit.stalled || (previous && (offset < previous.offset
        || (offset === previous.offset && visibleCount <= previous.visible)))) return finish(false, true);
      visit.cursor = { offset, visible: visibleCount };
      visit.busy = true;
      request?.onPage?.();
      void loadOlderMessages(pane, current, request?.signal).catch(() => false).then(progress => {
        visit.busy = false;
        visit.stalled = !progress;
        if (current()) recheck();
      });
      return;
    }
    if (!request) return;

    const row = matches
      ? pane && nativeKey && findRenderedMessageElement(pane, nativeKey)
      : pane?.querySelector<HTMLElement>(`[data-quote-host][id="${request.anchorId}"]`);
    if (!row || !pane) {
      // The external message store can publish before React commits the new
      // paging flags. Don't report that intermediate, still-clipped render as a miss.
      const interrupted = Boolean(nativeKey || (matches && hasHiddenEarlierMessages));
      const timer = setTimeout(() => finish(false, interrupted), 150);
      return () => clearTimeout(timer);
    }
    if (request.selfCentering) return finish(true);

    // Enter the lazy observer band first. Center the real content after layout, not
    // a placeholder of estimated height. Leaving the tab cancels the pending flash.
    let attempts = 0;
    const reveal = () => {
      if (!current()) return;
      if (row.dataset.placeholder && ++attempts < 20) {
        // A prepend is measured with real content, then virtualized after the first paint.
        if (attempts === 1) row.scrollIntoView({ block: 'center', behavior: 'instant' });
        timer = setTimeout(reveal, 150);
        return;
      }
      const found = pane.contains(row) && !row.dataset.placeholder;
      // Smooth scrolling across pages can be interrupted by virtual row measurements.
      if (found) highlightTranscriptTarget(row, undefined, 'instant');
      finish(found, !found);
    };
    let timer = setTimeout(reveal, 150);
    return () => clearTimeout(timer);
  }, [
    activeTimelineAnchorId, historyFailed, historySettled, isLoadingAllMessages, isLoadingSessionMessages, isLoadingMoreMessages,
    hostExtension?.timelineNavigationKey, historyOffsetRef, visibleCount, hasHiddenEarlierMessages, key, loadOlderMessages, pageRevision, pendingComposerTransform,
    matches, nativeKey, needsOlderHistoryForAnchor, outsideWindow, request, scrollContainerRef,
  ]);

  return {
    timeline,
    assistantReply,
    applyQuotePrefix: hostExtension?.applyQuotePrefix,
    replaceReference,
    renderHostEvent: hostRenderTimelineEvent ? renderHostTimelineEvent : undefined,
  };
}
