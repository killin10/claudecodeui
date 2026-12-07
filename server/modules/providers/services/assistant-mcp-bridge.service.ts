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

/** Reads the currently registered assistant provider hooks with safe fallback strings. */
export function getAssistantProviderHooks() {
  return {
    runChat: registeredHooks.runChat,
    instructions: registeredHooks.instructions ?? (() => ''),
    backgroundReportInstructions: registeredHooks.backgroundReportInstructions ?? (async () => ''),
    strings: (owner?: number): AssistantHostStrings => registeredHooks.strings?.(owner) ?? DEFAULT_STRINGS,
  };
}
