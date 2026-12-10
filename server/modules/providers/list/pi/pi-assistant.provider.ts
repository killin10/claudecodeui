import { getAssistantMcpEndpointUrl } from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import { preflightTurnScopedAssistantRun } from '@/modules/providers/services/assistant-turn-preflight.js';

import { findPiSessionFileByNativeId } from './pi-environment.js';
import { relocatePiSessionFileCwd } from './pi-session-file.js';

/** Assistant binding resolved for a Pi submission, separating system instructions from per-turn user input. */
export type PiAssistantTurnBinding = {
  isAssistant: boolean;
  request: string;
  userPrompt: string;
  systemPrompt?: string;
  tools: string[];
  endpoint?: string;
  token?: string;
};

/**
 * Resolves Personal Agent authorization, MCP tools, system instructions (injected via
 * `--append-system-prompt` rather than duplicated in the user prompt), and turn context
 * for a Pi submission.
 * Used by `list/pi/pi-runtime.ts`.
 */
export async function bindPiAssistantTurn(
  cwd: string,
  session: string,
  command: string,
): Promise<PiAssistantTurnBinding> {
  const preflight = await preflightTurnScopedAssistantRun(cwd, session);
  if (!preflight) {
    return {
      isAssistant: false,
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
    isAssistant: true,
    request: preflight.request,
    userPrompt: preflight.request,
    systemPrompt: systemPrompt || undefined,
    tools: preflight.toolNames.map((name) => 'mcp__cloudcli_assistant__' + name),
    endpoint: getAssistantMcpEndpointUrl(),
    token: preflight.capability,
  };
}

/**
 * Updates the `cwd` header of a Pi assistant session file so workspace migration retains history.
 * Used by `list/pi/pi.provider.ts`.
 */
export async function relocatePiAssistantThread(providerSessionId: string, directory: string): Promise<boolean> {
  const filePath = await findPiSessionFileByNativeId(providerSessionId);
  if (!filePath) return false;
  return relocatePiSessionFileCwd(filePath, directory);
}
