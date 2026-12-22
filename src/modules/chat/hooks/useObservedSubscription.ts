import { useEffect, useRef } from 'react';

import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { applyTranscriptFrame } from '@/modules/chat/utils/applyTranscriptFrame';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { LLMProvider } from '@/shared/types';

/** Attaches only the observed run to the drawer's private socket; never uses workspace selection. */
export function useObservedSubscription(
  sessionId: string,
  provider: LLMProvider,
  expectLive: boolean | undefined,
  store: SessionStore,
  requestLatestMessages: (sessionId: string) => Promise<unknown>,
) {
  const { subscribe, sendMessage, isConnected } = useWebSocket();
  const lastSeq = useRef(0);
  useEffect(() => {
    // Each subscription owns its buffers, independent of other mounted transcripts.
    const timers = new Map<string, number>();
    const buffers = new Map<string, string>();
    const unsubscribe = subscribe(frame => {
      // Never infer an id from the current selection, even for unsequenced frames.
      if (frame.sessionId !== sessionId) return;
      if (typeof frame.seq === 'number') {
        if (frame.seq <= lastSeq.current) return;
        lastSeq.current = frame.seq;
      }
      if (frame.kind === 'history_truncated' && typeof frame.anchorId === 'string') store.truncateAt(sessionId, frame.anchorId);
      applyTranscriptFrame(frame, sessionId, provider, store, timers, buffers);
      if (frame.kind === 'complete') void requestLatestMessages(sessionId);
    });
    return () => {
      unsubscribe();
      clearTimeout(timers.get(sessionId));
    };
  }, [provider, requestLatestMessages, sessionId, store, subscribe]);
  useEffect(() => {
    if (!isConnected) return;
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
    void requestLatestMessages(sessionId);
    return () => { clearTimeout(retry); unsubscribe(); };
  }, [expectLive, isConnected, requestLatestMessages, sendMessage, sessionId, subscribe]);
}
