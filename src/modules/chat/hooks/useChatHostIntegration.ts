import { useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { mergeHostTimelineEvents } from '@/modules/chat/utils/hostTimelineMerge';
import { useWorkspaceHost } from '@/shared/context/WorkspaceHostContext';
import type { ChatExecutionOverride, ChatMessage } from '@/shared/types';

type UseChatHostIntegrationParams = {
  visibleMessages: ChatMessage[];
  chatMessages: ChatMessage[];
  hasMoreMessages: boolean;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  isLoadingSessionMessages: boolean;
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

  // Tracks which deep-linked host event anchor has already triggered loading older history.
  const expandedAnchorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeTimelineAnchorId) {
      expandedAnchorRef.current = null;
      return;
    }
    if (
      !needsOlderHistoryForAnchor
      || isLoadingAllMessages
      || isLoadingSessionMessages
      || expandedAnchorRef.current === activeTimelineAnchorId
    ) {
      return;
    }
    expandedAnchorRef.current = activeTimelineAnchorId;
    loadAllMessages();
  }, [
    activeTimelineAnchorId,
    isLoadingAllMessages,
    isLoadingSessionMessages,
    loadAllMessages,
    needsOlderHistoryForAnchor,
  ]);

  return {
    timeline,
    applyQuotePrefix: hostExtension?.applyQuotePrefix,
    renderHostEvent: hostRenderTimelineEvent ? renderHostTimelineEvent : undefined,
  };
}
