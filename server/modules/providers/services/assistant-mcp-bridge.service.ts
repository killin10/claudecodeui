import type { AnyRecord, ProviderRuntimeWriter } from '@/shared/types.js';

export type AssistantMcpJsonRpcHandler = (
  bearerToken: string,
  request: { id?: unknown; method: string; params?: AnyRecord },
) => Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } }>;

export type AssistantHostStrings = {
  taskServer: string;
  toolsOffline: string;
  taskToolsDenied: string;
  toolFailed: string;
  unknownTool: string;
};

export type AssistantChatRunner = (
  sessionId: string,
  owner: number,
  content: string,
  writer: ProviderRuntimeWriter,
  run: (
    writer: ProviderRuntimeWriter,
    execution: { provider: string; model: string; effort: string; permissionMode: string },
  ) => Promise<unknown>,
) => Promise<unknown>;

export type AssistantProviderHooks = {
  handleMcp?: AssistantMcpJsonRpcHandler;
  runChat?: AssistantChatRunner;
  instructions?: (task: string) => string;
  backgroundReportInstructions?: (session: string, token: string) => Promise<string>;
  strings?: (owner?: number) => AssistantHostStrings;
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

/**
 * Convenience setter kept for targeted provider tests that only register an
 * in-process MCP handler.
 */
export function registerAssistantMcpHandler(handler: AssistantMcpJsonRpcHandler | null): void {
  registeredHooks = { ...registeredHooks, handleMcp: handler ?? undefined };
}

/** Invokes the registered in-process MCP handler if present, or returns `null`. */
export async function invokeRegisteredAssistantMcp(
  bearerToken: string,
  method: string,
  params: AnyRecord = {},
): Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } } | null> {
  if (!registeredHooks.handleMcp) return null;
  return registeredHooks.handleMcp(bearerToken, { id: 1, method, params });
}

/**
 * Calls the personal-agent MCP endpoint, preferring the registered in-process
 * handler and falling back to loopback HTTP when running standalone/in tests.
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
  const url = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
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

/** Reads the currently registered assistant provider hooks with safe fallback strings. */
export function getAssistantProviderHooks() {
  return {
    runChat: registeredHooks.runChat,
    instructions: registeredHooks.instructions ?? (() => ''),
    backgroundReportInstructions: registeredHooks.backgroundReportInstructions ?? (async () => ''),
    strings: (owner?: number): AssistantHostStrings => registeredHooks.strings?.(owner) ?? DEFAULT_STRINGS,
  };
}
