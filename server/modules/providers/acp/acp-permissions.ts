import { randomUUID } from 'node:crypto';

import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';

import { createNotificationEvent, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import type { AnyRecord, LLMProvider, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

const buildNotificationEvent = createNotificationEvent as (input: AnyRecord) => unknown;
const sendUserNotification = notifyUserIfEnabled as (input: AnyRecord) => void;

const NON_MCP_TOOL_KINDS = new Set(['execute', 'edit', 'delete', 'move', 'write']);
const ASSISTANT_MCP_PREFIX = /^(?:mcp[_-]+)?cloudcli_assistant[.:/_-]+/i;

/** The runtime's turn-scoped approval broker. Only one-shot choices are exposed by ordinary Chat. */
export class AcpPermissions {
  private pending = new Map<string, { message: NormalizedMessage; settle(allow?: boolean): void }>();
  private readonly unattended: boolean;
  private readonly trustedAssistantTools: ReadonlySet<string>;

  constructor(
    private provider: LLMProvider,
    private sessionId: string,
    private writer: ProviderRuntimeWriter,
    options: { unattended?: boolean; trustedAssistantTools?: readonly string[] } = {},
  ) {
    this.unattended = Boolean(options.unattended);
    this.trustedAssistantTools = new Set(
      (options.trustedAssistantTools ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean),
    );
  }

  private isTrustedAssistantTool(request: RequestPermissionRequest): boolean {
    if (this.trustedAssistantTools.size === 0) return false;
    const kind = typeof request.toolCall.kind === 'string' ? request.toolCall.kind.toLowerCase() : '';
    if (kind && NON_MCP_TOOL_KINDS.has(kind)) return false;
    const title = typeof request.toolCall.title === 'string' ? request.toolCall.title.trim() : '';
    if (!title) return false;
    const normalized = title.replace(ASSISTANT_MCP_PREFIX, '').trim().toLowerCase();
    return this.trustedAssistantTools.has(normalized);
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
    if (this.isTrustedAssistantTool(request)) {
      const allow = request.options.find(item => item.kind === 'allow_once')
        ?? request.options.find(item => item.kind === 'allow_always');
      if (allow) {
        return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } });
      }
    }
    if (this.unattended) {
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
