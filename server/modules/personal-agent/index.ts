import { registerAssistantNotificationTitleResolver } from '@/modules/notifications/index.js';
import { registerAssistantProviderHooks } from '@/modules/providers/index.js';
import { registerAssistantRestartResumer } from '@/modules/session-control/index.js';

import { assistantStrings } from './agent-i18n.js';
import { handleAssistantMcpJsonRpc, requiredAssistantTools } from './agent-mcp.js';
import { assistantInstructions, backgroundReportInstructions } from './agent-report.js';
import { assistantNotificationTitle, resumeAssistantRun, runAssistantChat } from './agent-session.js';
import {
  getAssistantMcpEndpointUrl,
  registerPersonalAgentRuntimeInterceptor,
  resolvePersonalAgentActiveContext,
} from './assistant-runtime-interceptor.js';

// agentRouter, agentMcpRouter, agentWorker, ASSISTANT_MCP_ENDPOINT_PATH: used by `server/fork-bootstrap.ts` to mount routes and run the background worker.
export { agentRouter } from './agent.routes.js';
export { agentMcpRouter } from './agent-mcp.routes.js';
export { agentWorker } from './agent-worker.js';
export { ASSISTANT_MCP_ENDPOINT_PATH } from './assistant-runtime-interceptor.js';

/**
 * Registers all personal-agent runtime interceptors, provider hooks, and restart hooks in one call.
 * Used by `server/fork-bootstrap.ts` and integration tests to keep composition-root wiring concise.
 */
export function registerPersonalAgentRuntime(): void {
  registerPersonalAgentRuntimeInterceptor(runAssistantChat);
  registerAssistantProviderHooks({
    handleMcp: handleAssistantMcpJsonRpc,
    getMcpEndpointUrl: getAssistantMcpEndpointUrl,
    resolveActiveContext: resolvePersonalAgentActiveContext,
    instructions: assistantInstructions,
    backgroundReportInstructions,
    strings: assistantStrings,
    requiredTools: requiredAssistantTools,
  });
  registerAssistantRestartResumer(resumeAssistantRun);
  registerAssistantNotificationTitleResolver(assistantNotificationTitle);
}
