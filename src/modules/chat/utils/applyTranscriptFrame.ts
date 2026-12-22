import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { LLMProvider, NormalizedMessage, ServerEvent } from '@/shared/types';

// Only provider transcript rows belong in the cache shared with REST history.
const TRANSCRIPT_KINDS = new Set<string>([
  'text', 'thinking', 'tool_use', 'tool_result', 'error', 'task_notification', 'task_status',
] satisfies NormalizedMessage['kind'][]);
const MESSAGE_BOUNDARY_KINDS = new Set(['text', 'thinking', 'tool_use', 'tool_result']);

/** Chat and the Roz observer each own a store and per-session stream buffers. */
export function applyTranscriptFrame(
  msg: ServerEvent, sid: string, provider: LLMProvider, sessionStore: SessionStore,
  timers: Map<string, number>, buffers: Map<string, string>,
) {
  if (!msg.kind) return;
  // Background sessions may be running a different provider than the selected one.
  const source = typeof msg.provider === 'string' ? msg.provider as LLMProvider : provider;
  if (msg.kind === 'stream_delta') {
    if (typeof msg.content !== 'string' || !msg.content) return;
    buffers.set(sid, (buffers.get(sid) ?? '') + msg.content);
    if (!timers.has(sid)) {
      timers.set(sid, window.setTimeout(() => {
        timers.delete(sid);
        sessionStore.updateStreaming(sid, buffers.get(sid) ?? '', source);
      }, 100));
    }
    return;
  }

  // A new top-level row closes the preceding bubble even without stream_end.
  // Subagent rows live inside their tool card and must not split the parent reply.
  const terminal = msg.kind === 'stream_end' || msg.kind === 'complete';
  if (terminal || (buffers.has(sid) && MESSAGE_BOUNDARY_KINDS.has(msg.kind) && !msg.parentToolUseId)) {
    clearTimeout(timers.get(sid));
    timers.delete(sid);
    const text = buffers.get(sid);
    if (text) sessionStore.updateStreaming(sid, text, source);
    buffers.delete(sid);
    sessionStore.finalizeStreaming(sid);
  }
  if (TRANSCRIPT_KINDS.has(msg.kind) && typeof msg.id === 'string' && msg.id.trim()) {
    sessionStore.appendRealtime(sid, msg as unknown as NormalizedMessage);
  }
}
