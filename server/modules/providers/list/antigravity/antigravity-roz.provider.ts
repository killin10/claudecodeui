import { randomBytes } from 'node:crypto';

import { rozDb } from '@/modules/database/index.js';
import { getRozMcpEndpointUrl } from '@/modules/providers/services/roz-mcp-bridge.service.js';
import { preflightTurnScopedRozRun } from '@/modules/providers/services/roz-turn-preflight.js';
import type { AcpTurnBinding } from '@/shared/types.js';

/** Supplies the AGY runtime with this submission's verified tools and context, independent of browser options. */
export async function bindAntigravityRozTurn(cwd: string, sessionId: string): Promise<AcpTurnBinding | undefined> {
  const preflight = await preflightTurnScopedRozRun(cwd, sessionId, { timeoutMs: 5_000 });
  if (!preflight) return undefined;

  // Only the HTTP transport persists. Context, approvals and task receipts stay turn-scoped.
  const unattended = Boolean(preflight.run.task) || preflight.run.role === 'reviewer';
  const bearer = unattended ? preflight.capability
    : rozDb.ensureMainMcpToken(sessionId, preflight.run.owner, preflight.capability, randomBytes(32).toString('hex'));
  if (!bearer) throw new Error('Roz main turn is no longer active.');

  return {
    unattended,
    ...(!unattended && { pinned: true, idleMs: 12 * 60 * 60_000 }),
    mcpServers: [{
      type: 'http',
      name: 'cloudcli_roz',
      url: getRozMcpEndpointUrl(),
      headers: [{ name: 'Authorization', value: `Bearer ${bearer}` }],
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
