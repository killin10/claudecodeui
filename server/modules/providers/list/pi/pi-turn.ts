import { randomUUID } from 'node:crypto';

import { sessionMessagesDb } from '@/modules/database/index.js';
import { ManagedTranscript } from '@/modules/providers/shared/managed-transcript.js';
import { TurnPermissionGate } from '@/modules/providers/shared/turn-permission-gate.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type { AnyRecord, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

import { buildPiPermissionRule, isPiToolCallApproved } from './pi-permissions.js';
import type { PiRpc } from './pi-rpc.js';
import { buildPiToolResult, extractPiToolOutput, normalizePiToolStart } from './pi-tools.adapter.js';

type PendingSteerEntry = {
  messageId?: string;
  content: string;
  images: ChatAttachmentDescriptor[];
  files: ChatAttachmentDescriptor[];
};

type PiTurnCallbacks = {
  save?: (message: NormalizedMessage) => void;
  approvedRules?: Set<string>;
  onRememberRule?: (rule: string) => void | Promise<void>;
  onLiveUsage?: (sessionId: string, used: number, total: number) => void;
  onPlanApproved?: () => void;
};

/**
 * Projects a single Pi RPC run onto CloudCLI's shared `ManagedTranscript` and owns
 * its turn-scoped approvals via `TurnPermissionGate`, live usage updates, and steering tracking.
 * Used by `list/pi/pi-runtime.ts`.
 */
export class PiTurn {
  readonly cancelled = new AbortController();
  readonly settled = new AbortController();
  readonly ready = randomUUID();
  rpc?: PiRpc;
  sessionFile?: string;
  installed = false;
  toolsReady = false;
  projectPath = '';
  contextWindow = 0;
  error?: string;
  readonly permissions: TurnPermissionGate;
  readonly transcript: ManagedTranscript;
  private readonly saveMessage: (message: NormalizedMessage) => void;
  private readonly turnUserMessages: NormalizedMessage[] = [];
  private lastAssistantMessage?: NormalizedMessage;
  private lastNonUserMessage?: NormalizedMessage;
  private readonly runningTools = new Map<string, string>();
  private readonly pendingSteers: PendingSteerEntry[] = [];
  private initialUserMessageSeen = false;
  private readonly closed = new AbortController();
  private readonly approvedRules: Set<string>;
  private readonly onRememberRule?: (rule: string) => void | Promise<void>;
  private readonly onLiveUsage?: (sessionId: string, used: number, total: number) => void;
  private readonly onPlanApproved?: () => void;

  constructor(
    readonly sessionId: string,
    readonly writer: ProviderRuntimeWriter,
    optionsOrSave: ((message: NormalizedMessage) => void) | PiTurnCallbacks = sessionMessagesDb.save,
    legacyApprovedRules?: Set<string>,
  ) {
    const callbacks: PiTurnCallbacks = typeof optionsOrSave === 'function'
      ? { save: optionsOrSave, approvedRules: legacyApprovedRules }
      : optionsOrSave;
    this.saveMessage = callbacks.save ?? sessionMessagesDb.save;
    const trackingSave = (message: NormalizedMessage) => {
      if (message.role === 'assistant' && message.kind === 'text') {
        this.lastAssistantMessage = message;
      }
      if (message.role !== 'user') {
        this.lastNonUserMessage = message;
      }
      this.saveMessage(message);
    };
    this.transcript = new ManagedTranscript(
      'pi',
      sessionId,
      (message) => writer.send(message),
      trackingSave,
    );
    this.permissions = new TurnPermissionGate('pi', sessionId, writer);
    this.approvedRules = callbacks.approvedRules ?? new Set();
    this.onRememberRule = callbacks.onRememberRule;
    this.onLiveUsage = callbacks.onLiveUsage;
    this.onPlanApproved = callbacks.onPlanApproved;
  }

  /** Whether this turn has a live RPC connection capable of accepting steering input. */
  get canSteer(): boolean {
    return Boolean(this.rpc && !this.rpc.signal.aborted && !this.cancelled.signal.aborted && !this.settled.signal.aborted);
  }

  /** Tracks a persisted user message that entered Pi's JSONL transcript so its native entry anchor can be stamped on completion. */
  recordUserMessage(message: NormalizedMessage): void {
    this.turnUserMessages.push(message);
  }

