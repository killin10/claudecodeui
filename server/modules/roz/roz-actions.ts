import { rozDb } from '@/modules/database/index.js';
import { providerCapabilitiesService, providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import type { RozExecution, RozTask } from '@/shared/index.js';

import { rozChoiceAnswer } from '../../../shared/roz.js';

import { taskEvents } from './roz-events.js';
import { validateAuxiliary } from './roz-digest-settings.js';
import { cleanWorktree } from './roz-cleanup.js';
import { replacementBase } from './roz-worktree.js';
import { effectiveCwd } from './roz-paths.js';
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

/** Web and MCP edits discover models in the checkout once ready. Never fall back on a damaged record. */
export function taskModelWorkspace(owner: number, task: RozTask) {
  const state = task.worktree?.state;
  const catalogPath = state === 'ready' || state === 'invalid' ? effectiveCwd(task) : task.cwd;
  return resolveRozModelWorkspace(owner, catalogPath);
}

// The provider owns discovery, caching and in-flight deduplication. Limit only this caller's wait.
async function taskCatalog(provider: RozExecution['provider'], workspacePath?: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      providerModelsService.getProviderModels(provider, workspacePath, 'execution'),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 5000); }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** MCP creation and edits, first review handoff and Web commands resolve overrides before entering command(). */
export async function resolveTaskExecution(
  input: Record<string, unknown>, previous: RozExecution, workspacePath: string | undefined,
  purpose: 'executor' | 'reviewer' | 'managed-edit' = 'executor',
): Promise<RozExecution> {
  // Web settings reset model and effort on change; permission inheritance is shared by all callers.
  const selection = parseExecution(input, previous);
  const switched = selection.provider !== previous.provider;
  const changed = switched || selection.model !== previous.model;
  const inheritModel = switched && input.model == null && previous.model;
  const inheritEffort = changed && input.effort == null && previous.effort;
  // As before, explicit reviewer choices are validated at session allocation, not at handoff.
  const validate = purpose !== 'reviewer' && Boolean(selection.model || selection.effort);
  if (!validate && !inheritModel && !inheritEffort) return selection;

  const managed = purpose === 'managed-edit';
  const catalog = changed || managed ? await taskCatalog(selection.provider, workspacePath) : undefined;
  // A main-chat edit must not acknowledge an unverified explicit model or effort.
  if (managed && validate && !catalog) throw new Error('Executor model catalog unavailable.');
  // On lookup failure parseExecution has already cleared implicit overrides. Explicit
  // choices survive and still undergo normal validation when the runtime starts.
  if (changed && !catalog) return selection;
  if (catalog) {
    if (inheritModel && catalog.OPTIONS.some(option => option.value === previous.model)) {
      selection.model = previous.model;
    }
    if (inheritEffort && providerCapabilitiesService.getProviderCapabilities(selection.provider).supportsEffort) {
      const option = catalog.OPTIONS.find(entry => entry.value === (selection.model || catalog.DEFAULT));
      // Native variants (notably OpenCode) need not be in the generic custom-model levels.
      if (option?.effort?.values.some(level => level.value === previous.effort)) selection.effort = previous.effort;
    }
  }

  // Do not materialize the default: an empty selection must follow the runtime's current default.
  if (validate) {
    await sessionControlService.validateModel(
      selection.provider, workspacePath, selection.model || undefined, selection.effort, catalog,
    );
  }
  return selection;
}

/** Validates executor selection, persists settings idempotently, and syncs workspace markdown files. Used by `roz.routes.ts`. */
export async function saveValidatedSettings(
  owner: number,
  body: Record<string, unknown>,
) {
  // Initialize outside the command transaction: rolling back validation must not orphan a new file identity.
  const previous = rozService.settings(owner);
  // Auxiliary edits and consent changes don't require a working interactive executor.
  const personal = ['name', 'requestId', 'contextVersion', 'instructions', 'profile', 'memory',
    'consolidation', 'digest', 'auxiliary'];
  const executionChanged = Object.keys(body).some(key => !personal.includes(key));
  const workspacePath = resolveRozModelWorkspace(owner);
  let selection: RozExecution | undefined;
  let taskExecution: RozExecution | null | undefined;
  if (executionChanged) {
    selection = parseExecution(body, previous);
    await sessionControlService.validateModel(
      selection.provider,
      workspacePath,
      selection.model || undefined,
      selection.effort,
    );
    taskExecution = parseOptionalTaskExecution(body.taskExecution, previous.taskExecution ?? null, selection);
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
  }
  // Disabling either schedule must still work offline. The service checks both merged flags at commit.
  const schedules = ['digest', 'consolidation'] as const;
  const enabling = schedules.some(key => {
    const patch = body[key];
    return patch && typeof patch === 'object' && ('enabled' in patch ? patch.enabled === true : previous[key]?.enabled);
  });
  const auxiliary = body.auxiliary !== undefined || enabling
    ? await validateAuxiliary(body.auxiliary, previous.auxiliary, workspacePath)
    : undefined;
  const saved = runWebCommand(owner, 'settings.save', body, () => {
    if (auxiliary) {
      const current = rozService.preferences(owner);
      // A concurrent opt-out wins. Unrelated schedules never invalidate one another.
      if (JSON.stringify(previous.auxiliary) !== JSON.stringify(current.auxiliary) ||
        schedules.some(key => body[key] !== undefined && previous[key]?.enabled !== current[key]?.enabled))
        throw new RozError('contextConflict', 409);
    }
    return rozService.saveSettings(owner, body, selection, taskExecution, auxiliary);
  });
  broadcastToConnectedClients(JSON.stringify({ kind: 'roz_settings_changed', executionChanged }), owner);
  return saved;
}

