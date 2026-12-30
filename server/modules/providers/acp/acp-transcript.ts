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

function isShell(tool: ToolCallUpdate) {
  const command = /^(?:run_command|run_shell_command|run command|shell|bash)\b/i;
  return tool.kind === 'execute' || command.test(tool.name ?? '') || command.test(tool.title ?? '');
}

function reportsBackgroundTask(update: ToolCallUpdate) {
  const marker = /Tool is running as a background task/i;
  return update.content?.some(part =>
    part.type === 'content' && part.content.type === 'text' && marker.test(part.content.text))
    || marker.test(typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput) ?? '');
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
  private currentTool?: { id: string; shell: boolean };
  private waitTimer?: NodeJS.Timeout;
  private waitText = '';

  /** Only live ACP prompts supply this callback. Terminal history imports never arm timers. */
  onStatus?: (text: string) => void;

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
          if (update.content.text.trim()) this.clearCommandWait();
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
    this.onStatus = undefined;
    this.clearCommandWait();
    this.transcript.close();
  }

  private clearCommandWait() {
    if (!this.currentTool) return;
    this.currentTool = undefined;
    this.setCommandWait('');
  }

  private setCommandWait(text: string) {
    clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
    if (this.waitText === text) return;
    this.waitText = text;
    this.onStatus?.(text);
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

    if (!this.onStatus) return;
    // Only the latest tool owns the label. Late updates must not displace newer text or tools.
    if (!previous) {
      this.clearCommandWait();
      this.currentTool = { id: merged.toolCallId, shell: false };
    }
    if (this.currentTool?.id !== merged.toolCallId) return;
    // Titles can change on completion, and the first update can omit the kind.
    this.currentTool.shell ||= isShell(merged);
    if (!this.currentTool.shell) return;

    // agy can complete the tool card with a handoff while session/prompt is still blocked.
    // Inspect the delta, not an old marker retained in the merged snapshot.
    if (merged.status !== 'failed' && reportsBackgroundTask(update)) {
      this.setCommandWait('等待后台命令完成，按停止将中止命令');
    } else if (merged.status === 'completed' || merged.status === 'failed') {
      this.clearCommandWait();
    } else if (merged.status === 'in_progress' && !this.waitTimer && !this.waitText) {
      this.waitTimer = setTimeout(() => this.setCommandWait('等待命令完成，按停止将中止命令'), 10_000);
      this.waitTimer.unref();
    }
  }
}
