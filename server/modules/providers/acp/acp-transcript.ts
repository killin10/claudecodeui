import type { SessionUpdate, ToolCallUpdate } from '@agentclientprotocol/sdk';

import { ManagedTranscript } from '@/modules/providers/shared/managed-transcript.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';

function toolPresentation(tool: ToolCallUpdate) {
  const diffs = tool.content?.filter((part) => part.type === 'diff') ?? [];
  if (diffs.length === 1) {
    const edit = diffs[0];
    return {
      toolName: 'Edit',
      toolInput: { file_path: edit.path, old_string: edit.oldText ?? '', new_string: edit.newText },
    };
  }
  return {
    toolName: tool.title ?? tool.kind ?? 'Tool',
    toolInput: diffs.length ? { input: tool.rawInput, diffs } : tool.rawInput,
  };
}

function toolOutput(tool: ToolCallUpdate) {
  const text = tool.content
    ?.flatMap((part) => (part.type === 'content' && part.content.type === 'text' ? [part.content.text] : []))
    .join('\n');
  if (tool.status !== 'completed' && tool.status !== 'failed') return { toolProgress: text };
  const raw = typeof tool.rawOutput === 'string' ? tool.rawOutput : JSON.stringify(tool.rawOutput);
  return { toolResult: { content: text || raw, isError: tool.status === 'failed' } };
}

/** Projects the current ACP turn onto Chat's stable text rows and tool cards, never replaying a load as live output. Used by `acp/acp-runtime.ts`. */
export class AcpTranscript {
  private readonly transcript: ManagedTranscript;
  private readonly tools = new Map<string, ToolCallUpdate>();

  constructor(
    provider: LLMProvider,
    sessionId: string,
    send: (message: NormalizedMessage) => void,
    save: (message: NormalizedMessage) => void,
    flushIntervalMs?: number,
  ) {
    this.transcript = new ManagedTranscript(provider, sessionId, send, save, flushIntervalMs);
  }

  get model(): string | undefined {
    return this.transcript.model;
  }

  set model(value: string | undefined) {
    this.transcript.model = value;
  }

  user(content: string, images: ChatAttachmentDescriptor[], files: ChatAttachmentDescriptor[]) {
    this.transcript.user(content, images, files);
  }

  /** ACP runtime distinguishes live starts from progress with a missing start. */
  hasTool(id: string) {
    return this.tools.has(id);
  }

  update(update: SessionUpdate) {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        if (update.content.type === 'text') {
          this.transcript.appendDelta(
            update.sessionUpdate === 'agent_message_chunk' ? 'text' : 'thinking',
            update.content.text,
          );
        }
        return;
      case 'tool_call':
      case 'tool_call_update':
        this.tool(update);
    }
  }

  /** Synchronously persists and publishes any coalesced streaming text/thinking chunk, ending the active text block. */
  flush() {
    this.transcript.flush();
  }

  /** Persists any buffered streaming chunk without emitting post-cancel frames and clears pending timers. */
  close() {
    this.transcript.close();
  }

  private tool(update: ToolCallUpdate) {
    const previous = this.tools.get(update.toolCallId);
    const merged: ToolCallUpdate = {
      ...previous,
      ...Object.fromEntries(Object.entries(update).filter(([, value]) => value != null)),
      toolCallId: update.toolCallId,
    };
    this.tools.set(merged.toolCallId, merged);

    const status = merged.status === 'failed'
      ? 'failed'
      : merged.status === 'completed'
        ? 'completed'
        : 'in_progress';
    this.transcript.upsertTool({
      toolCallId: merged.toolCallId,
      status,
      ...toolPresentation(merged),
      ...toolOutput(merged),
    });
  }
}
