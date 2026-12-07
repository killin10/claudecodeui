import type { AnyRecord } from '@/shared/types.js';

type AssistantMcpJsonRpcHandler = (
  bearerToken: string,
  request: { id?: unknown; method: string; params?: AnyRecord },
) => Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } }>;

let registeredHandler: AssistantMcpJsonRpcHandler | null = null;

/**
 * Registers the in-process personal-agent MCP dispatcher from the composition
 * root (`server/index.ts`) so provider hosts can invoke assistant tools directly
 * without an HTTP self-loopback.
 */
export function registerAssistantMcpHandler(handler: AssistantMcpJsonRpcHandler | null): void {
  registeredHandler = handler;
}

/**
 * Invokes the registered in-process MCP handler if available, or returns `null`
 * so isolated provider tests can fall back to HTTP `fetch`.
 */
export async function invokeRegisteredAssistantMcp(
  bearerToken: string,
  method: string,
  params: AnyRecord = {},
): Promise<{ status: number; payload?: { error?: unknown; result?: AnyRecord } } | null> {
  if (!registeredHandler) return null;
  return registeredHandler(bearerToken, { id: 1, method, params });
}
