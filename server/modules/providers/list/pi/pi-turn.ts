import { randomUUID } from 'node:crypto';

import { sessionMessagesDb } from '@/modules/database/index.js';
import { ManagedTranscript } from '@/modules/providers/shared/managed-transcript.js';
import { TurnPermissionGate } from '@/modules/providers/shared/turn-permission-gate.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type { AnyRecord, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

import type { PiRpc } from './pi-rpc.js';
import { buildPiToolResult, extractPiToolOutput, normalizePiToolStart } from './pi-tools.adapter.js';

type PendingSteerEntry = {
  messageId?: string;
  content: string;
  images: ChatAttachmentDescriptor[];
  files: ChatAttachmentDescriptor[];
};

/**
 * Projects a single Pi RPC run onto CloudCLI's shared `ManagedTranscript` and owns
 * its turn-scoped approvals via `TurnPermissionGate` and steering delivery tracking.
 * Used by `list/pi/pi-runtime.ts`.
 */
export class PiTurn {
  readonly cancelled = new AbortController();
  readonly settled = new AbortController();
  readonly ready = randomUUID();
  rpc?: PiRpc;
  installed = false;
  toolsReady = false;
  projectPath = '';
  error?: string;
  readonly permissions: TurnPermissionGate;
  readonly transcript: ManagedTranscript;
  private readonly runningTools = new Map<string, string>();
  private readonly pendingSteers: PendingSteerEntry[] = [];
  private initialUserMessageSeen = false;
  private readonly closed = new AbortController();
  private readonly sessionApprovedTools: Set<string>;

  constructor(
    readonly sessionId: string,
    readonly writer: ProviderRuntimeWriter,
    save: (message: NormalizedMessage) => void = sessionMessagesDb.save,
    sessionApprovedTools: Set<string> = new Set(),
  ) {
    this.transcript = new ManagedTranscript('pi', sessionId, (message) => writer.send(message), save);
    this.permissions = new TurnPermissionGate('pi', sessionId, writer);
    this.sessionApprovedTools = sessionApprovedTools;
  }

  /** Whether this turn has a live RPC connection capable of accepting steering input. */
  get canSteer(): boolean {
    return Boolean(this.rpc && !this.rpc.signal.aborted && !this.cancelled.signal.aborted && !this.settled.signal.aborted);
  }

  /** Registers a steering message so its `message_start` echo carries the client's `messageId`. */
  queueSteer(entry: PendingSteerEntry): void {
    this.pendingSteers.push(entry);
  }

  /** Removes a queued steering entry when the RPC `steer` request was rejected. */
  dropSteer(entry: PendingSteerEntry): void {
    const index = this.pendingSteers.indexOf(entry);
    if (index >= 0) this.pendingSteers.splice(index, 1);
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
    this.pendingSteers.length = 0;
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

  /** Publishes Pi's `get_session_stats` snapshot as a standard CloudCLI `token_budget` frame. */
  publishUsage(
    stats: AnyRecord,
    saveUsage?: (sessionId: string, used: number, total: number) => void,
  ): void {
    const contextUsed = typeof stats.contextUsage?.tokens === 'number' ? stats.contextUsage.tokens : null;
    const contextTotal = typeof stats.contextUsage?.contextWindow === 'number' ? stats.contextUsage.contextWindow : 0;
    const totalTokens = typeof stats.tokens?.total === 'number' ? stats.tokens.total : 0;
    const used = contextUsed ?? totalTokens;
    if (used <= 0 && contextTotal <= 0) return;

    if (contextTotal > 0) {
      saveUsage?.(this.sessionId, used, contextTotal);
    }

    const cost = typeof stats.cost === 'number' && Number.isFinite(stats.cost) ? stats.cost : undefined;
    const inputTokens = typeof stats.tokens?.input === 'number' ? stats.tokens.input : undefined;
    const outputTokens = typeof stats.tokens?.output === 'number' ? stats.tokens.output : undefined;
    this.writer.send(createNormalizedMessage({
      provider: 'pi',
      sessionId: this.sessionId,
      kind: 'status',
      text: 'token_budget',
      tokenBudget: {
        used,
        total: contextTotal,
        ...(cost !== undefined ? { cost } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
      },
    }));
  }

  event(event: AnyRecord) {
    switch (event.type) {
      case 'extension_ui_request':
        return this.ui(event);
      case 'message_start':
        if (event.message?.role === 'user') {
          if (!this.initialUserMessageSeen) {
            this.initialUserMessageSeen = true;
            return;
          }
          const delivered = this.pendingSteers.shift();
          if (delivered) {
            const persisted = this.transcript.user(
              delivered.content,
              delivered.images,
              delivered.files,
              delivered.messageId ? { id: delivered.messageId } : {},
            );
            this.writer.send(persisted);
          }
        }
        return;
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
      case 'auto_compaction_start':
        this.transcript.flush();
        this.writer.send(createNormalizedMessage({
          provider: 'pi',
          sessionId: this.sessionId,
          kind: 'status',
          text: 'Compacting conversation context...',
        }));
        return;
      case 'auto_compaction_end':
        this.writer.send(createNormalizedMessage({
          provider: 'pi',
          sessionId: this.sessionId,
          kind: 'status',
          text: event.aborted ? 'Context compaction aborted.' : 'Conversation context compacted.',
        }));
        return;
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
      if (this.sessionApprovedTools.has(toolName)) {
        this.rpc?.send({ type: 'extension_ui_response', id: event.id, confirmed: true });
        return;
      }
      const normalized = normalizePiToolStart(toolName, input);
      this.permissions.open(
        {
          toolName: normalized.toolName,
          input: normalized.toolInput,
          context: { approvalPersistence: 'session', allowOnceAvailable: true, waitForResolution: true },
        },
        (outcome) => {
          if (outcome.allow && outcome.rememberEntry === 'session') {
            this.sessionApprovedTools.add(toolName);
          }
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
