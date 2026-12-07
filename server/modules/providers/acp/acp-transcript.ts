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

/** Projects the current ACP turn onto Chat's stable text rows and tool cards, never replaying a load as live output. */
export class AcpTranscript {
  model?: string;
  private text?: NormalizedMessage;
  private tools = new Map<string, ToolCallUpdate & { timestamp: string }>();
  private readonly turnId = randomUUID();

  constructor(private provider: LLMProvider, private sessionId: string,
    private send: (message: NormalizedMessage) => void, private save: (message: NormalizedMessage) => void) {}

  /** No-op lifecycle hook preserved for callers finalizing a turn or replay. */
  flush() {}

  user(content: string, images: ChatAttachmentDescriptor[], files: ChatAttachmentDescriptor[]) {
    this.text = undefined;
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
        this.text = undefined;
        this.tool(update);
    }
  }

  private chunk(kind: 'text' | 'thinking', delta: string) {
    const previous = this.text?.kind === kind ? this.text : undefined;
    this.text = createNormalizedMessage({ ...previous, provider: this.provider, sessionId: this.sessionId, kind,
      role: 'assistant', model: this.model, content: (previous?.content ?? '') + delta });
    // A reconnect can fetch history as soon as the browser sees this snapshot, so persist before emitting.
    this.save(this.text);
    this.send(this.text);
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