// Re-read exactly the same projection the card showed, inside the command receipt transaction.
function replyFromCard(owner: number, taskId: string, input: Record<string, unknown>) {
  const approve = input.action === 'approve_draft';
  const fields = ['action', 'requestId', 'revision', 'questionId', ...(approve ? ['approve', 'body'] : ['selectedIds', 'text'])];
  if (Object.keys(input).some(key => !fields.includes(key)) || (approve && input.approve !== true)) {
    throw new RozError('invalidResult');
  }
  const item = rozDb.getTaskForDisplay(owner, taskId);
  if (!item) throw new RozError('taskMissing', 404);
  const { questionEvent, questionId, revision } = item;
  if (!questionEvent || !questionId || questionId !== input.questionId || revision !== input.revision)
    throw new RozError('taskChanged', 409);
  const event = taskEvents(owner, questionEvent - 1, item.originThreadId ?? null, questionEvent)[0];
  const form = event?.form;
  if (!form || event.task !== taskId || form.questionId !== questionId || form.revision !== revision ||
      (approve && form.purpose !== 'draft')) throw new RozError('taskChanged', 409);

  const raw = approve ? input.body : input.text;
  if (raw !== undefined && typeof raw !== 'string') throw new RozError('invalidResult');
  const text = bounded(raw, 'text', 2000, true);
  const ids = input.selectedIds === undefined ? [] : input.selectedIds;
  if (!Array.isArray(ids) || ids.length > (form.choices?.mode === 'multiple' ? 6 : 1) ||
      new Set(ids).size !== ids.length || ids.some(id => !form.choices?.items.some(item => item.id === id)))
    throw new RozError('invalidResult');
  const body = approve ? text || '评审通过，批准当前草稿。' : rozChoiceAnswer(form.choices, ids, text);
  rozService.reply(owner, taskId, { revision, questionId, body, ...(approve && { approve: true }) });
  return rozService.task(owner, taskId);
}

/** Resolves task directory/model overrides and executes an idempotent task state command. Used by `roz.routes.ts`. */
export async function executeTaskCommand(
  owner: number,
  taskId: string,
  body: Record<string, unknown>,
) {
  if (body.action === 'sensor') {
    return runWebCommand(owner, `task.command:${taskId}`, body, () => rozService.setSensor(owner, taskId, body));
  }
  if (body.action === 'answer_question' || body.action === 'approve_draft') {
    return runWebCommand(owner, `task.command:${taskId}`, body, () => replyFromCard(owner, taskId, body));
  }
  if (body.action === 'rotate_session') {
    return rozService.rotateSessionCommand(owner, taskId, body, 'web:' + bounded(body.requestId, 'requestId', 128));
  }
  if (body.action === 'cleanWorktree') {
    bounded(body.requestId, 'requestId', 128);
    return cleanWorktree(owner, taskId, body);
  }
  const base = body.action === 'rebuildWorktree' ? await replacementBase(owner, taskId, body) : undefined;
  let input: Record<string, unknown> = body;
  if (input.action === 'directory') {
    input = { ...input, cwd: input.cwd === '' ? '' : await rozWorkspace.resolveDirectory(input.cwd, false) };
  }
  let validatedExecution: RozExecution | undefined;
  if (['model', 'execution'].includes(String(body.action))) {
    const task = rozService.task(owner, taskId);
    validatedExecution = await resolveTaskExecution(body, task, taskModelWorkspace(owner, task));
  }
  return runWebCommand(owner, `task.command:${taskId}`, body, () =>
    rozService.change(owner, taskId, input, validatedExecution, base),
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
export async function openRozSessionWithDetails(owner: number, threadId: string | null = null) {
  const session = await openRozSession(owner,threadId);
  const details = sessionsService.getSessionDetailsById(session.sessionId);
  return { ...session, details };
}
