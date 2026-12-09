import { randomUUID } from 'node:crypto';

import { sessionMessagesDb } from '@/modules/database/index.js';
import { ManagedTranscript } from '@/modules/providers/shared/managed-transcript.js';
import { TurnPermissionGate } from '@/modules/providers/shared/turn-permission-gate.js';
import type { AnyRecord, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';

import type { PiRpc } from './pi-rpc.js';
import { buildPiToolResult, extractPiToolOutput, normalizePiToolStart } from './pi-tools.adapter.js';

/**
 * Projects a single Pi RPC run onto CloudCLI's shared `ManagedTranscript` and owns
 * its turn-scoped approvals via `TurnPermissionGate`.
 * Used by `list/pi/pi-runtime.ts`.
 */
export class PiTurn {
  readonly cancelled = new AbortController();
  readonly settled = new AbortController();
  readonly ready = randomUUID();
  rpc?: PiRpc;
  installed = false;
  toolsReady = false;
  error?: string;
  readonly permissions: TurnPermissionGate;
  readonly transcript: ManagedTranscript;
  private readonly runningTools = new Map<string, string>();
  private readonly closed = new AbortController();

  constructor(
    readonly sessionId: string,
    readonly writer: ProviderRuntimeWriter,
    save: (message: NormalizedMessage) => void = sessionMessagesDb.save,
  ) {
    this.transcript = new ManagedTranscript('pi', sessionId, (message) => writer.send(message), save);
    this.permissions = new TurnPermissionGate('pi', sessionId, writer);
  }

  finish() {
    this.closed.abort();
    for (const [toolCallId, normalizedName] of this.runningTools) {
      this.transcript.upsertTool({
        toolCallId,
        toolName: normalizedName,
        status: 'failed',
        toolResult: buildPiToolResult(normalizedName, 'Pi stopped before this tool returned.', true),
      });
    }
    this.runningTools.clear();
    this.transcript.close();
    this.permissions.cancelAll();
  }

  async waitForClose() {
    if (!this.closed.signal.aborted) {
      await new Promise<void>((resolve) =>
        this.closed.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    }
  }

  event(event: AnyRecord) {
    switch (event.type) {
      case 'extension_ui_request':
        return this.ui(event);
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (update?.type === 'text_delta' || update?.type === 'thinking_delta') {
          this.transcript.appendDelta(
            update.type === 'text_delta' ? 'text' : 'thinking',
            String(update.delta ?? ''),
          );
        }
        return;
      }
      case 'message_end':
        if (event.message?.role === 'assistant') {
          this.error = event.message.stopReason === 'error'
            ? event.message.errorMessage || 'Pi model request failed.'
            : undefined;
        }
        this.transcript.flush();
        return;
      case 'tool_execution_start':
        return this.startTool(event);
      case 'tool_execution_update':
      case 'tool_execution_end': {
        const done = event.type === 'tool_execution_end';
        const result = event.result ?? event.partialResult;
        const normalizedName = this.runningTools.get(event.toolCallId) ?? String(event.toolName ?? 'Tool');
        if (done) this.runningTools.delete(event.toolCallId);
        this.transcript.upsertTool({
          toolCallId: event.toolCallId,
          toolName: normalizedName,
          status: done ? (event.isError ? 'failed' : 'completed') : 'in_progress',
          ...(done
            ? { toolResult: buildPiToolResult(normalizedName, result, Boolean(event.isError)) }
            : { toolProgress: extractPiToolOutput(result) }),
        });
        return;
      }
      case 'agent_settled':
        if (event.aborted) this.error ??= 'Pi aborted the turn.';
        this.settled.abort();
    }
  }

  private startTool(event: AnyRecord) {
    const normalized = normalizePiToolStart(String(event.toolName ?? 'Tool'), event.args);
    this.runningTools.set(event.toolCallId, normalized.toolName);
    this.transcript.upsertTool({
      toolCallId: event.toolCallId,
      toolName: normalized.toolName,
      toolInput: normalized.toolInput,
      status: 'in_progress',
    });
  }

  private ui(event: AnyRecord) {
    if (event.method === 'notify' && event.message === this.ready) this.installed = true;
    if (event.method === 'notify' && event.message === this.ready + ':tools') this.toolsReady = true;
    if (event.method === 'confirm' && event.title === 'CloudCLI tool permission') {
      const { toolName, input } = JSON.parse(event.message) as { toolName: string; input: unknown };
      const normalized = normalizePiToolStart(toolName, input);
      this.permissions.open(
        {
          toolName: normalized.toolName,
          input: normalized.toolInput,
          context: { approvalPersistence: 'none', allowOnceAvailable: true, waitForResolution: true },
        },
        (outcome) => {
          if (this.cancelled.signal.aborted || this.rpc?.signal.aborted) return;
          this.rpc?.send({
            type: 'extension_ui_response',
            id: event.id,
            ...(outcome.cancelled ? { cancelled: true } : { confirmed: outcome.allow }),
          });
        },
        this.cancelled.signal,
      );
    } else if (['select', 'confirm', 'input', 'editor'].includes(event.method)) {
      this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
    }
  }

  decide(id: string, decision: ProviderPermissionDecision) {
    if (this.cancelled.signal.aborted || this.rpc?.signal.aborted) return;
    this.permissions.resolve(id, decision);
  }

  async wait(processExit: AbortSignal) {
    const deadline = AbortSignal.timeout(60 * 60_000);
    const signal = AbortSignal.any([this.settled.signal, this.cancelled.signal, processExit, deadline]);
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    }
    this.cancelled.signal.throwIfAborted();
    deadline.throwIfAborted();
    if (!this.settled.signal.aborted) processExit.throwIfAborted();
    if (this.error) throw new Error(this.error);
  }
}
