import { randomUUID } from 'node:crypto';

import type { LLMProvider, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

/** Resolution returned by `TurnPermissionGate` for a pending approval request. */
export type TurnPermissionOutcome = {
  allow: boolean;
  cancelled: boolean;
  rememberEntry?: string;
  updatedInput?: unknown;
  message?: string;
};

type PendingApproval = {
  message: NormalizedMessage;
  settle(outcome: TurnPermissionOutcome): void;
};

/**
 * Reusable turn-scoped approval broker shared by managed-runtime providers.
 * Enforces session and user ownership, tracks pending requests for reconnect replay,
 * and emits paired `permission_request` / `permission_resolved` / `permission_cancelled` frames.
 * Used by `list/pi/pi-turn.ts`.
 */
export class TurnPermissionGate {
  private readonly pending = new Map<string, PendingApproval>();

  constructor(
    private readonly provider: LLMProvider,
    private readonly sessionId: string,
    private readonly writer: ProviderRuntimeWriter,
  ) {}

  /** Number of currently unsettled approval requests. */
  get size(): number {
    return this.pending.size;
  }

  /** Whether a specific approval request id is still pending. */
  has(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  /** Iterates over unsettled approval request ids. */
  keys(): IterableIterator<string> {
    return this.pending.keys();
  }

  /** Returns all unsettled permission request messages for replay on reconnect. */
  list(): NormalizedMessage[] {
    return Array.from(this.pending.values(), (entry) => entry.message);
  }

  /** Resolves one pending approval if the request exists and session/owner checks pass. */
  resolve(requestId: string, decision: ProviderPermissionDecision): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    if (decision.sessionId && decision.sessionId !== this.sessionId) {
      return false;
    }
    if (this.writer.userId != null && decision.userId != null && String(decision.userId) !== String(this.writer.userId)) {
      return false;
    }
    entry.settle({
      allow: decision.allow === true,
      cancelled: false,
      rememberEntry: typeof decision.rememberEntry === 'string' && decision.rememberEntry.trim()
        ? decision.rememberEntry.trim()
        : undefined,
      updatedInput: decision.updatedInput,
      message: typeof decision.message === 'string' ? decision.message : undefined,
    });
    return true;
  }

  /** Cancels every unsettled approval request and notifies connected clients. */
  cancelAll(): void {
    for (const entry of Array.from(this.pending.values())) {
      entry.settle({ allow: false, cancelled: true });
    }
  }

  /**
   * Emits a `permission_request` and resolves once the owner decides or `signal` aborts.
   * For RPC bridges that need synchronous request registration without awaiting a promise,
   * use `open()` instead.
   */
  ask(
    request: {
      toolName: string;
      input: unknown;
      context?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<TurnPermissionOutcome> {
    return new Promise<TurnPermissionOutcome>((resolve) => {
      this.open(request, resolve, signal);
    });
  }

  /** Registers a pending approval synchronously and invokes `onSettled` exactly once. */
  open(
    request: {
      toolName: string;
      input: unknown;
      context?: Record<string, unknown>;
    },
    onSettled: (outcome: TurnPermissionOutcome) => void,
    signal?: AbortSignal,
  ): string {
    const requestId = randomUUID();
    const base = { provider: this.provider, sessionId: this.sessionId, requestId };
    const message = createNormalizedMessage({
      ...base,
      kind: 'permission_request',
      toolName: request.toolName,
      input: request.input,
      context: request.context,
    });

    const onAbort = () => settle({ allow: false, cancelled: true });
    const settle = (outcome: TurnPermissionOutcome) => {
      if (!this.pending.delete(requestId)) return;
      signal?.removeEventListener('abort', onAbort);
      onSettled(outcome);
      this.writer.send(createNormalizedMessage({
        ...base,
        kind: outcome.cancelled ? 'permission_cancelled' : 'permission_resolved',
      }));
    };

    this.pending.set(requestId, { message, settle });
    if (signal?.aborted) {
      onAbort();
      return requestId;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    this.writer.send(message);
    return requestId;
  }
}
