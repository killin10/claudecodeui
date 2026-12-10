import {
  callAssistantMcp,
  getAssistantProviderHooks,
  resolveActiveAssistantContext,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

type ActiveAssistantRunContext = NonNullable<ReturnType<typeof resolveActiveAssistantContext>>;

type VerifiedAssistantTools = {
  tools: AnyRecord[];
  toolNames: string[];
};

type ParsedAssistantTurnContext = {
  request: string;
  turnContext: Record<string, unknown>;
  restarting: boolean;
};

type TurnScopedAssistantPreflight = {
  run: ActiveAssistantRunContext;
  capability: string;
  tools: AnyRecord[];
  toolNames: string[];
  request: string;
  turnContext: Record<string, unknown>;
  restarting: boolean;
  roleInstructions: string;
};

/**
 * Probes the scoped assistant MCP `tools/list` endpoint and verifies that every
 * tool required for `task` is advertised before launching a provider turn.
 * Used by Antigravity, Pi, Codex, and OpenCode assistant adapters.
 */
export async function verifyAssistantMcpTools(input: {
  capability: string;
  owner: number;
  task: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<VerifiedAssistantTools> {
  const hooks = getAssistantProviderHooks();
  const listed = await callAssistantMcp(input.capability, 'tools/list', {}, {
    owner: input.owner,
    signal: input.signal,
    timeoutMs: input.timeoutMs,
  });
  const tools = Array.isArray(listed.tools) ? (listed.tools as AnyRecord[]) : [];
  const toolNames = tools
    .map((tool) => readObjectRecord(tool)?.name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  const available = new Set(toolNames);
  if (!hooks.requiredTools(input.task).every((name) => available.has(name))) {
    throw new Error(hooks.strings(input.owner).toolsOffline);
  }
  return { tools, toolNames };
}

/**
 * Parses a serialized `AgentRunInput` JSON payload into the effective user
 * request and remaining structured turn context, preserving `originalRequest`
 * when a restart instruction replaces the prompt.
 * Used by turn-scoped assistant adapters (`antigravity-assistant.provider.ts`, `pi-assistant.provider.ts`).
 */
export function parseAssistantTurnContext(rawContext: string): ParsedAssistantTurnContext {
  const parsed = readObjectRecord(JSON.parse(rawContext));
  if (!parsed) {
    throw new Error('Assistant turn context must be a JSON object.');
  }
  const { request: rawRequest, restartInstruction, ...turnContext } = parsed;
  const restarting = typeof restartInstruction === 'string' && restartInstruction.length > 0;
  const request = restarting ? restartInstruction : rawRequest;
  if (typeof request !== 'string') {
    throw new Error('Assistant turn has no user request.');
  }
  if (restarting && typeof rawRequest === 'string') {
    turnContext.originalRequest = rawRequest;
  }
  return { request, turnContext, restarting };
}

/**
 * Assembles the role instructions and optional background task reporting
 * instructions for an assistant turn.
 * Used by Antigravity, Pi, Codex, and OpenCode assistant adapters.
 */
export async function buildAssistantRoleInstructions(input: {
  task: string;
  sessionId: string;
  reportToken?: string | null;
  separator?: string;
}): Promise<string> {
  const hooks = getAssistantProviderHooks();
  const backgroundReport = input.task && input.reportToken
    ? await hooks.backgroundReportInstructions(input.sessionId, input.reportToken)
    : '';
  return [hooks.instructions(input.task), backgroundReport].filter(Boolean).join(input.separator ?? '\n\n');
}

/**
 * Runs the shared preflight for turn-scoped assistant providers (Antigravity and Pi):
 * authorizes the active assistant run, verifies required MCP tools via `tools/list`,
 * parses and validates the turn context, and builds role instructions.
 * Returns `null` when the submission does not belong to an assistant workspace/session.
 * Used by `antigravity-assistant.provider.ts` and `pi-assistant.provider.ts`.
 */
export async function preflightTurnScopedAssistantRun(
  cwd: string,
  sessionId: string,
  options: { timeoutMs?: number } = {},
): Promise<TurnScopedAssistantPreflight | null> {
  const run = resolveActiveAssistantContext(cwd, sessionId, true);
  if (!run) return null;

  const hooks = getAssistantProviderHooks();
  if (!run.capability || !run.context) {
    throw new Error(hooks.strings(run.owner).taskToolsDenied);
  }

  const { tools, toolNames } = await verifyAssistantMcpTools({
    capability: run.capability,
    owner: run.owner,
    task: run.task,
    timeoutMs: options.timeoutMs,
  });
  const { request, turnContext, restarting } = parseAssistantTurnContext(run.context);
  const roleInstructions = await buildAssistantRoleInstructions({
    task: run.task,
    sessionId,
    reportToken: run.reportToken || run.capability,
  });

  return {
    run,
    capability: run.capability,
    tools,
    toolNames,
    request,
    turnContext,
    restarting,
    roleInstructions,
  };
}
