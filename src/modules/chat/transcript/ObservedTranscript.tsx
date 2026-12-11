import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { WebSocketProvider, useWebSocket } from '@/shared/context/WebSocketContext';
import type { LLMProvider } from '@/shared/types';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { normalizedToChatMessages } from '@/modules/chat/hooks/useChatMessages';
import { createCachedDiffCalculator } from '@/modules/chat/utils/messageTransforms';
import { getIntrinsicMessageKey } from '@/modules/chat/utils/messageKeys';
import { applyTranscriptFrame } from '@/modules/chat/utils/applyTranscriptFrame';
import { SESSION_MESSAGES_PAGE_SIZE } from '@/modules/chat/utils/sessionMessagePagination';
import MessageComponent from '@/modules/chat/transcript/MessageComponent';

type TranscriptProps = { sessionId: string; provider: LLMProvider; expectLive?: boolean };

function Transcript({ sessionId, provider, expectLive }: TranscriptProps) {
  const { t } = useTranslation('chat');
  const { subscribe, sendMessage, isConnected } = useWebSocket();
  const store = useSessionStore();
  const lastSeq = useRef(0);
  const timer = useRef<number | null>(null);
  const buffer = useRef('');
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const createDiff = useMemo(() => createCachedDiffCalculator(), []);
  const slot = store.getSessionSlot(sessionId);
  const messages = useMemo(() => normalizedToChatMessages(slot?.merged ?? []), [slot?.merged]);
  useEffect(() => {
    const controller = new AbortController();
    store.setActiveSession(sessionId);
    void store.fetchFromServer(sessionId, { limit: SESSION_MESSAGES_PAGE_SIZE, signal: controller.signal });
    const refresh = () => void store.refreshLatestFromServer(sessionId, { canRequest: () => !controller.signal.aborted });
    const unsubscribe = subscribe(frame => {
      // Never infer an id from the current selection, even for unsequenced frames.
      if (frame.sessionId !== sessionId) return;
      if (typeof frame.seq === 'number') {
        if (frame.seq <= lastSeq.current) return;
        lastSeq.current = frame.seq;
      }
      if (frame.kind === 'history_truncated' && typeof frame.anchorId === 'string') store.truncateAt(sessionId, frame.anchorId);
      applyTranscriptFrame(frame, sessionId, provider, store, timer, buffer);
      if (frame.kind === 'complete') refresh();
    });
    return () => {
      controller.abort();
      unsubscribe();
      store.setActiveSession(null);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      buffer.current = '';
    };
  }, [provider, sessionId, store, subscribe]);
  useEffect(() => {
    if (!isConnected) return;
    let attached = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const attach = () => sendMessage({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: lastSeq.current }] });
    // The task status can arrive just before the dispatcher registers its native run.
    // An idle ack in that window did not attach a writer; retry only while a live run is expected.
    const unsubscribe = subscribe(frame => {
      if (frame.sessionId !== sessionId) return;
      if (frame.kind === 'complete' || frame.kind === 'chat_subscribed') clearTimeout(retry);
      if (frame.kind === 'chat_subscribed' && expectLive && !frame.isProcessing) retry = setTimeout(attach, 1500);
    });
    attach();
    void store.refreshLatestFromServer(sessionId, { canRequest: () => attached });
    return () => { attached = false; clearTimeout(retry); unsubscribe(); };
  }, [expectLive, isConnected, sendMessage, sessionId, store, subscribe]);
  useLayoutEffect(() => {
    if (viewport.current && following.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [messages]);
  return <div ref={viewport} className="min-h-0 flex-1 space-y-3 overflow-auto overscroll-contain px-4 py-3"
    onScroll={e => { const el = e.currentTarget; following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48; }}>
    {slot?.hasMore && <button type="button" className="text-xs text-primary" onClick={() => void store.fetchMore(sessionId)}>{t('session.messages.loadEarlier')}</button>}
    {slot?.status === 'error' && <button type="button" onClick={() => void store.fetchFromServer(sessionId, { limit: SESSION_MESSAGES_PAGE_SIZE })}>{t('common:messages.networkError')} · {t('common:buttons.retry')}</button>}
    {!messages.length && slot?.status !== 'error' && <p role="status" className="text-xs text-muted-foreground">{t(slot?.status === 'idle' ? 'assistant:emptyProcess' : 'common:status.loading')}</p>}
    {messages.map((message, i) => <MessageComponent key={getIntrinsicMessageKey(message) ?? i} toolAnchors={false} message={message} prevMessage={messages[i - 1] ?? null}
      createDiff={createDiff} provider={provider} showThinking />)}
  </div>;
}

/** The personal-agent inspector reads native history and live frames without mounting a second composer or changing project selection. */
export function ObservedTranscript(props: TranscriptProps) {
  // The gateway attaches a socket per run. Closing this private socket releases that attachment on switch/unmount.
  return <WebSocketProvider key={props.sessionId}><Transcript {...props} /></WebSocketProvider>;
}
