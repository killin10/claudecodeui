import { rozSession, rozWorkspace } from '@/modules/database/index.js';
import { AppError } from '@/shared/index.js';
import type {
  ActiveRozRunContext,
  AnyRecord,
  RozHostStrings,
  RozProviderHooks,
} from '@/shared/index.js';

const DEFAULT_STRINGS: RozHostStrings = {
  taskServer: 'CloudCLI could not connect this Roz turn to its task tools.',
  toolsOffline: 'CloudCLI could not connect this Roz turn to its task tools.',
  taskToolsDenied: 'Task tools are not available for this Roz turn.',
  toolFailed: 'Roz task tool failed.',
  unknownTool: 'Unknown Roz tool.',
};

let registeredHooks: RozProviderHooks = {};

/**
 * Registers provider hooks supplied by Roz or by unit tests
 * so Providers never imports Roz, hardcodes its HTTP routes, or
 * queries Roz database tables directly.
 * Consumed by Roz bootstrap and Providers Roz host tests.
 */
export function registerRozProviderHooks(
  hooks: RozProviderHooks | null,
  options: { merge?: boolean } = {},
): void {
  if (!hooks) {
    registeredHooks = {};
    return;
  }
  registeredHooks = options.merge ? { ...registeredHooks, ...hooks } : { ...hooks };
}

/** Invokes the registered in-process MCP handler if present, or returns `null`. */
async function invokeRegisteredRozMcp(
  bearerToken: string,
  method: string,
  params: AnyRecord = {},
): Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } } | null> {
  if (!registeredHooks.handleMcp) return null;
  return registeredHooks.handleMcp(bearerToken, { id: 1, method, params });
}

/**
 * Returns the loopback MCP endpoint URL supplied by the registered Roz hooks.
 * Consumed by Antigravity, Pi, OpenCode Roz hosts, and `callRozMcp`.
 */
export function getRozMcpEndpointUrl(): string {
  return registeredHooks.getMcpEndpointUrl?.() ?? '';
}

/**
 * Calls the registered Roz MCP handler in-process, falling back to loopback HTTP
 * using `getRozMcpEndpointUrl()` when no in-process handler is registered.
 * Consumed by `roz-turn-preflight.ts` and `codex-roz.provider.ts`.
 */
export async function callRozMcp(
  bearerToken: string,
  method: string,
  params: AnyRecord = {},
  options: { owner?: number; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AnyRecord> {
  const strings = getRozProviderHooks().strings(options.owner);
  const local = await invokeRegisteredRozMcp(bearerToken, method, params);
  if (local) {
    if (local.status !== 200) throw new Error(strings.toolsOffline);
    if (local.payload?.error || !local.payload?.result) throw new Error(strings.toolFailed);
    return local.payload.result;
  }
  const url = getRozMcpEndpointUrl();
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
 * Checks whether a session ID or workspace directory belongs to Roz,
 * degrading safely when SQLite is not initialized in isolated unit tests.
 * Consumed by `roz-mcp-bridge.service.ts` and `provider-runtime.service.ts`.
 */
export function isRozTarget(input: {
  sessionId?: unknown;
  projectPath?: unknown;
  cwd?: unknown;
}): boolean {
  const projectPath = typeof input.projectPath === 'string' ? input.projectPath : null;
  const cwd = typeof input.cwd === 'string' ? input.cwd : null;
  if (rozWorkspace(projectPath) || rozWorkspace(cwd)) {
    return true;
  }
  const sessionId = typeof input.sessionId === 'string' ? input.sessionId : null;
  if (!sessionId) return false;
  try {
    return rozSession(sessionId);
  } catch {
    return false;
  }
}

/**
 * Delegates active Roz run authorization and lookup to the registered hook.
 * Fails closed with HTTP 403 `ROZ_SESSION_LOCKED` if no hook is registered
 * and `(directory, session)` belongs to a Roz session or workspace.
 * Returns `null` when the turn is ordinary.
 * Consumed by `roz-turn-preflight.ts`, Codex/OpenCode adapters, and Roz tests.
 */
export function resolveActiveRozContext(
  directory: string,
  session: string | null,
  turnScoped = false,
): ActiveRozRunContext | null {
  if (registeredHooks.resolveActiveContext) {
    return registeredHooks.resolveActiveContext(directory, session, turnScoped);
  }
  if (isRozTarget({ cwd: directory, sessionId: session })) {
    throw new AppError('Open this conversation from Roz.', {
      statusCode: 403,
      code: 'ROZ_SESSION_LOCKED',
    });
  }
  return null;
}

/**
 * Reads the currently registered Roz provider hooks with safe fallback strings.
 * Consumed by `roz-turn-preflight.ts`, Codex, and OpenCode Roz hosts.
 */
export function getRozProviderHooks() {
  return {
    instructions: registeredHooks.instructions ?? (() => ''),
    backgroundReportInstructions: registeredHooks.backgroundReportInstructions ?? (async () => ''),
    strings: (owner?: number): RozHostStrings => registeredHooks.strings?.(owner) ?? DEFAULT_STRINGS,
    requiredTools: (task: string, reviewer = false, reviewEnabled = false, sideChat = false): readonly string[] => registeredHooks.requiredTools?.(task, reviewer, reviewEnabled, sideChat) ?? [],
  };
}