  /**
   * Stamps Pi's native JSONL entry ids onto the turn's persisted user messages and
   * terminal assistant output so message editing and per-message anchor forking stay exact.
   */
  stampAnchors(userEntryIds: string[], leafEntryId: string | null): void {
    this.transcript.flush();
    if (userEntryIds.length > 0 && this.turnUserMessages.length > 0) {
      const count = Math.min(userEntryIds.length, this.turnUserMessages.length);
      const entryIds = userEntryIds.slice(-count);
      const userMessages = this.turnUserMessages.slice(-count);
      for (let i = 0; i < count; i++) {
        const stamped: NormalizedMessage = { ...userMessages[i], transcriptAnchorId: entryIds[i] };
        const originalIndex = this.turnUserMessages.length - count + i;
        this.turnUserMessages[originalIndex] = stamped;
        this.saveMessage(stamped);
      }
    }
    const terminal = this.lastAssistantMessage ?? this.lastNonUserMessage;
    if (terminal && leafEntryId && terminal.transcriptAnchorId !== leafEntryId) {
      const stamped: NormalizedMessage = { ...terminal, transcriptAnchorId: leafEntryId };
      if (this.lastAssistantMessage === terminal) this.lastAssistantMessage = stamped;
      if (this.lastNonUserMessage === terminal) this.lastNonUserMessage = stamped;
      this.saveMessage(stamped);
    }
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
    const contextTotal = typeof stats.contextUsage?.contextWindow === 'number'
      ? stats.contextUsage.contextWindow
      : this.contextWindow;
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

  private emitMessageUsage(message: AnyRecord): void {
    const usage = message.usage;
    if (!usage || typeof usage !== 'object') return;
    const input = typeof usage.input === 'number' ? usage.input : 0;
    const output = typeof usage.output === 'number' ? usage.output : 0;
    const cacheRead = typeof usage.cacheRead === 'number' ? usage.cacheRead : 0;
    const cacheWrite = typeof usage.cacheWrite === 'number' ? usage.cacheWrite : 0;
    const totalTokens = typeof usage.totalTokens === 'number'
      ? usage.totalTokens
      : input + output + cacheRead + cacheWrite;
    if (totalTokens <= 0) return;
    const cost = typeof usage.cost?.total === 'number' && Number.isFinite(usage.cost.total)
      ? usage.cost.total
      : undefined;
    if (this.contextWindow > 0) {
      this.onLiveUsage?.(this.sessionId, totalTokens, this.contextWindow);
    }
    this.writer.send(createNormalizedMessage({
      provider: 'pi',
      sessionId: this.sessionId,
      kind: 'status',
      text: 'token_budget',
      tokenBudget: {
        used: totalTokens,
        total: this.contextWindow,
        ...(cost !== undefined ? { cost } : {}),
        inputTokens: input,
        outputTokens: output,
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
            this.recordUserMessage(persisted);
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
          if (!this.error) {
            this.emitMessageUsage(event.message);
          }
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
      if (isPiToolCallApproved(this.approvedRules, toolName, input)) {
        this.rpc?.send({ type: 'extension_ui_response', id: event.id, confirmed: true });
        return;
      }
      const normalized = normalizePiToolStart(toolName, input);
      const { rule, pattern } = buildPiPermissionRule(toolName, input);
      this.permissions.open(
        {
          toolName: normalized.toolName,
          input: normalized.toolInput,
          context: {
            provider: 'pi',
            always: [rule],
            ...(pattern ? { patterns: [pattern] } : {}),
            allowOnceAvailable: true,
            waitForResolution: true,
          },
        },
        (outcome) => {
          if (outcome.allow && (outcome.rememberEntry === 'always' || outcome.rememberEntry === 'session')) {
            this.approvedRules.add(rule);
            if (outcome.rememberEntry === 'always') {
              void Promise.resolve(this.onRememberRule?.(rule)).catch(() => {});
            }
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
      return;
    }

    if (event.method === 'confirm' && event.title === 'CloudCLI exit plan mode') {
      const payload = JSON.parse(String(event.message || '{}')) as { plan?: string };
      this.permissions.open(
        {
          toolName: 'ExitPlanMode',
          input: { plan: typeof payload.plan === 'string' ? payload.plan : '' },
          context: { provider: 'pi', approvalPersistence: 'none', allowOnceAvailable: true, waitForResolution: true },
        },
        (outcome) => {
          if (outcome.allow) {
            this.onPlanApproved?.();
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
      return;
    }

    if (event.method === 'input' && event.title === 'CloudCLI ask user question') {
      const payload = JSON.parse(String(event.placeholder || '{}')) as { questions?: unknown[] };
      this.permissions.open(
        {
          toolName: 'AskUserQuestion',
          input: { questions: Array.isArray(payload.questions) ? payload.questions : [] },
          context: { provider: 'pi', waitForResolution: true },
        },
        (outcome) => {
          if (this.cancelled.signal.aborted || this.rpc?.signal.aborted) return;
          if (outcome.cancelled || !outcome.allow) {
            this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
            return;
          }
          const answers = (outcome.updatedInput as { answers?: Record<string, string> } | undefined)?.answers ?? {};
          this.rpc?.send({ type: 'extension_ui_response', id: event.id, value: JSON.stringify(answers) });
        },
        this.cancelled.signal,
      );
      return;
    }

    if (event.method === 'select' || event.method === 'input' || event.method === 'editor' || event.method === 'confirm') {
      this.openGenericExtensionQuestion(event);
    }
  }

  private openGenericExtensionQuestion(event: AnyRecord): void {
    const isConfirm = event.method === 'confirm';
    const isSelect = event.method === 'select';
    const questionText = isConfirm
      ? String(event.message || event.title || 'Confirm action')
      : String(event.title || event.placeholder || 'Provide input');
    const options = isConfirm
      ? [{ label: 'Yes' }, { label: 'No' }]
      : isSelect && Array.isArray(event.options)
        ? event.options.map((opt: unknown) => ({ label: String(opt) }))
        : [];
    this.permissions.open(
      {
        toolName: 'AskUserQuestion',
        input: {
          questions: [{
            question: questionText,
            header: typeof event.title === 'string' && event.title !== questionText ? event.title : undefined,
            options,
            multiSelect: false,
            custom: !isConfirm,
          }],
        },
        context: { provider: 'pi', waitForResolution: true },
      },
      (outcome) => {
        if (this.cancelled.signal.aborted || this.rpc?.signal.aborted) return;
        if (outcome.cancelled || !outcome.allow) {
          this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
          return;
        }
        const answers = (outcome.updatedInput as { answers?: Record<string, string> } | undefined)?.answers ?? {};
        const picked = answers[questionText] ?? Object.values(answers)[0];
        if (typeof picked !== 'string' || !picked.trim()) {
          this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
          return;
        }
        if (isConfirm) {
          this.rpc?.send({ type: 'extension_ui_response', id: event.id, confirmed: picked === 'Yes' });
        } else {
          this.rpc?.send({ type: 'extension_ui_response', id: event.id, value: picked });
        }
      },
      this.cancelled.signal,
    );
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
