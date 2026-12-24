import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { mergeHostTimelineEvents } from '@/modules/chat/utils/hostTimelineMerge';
import { findRenderedMessageElement, highlightTranscriptTarget, transcriptRowKeys } from '@/shared/utils';
import { useWorkspaceHost } from '@/shared/context/WorkspaceHostContext';
import type { ChatExecutionOverride, ChatMessage } from '@/shared/types';

type UseChatHostIntegrationParams = {
  visibleMessages: ChatMessage[];
  chatMessages: ChatMessage[];
  hasMoreMessages: boolean;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  isLoadingSessionMessages: boolean;
  historySettled?: boolean;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
  loadAllMessages: () => void;
  setInput: Dispatch<SetStateAction<string>>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onFileOpen?: (filePath: string) => void;
};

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
  visibleMessages,
  chatMessages,
  hasMoreMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  isLoadingSessionMessages,
  historySettled,
  scrollContainerRef,
  loadAllMessages,
  setInput,
  textareaRef,
  onFileOpen,
}: UseChatHostIntegrationParams) {
  const hostExtension = useContext(ChatHostExtensionContext);

  const quoteIntoComposer = useCallback((transform: (current: string) => string) => {
    setInput(transform);
    textareaRef.current?.focus();
  }, [setInput, textareaRef]);

  const reference = hostExtension?.draftReference;
  useEffect(() => {
    if (reference) textareaRef.current?.focus();
  }, [reference, textareaRef]);

  const pendingComposerTransform = hostExtension?.pendingComposerTransform;
  const onComposerTransformApplied = hostExtension?.onComposerTransformApplied;
  useEffect(() => {
    if (!pendingComposerTransform) return;
    quoteIntoComposer(pendingComposerTransform.apply);
    onComposerTransformApplied?.(pendingComposerTransform.id);
  }, [onComposerTransformApplied, pendingComposerTransform, quoteIntoComposer]);

  const hostRenderTimelineEvent = hostExtension?.renderTimelineEvent;
  const renderHostTimelineEvent = useCallback((message: ChatMessage) => (
    hostRenderTimelineEvent ? hostRenderTimelineEvent(message, { onFileOpen, quoteIntoComposer }) : null
  ), [hostRenderTimelineEvent, onFileOpen, quoteIntoComposer]);

  const request = hostExtension?.messageJump;
  const activeTimelineAnchorId = hostExtension?.activeTimelineAnchorId ?? null;
  // A deep-linked card centers itself on mount. If the event feed wins the
  // race, inserting the native history above it would invalidate that scroll.
  const hostTimelineEvents = activeTimelineAnchorId && isLoadingSessionMessages
    ? undefined : hostExtension?.timelineEvents;
  const hasHiddenEarlierMessages = Boolean(hasMoreMessages && !allMessagesLoaded)
    || (chatMessages?.length ?? 0) > (visibleMessages?.length ?? 0);

  const { timeline, needsOlderHistoryForAnchor } = useMemo(
    () => mergeHostTimelineEvents({
      visibleMessages: visibleMessages ?? [],
      hostTimelineEvents,
      hasHiddenEarlierMessages,
      targetAnchorId: activeTimelineAnchorId,
    }),
    [activeTimelineAnchorId, hasHiddenEarlierMessages, hostTimelineEvents, visibleMessages],
  );

  // Resolve by the same stable row keys as transcript search. A streaming tail
  // should not restart the lazy-row timer if the resolved key has not changed.
  const matches = request?.matches;
  const { nativeKey, outsideWindow } = useMemo(() => {
    if (!matches) return {};
    const candidates = chatMessages.filter(matches);
    if (candidates.length > 1) return {};
    const target = candidates[0];
    return {
      nativeKey: target && transcriptRowKeys(chatMessages)[chatMessages.indexOf(target)],
      outsideWindow: hasHiddenEarlierMessages && (!target || !visibleMessages.includes(target)),
    };
  }, [chatMessages, hasHiddenEarlierMessages, matches, visibleMessages]);

  // One full load per navigation, including a repeated visit to the same clipped row.
  const expandedAnchorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeTimelineAnchorId) {
      expandedAnchorRef.current = null;
      return;
    }
    if (isLoadingAllMessages || isLoadingSessionMessages || (request && !historySettled)) return;

    const key = request?.key ?? activeTimelineAnchorId;
    if ((needsOlderHistoryForAnchor || outsideWindow) && expandedAnchorRef.current !== key) {
      expandedAnchorRef.current = key;
      loadAllMessages();
      return;
    }
    if (!request) return;

    const pane = scrollContainerRef?.current;
    const row = matches
      ? pane && nativeKey && findRenderedMessageElement(pane, nativeKey)
      : pane?.querySelector<HTMLElement>(`[data-quote-host][id="${request.anchorId}"]`);
    if (!row || !pane) {
      // The external message store can publish before React commits the new
      // paging flags. Don't report that intermediate, still-clipped render as a miss.
      const timer = setTimeout(() => request.onResult(false), 150);
      return () => clearTimeout(timer);
    }
    if (request.selfCentering) return request.onResult(true);

    // Enter the lazy observer band first. Center the real content after layout, not
    // a placeholder of estimated height. Leaving the tab cancels the pending flash.
    if (row.dataset.placeholder) row.scrollIntoView({ block: 'center', behavior: 'instant' });
    let attempts = 0;
    const reveal = () => {
      if (row.dataset.placeholder && ++attempts < 20) {
        timer = setTimeout(reveal, 150);
        return;
      }
      const found = pane.contains(row) && !row.dataset.placeholder;
      // Smooth scrolling across pages can be interrupted by virtual row measurements.
      if (found) highlightTranscriptTarget(row, undefined, 'instant');
      request.onResult(found);
    };
    let timer = setTimeout(reveal, 150);
    return () => clearTimeout(timer);
  }, [
    activeTimelineAnchorId, historySettled, isLoadingAllMessages, isLoadingSessionMessages, loadAllMessages,
    matches, nativeKey, needsOlderHistoryForAnchor, outsideWindow, request, scrollContainerRef,
  ]);

  return {
    timeline,
    applyQuotePrefix: hostExtension?.applyQuotePrefix,
    renderHostEvent: hostRenderTimelineEvent ? renderHostTimelineEvent : undefined,
  };
}
