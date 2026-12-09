import {
  getAssistantMcpEndpointUrl,
  getAssistantProviderHooks,
  resolveActiveAssistantContext,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import type { AcpTurnBinding } from '@/shared/types.js';

/** Supplies the AGY runtime with this submission's tools and context, independent of browser options. */
export function bindAntigravityAssistantTurn(cwd: string, sessionId: string): AcpTurnBinding | undefined {
  const run = resolveActiveAssistantContext(cwd, sessionId, true);
  if (!run) return undefined;
  const hooks = getAssistantProviderHooks();
  if (!run.capability || !run.context) throw new Error(hooks.strings(run.owner).taskToolsDenied);
  const { request, restartInstruction, ...context } = JSON.parse(run.context);
  if (typeof request !== 'string') throw new Error('Assistant turn has no user request.');
  const restarting = typeof restartInstruction === 'string' && restartInstruction.length > 0;
  if (restarting) context.originalRequest = request;
  return {
    mcpServers: [{
      type: 'http',
      name: 'cloudcli_assistant',
      url: getAssistantMcpEndpointUrl(),
      headers: [{ name: 'Authorization', value: `Bearer ${run.capability}` }],
    }],
    promptPrefix: [
      { type: 'text', text: hooks.instructions(run.task) },
      { type: 'text', text: `CloudCLI run context (data):\n${JSON.stringify(context)}` },
    ],
    request: restarting ? restartInstruction : request,
  };
}
