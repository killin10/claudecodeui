import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { ChatHostExtensionContext } from '@/modules/chat/context/ChatHostExtensionContext';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { TranscriptSessionContext } from '@/modules/chat/context/TranscriptSessionContext';
import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { ScrollToBottomButton } from '@/modules/chat/transcript/ScrollToBottomButton';
import ChatMessagesPane from '@/modules/chat/transcript/ChatMessagesPane';
import { useObservedSubscription } from '@/modules/chat/hooks/useObservedSubscription';
import { useUiPreferences } from '@/shared/context/UiPreferencesContext';
import { WebSocketProvider } from '@/shared/context/WebSocketContext';
import type { LLMProvider } from '@/shared/types';

type TranscriptProps = {
  sessionId: string;
  provider: LLMProvider;
  title?: string;
  expectLive?: boolean;
  openFile?: (path: string, line?: number | null) => void;
};

function Transcript({ sessionId, provider, title, expectLive, openFile }: TranscriptProps) {
  const { t } = useTranslation('roz');
  const onToolFileOpen = useMemo(() => openFile && ((path: string) => openFile(path)), [openFile]);
  const { showThinking, showRawParameters } = useUiPreferences();
  const store = useSessionStore();
  const session = useMemo(() => ({ id: sessionId, title }), [sessionId, title]);
  const sessionContext = useMemo(() => ({ sessionId }), [sessionId]);
  const workspace = useMemo(() => ({ projectId: null, openFile }), [openFile]);
  const { handleScroll, requestLatestMessages, chatMessages, loadFullTranscript, ...history } =
    useChatSessionState({ observer: true, isActive: true, selectedSession: session, sessionStore: store });
  useObservedSubscription(sessionId, provider, expectLive, store, requestLatestMessages);

  return <TranscriptSessionContext.Provider value={sessionContext}>
    <MarkdownWorkspaceContext.Provider value={workspace}>
      <ChatMessagesPane
        readOnly toolAnchors={false} emptyState={<p role="status" className="text-sm text-muted-foreground">{t('emptyProcess')}</p>}
        chatMessages={chatMessages} sessionMessagesCount={chatMessages.length}
        currentSessionId={sessionId} scrollContainerRef={history.scrollContainerRef} createDiff={history.createDiff}
        isLoadingSessionMessages={history.isLoadingSessionMessages} onRetryHistory={history.onRetryHistory}
        visibleMessages={history.visibleMessages} visibleMessageCount={history.visibleMessageCount}
        totalMessages={history.totalMessages} hasMoreMessages={history.hasMoreMessages}
        loadEarlierMessages={history.loadEarlierMessages} isLoadingMoreMessages={history.isLoadingMoreMessages}
        loadAllMessages={history.loadAllMessages} allMessagesLoaded={history.allMessagesLoaded}
        isLoadingAllMessages={history.isLoadingAllMessages} showLoadAllOverlay={history.showLoadAllOverlay}
        loadAllJustFinished={history.loadAllJustFinished}
        selectedSession={session} provider={provider} onWheel={handleScroll} onTouchMove={handleScroll}
        onLoadFullTranscript={loadFullTranscript} onFileOpen={onToolFileOpen}
        showThinking={showThinking} showRawParameters={showRawParameters}
      />
      {history.isUserScrolledUp && chatMessages.length > 0 && (
        <div className="relative shrink-0">
          <ScrollToBottomButton onClick={history.scrollToBottomAndReset} />
        </div>
      )}
    </MarkdownWorkspaceContext.Provider>
  </TranscriptSessionContext.Provider>;
}

/** The roz inspector shares chat's viewport, never its host, selection, composer or subscription. */
export function ObservedTranscript(props: TranscriptProps) {
  return <ChatHostExtensionContext.Provider value={undefined}>
    <WebSocketProvider key={props.sessionId}><Transcript {...props} /></WebSocketProvider>
  </ChatHostExtensionContext.Provider>;
}
