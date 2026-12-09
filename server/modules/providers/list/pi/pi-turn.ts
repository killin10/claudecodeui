import { randomUUID } from 'node:crypto';

import { sessionMessagesDb } from '@/modules/database/index.js';
import { AcpTranscript } from '@/modules/providers/acp/acp-transcript.js';
import type { AnyRecord, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

import type { PiRpc } from './pi-rpc.js';

/** Projects a single Pi run onto the shared Chat transcript and owns its one-shot permissions. */
export class PiTurn {
  readonly cancelled = new AbortController();
  readonly settled = new AbortController();
  readonly ready = randomUUID();
  rpc?: PiRpc;
  installed = false;
  toolsReady = false;
  error?: string;
  readonly permissions = new Map<string, { rpcId: string; message: NormalizedMessage }>();
  private readonly runningTools = new Set<string>();
  readonly transcript;
  private readonly closed = new AbortController();

  finish() {
    this.closed.abort();
    for (const toolCallId of this.runningTools) {
      this.transcript.update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', rawOutput: 'Pi stopped before this tool returned.' });
    }
    this.transcript.close();
    for (const requestId of this.permissions.keys()) {
      this.writer.send(createNormalizedMessage({ provider: 'pi', sessionId: this.sessionId, requestId, kind: 'permission_cancelled' }));
    }
  }

  async waitForClose() {
    if (!this.closed.signal.aborted) await new Promise<void>(resolve => this.closed.signal.addEventListener('abort', () => resolve(), { once: true }));
  }

  constructor(readonly sessionId: string, readonly writer: ProviderRuntimeWriter) {
    // The existing transcript sink coalesces deltas and upserts tools for reconnect/replay.
    this.transcript = new AcpTranscript('pi', sessionId, message => writer.send(message), sessionMessagesDb.save);
  }

  event(event: AnyRecord) {
    switch (event.type) {
      case 'extension_ui_request': return this.ui(event);
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (update.type === 'text_delta' || update.type === 'thinking_delta') {
          this.transcript.update({ sessionUpdate: update.type === 'text_delta' ? 'agent_message_chunk' : 'agent_thought_chunk',
            content: { type: 'text', text: update.delta } });
        }
        return;
      }
      case 'message_end':
        if (event.message.role === 'assistant') this.error = event.message.stopReason === 'error'
          ? event.message.errorMessage || 'Pi model request failed.' : undefined;
        this.transcript.flush();
        return;
      case 'tool_execution_start': return this.startTool(event);
      case 'tool_execution_update':
      case 'tool_execution_end': {
        const done = event.type === 'tool_execution_end';
        const result = event.result ?? event.partialResult;
        if (done) this.runningTools.delete(event.toolCallId);
        this.transcript.update({ sessionUpdate: 'tool_call_update', toolCallId: event.toolCallId,
          status: done ? (event.isError ? 'failed' : 'completed') : 'in_progress', rawOutput: result });
        return;
      }
      case 'agent_settled':
        if (event.aborted) this.error ??= 'Pi aborted the turn.';
        this.settled.abort();
    }
  }

  private startTool(event: AnyRecord) {
    this.runningTools.add(event.toolCallId);
    const input = event.args;
    const edits: AnyRecord[] = event.toolName === 'edit' ? input.edits ?? [input] : [];
    this.transcript.update({
      sessionUpdate: 'tool_call', toolCallId: event.toolCallId, status: 'in_progress',
      title: event.toolName === 'write' ? 'Write' : event.toolName,
      rawInput: event.toolName === 'write' ? { file_path: input.path, content: input.content } : input,
      content: edits.map(edit => ({ type: 'diff', path: input.path, oldText: edit.oldText, newText: edit.newText })),
    });
  }

  private ui(event: AnyRecord) {
    if (event.method === 'notify' && event.message === this.ready) this.installed = true;
    if (event.method === 'notify' && event.message === this.ready + ':tools') this.toolsReady = true;
    if (event.method === 'confirm' && event.title === 'CloudCLI tool permission') {
      const requestId = randomUUID();
      const { toolName, input } = JSON.parse(event.message);
      const message = createNormalizedMessage({ provider: 'pi', sessionId: this.sessionId, requestId,
        kind: 'permission_request', toolName, input, context: { approvalPersistence: 'none', allowOnceAvailable: true, waitForResolution: true } });
      this.permissions.set(requestId, { rpcId: event.id, message });
      this.writer.send(message);
    } else if (['select', 'confirm', 'input', 'editor'].includes(event.method)) {
      this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
    }
  }

  decide(id: string, decision: ProviderPermissionDecision) {
    const pending = this.permissions.get(id);
    if (this.cancelled.signal.aborted || this.rpc?.signal.aborted) return;
    if (!pending || decision.sessionId !== this.sessionId || this.writer.userId == null || String(decision.userId) !== String(this.writer.userId)) return;
    this.rpc?.send({ type: 'extension_ui_response', id: pending.rpcId, confirmed: decision.allow === true });
    this.permissions.delete(id);
    this.writer.send(createNormalizedMessage({ provider: 'pi', sessionId: this.sessionId, requestId: id, kind: 'permission_resolved' }));
  }

  async wait(processExit: AbortSignal) {
    const deadline = AbortSignal.timeout(60 * 60_000);
    const signal = AbortSignal.any([this.settled.signal, this.cancelled.signal, processExit, deadline]);
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    this.cancelled.signal.throwIfAborted();
    deadline.throwIfAborted();
    if (!this.settled.signal.aborted) processExit.throwIfAborted();
    if (this.error) throw new Error(this.error);
  }
}
