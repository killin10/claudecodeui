import { registerAssistantProviderHooks } from '@/modules/providers/index.js';
import { registerAssistantRestartResumer } from '@/modules/session-control/index.js';

import { assistantStrings } from './agent-i18n.js';
import { handleAssistantMcpJsonRpc } from './agent-mcp.js';
import { assistantInstructions, backgroundReportInstructions } from './agent-report.js';
import { resumeAssistantRun, runAssistantChat } from './agent-session.js';

export { agentRouter } from './agent.routes.js';
export { agentMcpRouter, handleAssistantMcpJsonRpc } from './agent-mcp.js';
export { agentWorker } from './agent-worker.js';
export { resumeAssistantRun, runAssistantChat } from './agent-session.js';
export { assistantInstructions, backgroundReportInstructions } from './agent-report.js';
export { assistantStrings } from './agent-i18n.js';

/**
 * Registers all personal-agent provider and restart hooks in one call.
 * Used by `server/index.ts` to keep composition-root wiring concise.
 */
export function registerPersonalAgentRuntime(): void {
  registerAssistantProviderHooks({
    handleMcp: handleAssistantMcpJsonRpc,
    runChat: runAssistantChat,
    instructions: assistantInstructions,
    backgroundReportInstructions,
    strings: assistantStrings,
  });
  registerAssistantRestartResumer(resumeAssistantRun);
}
