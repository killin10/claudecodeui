import { randomUUID } from 'node:crypto';

import { createNotificationEvent, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import { ManagedTranscript } from '@/modules/providers/shared/managed-transcript.js';
import { TurnPermissionGate, type TurnPermissionOutcome } from '@/modules/providers/shared/turn-permission-gate.js';
import type { ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type { AnyRecord, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';
import { createCompactionMessage, createNormalizedMessage, readCompactionDuration } from '@/shared/utils.js';

import { buildPiPermissionRule, isPiToolCallApproved } from './pi-permissions.js';
import type { PiRpc } from './pi-rpc.js';
import { buildPiToolResult, extractPiToolOutput, normalizePiToolStart } from './pi-tools.adapter.js';

const buildNotificationEvent = createNotificationEvent as (input: AnyRecord) => unknown;
const sendUserNotification = notifyUserIfEnabled as (input: AnyRecord) => void;

type PendingSteerEntry = {
  messageId?: string;
  content: string;
  images: ChatAttachmentDescriptor[];
  files: ChatAttachmentDescriptor[];
};

type PiTurnCallbacks = {
  save?: (message: NormalizedMessage) => void;
  approvedRules?: Set<string>;
  unattended?: boolean;
  onRememberRule?: (rule: string) => void | Promise<void>;
  onRememberSessionRule?: (rule: string) => void;
  onLiveUsage?: (sessionId: string, used: number, total: number) => void;
  onPlanApproved?: () => void;
};

type LastMessageUsage = {
  used: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  cacheTokens: number;
  breakdown: { input: number; output: number };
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
  isRoz = false;
  projectPath = '';
  contextWindow = 0;
  error?: string;
  readonly permissions: TurnPermissionGate;
  readonly transcript: ManagedTranscript;
  private readonly runningTools = new Map<string, string>();
  private readonly pendingSteers: PendingSteerEntry[] = [];
  private readonly activeSteers = new Map<string, Promise<boolean>>();
  private initialUserMessageSeen = false;
  private lastMessageUsage: LastMessageUsage | null = null;
  private compactedSinceLastMessage = false;
  private activeCompaction: { id: string; startedAt: number; trigger: 'manual' | 'auto' } | null = null;
  private readonly closed = new AbortController();
  private readonly approvedRules: Set<string>;
  private readonly unattended: boolean;
  private readonly onRememberRule?: (rule: string) => void | Promise<void>;
  private readonly onRememberSessionRule?: (rule: string) => void;
  private readonly onLiveUsage?: (sessionId: string, used: number, total: number) => void;
  private readonly onPlanApproved?: () => void;

  constructor(
    readonly sessionId: string,
    readonly writer: ProviderRuntimeWriter,
    optionsOrSave: ((message: NormalizedMessage) => void) | PiTurnCallbacks = () => {},
    legacyApprovedRules?: Set<string>,
  ) {
    const callbacks: PiTurnCallbacks = typeof optionsOrSave === 'function'
      ? { save: optionsOrSave, approvedRules: legacyApprovedRules }
      : optionsOrSave;
    // Native Pi JSONL is the single source of truth; ManagedTranscript streams live
    // snapshots to WebSocket without duplicating rows into session_messages.
    this.transcript = new ManagedTranscript(
      'pi',
      sessionId,
      (message) => writer.send(message),
      callbacks.save ?? (() => {}),
    );
    this.permissions = new TurnPermissionGate('pi', sessionId, writer);
    this.approvedRules = callbacks.approvedRules ?? new Set();
    this.unattended = Boolean(callbacks.unattended);
    this.onRememberRule = callbacks.onRememberRule;
    this.onRememberSessionRule = callbacks.onRememberSessionRule;
    this.onLiveUsage = callbacks.onLiveUsage;
    this.onPlanApproved = callbacks.onPlanApproved;
  }

  /** A Roz correction may only follow the original prompt, never start its own turn. */
  canSteer(rozReply = false): boolean {
    return Boolean(
      (!this.isRoz || (rozReply && this.initialUserMessageSeen))
      && this.rpc
      && !this.rpc.signal.aborted
      && !this.cancelled.signal.aborted
      && !this.settled.signal.aborted
      && !this.closed.signal.aborted,
    );
  }

  /** Deduplicates concurrent or repeated steering submissions with the same client `messageId`. */
  dedupeSteer(messageId: string | undefined, submit: () => Promise<boolean>): Promise<boolean> {
    if (!messageId) return submit();
    const existing = this.activeSteers.get(messageId);
    if (existing) return existing;
    const submitted = submit();
    this.activeSteers.set(messageId, submitted);
    return submitted;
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
    if (this.activeCompaction) {
      const current = this.activeCompaction;
      this.activeCompaction = null;
      this.writer.send(createCompactionMessage({
        id: current.id,
        sessionId: this.sessionId,
        provider: 'pi',
        timestamp: new Date(current.startedAt).toISOString(),
        compact: {
          phase: 'failed',
          trigger: current.trigger,
          durationMs: readCompactionDuration(current.startedAt, Date.now()),
          error: 'Compaction interrupted',
        },
      }));
    }
    // These synthetic closing cards are not evidence that a tool failed.
    if (this.runningTools.size || this.cancelled.signal.aborted) this.incomplete?.();
    for (const [toolCallId, normalizedName] of this.runningTools) {
      this.transcript.upsertTool({
        toolCallId,
        toolName: normalizedName,
        status: 'failed',
        toolResult: buildPiToolResult(normalizedName, 'Pi stopped before this tool returned.', true),
      });
    }
    this.runningTools.clear();
    for (const pending of this.pendingSteers) {
      if (pending.messageId) {
        this.writer.send(createNormalizedMessage({
          provider: 'pi',
          sessionId: this.sessionId,
          kind: 'status',
          text: 'steer_cancelled',
          steerMessageId: pending.messageId,
        }));
      }
    }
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
    const contextUsed = typeof stats.contextUsage?.tokens === 'number' && Number.isFinite(stats.contextUsage.tokens)
      ? stats.contextUsage.tokens
      : null;
    const contextTotal = typeof stats.contextUsage?.contextWindow === 'number' && stats.contextUsage.contextWindow > 0
      ? stats.contextUsage.contextWindow
      : this.contextWindow;
    // Never fall back to cumulative `stats.tokens.total`: immediately after compaction
    // Pi sets `contextUsage.tokens = null` until a fresh post-compaction assistant turn runs.
    const used = contextUsed ?? (this.compactedSinceLastMessage ? 0 : (this.lastMessageUsage?.used ?? 0));
    if (used <= 0 && contextTotal <= 0) return;

    if (contextTotal > 0) {
      saveUsage?.(this.sessionId, used, contextTotal);
    }

    const cost = typeof stats.cost === 'number' && Number.isFinite(stats.cost) ? stats.cost : undefined;
    const perTurn = !this.compactedSinceLastMessage ? this.lastMessageUsage : null;
    this.writer.send(createNormalizedMessage({
      provider: 'pi',
      sessionId: this.sessionId,
      kind: 'status',
      text: 'token_budget',
      tokenBudget: {
        used,
        total: contextTotal,
        ...(cost !== undefined ? { cost } : {}),
        ...(perTurn
          ? {
            inputTokens: perTurn.inputTokens,
            outputTokens: perTurn.outputTokens,
            cacheReadTokens: perTurn.cacheReadTokens,
            cacheCreationTokens: perTurn.cacheCreationTokens,
            cacheTokens: perTurn.cacheTokens,
            breakdown: perTurn.breakdown,
          }
          : {}),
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
    const cacheTokens = cacheRead + cacheWrite;
    const breakdown = { input, output };
    this.lastMessageUsage = {
      used: totalTokens,
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
      cacheTokens,
      breakdown,
    };
    this.compactedSinceLastMessage = false;
    if (this.contextWindow > 0) {
      this.onLiveUsage?.(this.sessionId, totalTokens, this.contextWindow);
    }
    // Omit per-message cost here because `publishUsage()` reports cumulative session `stats.cost`;
    // mixing single-message and cumulative costs makes the budget indicator jump backwards mid-turn.
    this.writer.send(createNormalizedMessage({
      provider: 'pi',
      sessionId: this.sessionId,
      kind: 'status',
      text: 'token_budget',
      tokenBudget: {
        used: totalTokens,
        total: this.contextWindow,
        inputTokens: input,
        outputTokens: output,
        cacheReadTokens: cacheRead,
        cacheCreationTokens: cacheWrite,
        cacheTokens,
        breakdown,
      },
    }));
  }

  private firstOutput?: () => void;
  private incomplete?: () => void;

  // Installed only after the tool probe and user-input preparation.
  beginPrompt(timing: NonNullable<ProviderRuntimeContext['promptTiming']>) {
    this.firstOutput = timing.output;
    this.incomplete = timing.incomplete;
    timing.sent();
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
              delivered.messageId ? { id: delivered.messageId, steerMessageId: delivered.messageId } : {},
            );
            this.writer.send(persisted);
          }
        }
        return;
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (this.firstOutput && !this.cancelled.signal.aborted && !this.settled.signal.aborted &&
            (update?.type === 'toolcall_start' ||
             (['text_delta', 'thinking_delta', 'toolcall_delta'].includes(update?.type) &&
              typeof update.delta === 'string' && update.delta.trim()))) {
          this.firstOutput();
          this.firstOutput = undefined;
        }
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
          const stopReason = typeof event.message.stopReason === 'string' ? event.message.stopReason : '';
          this.error = stopReason === 'error'
            ? event.message.errorMessage || 'Pi model request failed.'
            : undefined;
          if (!this.error && stopReason !== 'aborted') {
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
        const name = this.runningTools.get(event.toolCallId);
        if (!done && !name) this.incomplete?.();
        const normalizedName = name ?? String(event.toolName ?? 'Tool');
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
      case 'compaction_start':
      case 'auto_compaction_start':
        this.handleCompactionStart(event);
        return;
      case 'compaction_end':
      case 'auto_compaction_end':
        this.handleCompactionEnd(event);
        return;
      case 'agent_settled':
        if (event.aborted) this.error ??= 'Pi aborted the turn.';
        this.settled.abort();
    }
  }

  private handleCompactionStart(event: AnyRecord): void {
    this.transcript.flush();
    const startedAt = Date.now();
    const trigger: 'manual' | 'auto' = event.reason === 'manual' ? 'manual' : 'auto';
    const id = this.activeCompaction?.id ?? `pi-compaction:${randomUUID()}`;
    this.activeCompaction = { id, startedAt, trigger };
    this.writer.send(createCompactionMessage({
      id,
      sessionId: this.sessionId,
      provider: 'pi',
      timestamp: new Date(startedAt).toISOString(),
      compact: { phase: 'running', trigger },
    }));
  }

  private handleCompactionEnd(event: AnyRecord): void {
    const endedAt = Date.now();
    const active = this.activeCompaction;
    this.activeCompaction = null;
    const id = active?.id ?? `pi-compaction:${randomUUID()}`;
    const timestamp = new Date(active?.startedAt ?? endedAt).toISOString();
    const trigger: 'manual' | 'auto' = event.reason === 'manual'
      ? 'manual'
      : (typeof event.reason === 'string' ? 'auto' : (active?.trigger ?? 'auto'));
    const durationMs = readCompactionDuration(active?.startedAt, endedAt);
    const result = event.result && typeof event.result === 'object' ? (event.result as AnyRecord) : undefined;
    const errorMessage = typeof event.errorMessage === 'string' && event.errorMessage.trim()
      ? event.errorMessage.trim()
      : undefined;
    const failed = Boolean(event.aborted) || Boolean(errorMessage) || (event.type === 'compaction_end' && !result);
    const phase: 'done' | 'failed' = failed ? 'failed' : 'done';
    const error = failed ? (event.aborted ? 'Compaction aborted' : (errorMessage ?? 'Compaction failed')) : undefined;
    const preTokens = typeof result?.tokensBefore === 'number' && Number.isFinite(result.tokensBefore)
      ? result.tokensBefore
      : undefined;
    const postTokens = typeof result?.estimatedTokensAfter === 'number' && Number.isFinite(result.estimatedTokensAfter)
      ? result.estimatedTokensAfter
      : undefined;
    const summary = typeof result?.summary === 'string' && result.summary.trim()
      ? result.summary.trim()
      : undefined;

    if (phase === 'done') {
      this.lastMessageUsage = null;
      this.compactedSinceLastMessage = true;
    }

    this.writer.send(createCompactionMessage({
      id,
      sessionId: this.sessionId,
      provider: 'pi',
      timestamp,
      compact: {
        phase,
        trigger,
        ...(preTokens !== undefined ? { preTokens } : {}),
        ...(postTokens !== undefined ? { postTokens } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(error ? { error } : {}),
      },
    }));
    if (phase === 'done' && summary) {
      this.writer.send(createNormalizedMessage({
        id: `${id}:summary`,
        sessionId: this.sessionId,
        provider: 'pi',
        kind: 'text',
        role: 'assistant',
        timestamp,
        content: summary,
        isCompactSummary: true,
      }));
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

  private openPermissionPrompt(
    request: { toolName: string; input: unknown; context?: Record<string, unknown> },
    onSettled: (outcome: TurnPermissionOutcome) => void,
  ): void {
    const requestId = this.permissions.open(request, onSettled, this.cancelled.signal);
    if (!this.permissions.has(requestId)) return;
    try {
      sendUserNotification({
        userId: this.writer.userId ?? null,
        event: buildNotificationEvent({
          provider: 'pi',
          sessionId: this.sessionId,
          kind: 'action_required',
          code: 'permission.required',
          severity: 'warning',
          requiresUserAction: true,
          meta: { toolName: request.toolName },
          dedupeKey: `pi:permission:${requestId}`,
        }),
      });
    } catch {
      // Best-effort notification delivery must never block or fail a permission prompt.
    }
  }

  private sendApprovalResponse(event: AnyRecord, outcome: TurnPermissionOutcome): void {
    if (this.cancelled.signal.aborted || this.rpc?.signal.aborted) return;
    if (outcome.cancelled) {
      this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
      return;
    }
    if (event.method === 'input') {
      const message = typeof outcome.message === 'string' && outcome.message.trim()
        ? outcome.message.trim()
        : undefined;
      this.rpc?.send({
        type: 'extension_ui_response',
        id: event.id,
        value: JSON.stringify({ allow: outcome.allow, ...(message ? { message } : {}) }),
      });
      return;
    }
    this.rpc?.send({ type: 'extension_ui_response', id: event.id, confirmed: outcome.allow });
  }

  private ui(event: AnyRecord) {
    if (event.method === 'notify' && event.message === this.ready) this.installed = true;
    if (event.method === 'notify' && event.message === this.ready + ':tools') this.toolsReady = true;
    if ((event.method === 'input' || event.method === 'confirm') && event.title === 'CloudCLI tool permission') {
      const rawPayload = event.method === 'input' ? event.placeholder : event.message;
      const { toolName, input } = JSON.parse(String(rawPayload || '{}')) as { toolName: string; input: unknown };
      if (isPiToolCallApproved(this.approvedRules, toolName, input)) {
        this.sendApprovalResponse(event, { allow: true, cancelled: false });
        return;
      }
      if (this.unattended) {
        this.sendApprovalResponse(event, { allow: false, cancelled: false });
        return;
      }
      const normalized = normalizePiToolStart(toolName, input);
      const { rule, pattern } = buildPiPermissionRule(toolName, input);
      this.openPermissionPrompt(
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
            } else {
              this.onRememberSessionRule?.(rule);
            }
          }
          this.sendApprovalResponse(event, outcome);
        },
      );
      return;
    }

    if ((event.method === 'input' || event.method === 'confirm') && event.title === 'CloudCLI exit plan mode') {
      if (this.unattended) {
        this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
        return;
      }
      const rawPayload = event.method === 'input' ? event.placeholder : event.message;
      const payload = JSON.parse(String(rawPayload || '{}')) as { plan?: string };
      this.openPermissionPrompt(
        {
          toolName: 'ExitPlanMode',
          input: { plan: typeof payload.plan === 'string' ? payload.plan : '' },
          context: { provider: 'pi', approvalPersistence: 'none', allowOnceAvailable: true, waitForResolution: true },
        },
        (outcome) => {
          if (outcome.allow) {
            this.onPlanApproved?.();
          }
          this.sendApprovalResponse(event, outcome);
        },
      );
      return;
    }

    if (event.method === 'input' && event.title === 'CloudCLI ask user question') {
      if (this.unattended) {
        this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
        return;
      }
      const payload = JSON.parse(String(event.placeholder || '{}')) as { questions?: unknown[] };
      this.openPermissionPrompt(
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
      );
      return;
    }

    if (event.method === 'select' || event.method === 'input' || event.method === 'editor' || event.method === 'confirm') {
      if (this.unattended) {
        this.rpc?.send({ type: 'extension_ui_response', id: event.id, cancelled: true });
        return;
      }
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
    this.openPermissionPrompt(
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
    );
  }

  decide(id: string, decision: ProviderPermissionDecision): boolean {
    if (this.cancelled.signal.aborted || this.rpc?.signal.aborted) return false;
    return this.permissions.resolve(id, decision);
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
