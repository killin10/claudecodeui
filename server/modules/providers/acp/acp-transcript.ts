import { randomUUID } from 'node:crypto';

import type { SessionUpdate, ToolCallUpdate } from '@agentclientprotocol/sdk';

import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

const SAVE_COALESCE_MS = 250;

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
  private pendingSave?: NormalizedMessage;
  private saveTimer?: ReturnType<typeof setTimeout>;
  private tools = new Map<string, ToolCallUpdate & { timestamp: string }>();
  private readonly turnId = randomUUID();

  constructor(private provider: LLMProvider, private sessionId: string,
    private send: (message: NormalizedMessage) => void, private save: (message: NormalizedMessage) => void) {}

  /** Flushes any coalesced streaming text snapshot to persistence immediately. */
  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    if (this.pendingSave) {
      const toSave = this.pendingSave;
      this.pendingSave = undefined;
      this.save(toSave);
    }
  }

  user(content: string, images: ChatAttachmentDescriptor[], files: ChatAttachmentDescriptor[]) {
    this.flush();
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
        this.flush();
        this.text = undefined;
        this.tool(update);
    }
  }

  private scheduleSave(message: NormalizedMessage) {
    this.pendingSave = message;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      if (!this.pendingSave) return;
      const toSave = this.pendingSave;
      this.pendingSave = undefined;
      this.save(toSave);
    }, SAVE_COALESCE_MS);
    this.saveTimer.unref?.();
  }

  private chunk(kind: 'text' | 'thinking', delta: string) {
    const isSameBlock = this.text?.kind === kind;
    if (!isSameBlock) {
      this.flush();
    }
    const previous = isSameBlock ? this.text : undefined;
    this.text = createNormalizedMessage({ ...previous, provider: this.provider, sessionId: this.sessionId, kind,
      role: 'assistant', model: this.model, content: (previous?.content ?? '') + delta });
    // Persist the first chunk of each block immediately so a reconnect finds the row,
    // then coalesce rapid subsequent deltas while keeping live streaming immediate.
    if (!isSameBlock) {
      this.save(this.text);
    } else {
      this.scheduleSave(this.text);
    }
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
