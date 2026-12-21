import { rozDb } from '@/modules/database/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { RozExecution } from '@/shared/index.js';

import { validateConsolidationSettings, validateDigestSettings } from './roz-digest-settings.js';
import { rozWorkspace } from './roz-workspace.js';
import { RozError } from './roz-i18n.js';
import { openRozSession } from './roz-session.js';
import { rozService, bounded, command, parseExecution, parseOptionalTaskExecution, parseReviewExecution } from './roz.service.js';

function runWebCommand<T>(owner: number, operation: string, body: Record<string, unknown>, apply: () => T): T {
  return command(owner, 'web:' + bounded(body.requestId, 'requestId', 128), [operation, body], apply);
}

function resolveRozModelWorkspace(owner: number, explicitPath?: string): string | undefined {
  const candidate = explicitPath?.trim() || rozDb.getWorkspacePath(owner)?.trim();
  return candidate || undefined;
}

/** Validates executor selection, persists settings idempotently, and syncs workspace markdown files. Used by `roz.routes.ts`. */
export async function saveValidatedSettings(
  owner: number,
  body: Record<string, unknown>,
) {
  // Initialize outside the command transaction: rolling back validation must not orphan a new file identity.
  const previous = rozService.settings(owner);
  // Identity and Markdown edits do not require a working executor or a new session.
  const personal = ['name', 'requestId', 'contextVersion', 'instructions', 'profile', 'memory', 'consolidation'];
  if (Object.keys(body).every(key => personal.includes(key))) {
    // Revoking consent must work offline. Never write back a stale digest after async validation.
    if (body.consolidation !== undefined &&
      validateConsolidationSettings(body.consolidation, previous.consolidation, previous.digest).enabled) {
      await validateDigestSettings(undefined, previous.digest, resolveRozModelWorkspace(owner));
      if (JSON.stringify(previous.digest) !== JSON.stringify(rozService.preferences(owner).digest))
        throw new RozError('contextConflict',409);
    }
    const saved = runWebCommand(owner, 'settings.save', body, () => rozService.saveSettings(owner, body));
    broadcastToConnectedClients(JSON.stringify({ kind: 'roz_settings_changed', executionChanged: false }), owner);
    return saved;
  }
  const selection = parseExecution(body, previous);
  const workspacePath = resolveRozModelWorkspace(owner);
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
  if (body.reviewExecution != null) {
    const review = parseReviewExecution(body.reviewExecution, previous.reviewExecution ?? selection);
    await sessionControlService.validateModel(review.provider, workspacePath, review.model || undefined, review.effort);
  }
  const digest = await validateDigestSettings(body.digest, previous.digest, workspacePath);
  const saved = runWebCommand(owner, 'settings.save', body, () =>
    rozService.saveSettings(owner, body, selection, taskExecution, digest),
  );
  broadcastToConnectedClients(JSON.stringify({ kind: 'roz_settings_changed' }), owner);
  return saved;
}

/** Resolves task directory/model overrides and executes an idempotent task state command. Used by `roz.routes.ts`. */
export async function executeTaskCommand(
  owner: number,
  taskId: string,
  body: Record<string, unknown>,
) {
  let input: Record<string, unknown> = body;
  if (input.action === 'directory') {
    input = { ...input, cwd: input.cwd === '' ? '' : await rozWorkspace.resolveDirectory(input.cwd, false) };
  }
  let validatedExecution: RozExecution | undefined;
  if (['model', 'execution'].includes(String(body.action))) {
    const task = rozService.task(owner, taskId);
    const selection = parseExecution(body, task);
    const model = await sessionControlService.validateModel(
      selection.provider,
      resolveRozModelWorkspace(owner, task.cwd),
      selection.model || undefined,
      selection.effort,
    );
    validatedExecution = { ...selection, model };
  }
  return runWebCommand(owner, `task.command:${taskId}`, body, () =>
    rozService.change(owner, taskId, input, validatedExecution),
  );
}

/** Loads available models for the owner's chosen or default Roz executor. Used by `roz.routes.ts`. */
export async function listRozModels(owner: number, requestedProvider: unknown, workspacePath?: string) {
  const { provider } = parseExecution(
    { provider: requestedProvider },
    rozService.settings(owner),
  );
  return providerModelsService.getProviderModels(provider, resolveRozModelWorkspace(owner, workspacePath));
}

/** Opens the owner's active Roz session together with its workspace session summary. Used by `roz.routes.ts`. */
export async function openRozSessionWithDetails(owner: number) {
  const session = await openRozSession(owner);
  const details = sessionsService.getSessionDetailsById(session.sessionId);
  return { ...session, details };
}
