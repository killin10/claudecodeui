import { rozDb } from '@/modules/database/index.js';
import { getRozMcpEndpointUrl } from '@/modules/providers/services/roz-mcp-bridge.service.js';
import { preflightTurnScopedRozRun } from '@/modules/providers/services/roz-turn-preflight.js';
import type { AcpTurnBinding } from '@/shared/types.js';

/** Supplies the AGY runtime with this submission's verified tools and context, independent of browser options. */
export async function bindAntigravityRozTurn(cwd: string, sessionId: string): Promise<AcpTurnBinding | undefined> {
  const preflight = await preflightTurnScopedRozRun(cwd, sessionId, { timeoutMs: 5_000 });
  if (!preflight) return undefined;

  return {
    mcpServers: [{
      type: 'http',
      name: 'cloudcli_roz',
      url: getRozMcpEndpointUrl(),
      headers: [{ name: 'Authorization', value: `Bearer ${preflight.capability}` }],
    }],
    promptPrefix: [
      { type: 'text', text: preflight.roleInstructions },
      { type: 'text', text: `CloudCLI run context (data):\n${JSON.stringify(preflight.turnContext)}` },
    ],
    request: preflight.request,
    trustedTools: preflight.toolNames,
    readReport: () => rozDb.readActiveReport(preflight.capability),
  };
}
