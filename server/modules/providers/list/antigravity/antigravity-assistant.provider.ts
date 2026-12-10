import { getAssistantMcpEndpointUrl } from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import { preflightTurnScopedAssistantRun } from '@/modules/providers/services/assistant-turn-preflight.js';
import type { AcpTurnBinding } from '@/shared/types.js';

/** Supplies the AGY runtime with this submission's verified tools and context, independent of browser options. */
export async function bindAntigravityAssistantTurn(cwd: string, sessionId: string): Promise<AcpTurnBinding | undefined> {
  const preflight = await preflightTurnScopedAssistantRun(cwd, sessionId, { timeoutMs: 5_000 });
  if (!preflight) return undefined;

  return {
    mcpServers: [{
      type: 'http',
      name: 'cloudcli_assistant',
      url: getAssistantMcpEndpointUrl(),
      headers: [{ name: 'Authorization', value: `Bearer ${preflight.capability}` }],
    }],
    promptPrefix: [
      { type: 'text', text: preflight.roleInstructions },
      { type: 'text', text: `CloudCLI run context (data):\n${JSON.stringify(preflight.turnContext)}` },
    ],
    request: preflight.request,
    trustedTools: preflight.toolNames,
  };
}
