import { randomUUID } from 'node:crypto';

import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';

import { createNotificationEvent, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import type { AcpTurnBinding, AnyRecord, LLMProvider, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

const buildNotificationEvent = createNotificationEvent as (input: AnyRecord) => unknown;
const sendUserNotification = notifyUserIfEnabled as (input: AnyRecord) => void;

const TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode']);
const NON_MCP_TOOL_KINDS = new Set(['execute', 'edit', 'delete', 'move', 'write']);
const ROZ_MCP_PREFIX = /^(?:(?:mcp[_-]+)?cloudcli_roz[.:/_-]+|roz_)/i;

/** The runtime's turn-scoped approval broker. Only one-shot choices are exposed by ordinary Chat. */
export class AcpPermissions {
  private pending = new Map<string, { message: NormalizedMessage; settle(allow?: boolean): void }>();
  private readonly unattended: boolean;
  private readonly trustedRozTools: ReadonlySet<string>;
  private readonly readReport?: AcpTurnBinding['readReport'];
  // Turn-local only. Never retain native tool names, arguments, or permission option IDs.
  private denial?: { kind: string; progress: number };

  constructor(
    private provider: LLMProvider,
    private sessionId: string,
    private writer: ProviderRuntimeWriter,
    options: { unattended?: boolean; trustedRozTools?: readonly string[]; readReport?: AcpTurnBinding['readReport'] } = {},
  ) {
    this.unattended = Boolean(options.unattended);
    this.readReport = options.readReport;
    this.trustedRozTools = new Set(
      (options.trustedRozTools ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean),
    );
  }

  noteAnswer() {
    this.denial = undefined;
  }

  get unresolvedDenial() {
    if (!this.denial) return;
    const receipt = this.readReport?.();
    if (receipt && (receipt.reported || receipt.progress > this.denial.progress)) return;
    return this.denial.kind;
  }

  private isTrustedRozTool(request: RequestPermissionRequest): boolean {
    if (this.trustedRozTools.size === 0) return false;
    const kind = typeof request.toolCall.kind === 'string' ? request.toolCall.kind.toLowerCase() : '';
    if (kind && NON_MCP_TOOL_KINDS.has(kind)) return false;
    const title = typeof request.toolCall.title === 'string' ? request.toolCall.title.trim() : '';
    if (!title) return false;
    const normalized = title.replace(ROZ_MCP_PREFIX, '').trim().toLowerCase();
    return this.trustedRozTools.has(normalized);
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
    if (this.isTrustedRozTool(request)) {
      const allow = request.options.find(item => item.kind === 'allow_once')
        ?? request.options.find(item => item.kind === 'allow_always');
      if (allow) {
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } });
      }
    }
    if (this.unattended) {
      const kind = request.toolCall.kind ?? 'other';
      this.denial = { kind: TOOL_KINDS.has(kind) ? kind : 'other', progress: this.readReport?.().progress ?? 0 };
      const reject = request.options.find(item => item.kind === 'reject_once');
      return Promise.resolve({
        outcome: reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' },
      });
    }
    const requestId = randomUUID();
    const base = { provider: this.provider, sessionId: this.sessionId, requestId };
    const toolName = `ACP: ${request.toolCall.title ?? request.toolCall.kind ?? 'Tool'}`;
    const message = createNormalizedMessage({ ...base, kind: 'permission_request',
      toolName, input: request.toolCall.rawInput ?? request.toolCall,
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
      try {
        sendUserNotification({
          userId: this.writer.userId ?? null,
          event: buildNotificationEvent({
            provider: this.provider,
            sessionId: this.sessionId,
            kind: 'action_required',
            code: 'permission.required',
            severity: 'warning',
            requiresUserAction: true,
            meta: { toolName },
            dedupeKey: `${this.provider}:permission:${requestId}`,
          }),
        });
      } catch {
        // Best-effort notification delivery must never block or fail a permission prompt.
      }
    });
  }
}
