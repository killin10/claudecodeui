import { personalAgentDb } from '@/modules/database/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { AgentExecution } from '@/shared/index.js';

import { validateDigestSettings } from './agent-digest-settings.js';
import { agentWorkspace } from './agent-workspace.js';
import { openAssistantSession } from './agent-session.js';
import { agentService, bounded, command, parseExecution, parseOptionalTaskExecution } from './agent.service.js';

function runWebCommand<T>(owner: number, operation: string, body: Record<string, unknown>, apply: () => T): T {
  return command(owner, 'web:' + bounded(body.requestId, 'requestId', 128), [operation, body], apply);
}

function resolveAssistantModelWorkspace(owner: number, explicitPath?: string): string | undefined {
  const candidate = explicitPath?.trim() || personalAgentDb.getWorkspacePath(owner)?.trim();
  return candidate || undefined;
}

/** Validates executor selection, persists settings idempotently, and syncs workspace markdown files. Used by `agent.routes.ts`. */
export async function saveValidatedSettings(
  owner: number,
  body: Record<string, unknown>,
) {
  // An identity-only edit must not depend on the availability of an executor or reopen its session.
  if ('name' in body && Object.keys(body).every(key => key === 'name' || key === 'requestId')) {
    const saved = runWebCommand(owner, 'settings.save', body, () => agentService.saveSettings(owner, body));
    broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_settings_changed', executionChanged: false }), owner);
    return saved;
  }
  const previous = agentService.settings(owner);
  const selection = parseExecution(body, previous);
  const workspacePath = resolveAssistantModelWorkspace(owner);
  await sessionControlService.validateModel(
    selection.provider,
    workspacePath,
    selection.model || undefined,
    selection.effort,
  );
  const taskExecution = parseOptionalTaskExecution(body.taskExecution, previous.taskExecution ?? null, selection);
  if (body.taskExecution !== undefined && taskExecution !== null) {
    await sessionControlService.validateModel(
      taskExecution.provider,
      workspacePath,
      taskExecution.model || undefined,
      taskExecution.effort,
    );
  }
  const digest = await validateDigestSettings(body.digest, previous.digest, workspacePath);
  const saved = runWebCommand(owner, 'settings.save', body, () =>
    agentService.saveSettings(owner, body, selection, taskExecution, digest),
  );
  void agentWorkspace.syncSettings(owner).catch((error) => {
    console.warn('[Assistant] Could not sync settings markdown files:', error);
  });
  broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_settings_changed' }), owner);
  return saved;
}

/** Resolves task directory/model overrides and executes an idempotent task state command. Used by `agent.routes.ts`. */
export async function executeTaskCommand(
  owner: number,
  taskId: string,
  body: Record<string, unknown>,
) {
  let input: Record<string, unknown> = body;
  if (input.action === 'directory') {
    input = { ...input, cwd: input.cwd === '' ? '' : await agentWorkspace.resolveDirectory(input.cwd, false) };
  }
  let validatedExecution: AgentExecution | undefined;
  if (['model', 'execution'].includes(String(body.action))) {
    const task = agentService.task(owner, taskId);
    const selection = parseExecution(body, task);
    const model = await sessionControlService.validateModel(
      selection.provider,
      resolveAssistantModelWorkspace(owner, task.cwd),
      selection.model || undefined,
      selection.effort,
    );
    validatedExecution = { ...selection, model };
  }
  return runWebCommand(owner, `task.command:${taskId}`, body, () =>
    agentService.change(owner, taskId, input, validatedExecution),
  );
}

/** Loads available models for the owner's chosen or default assistant executor. Used by `agent.routes.ts`. */
export async function listAssistantModels(owner: number, requestedProvider: unknown, workspacePath?: string) {
  const { provider } = parseExecution(
    { provider: requestedProvider },
    agentService.settings(owner),
  );
  return providerModelsService.getProviderModels(provider, resolveAssistantModelWorkspace(owner, workspacePath));
}

/** Opens the owner's active assistant session together with its workspace session summary. Used by `agent.routes.ts`. */
export async function openAssistantSessionWithDetails(owner: number) {
  const session = await openAssistantSession(owner);
  const details = sessionsService.getSessionDetailsById(session.sessionId);
  return { ...session, details };
}
