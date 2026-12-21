import { getRozMcpEndpointUrl } from '@/modules/providers/services/roz-mcp-bridge.service.js';
import { preflightTurnScopedRozRun } from '@/modules/providers/services/roz-turn-preflight.js';

import { findPiSessionFileByNativeId } from './pi-environment.js';
import { relocatePiSessionFileCwd } from './pi-session-file.js';

/** Roz binding resolved for a Pi submission, separating system instructions from per-turn user input. */
export type PiRozTurnBinding = {
  isRoz: boolean;
  reviewer?: boolean;
  request: string;
  userPrompt: string;
  systemPrompt?: string;
  tools: string[];
  endpoint?: string;
  token?: string;
};

/**
 * Resolves Roz authorization, MCP tools, system instructions (injected via
 * `--append-system-prompt` rather than duplicated in the user prompt), and turn context
 * for a Pi submission.
 * Used by `list/pi/pi-runtime.ts`.
 */
export async function bindPiRozTurn(
  cwd: string,
  session: string,
  command: string,
): Promise<PiRozTurnBinding> {
  const preflight = await preflightTurnScopedRozRun(cwd, session);
  if (!preflight) {
    return {
      isRoz: false,
      request: command,
      userPrompt: command,
      tools: [],
    };
  }

  // Inject per-turn run context via `--append-system-prompt` (which runs per Pi subprocess turn)
  // so native Pi JSONL user entries persist only the clean user request without raw JSON leakage.
  const contextBlock = Object.keys(preflight.turnContext).length > 0
    ? `CloudCLI run context (data):\n${JSON.stringify(preflight.turnContext)}`
    : '';
  const systemPrompt = [preflight.roleInstructions, contextBlock].filter(Boolean).join('\n\n');

  return {
    isRoz: true,
    reviewer: preflight.run.role === 'reviewer',
    request: preflight.request,
    userPrompt: preflight.request,
    systemPrompt: systemPrompt || undefined,
    tools: preflight.toolNames.map((name) => 'mcp__cloudcli_roz__' + name),
    endpoint: getRozMcpEndpointUrl(),
    token: preflight.capability,
  };
}

/**
 * Updates the `cwd` header of a Pi Roz session file so workspace migration retains history.
 * Used by `list/pi/pi.provider.ts`.
 */
export async function relocatePiRozThread(providerSessionId: string, directory: string): Promise<boolean> {
  const filePath = await findPiSessionFileByNativeId(providerSessionId);
  if (!filePath) return false;
  return relocatePiSessionFileCwd(filePath, directory);
}
