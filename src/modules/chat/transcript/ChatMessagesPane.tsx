import { useTranslation } from 'react-i18next';
import { memo, useCallback, useContext, useMemo, useState } from 'react';
import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';

import type { BackgroundTaskSummary, ChatAssistantReply,
  ChatMessage,
  Project,
  ProjectSession,
  LLMProvider,
  ProviderModelActions,
  ProviderModelsDefinition,
  QuoteReference } from '@/shared/types';
import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { transcriptRowKeys } from '@/shared/utils';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import { groupConsecutiveTools, isToolGroupItem } from '@/modules/chat/utils/toolGrouping';
import { useLazyRowObserver } from '@/modules/chat/hooks/useLazyRowObserver';
import LazyMessageRow from '@/modules/chat/transcript/LazyMessageRow';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';
import ProviderSelectionEmptyState from '@/modules/chat/transcript/ProviderSelectionEmptyState';
import ToolGroupContainer from '@/modules/chat/transcript/ToolGroupContainer';
import LoadAllMessagesOverlay from '@/modules/chat/transcript/LoadAllMessagesOverlay';
import ChatExportMenu from '@/modules/chat/transcript/ChatExportMenu';
import { BackgroundTasksStrip } from '@/modules/chat/transcript/BackgroundTasksStrip';
import QuoteSelectionMenu from '@/modules/chat/transcript/QuoteSelectionMenu';

/**
 * How many of the newest rows mount with real content on the first commit,
 * before the lazy-row observer has had a chance to report what is actually
 * near the viewport. Covers a bit more than one screen of typical rows.
 */
const INITIAL_MOUNTED_TAIL_ROWS = 30;

type ComposerPaneProps = {
  setProvider: (provider: LLMProvider) => void;
  textareaRef: RefObject<HTMLTextAreaElement>;
  providerModels: Record<LLMProvider, string>;
  setProviderModel: (provider: LLMProvider, model: string) => void;
  providerModelCatalog: Partial<Record<LLMProvider, ProviderModelsDefinition>>;
  providerModelActions: ProviderModelActions;
  providerModelsLoading: boolean;
  tasksEnabled: boolean;
  isTaskMasterInstalled: boolean | null;
  setInput: Dispatch<SetStateAction<string>>;
  revealMessage: (message: ChatMessage) => void;
  sendMessage: (message: unknown) => void;
  onQuoteInReply: (selectedText: string, prefix?: string) => void;
};

type ChatMessagesPaneProps = ((ComposerPaneProps & { readOnly?: boolean }) |
  (Partial<Record<keyof ComposerPaneProps, never>> & { readOnly: true })) & {
  emptyState?: ReactNode;
  toolAnchors?: boolean;
  scrollContainerRef: RefObject<HTMLDivElement>;
  onWheel: () => void;
  onTouchMove: () => void;
  isLoadingSessionMessages: boolean;
  onRetryHistory?: () => void;
  /** True while the viewed session has an active provider run in flight. */
  isProcessing?: boolean;
  /** True while ChatComposer's floating activity/stop tab is rendered above the input. */
  hasActivityIndicator?: boolean;
  chatMessages: ChatMessage[];
  selectedSession: ProjectSession | null;
  currentSessionId: string | null;
  provider: LLMProvider;
  onShowAllTasks?: (() => void) | null;
  isLoadingMoreMessages: boolean;
  hasMoreMessages: boolean;
  totalMessages: number;
  sessionMessagesCount: number;
  visibleMessageCount: number;
  visibleMessages: ChatMessage[];
  loadEarlierMessages: () => void;
  /** The session's running background tasks from the activity map, for the strip to list ones whose rows are not loaded. */
  backgroundTasks?: BackgroundTaskSummary[];
  loadAllMessages: () => void;
  allMessagesLoaded: boolean;
  isLoadingAllMessages: boolean;
  loadAllJustFinished: boolean;
  showLoadAllOverlay: boolean;
  createDiff: any;
  onFileOpen?: (filePath: string, diffInfo?: unknown) => void;
  onShowSettings?: () => void;
  onGrantToolPermission?: (suggestion: { entry: string; toolName: string }) => { success: boolean };
  showRawParameters?: boolean;
  showThinking?: boolean;
  selectedProject?: Project;
  /** Loads an already-sent message back into the composer; absent when the provider cannot re-run from a point. */
  onEditMessage?: (message: ChatMessage) => void;
  /** Branches the conversation into a new session ending at a message. */
  onForkFromMessage?: (message: ChatMessage) => void;
  /** Fetches the whole transcript for an export, which otherwise only sees the loaded page. */
  onLoadFullTranscript?: () => Promise<ChatMessage[]>;
  /** Optional renderer injected by an embedding host for synthetic timeline entries. */
  assistantReply?: ChatAssistantReply;
  renderHostEvent?: (message: ChatMessage) => ReactNode;
  /** Starts a new session with the selected text quoted in its composer; absent when one cannot be started from here. */
  onQuoteInNewSession?: (selectedText: string) => void;
  /** Goes to the reply a quote in a sent message was taken from. */
  onOpenQuoteSource?: (reference: QuoteReference, message: ChatMessage) => void;
};

