import { assistantSession, assistantWorkspace } from '@/modules/database/index.js';
import { AppError } from '@/shared/index.js';
import type {
  ActiveAssistantRunContext,
  AnyRecord,
  AssistantHostStrings,
  AssistantProviderHooks,
} from '@/shared/index.js';

const DEFAULT_STRINGS: AssistantHostStrings = {
  taskServer: 'CloudCLI could not connect this assistant turn to its task tools.',
  toolsOffline: 'CloudCLI could not connect this assistant turn to its task tools.',
  taskToolsDenied: 'Task tools are not available for this assistant turn.',
  toolFailed: 'Assistant task tool failed.',
  unknownTool: 'Unknown assistant tool.',
};

let registeredHooks: AssistantProviderHooks = {};

/**
 * Registers provider-side assistant hooks from Personal Agent or unit tests
 * so Providers never imports Personal Agent, hardcodes its HTTP routes, or
 * queries Personal Agent database tables directly.
 * Consumed by Personal Agent bootstrap and Providers assistant host tests.
 */
export function registerAssistantProviderHooks(
  hooks: AssistantProviderHooks | null,
  options: { merge?: boolean } = {},
): void {
  if (!hooks) {
    registeredHooks = {};
    return;
  }
  registeredHooks = options.merge ? { ...registeredHooks, ...hooks } : { ...hooks };
}

/** Invokes the registered in-process MCP handler if present, or returns `null`. */
async function invokeRegisteredAssistantMcp(
  bearerToken: string,
  method: string,
  params: AnyRecord = {},
): Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } } | null> {
  if (!registeredHooks.handleMcp) return null;
  return registeredHooks.handleMcp(bearerToken, { id: 1, method, params });
}

/**
 * Returns the loopback MCP endpoint URL supplied by the registered assistant hooks.
 * Consumed by Antigravity, Pi, OpenCode assistant hosts, and `callAssistantMcp`.
 */
export function getAssistantMcpEndpointUrl(): string {
  return registeredHooks.getMcpEndpointUrl?.() ?? '';
}

/**
 * Calls the registered assistant MCP handler in-process, falling back to loopback HTTP
 * using `getAssistantMcpEndpointUrl()` when no in-process handler is registered.
 * Consumed by `assistant-turn-preflight.ts` and `codex-assistant.provider.ts`.
 */
export async function callAssistantMcp(
  bearerToken: string,
  method: string,
  params: AnyRecord = {},
  options: { owner?: number; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AnyRecord> {
  const strings = getAssistantProviderHooks().strings(options.owner);
  const local = await invokeRegisteredAssistantMcp(bearerToken, method, params);
  if (local) {
    if (local.status !== 200) throw new Error(strings.toolsOffline);
    if (local.payload?.error || !local.payload?.result) throw new Error(strings.toolFailed);
    return local.payload.result;
  }
  const url = getAssistantMcpEndpointUrl();
  if (!url) throw new Error(strings.toolsOffline);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal,
    headers: { Authorization: 'Bearer ' + bearerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) throw new Error(strings.toolsOffline);
  const reply = (await response.json()) as { error?: unknown; result?: AnyRecord } | null;
  if (!reply || reply.error || !reply.result) throw new Error(strings.toolFailed);
  return reply.result;
}

/**
 * Checks whether a session ID or workspace directory belongs to Personal Agent,
 * degrading safely when SQLite is not initialized in isolated unit tests.
 * Consumed by `assistant-mcp-bridge.service.ts` and `provider-runtime.service.ts`.
 */
export function isPersonalAgentTarget(input: {
  sessionId?: unknown;
  projectPath?: unknown;
  cwd?: unknown;
}): boolean {
  const projectPath = typeof input.projectPath === 'string' ? input.projectPath : null;
  const cwd = typeof input.cwd === 'string' ? input.cwd : null;
  if (assistantWorkspace(projectPath) || assistantWorkspace(cwd)) {
    return true;
  }
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : null;
  if (!sessionId) return false;
  try {
    return assistantSession(sessionId);
  } catch {
    return false;
  }
}

/**
 * Delegates active assistant run authorization and lookup to the registered hook.
 * Fails closed with HTTP 403 `ASSISTANT_SESSION_LOCKED` if no hook is registered
 * and `(directory, session)` belongs to a Personal Agent session or workspace.
 * Returns `null` when the turn is ordinary.
 * Consumed by `assistant-turn-preflight.ts`, Codex/OpenCode adapters, and Personal Agent tests.
 */
export function resolveActiveAssistantContext(
  directory: string,
  session: string | null,
  turnScoped = false,
): ActiveAssistantRunContext | null {
  if (registeredHooks.resolveActiveContext) {
    return registeredHooks.resolveActiveContext(directory, session, turnScoped);
  }
  if (isPersonalAgentTarget({ cwd: directory, sessionId: session })) {
    throw new AppError('Open this conversation from Assistant.', {
      statusCode: 403,
      code: 'ASSISTANT_SESSION_LOCKED',
    });
  }
  return null;
}

/**
 * Reads the currently registered assistant provider hooks with safe fallback strings.
 * Consumed by `assistant-turn-preflight.ts`, Codex, and OpenCode assistant hosts.
 */
export function getAssistantProviderHooks() {
  return {
    instructions: registeredHooks.instructions ?? (() => ''),
    backgroundReportInstructions: registeredHooks.backgroundReportInstructions ?? (async () => ''),
    strings: (owner?: number): AssistantHostStrings => registeredHooks.strings?.(owner) ?? DEFAULT_STRINGS,
    requiredTools: (task: string): readonly string[] => registeredHooks.requiredTools?.(task) ?? [],
  };
}
