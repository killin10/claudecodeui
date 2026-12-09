import {
  assistantSession,
  assistantWorkspace,
  findActiveAssistantContext,
  sessionsDb,
} from '@/modules/database/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import { AppError, dispatchIdentity } from '@/shared/index.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

type AssistantMcpJsonRpcHandler = (
  bearerToken: string,
  request: { id?: unknown; method: string; params?: AnyRecord },
) => Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } }>;

type AssistantHostStrings = {
  taskServer: string;
  toolsOffline: string;
  taskToolsDenied: string;
  toolFailed: string;
  unknownTool: string;
};

type AssistantChatRunner = (
  sessionId: string,
  owner: number,
  content: string,
  writer: ProviderRuntimeWriter,
  run: (
    writer: ProviderRuntimeWriter,
    execution: { provider: string; model: string; effort: string; permissionMode: string },
  ) => Promise<unknown>,
) => Promise<unknown>;

type AssistantProviderHooks = {
  handleMcp?: AssistantMcpJsonRpcHandler;
  runChat?: AssistantChatRunner;
  instructions?: (task: string) => string;
  backgroundReportInstructions?: (session: string, token: string) => Promise<string>;
  strings?: (owner?: number) => AssistantHostStrings;
  requiredTools?: (task: string) => readonly string[];
};

const DEFAULT_STRINGS: AssistantHostStrings = {
  taskServer: 'CloudCLI could not connect this assistant turn to its task tools.',
  toolsOffline: 'CloudCLI could not connect this assistant turn to its task tools.',
  taskToolsDenied: 'Task tools are not available for this assistant turn.',
  toolFailed: 'Assistant task tool failed.',
  unknownTool: 'Unknown assistant tool.',
};

let registeredHooks: AssistantProviderHooks = {};

/**
 * Registers personal-agent hooks from the composition root (`server/index.ts`)
 * so Providers never imports Personal Agent directly or duplicates its prompts.
 */
export function registerAssistantProviderHooks(hooks: AssistantProviderHooks | null): void {
  registeredHooks = hooks ?? {};
}

/** Loopback HTTP path mounted by Personal Agent for assistant MCP tool calls. Used by `providers` and `personal-agent`. */
export const ASSISTANT_MCP_ENDPOINT_PATH = '/api/personal-agent-mcp';

/** Invokes the registered in-process MCP handler if present, or returns `null`. */
async function invokeRegisteredAssistantMcp(
  bearerToken: string,
  method: string,
  params: AnyRecord = {},
): Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } } | null> {
  if (!registeredHooks.handleMcp) return null;
  return registeredHooks.handleMcp(bearerToken, { id: 1, method, params });
}

/** Returns the loopback URL for the Personal Agent MCP endpoint. Used by OpenCode, Personal Agent, and MCP bridge helpers. */
export function getAssistantMcpEndpointUrl(): string {
  return 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + ASSISTANT_MCP_ENDPOINT_PATH;
}

/**
 * Calls the personal-agent MCP endpoint, preferring the registered in-process
 * handler and falling back to loopback HTTP when running standalone/in tests.
 * Used by Codex and OpenCode assistant host adapters.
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
 * Authorizes and resolves the active assistant run for `(directory, session)` using
 * the current `dispatchIdentity` AsyncLocalStorage context. Throws HTTP 403
 * `ASSISTANT_SESSION_LOCKED` if an assistant-managed workspace/session is invoked
 * outside an active dispatched run.
 * AGY requests turn-scoped credentials and the full structured input for its ACP session.
 * Other assistant hosts retain the background reporting token used by their detached clients.
 */
export function resolveActiveAssistantContext(directory: string, session: string | null, turnScoped = false) {
  if (!assistantWorkspace(directory) && !assistantSession(session)) return null;
  const context = findActiveAssistantContext(directory, session, dispatchIdentity.getStore() ?? '', turnScoped);
  if (!context) {
    throw new AppError('Open this conversation from Assistant.', {
      statusCode: 403,
      code: 'ASSISTANT_SESSION_LOCKED',
    });
  }
  return context;
}

/**
 * Intercepts runs targeting an assistant-bound session or workspace and routes
 * them through the registered personal-agent chat runner. Returns `null` when
 * the run is not assistant-managed. Used by `provider-runtime.service.ts`.
 */
export function runThroughAssistantIfBound(
  provider: IProvider,
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
  createRuntimeContext: (provider: IProvider, options: AnyRecord) => ProviderRuntimeContext,
): Promise<unknown> | null {
  if (!assistantSession(options.sessionId) && !assistantWorkspace(options.projectPath) && !assistantWorkspace(options.cwd)) {
    return null;
  }
  const session = options.sessionId && sessionsDb.getSessionById(options.sessionId);
  if (!session || !assistantSession(session.session_id) || session.provider !== provider.id) {
    return Promise.reject(new Error('Assistant session not found.'));
  }
  const { runChat } = getAssistantProviderHooks();
  if (!runChat) {
    return Promise.reject(new Error('Assistant runtime hook is not registered.'));
  }
  return runChat(session.session_id, Number(writer.userId), command, writer, (output, selection) => {
    if (provider.id !== selection.provider) throw new Error('Assistant executor changed.');
    const model = selection.model || session.model;
    const scoped = {
      ...options,
      cwd: session.project_path,
      projectPath: session.project_path,
      model,
      effort: selection.effort || 'default',
      permissionMode: selection.permissionMode,
      permissionModeExplicit: true,
    };
    return provider.runtime.run(command, scoped, output, {
      ...createRuntimeContext(provider, scoped),
      resolveResumeModel: async () => model || undefined,
    });
  });
}

/** Reads the currently registered assistant provider hooks with safe fallback strings. Used by Codex/OpenCode assistant hosts and provider runtime. */
export function getAssistantProviderHooks() {
  return {
    runChat: registeredHooks.runChat,
    instructions: registeredHooks.instructions ?? (() => ''),
    backgroundReportInstructions: registeredHooks.backgroundReportInstructions ?? (async () => ''),
    strings: (owner?: number): AssistantHostStrings => registeredHooks.strings?.(owner) ?? DEFAULT_STRINGS,
    requiredTools: (task: string): readonly string[] => registeredHooks.requiredTools?.(task) ?? [],
  };
}