/**
 * Keys for the rows inside a collapsed tool group. They only have to be unique
 * among that group's own rows (ToolGroupContainer disambiguates repeats), so
 * they do not depend on the pane's per-render key map — and being a module
 * function, the prop keeps its identity, which is what lets
 * memo(ToolGroupContainer) skip a group on a stream tick that did not touch it.
 */
const getGroupedMessageKey = (message: ChatMessage): string =>
  getIntrinsicMessageKey(message) ?? 'message-generated';

/**
 * Shared by ChatInterface and ObservedTranscript as the scrolling transcript: the message
 * list and tool groups, the export menu, the provider empty state and the
 * load-all-history overlay.
 */
function ChatMessagesPane({
  readOnly,
  emptyState,
  toolAnchors,
  scrollContainerRef,
  onWheel,
  onTouchMove,
  isLoadingSessionMessages,
  onRetryHistory,
  isProcessing = false,
  hasActivityIndicator = false,
  chatMessages,
  selectedSession,
  currentSessionId,
  provider,
  setProvider,
  textareaRef,
  providerModels,
  setProviderModel,
  providerModelCatalog,
  providerModelActions,
  providerModelsLoading,
  tasksEnabled,
  isTaskMasterInstalled,
  onShowAllTasks,
  setInput,
  isLoadingMoreMessages,
  hasMoreMessages,
  totalMessages,
  sessionMessagesCount,
  visibleMessageCount,
  visibleMessages,
  loadEarlierMessages,
  revealMessage,
  backgroundTasks,
  sendMessage,
  loadAllMessages,
  allMessagesLoaded,
  isLoadingAllMessages,
  loadAllJustFinished,
  showLoadAllOverlay,
  createDiff,
  onEditMessage,
  onForkFromMessage,
  onLoadFullTranscript,
  assistantReply,
  renderHostEvent,
  onQuoteInReply,
  onQuoteInNewSession,
  onOpenQuoteSource,
  onFileOpen,
  onShowSettings,
  onGrantToolPermission,
  showRawParameters,
  showThinking,
  selectedProject,
}: ChatMessagesPaneProps) {
  const { t } = useTranslation('chat');
  const host = useContext(ChatHostExtensionContext);
  const lazyRows = useLazyRowObserver(scrollContainerRef);
  const groupedVisibleMessages = useMemo(
    () => groupConsecutiveTools(visibleMessages, Boolean(showThinking)),
    [visibleMessages, showThinking],
  );

  // Grouping retains the visible rows but may drop hidden reasoning. Assign
  // locators first; this map only carries them through this render's grouping.
  const rowKeys = useMemo(() => {
    const keys = transcriptRowKeys(visibleMessages);
    return new Map(visibleMessages.map((message, index) => [message, keys[index]]));
  }, [visibleMessages]);

  // Mount an ordinary prepended page at its real height before scroll restoration.
  // Bulk history stays virtualized so loading all does not mount the entire transcript.
  const firstChatMessage = visibleMessages.find((message) => !message.hostEvent);
  const firstKey = firstChatMessage ? getIntrinsicMessageKey(firstChatMessage) : null;
  // Tracks the prior leading message key across renders so newly prepended rows mount eagerly.
  const [leadingKeyState, setLeadingKeyState] = useState<{
    current: string | null;
    previous: string | null;
  }>({ current: firstKey, previous: null });
  if (leadingKeyState.current !== firstKey) {
    setLeadingKeyState({ current: firstKey, previous: leadingKeyState.current });
  }
  const previousFirstKey = leadingKeyState.current === firstKey
    ? leadingKeyState.previous
    : leadingKeyState.current;
  let prependedMessages: Set<ChatMessage> | undefined;
  if (previousFirstKey !== null && previousFirstKey !== firstKey) {
    // Allow headroom beyond one raw page for multi-row task notifications and interleaved host events.
    const page = visibleMessages.slice(0, SESSION_MESSAGES_PAGE_SIZE * 4 + 1);
    const boundary = page.findIndex(
      (message) => !message.hostEvent && getIntrinsicMessageKey(message) === previousFirstKey,
    );
    if (boundary > 0) prependedMessages = new Set(page.slice(0, boundary));
  }

  // Stable, deterministic keys for the messages rendered this pass.
  //
  // A server refresh can replace source records with equivalent new objects, so
  // object identity is not a durable React key across pagination or hydration.
  // Deriving keys from this render's ordered messages (intrinsic key,
  // disambiguated by occurrence index on collision) preserves existing DOM
  // nodes and component state when older history is prepended.
  const messageKeyMap = useMemo(() => {
    const keys = new WeakMap<ChatMessage, string>();
    const occurrences = new Map<string, number>();
    const assign = (message: ChatMessage) => {
      const intrinsicKey = getIntrinsicMessageKey(message) ?? 'message-generated';
      const seen = occurrences.get(intrinsicKey) ?? 0;
      occurrences.set(intrinsicKey, seen + 1);
      keys.set(message, seen === 0 ? intrinsicKey : `${intrinsicKey}__${seen}`);
    };
    for (const item of groupedVisibleMessages) {
      if (isToolGroupItem(item)) {
        item.messages.forEach(assign);
      } else {
        assign(item);
      }
    }
    return keys;
  }, [groupedVisibleMessages]);

  const getMessageKey = useCallback(
    (message: ChatMessage) =>
      messageKeyMap.get(message) ?? getIntrinsicMessageKey(message) ?? 'message-generated',
    [messageKeyMap],
  );

  return (
    <div
      ref={scrollContainerRef}
      tabIndex={readOnly ? 0 : undefined}
      onWheel={onWheel}
      onTouchMove={onTouchMove}
      className={`chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 ${
        hasActivityIndicator ? 'pb-12 sm:pb-14' : 'pb-3 sm:pb-4'
      }`}
    >
      {chatMessages.length > 0 && (
        <div className="pointer-events-none sticky right-4 top-3 z-10 mb-2 flex items-start justify-between gap-2 sm:px-4">
          <LoadAllMessagesOverlay
            showLoadAllOverlay={showLoadAllOverlay}
            isLoadingAllMessages={isLoadingAllMessages}
            loadAllJustFinished={loadAllJustFinished}
            totalMessages={totalMessages}
            onLoadAllMessages={loadAllMessages}
          />
          {/* Running background work stays in view while the transcript scrolls under it. */}
          <div className="pointer-events-auto min-w-0 pl-4 sm:pl-0">
            {!readOnly && <BackgroundTasksStrip
              messages={chatMessages}
              tasks={backgroundTasks}
              sessionId={selectedSession?.id || currentSessionId}
              sendMessage={sendMessage}
              onReveal={revealMessage}
              onLoadAll={loadAllMessages}
            />}
          </div>
          <div className="pointer-events-auto">
            <ChatExportMenu
              messages={chatMessages}
              sessionTitle={selectedSession?.summary || selectedSession?.title}
              provider={provider}
              selectedProject={selectedProject}
              createDiff={createDiff}
              onLoadFullTranscript={onLoadFullTranscript}
            />
          </div>
        </div>
      )}
      <div className="mx-auto w-full chat-content-width space-y-3 px-2 sm:space-y-4 sm:px-4">
      {host?.transcriptHeader}
      {!hasMoreMessages && chatMessages.length <= visibleMessageCount && host?.historyControl}
      {onRetryHistory && !isLoadingSessionMessages && chatMessages.length === 0 && visibleMessages.length === 0 ? (
        <div className="mt-8 text-center">
          <button type="button" className="underline" onClick={onRetryHistory}>{t('session.loading.retryHistory')}</button>
        </div>
      ) : (isLoadingSessionMessages || isProcessing) && chatMessages.length === 0 && visibleMessages.length === 0 ? (
        <div className="mt-8 text-center text-gray-500 dark:text-gray-400">
          <div className="flex items-center justify-center space-x-2">
            <div className="h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400" />
            <p>{t(isProcessing ? 'session.loading.waitingHistory' : 'session.loading.sessionMessages')}</p>
          </div>
        </div>
      ) : chatMessages.length === 0 && visibleMessages.length === 0 ? (
        readOnly ? emptyState : <ProviderSelectionEmptyState
          selectedSession={selectedSession}
          currentSessionId={currentSessionId}
          provider={provider}
          setProvider={setProvider}
          textareaRef={textareaRef}
          providerModels={providerModels}
          setProviderModel={setProviderModel}
          providerModelCatalog={providerModelCatalog}
          providerModelActions={providerModelActions}
          providerModelsLoading={providerModelsLoading}
          tasksEnabled={tasksEnabled}
          isTaskMasterInstalled={isTaskMasterInstalled}
          onShowAllTasks={onShowAllTasks}
          setInput={setInput}
        />
      ) : (
        <>
          {/* Indicator showing there are more messages to load (hide when all loaded) */}
          {hasMoreMessages && !allMessagesLoaded && (
            <div className="relative border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {totalMessages > 0 && (
                <span className={isLoadingMoreMessages ? 'invisible' : undefined}>
                  {t('session.messages.showingOf', { shown: sessionMessagesCount, total: totalMessages })}{' '}
                  <span className="text-xs">{t('session.messages.scrollToLoad')}</span>
                  <button type="button" className="ml-2 text-blue-600 underline hover:text-blue-700" onClick={loadEarlierMessages}>
                    {t('session.messages.loadEarlier')}
                  </button>
                </span>
              )}
              {isLoadingMoreMessages && !isLoadingAllMessages && (
                <span role="status" className="absolute inset-0 flex items-center justify-center">
                  {t('session.loading.olderMessages')}
                </span>
              )}
            </div>
          )}

          {/* Legacy message count indicator (for non-paginated view) */}
          {!hasMoreMessages && chatMessages.length > visibleMessageCount && (
            <div className="border-b border-gray-200 py-2 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
              {t('session.messages.showingLast', { count: visibleMessageCount, total: chatMessages.length })} |
              <button className="ml-1 text-blue-600 underline hover:text-blue-700" onClick={loadEarlierMessages}>
                {t('session.messages.loadEarlier')}
              </button>
              {' | '}
              <button
                className="text-blue-600 underline hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                onClick={loadAllMessages}
              >
                {t('session.messages.loadAll')}
              </button>
            </div>
          )}

          {(() => {
            let prevMessage: ChatMessage | null = null;
            const rowCount = groupedVisibleMessages.length;

            return groupedVisibleMessages.map((item, index) => {
              // Rows near the tail mount their content on first commit so the
              // initial scroll-to-bottom measures real heights. Ordinary prepends
              // also need one real measurement before anchoring the old page.
              const firstMessage = isToolGroupItem(item) ? item.messages[0] : item;
              const initiallyNearViewport = index >= rowCount - INITIAL_MOUNTED_TAIL_ROWS
                || prependedMessages?.has(firstMessage) === true;

              if (isToolGroupItem(item)) {
                const groupPrevMessage = prevMessage;
                prevMessage = item.messages[item.messages.length - 1] || prevMessage;

                return (
                  <LazyMessageRow
                    key={`tool-group-${getMessageKey(item.messages[0])}`}
                    lazyRows={lazyRows}
                    messageKey={item.messages.map(message => rowKeys.get(message)).join(' ')}
                    timestamp={item.timestamp}
                    initiallyNearViewport={initiallyNearViewport}
                  >
                    <ToolGroupContainer
                      toolAnchors={toolAnchors}
                      group={item}
                      prevMessage={groupPrevMessage}
                      createDiff={createDiff}
                      getMessageKey={getGroupedMessageKey}
                      onFileOpen={onFileOpen}
                      onShowSettings={onShowSettings}
                      onGrantToolPermission={onGrantToolPermission}
                      showRawParameters={showRawParameters}
                      showThinking={showThinking}
                      selectedProject={selectedProject}
                      provider={provider}
                    />
                  </LazyMessageRow>
                );
              }

              // Invisible reasoning must neither start a turn nor split a visible one.
              if (item.isThinking && !showThinking) {
                return null;
              }

              const hostEvent = item.hostEvent;
              if (hostEvent && renderHostEvent) {
                prevMessage = null;
                const anchor = hostEvent.anchorId;
                return (
                  <section id={anchor} key={anchor} data-quote-host
                    data-archive-time={hostEvent.data === null ? item.timestamp : undefined}>
                    <MessageComponent message={item} prevMessage={null} provider={typeof item.provider === 'string' ? item.provider : ''}
                      createDiff={createDiff} onOpenQuoteSource={onOpenQuoteSource}>
                      {renderHostEvent(item)}
                    </MessageComponent>
                  </section>
                );
              }
              const messagePrevMessage = prevMessage;
              prevMessage = item;

              return (
                <LazyMessageRow
                  key={getMessageKey(item)}
                  messageKey={rowKeys.get(item)!}
                  lazyRows={lazyRows}
                  timestamp={item.timestamp}
                  initiallyNearViewport={initiallyNearViewport}
                  // A side question's answer is the bottom half of the aside
                  // its question row starts, so the list's gap goes.
                  className={item.sideQuestion && item.type === 'assistant' ? '!mt-0' : undefined}
                >
                  <MessageComponent
                    toolAnchors={toolAnchors}
                    message={item}
                    assistantReply={assistantReply?.message === item ? assistantReply : undefined}
                    prevMessage={messagePrevMessage}
                    createDiff={createDiff}
                    onFileOpen={onFileOpen}
                    onShowSettings={onShowSettings}
                    onGrantToolPermission={onGrantToolPermission}
                    showRawParameters={showRawParameters}
                    showThinking={showThinking}
                    selectedProject={selectedProject}
                    provider={provider}
                    onEditMessage={onEditMessage}
                    onForkFromMessage={onForkFromMessage}
                    onOpenQuoteSource={onOpenQuoteSource}
                  />
                </LazyMessageRow>
              );
            });
          })()}
        </>
      )}
      </div>
      {!readOnly && <QuoteSelectionMenu
        containerRef={scrollContainerRef}
        onQuoteInReply={onQuoteInReply}
        onQuoteInNewSession={onQuoteInNewSession}
      />}
    </div>
  );
}

export default memo(ChatMessagesPane);
