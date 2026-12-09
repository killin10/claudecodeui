import {
  callAssistantMcp,
  getAssistantMcpEndpointUrl,
  getAssistantProviderHooks,
  resolveActiveAssistantContext,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';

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
  const run = resolveActiveAssistantContext(cwd, session, true);
  if (!run) {
    return {
      isAssistant: false,
      request: command,
      userPrompt: command,
      tools: [],
    };
  }
  const hooks = getAssistantProviderHooks();
  if (!run.capability || !run.context) {
    throw new Error(hooks.strings(run.owner).taskToolsDenied);
  }
  const listed = await callAssistantMcp(run.capability, 'tools/list', {}, { owner: run.owner });
  const names: string[] = listed.tools.map((tool: { name: string }) => tool.name);
  if (!hooks.requiredTools(run.task).every((name) => names.includes(name))) {
    throw new Error(hooks.strings(run.owner).toolsOffline);
  }

  const parsed = JSON.parse(run.context) as Record<string, unknown>;
  const { request: rawRequest, restartInstruction, ...turnContext } = parsed;
  const request = (typeof restartInstruction === 'string' && restartInstruction)
    ? restartInstruction
    : rawRequest;
  if (typeof request !== 'string') {
    throw new Error('Missing assistant request.');
  }
  if (typeof restartInstruction === 'string' && restartInstruction && typeof rawRequest === 'string') {
    turnContext.originalRequest = rawRequest;
  }

  const backgroundReport = run.task && run.capability
    ? await hooks.backgroundReportInstructions(session, run.capability)
    : '';
  const systemPrompt = [hooks.instructions(run.task), backgroundReport].filter(Boolean).join('\n\n');
  const userPrompt = Object.keys(turnContext).length > 0
    ? `CloudCLI run context (data):\n${JSON.stringify(turnContext)}\n\n${request}`
    : request;

  return {
    isAssistant: true,
    request,
    userPrompt,
    systemPrompt: systemPrompt || undefined,
    tools: names.map((name) => 'mcp__cloudcli_assistant__' + name),
    endpoint: getAssistantMcpEndpointUrl(),
    token: run.capability,
  };
}

/**
 * Updates the `cwd` header of a Pi assistant session file so workspace migration retains history.
 * Used by `assistant-directory.service.ts`.
 */
export async function relocatePiAssistantThread(providerSessionId: string, directory: string): Promise<boolean> {
  const filePath = await findPiSessionFileByNativeId(providerSessionId);
  if (!filePath) return false;
  return relocatePiSessionFileCwd(filePath, directory);
}
