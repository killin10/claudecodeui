import type { MutableRefObject } from 'react';

import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { LLMProvider, NormalizedMessage, ServerEvent } from '@/shared/types';

// Only provider transcript rows belong in the cache shared with REST history.
const TRANSCRIPT_KINDS = new Set<string>([
  'text', 'thinking', 'tool_use', 'tool_result', 'error', 'stream_delta',
  'task_notification', 'task_status',
] satisfies NormalizedMessage['kind'][]);

/** Shared history/live reducer. Each mounted transcript owns its store, buffer and timer. */
export function applyTranscriptFrame(
  msg: ServerEvent, sid: string, provider: LLMProvider, sessionStore: SessionStore,
  streamTimerRef: MutableRefObject<number | null>, accumulatedStreamRef: MutableRefObject<string>,
) {
  if (!msg.kind) return;
  if (msg.kind === 'stream_delta') {
    if (typeof msg.content !== 'string' || !msg.content) return;
    accumulatedStreamRef.current += msg.content;
    if (streamTimerRef.current === null) {
      streamTimerRef.current = window.setTimeout(() => {
        streamTimerRef.current = null;
        sessionStore.updateStreaming(sid, accumulatedStreamRef.current, provider);
      }, 100);
    }
  } else if (msg.kind === 'stream_end' || msg.kind === 'complete') {
    if (streamTimerRef.current !== null) clearTimeout(streamTimerRef.current);
    streamTimerRef.current = null;
    if (accumulatedStreamRef.current) sessionStore.updateStreaming(sid, accumulatedStreamRef.current, provider);
    sessionStore.finalizeStreaming(sid);
    accumulatedStreamRef.current = '';
  } else if (TRANSCRIPT_KINDS.has(msg.kind) && typeof msg.id === 'string' && msg.id.trim()) {
    sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
  }
}
