import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';

import { agentWorkspace } from './agent-workspace.js';
import { openAssistantSession } from './agent-session.js';
import { agentService, bounded, command, parseExecution } from './agent.service.js';

function runWebCommand<T>(owner: number, path: string, body: Record<string, unknown>, apply: () => T): T {
  return command(owner, 'web:' + bounded(body.requestId, 'requestId', 128), [path, body], apply);
}

/** Validates executor selection, persists settings idempotently, and syncs workspace markdown files. */
export async function saveValidatedSettings(
  owner: number,
  requestPath: string,
  body: Record<string, unknown>,
) {
  const selection = parseExecution(body, agentService.settings(owner));
  await sessionControlService.validateModel(
    selection.provider,
    undefined,
    selection.model || undefined,
    selection.effort,
  );
  const saved = runWebCommand(owner, requestPath, body, () =>
    agentService.saveSettings(owner, { ...body, ...selection }),
  );
  void agentWorkspace.syncSettings(owner).catch((error) => {
    console.warn('[Assistant] Could not sync settings markdown files:', error);
  });
  broadcastToConnectedClients(JSON.stringify({ kind: 'assistant_settings_changed' }), owner);
  return saved;
}

/** Resolves task directory/model overrides and executes an idempotent task state command. */
export async function executeTaskCommand(
  owner: number,
  taskId: string,
  requestPath: string,
  body: Record<string, unknown>,
) {
  let input: Record<string, unknown> = body;
  if (input.action === 'directory') {
    input = { ...input, cwd: input.cwd === '' ? '' : await agentWorkspace.resolveDirectory(input.cwd, false) };
  }
  if (['model', 'execution'].includes(String(body.action))) {
    const selection = parseExecution(body, agentService.task(owner, taskId));
    const model = await sessionControlService.validateModel(
      selection.provider,
      undefined,
      selection.model || undefined,
      selection.effort,
    );
    input = { ...input, ...selection, model };
  }
  return runWebCommand(owner, requestPath, body, () => agentService.change(owner, taskId, input));
}

/** Loads available models for the owner's chosen or default assistant executor. */
export async function listAssistantModels(owner: number, requestedProvider: unknown) {
  const { provider } = parseExecution(
    { provider: requestedProvider },
    agentService.settings(owner),
  );
  return providerModelsService.getProviderModels(provider);
}

/** Opens the owner's active assistant session together with its workspace session summary. */
export async function openAssistantSessionWithDetails(owner: number) {
  const binding = await openAssistantSession(owner);
  const details = sessionsService.getSessionDetailsById(binding.sessionId);
  return { ...binding, details };
}
