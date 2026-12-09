import { randomUUID } from 'node:crypto';

import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type { AnyRecord, LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

/** Normalized tool-call snapshot fed into `ManagedTranscript` by managed-storage providers (ACP, Pi). */
export type ManagedToolUpdate = {
  toolCallId: string;
  toolName?: string;
  toolInput?: unknown;
  status?: 'in_progress' | 'completed' | 'failed';
  toolProgress?: string;
  toolResult?: { content: string; isError: boolean; toolUseResult?: AnyRecord };
};

const DEFAULT_CHUNK_FLUSH_INTERVAL_MS = 250;

/**
 * Protocol-agnostic transcript projector for CloudCLI-managed providers (ACP, Pi).
 * Coalesces streaming text/thinking deltas, upserts stable tool cards, and persists
 * every snapshot before broadcasting so reconnects never replay stale history.
 * Used by `acp/acp-transcript.ts` and `list/pi/pi-turn.ts`.
 */
export class ManagedTranscript {
  model?: string;
  private text?: NormalizedMessage;
  private dirty = false;
  private lastFlushedAt = 0;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private readonly tools = new Map<string, {
    toolName: string;
    toolInput?: unknown;
    status: 'in_progress' | 'completed' | 'failed';
    toolProgress?: string;
    toolResult?: { content: string; isError: boolean; toolUseResult?: AnyRecord };
    timestamp: string;
  }>();
  private readonly turnId = randomUUID();

  constructor(
    private readonly provider: LLMProvider,
    private readonly sessionId: string,
    private readonly send: (message: NormalizedMessage) => void,
    private readonly save: (message: NormalizedMessage) => void,
    private readonly flushIntervalMs = DEFAULT_CHUNK_FLUSH_INTERVAL_MS,
  ) {}

  /** Persists a user message with optional verified attachment descriptors. */
  user(
    content: string,
    images: ChatAttachmentDescriptor[] = [],
    files: ChatAttachmentDescriptor[] = [],
    extra: Partial<Pick<NormalizedMessage, 'id' | 'timestamp' | 'steerMessageId'>> = {},
  ): NormalizedMessage {
    this.flush();
    const message = createNormalizedMessage({
      ...extra,
      provider: this.provider,
      sessionId: this.sessionId,
      kind: 'text',
      role: 'user',
      content,
      images,
      files,
    });
    this.save(message);
    return message;
  }

  /** Appends a streaming text or thinking delta, coalesced to `flushIntervalMs`. */
  appendDelta(kind: 'text' | 'thinking', delta: string): void {
    if (!delta) return;
    if (this.text && this.text.kind !== kind) {
      this.flush();
    }
    const isNewBlock = !this.text;
    const previous = this.text;
    this.text = createNormalizedMessage({
      ...previous,
      provider: this.provider,
      sessionId: this.sessionId,
      kind,
      role: 'assistant',
      model: this.model,
      content: (previous?.content ?? '') + delta,
    });
    this.dirty = true;

    const now = Date.now();
    const elapsed = now - this.lastFlushedAt;
    if (isNewBlock || this.flushIntervalMs <= 0 || elapsed >= this.flushIntervalMs) {
      this.publishCurrentText(now);
      return;
    }
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        if (this.dirty && this.text) {
          this.publishCurrentText(Date.now());
        }
      }, this.flushIntervalMs - elapsed);
      this.flushTimer.unref?.();
    }
  }

  /** Upserts a tool-use card, flushing any preceding assistant text block first. */
  upsertTool(update: ManagedToolUpdate): void {
    this.flush();
    const previous = this.tools.get(update.toolCallId);
    const next = {
      toolName: update.toolName ?? previous?.toolName ?? 'Tool',
      toolInput: update.toolInput !== undefined ? update.toolInput : previous?.toolInput,
      status: update.status ?? previous?.status ?? 'in_progress',
      toolProgress: update.toolProgress !== undefined ? update.toolProgress : previous?.toolProgress,
      toolResult: update.toolResult !== undefined ? update.toolResult : previous?.toolResult,
      timestamp: previous?.timestamp ?? new Date().toISOString(),
    };
    this.tools.set(update.toolCallId, next);

    const terminal = next.status === 'completed' || next.status === 'failed';
    const message = createNormalizedMessage({
      provider: this.provider,
      sessionId: this.sessionId,
      id: `${this.turnId}:${update.toolCallId}`,
      timestamp: next.timestamp,
      kind: 'tool_use',
      toolId: update.toolCallId,
      toolName: next.toolName,
      toolInput: next.toolInput,
      status: next.status === 'failed' ? 'error' : next.status,
      ...(terminal
        ? (next.toolResult ? { toolResult: next.toolResult } : {})
        : (next.toolProgress !== undefined ? { toolProgress: next.toolProgress } : {})),
    });
    this.save(message);
    this.send(message);
  }

  /** Synchronously persists and publishes any coalesced streaming text/thinking chunk, ending the active text block. */
  flush(): void {
    this.publishCurrentText(Date.now());
    this.text = undefined;
  }

  /** Persists any buffered streaming chunk without emitting post-cancel frames and clears pending timers. */
  close(): void {
    this.clearFlushTimer();
    if (this.text && this.dirty) {
      this.dirty = false;
      this.save(this.text);
    }
    this.text = undefined;
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private publishCurrentText(now: number): void {
    this.clearFlushTimer();
    if (!this.text || !this.dirty) return;
    this.dirty = false;
    this.lastFlushedAt = now;
    // A reconnect can fetch history as soon as the browser sees this snapshot, so persist before emitting.
    this.save(this.text);
    this.send(this.text);
  }
}
