import {
  callAssistantMcp,
  getAssistantMcpEndpointUrl,
  getAssistantProviderHooks,
  resolveActiveAssistantContext,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import type { AcpTurnBinding } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

/** Supplies the AGY runtime with this submission's verified tools and context, independent of browser options. */
export async function bindAntigravityAssistantTurn(cwd: string, sessionId: string): Promise<AcpTurnBinding | undefined> {
  const run = resolveActiveAssistantContext(cwd, sessionId, true);
  if (!run) return undefined;
  const hooks = getAssistantProviderHooks();
  const strings = hooks.strings(run.owner);
  if (!run.capability || !run.context) throw new Error(strings.taskToolsDenied);

  // Verify the scoped assistant MCP endpoint exposes the role's required tools before spawning agy.
  const listed = await callAssistantMcp(run.capability, 'tools/list', {}, {
    owner: run.owner,
    timeoutMs: 5_000,
  });
  const available = new Set(
    Array.isArray(listed.tools)
      ? listed.tools.map((tool: unknown) => readObjectRecord(tool)?.name)
      : [],
  );
  if (!hooks.requiredTools(run.task).every((name) => available.has(name))) {
    throw new Error(strings.toolsOffline);
  }

  const { request, restartInstruction, ...context } = JSON.parse(run.context);
  if (typeof request !== 'string') throw new Error('Assistant turn has no user request.');
  const restarting = typeof restartInstruction === 'string' && restartInstruction.length > 0;
  if (restarting) context.originalRequest = request;

  const reportToken = run.reportToken || run.capability;
  const backgroundReport = run.task && reportToken
    ? await hooks.backgroundReportInstructions(sessionId, reportToken)
    : '';
  const roleInstructions = [hooks.instructions(run.task), backgroundReport].filter(Boolean).join('\n\n');

  const trustedTools = Array.from(available).filter((name): name is string => typeof name === 'string' && name.length > 0);

  return {
    mcpServers: [{
      type: 'http',
      name: 'cloudcli_assistant',
      url: getAssistantMcpEndpointUrl(),
      headers: [{ name: 'Authorization', value: `Bearer ${run.capability}` }],
    }],
    promptPrefix: [
      { type: 'text', text: roleInstructions },
      { type: 'text', text: `CloudCLI run context (data):\n${JSON.stringify(context)}` },
    ],
    request: restarting ? restartInstruction : request,
    trustedTools,
  };
}
