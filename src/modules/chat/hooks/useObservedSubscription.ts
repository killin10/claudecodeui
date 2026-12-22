import { useEffect, useRef } from 'react';

import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import { applyTranscriptFrame } from '@/modules/chat/utils/applyTranscriptFrame';
import { useWebSocket } from '@/shared/context/WebSocketContext';
import type { LLMProvider } from '@/shared/types';

const ACK_TIMEOUT_MS = 5000;
const MAX_RETRY_MS = 30_000;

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
      // OpenCode sends only a summary; the history reader folds the result onto its tool card.
      if (frame.kind === 'complete' || (frame.kind === 'task_status' && frame.event === 'notification')) {
        void requestLatestMessages(sessionId);
      }
    });
    return () => {
      unsubscribe();
      clearTimeout(timers.get(sessionId));
    };
  }, [provider, requestLatestMessages, sessionId, store, subscribe]);
  useEffect(() => {
    if (!isConnected) return;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let timeout = ACK_TIMEOUT_MS;
    let lastForeground = -Infinity;
    const attach = (sync: boolean) => {
      clearTimeout(retry);
      retry = setTimeout(() => {
        timeout = Math.min(timeout * 2, MAX_RETRY_MS);
        attach(true);
      }, timeout);
      sendMessage({ type: 'chat.subscribe', sessions: [{ sessionId, lastSeq: lastSeq.current }] });
      if (sync) void requestLatestMessages(sessionId);
    };
    const resume = () => {
      if (document.hidden || Date.now() - lastForeground < 250) return;
      lastForeground = Date.now();
      timeout = ACK_TIMEOUT_MS;
      attach(true);
    };
    // The task status can arrive just before the dispatcher registers its native run.
    // An idle ack in that window did not attach a writer; retry only while a live run is expected.
    const unsubscribe = subscribe(frame => {
      if (frame.sessionId !== sessionId) return;
      if (frame.kind !== 'complete' && frame.kind !== 'chat_subscribed') return;
      clearTimeout(retry);
      timeout = ACK_TIMEOUT_MS;
      if (frame.kind === 'chat_subscribed' && expectLive && !frame.isProcessing) {
        retry = setTimeout(() => attach(false), 1500);
      }
    });
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    attach(true);
    return () => {
      clearTimeout(retry);
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      unsubscribe();
    };
  }, [expectLive, isConnected, requestLatestMessages, sendMessage, sessionId, subscribe]);
}
