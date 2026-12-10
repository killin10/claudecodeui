import { randomUUID } from 'node:crypto';

import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';

import type { LLMProvider, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

/** The runtime's turn-scoped approval broker. Only one-shot choices are exposed by ordinary Chat. */
export class AcpPermissions {
  private pending = new Map<string, { message: NormalizedMessage; settle(allow?: boolean): void }>();
  private readonly unattended: boolean;

  constructor(
    private provider: LLMProvider,
    private sessionId: string,
    private writer: ProviderRuntimeWriter,
    options: { unattended?: boolean } = {},
  ) {
    this.unattended = Boolean(options.unattended);
  }

  list() { return Array.from(this.pending.values(), entry => entry.message); }

  resolve(requestId: string, decision: ProviderPermissionDecision) {
    if (decision.sessionId !== this.sessionId || this.writer.userId == null || decision.userId == null) return;
    if (String(decision.userId) !== String(this.writer.userId)) return;
    this.pending.get(requestId)?.settle(decision.allow);
  }

  cancel() {
    for (const entry of this.pending.values()) entry.settle();
  }

  ask(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    if (this.unattended) {
      const reject = request.options.find(item => item.kind === 'reject_once');
      return Promise.resolve({
        outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' },
      });
    }
    const requestId = randomUUID();
    const base = { provider: this.provider, sessionId: this.sessionId, requestId };
    const message = createNormalizedMessage({ ...base, kind: 'permission_request',
      toolName: `ACP: ${request.toolCall.title ?? request.toolCall.kind ?? 'Tool'}`, input: request.toolCall.rawInput ?? request.toolCall,
      context: { approvalPersistence: 'none', waitForResolution: true,
        allowOnceAvailable: request.options.some(option => option.kind === 'allow_once') } });
    return new Promise(resolve => {
      const cancel = () => settle();
      const settle = (allow?: boolean) => {
        if (!this.pending.delete(requestId)) return;
        signal.removeEventListener('abort', cancel);
        const kind = allow ? 'allow_once' : 'reject_once';
        const option = allow === undefined ? undefined : request.options.find(item => item.kind === kind);
        resolve({ outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } });
        this.writer.send(createNormalizedMessage({ ...base, kind: option ? 'permission_resolved' : 'permission_cancelled' }));
      };
      this.pending.set(requestId, { message, settle });
      if (signal.aborted) return cancel();
      signal.addEventListener('abort', cancel, { once: true });
      this.writer.send(message);
    });
  }
}
