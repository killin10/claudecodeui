import { randomUUID } from 'node:crypto';

import type { SessionUpdate, ToolCallUpdate } from '@agentclientprotocol/sdk';

import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

function toolPresentation(tool: ToolCallUpdate) {
  const diffs = tool.content?.filter(part => part.type === 'diff') ?? [];
  if (diffs.length === 1) {
    const edit = diffs[0];
    return { toolName: 'Edit', toolInput: { file_path: edit.path, old_string: edit.oldText ?? '', new_string: edit.newText } };
  }
  return {
    toolName: tool.title ?? tool.kind ?? 'Tool',
    toolInput: diffs.length ? { input: tool.rawInput, diffs } : tool.rawInput,
  };
}

function toolOutput(tool: ToolCallUpdate) {
  const text = tool.content?.flatMap(part => part.type === 'content' && part.content.type === 'text' ? [part.content.text] : []).join('\n');
  if (tool.status !== 'completed' && tool.status !== 'failed') return { toolProgress: text };
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput : JSON.stringify(tool.rawOutput);
  return { toolResult: { content: text || raw, isError: tool.status === 'failed' } };
}

const DEFAULT_CHUNK_FLUSH_INTERVAL_MS = 250;

/** Projects the current ACP turn onto Chat's stable text rows and tool cards, never replaying a load as live output. */
export class AcpTranscript {
  model?: string;
  private text?: NormalizedMessage;
  private dirty = false;
  private lastFlushedAt = 0;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private tools = new Map<string, ToolCallUpdate & { timestamp: string }>();
  private readonly turnId = randomUUID();

  constructor(
    private provider: LLMProvider,
    private sessionId: string,
    private send: (message: NormalizedMessage) => void,
    private save: (message: NormalizedMessage) => void,
    private readonly flushIntervalMs = DEFAULT_CHUNK_FLUSH_INTERVAL_MS,
  ) {}

  user(content: string, images: ChatAttachmentDescriptor[], files: ChatAttachmentDescriptor[]) {
    this.flush();
    this.save(createNormalizedMessage({ provider: this.provider, sessionId: this.sessionId, kind: 'text', role: 'user', content, images, files }));
  }

  update(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (update.content.type === 'text') this.chunk(update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking', update.content.text);
        return;
      case 'tool_call':
      case 'tool_call_update':
        this.flush();
        this.tool(update);
    }
  }

  /** Synchronously persists and publishes any coalesced streaming text/thinking chunk, ending the active text block. */
  flush() {
    this.publishCurrentText(Date.now());
    this.text = undefined;
  }

  /** Persists any buffered streaming chunk without emitting post-cancel frames and clears pending timers. */
  close() {
    this.clearFlushTimer();
    if (this.text && this.dirty) {
      this.dirty = false;
      this.save(this.text);
    }
    this.text = undefined;
  }

  private clearFlushTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }

  private publishCurrentText(now: number) {
    this.clearFlushTimer();
    if (!this.text || !this.dirty) return;
    this.dirty = false;
    this.lastFlushedAt = now;
    // A reconnect can fetch history as soon as the browser sees this snapshot, so persist before emitting.
    this.save(this.text);
    this.send(this.text);
  }

  private chunk(kind: 'text' | 'thinking', delta: string) {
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

  private tool(update: ToolCallUpdate) {
    const previous = this.tools.get(update.toolCallId);
    const tool = {
      ...previous,
      ...Object.fromEntries(Object.entries(update).filter(([, value]) => value != null)),
      toolCallId: update.toolCallId,
      timestamp: previous?.timestamp ?? new Date().toISOString(),
    };
    this.tools.set(tool.toolCallId, tool);
    const message = createNormalizedMessage({
      provider: this.provider, sessionId: this.sessionId, id: `${this.turnId}:${tool.toolCallId}`, timestamp: tool.timestamp,
      kind: 'tool_use', toolId: tool.toolCallId,
      status: tool.status === 'failed' ? 'error' : tool.status,
      ...toolPresentation(tool),
      ...toolOutput(tool),
    });
    this.save(message);
    this.send(message);
  }
}
