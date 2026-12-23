import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { rozSession, getConnection, sessionControlDb, sessionExtensionsDb, sessionsDb, userPreferencesDb } from '@/modules/database/index.js';
import { providerCapabilitiesService, providerModelsService, providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import {
  AUTOMATION_PERMISSION_MODE_MAP,
  cursor,
  enumField,
  fields,
  fingerprint,
  invalid,
  isOwnerScopedProvider,
  LLM_PROVIDERS,
  pageSize,
  readCursor,
  stringField,
} from '@/shared/index.js';
import type { LLMProvider, ProviderModelsDefinition, SessionSubmission } from '@/shared/index.js';

import { peekReceipt, runWithReceipt } from './idempotency.js';

type SubmissionAcknowledgement = Pick<SessionSubmission, 'submissionId' | 'sessionId' | 'state' | 'createdAt'>;

const NATIVE_MODES = new Set(Object.values(AUTOMATION_PERMISSION_MODE_MAP));
let lastSubmissionTimestampMs = 0;

/** Strictly monotonic UTC timestamp so `ORDER BY created_at, id` preserves FIFO across same-ms enqueues. */
function nextSubmissionTimestamp(): string {
  const now = Date.now();
  lastSubmissionTimestampMs = now > lastSubmissionTimestampMs ? now : lastSubmissionTimestampMs + 1;
  return new Date(lastSubmissionTimestampMs).toISOString();
}

function resolveNativeMode(mode: string): string | undefined {
  if (Object.hasOwn(AUTOMATION_PERMISSION_MODE_MAP, mode)) return AUTOMATION_PERMISSION_MODE_MAP[mode];
  if (NATIVE_MODES.has(mode)) return mode;
  return undefined;
}

function session(id: string) {
  return sessionsDb.getSessionById(id) ?? invalid('Session not found.', 'SESSION_NOT_FOUND', 404);
}

function visibleSession(id: string, userId: number, options: { allowRoz?: boolean } = {}) {
  const row = session(id);
  if (!sessionsDb.canAccessSession(id, userId) || (!options.allowRoz && rozSession(id))) {
    invalid('Session not found.', 'SESSION_NOT_FOUND', 404);
  }
  return row;
}

const LEGACY_CLI_DEFAULT_SENTINELS = new Set(['acp-default', 'pi-default']);

async function validatedModel(
  provider: LLMProvider, projectPath: string | undefined, requested?: string | null, effort?: string,
  // Roz can supply the same execution snapshot it just used for model/effort inheritance.
  snapshot?: ProviderModelsDefinition,
) {
  const capabilities = providerCapabilitiesService.getProviderCapabilities(provider);
  const catalog = snapshot ?? await providerModelsService.getProviderModels(provider, projectPath, 'execution');
  const allowsCliDefault = Boolean(capabilities.catalogPolicy?.allowsCliDefault);
  const trimmedRequested = typeof requested === 'string' ? requested.trim() : requested;
  const cliDefaultOption = catalog.OPTIONS.find((entry) => entry.isCliDefault);

  if (allowsCliDefault && (trimmedRequested === '' || trimmedRequested === null)) {
    if (cliDefaultOption) {
      if (effort && effort !== 'default' && !cliDefaultOption.effort?.values.some((level) => level.value === effort)) {
        invalid(`Model ${cliDefaultOption.value} does not support effort ${effort}.`, 'INVALID_EFFORT');
      }
      return cliDefaultOption.value;
    }
    if (effort && effort !== 'default' && !capabilities.effortLevels.includes(effort)) {
      invalid(`Model default does not support effort ${effort}.`, 'INVALID_EFFORT');
    }
    return '';
  }

  const model = trimmedRequested ?? catalog.DEFAULT;
  const option = catalog.OPTIONS.find((entry) => entry.value === model);
  if (!option) {
    if (allowsCliDefault && LEGACY_CLI_DEFAULT_SENTINELS.has(model)) {
      if (effort && effort !== 'default' && !capabilities.effortLevels.includes(effort)) {
        invalid(`Model ${model} does not support effort ${effort}.`, 'INVALID_EFFORT');
      }
      return model;
    }
    return invalid('Model is not in the provider catalog.', 'INVALID_MODEL');
  }
  if (effort && effort !== 'default' && !option.effort?.values.some((level) => level.value === effort)) {
    invalid(`Model ${model} does not support effort ${effort}.`, 'INVALID_EFFORT');
  }
  return model;
}

function permission(userId: number, provider: LLMProvider, id?: string, preferences = userPreferencesDb.getPreferences(userId)): string {
  const stored = id ? sessionsDb.getPermissionMode(id) : null;
  const configuredDefault = preferences[`${provider}DefaultMode`];
  const defaultMode = typeof configuredDefault === 'string' && configuredDefault.trim() ? configuredDefault.trim() : null;
  const settings = preferences[`${provider}Permissions`] as {
    permissionMode?: string;
  } | undefined;
  return stored ?? defaultMode ?? settings?.permissionMode ?? 'default';
}

function validateSessionReplay(response: unknown) {
  const record = response as { deleted?: boolean; sessionId?: string };
  if (record.deleted) {
    invalid(`Original session ${record.sessionId} was permanently deleted; this token cannot recreate it.`, 'RESOURCE_DELETED', 410);
  }
}

function receipt<T>(userId: number, operation: string, token: string | undefined, input: unknown, execute: () => T): T {
  return runWithReceipt({
    userId,
    operation,
    token,
    input,
    execute,
    validateReplay: validateSessionReplay,
  });
}

async function busyIds(): Promise<Set<string>> {
  return new Set((await sessionsService.listRunningSessions()).map((row) => row.sessionId));
}

function permissionOption(nativeMode: string) {
  return Object.keys(AUTOMATION_PERMISSION_MODE_MAP).find(
    (key) => AUTOMATION_PERMISSION_MODE_MAP[key] === nativeMode,
  );
}

function describe(id: string, userId: number, running: Set<string>, row = session(id), preferences = userPreferencesDb.getPreferences(userId)) {
  const nativeMode = permission(userId, row.provider as LLMProvider, id, preferences);
  return {
    sessionId: id, providerSessionId: row.provider_session_id, provider: row.provider,
    title: row.custom_name, projectPath: row.project_path, model: row.model, effort: row.effort,
    permissionMode: permissionOption(nativeMode) ?? 'default',
    archiveState: row.isArchived ? 'archived' : 'active',
    executionState: running.has(id) ? 'running' : 'idle',
    pendingSubmissions: sessionControlDb.pending(id), createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** Session management shared by API routes; execution always uses the chat gateway. */
export const sessionControlService = {
  validateModel: validatedModel,
  async list(userId: number, input: Record<string, unknown>) {
    const filter = {
      provider: input.provider === undefined ? undefined : enumField(input.provider, 'provider', LLM_PROVIDERS),
      projectPath: stringField(input.projectPath, 'projectPath'),
      search: stringField(input.search, 'search'),
      archiveState: enumField(input.archiveState, 'archiveState', ['active', 'archived', 'all'], 'active'),
      executionState: input.executionState === undefined ? undefined : enumField(input.executionState, 'executionState', ['running', 'idle']),
    };
    const scope = fingerprint(filter);
    const position = readCursor(input.startingToken, scope);
    if (position && (position.length !== 2 || !position.every((part) => typeof part === 'string'))) {
      invalid('Invalid starting-token.');
    }
    const running = await busyIds();
    const limit = pageSize(input.maxItems);
    // Idle is filtered in SQL too, using the live snapshot rather than filtering one page afterwards.
    const rows = sessionControlDb.listSessions({ ...filter, userId, runningIds: filter.executionState === 'running' ? [...running] : undefined,
      idleIds: filter.executionState === 'idle' ? [...running] : undefined,
      cursor: (position ?? undefined) as [
        string,
        string
      ] | undefined, limit: limit + 1 });
    const preferences = userPreferencesDb.getPreferences(userId);
    const items = rows.slice(0, limit).map((row) => describe(row.session_id, userId, running, row, preferences));
    const last = rows[limit - 1];
    return { items, nextToken: rows.length > limit ? cursor(scope, [last.updated_at ?? last.created_at ?? '1970-01-01T00:00:00.000Z', last.session_id]) : null };
  },
  async show(userId: number, id: string) {
    visibleSession(id, userId);
    return { ...describe(id, userId, await busyIds()), digestExcluded: sessionExtensionsDb.getDigestExcluded(id) === true };
  },
  async create(userId: number, input: Record<string, unknown>, beforeAnnouncement?: (sessionId:string) => void) {
    const provider = enumField(input.provider, 'provider', LLM_PROVIDERS);
    const projectPath = stringField(input.projectPath, 'projectPath', true)!;
    if (!path.isAbsolute(projectPath)) {
      invalid('projectPath must be absolute on the server.');
    }
    const title = stringField(input.title, 'title');
    const requestedModel = stringField(input.model, 'model');
    const effort = stringField(input.effort, 'effort')?.trim();
    const allowedModes = [...new Set([...Object.keys(AUTOMATION_PERMISSION_MODE_MAP), ...NATIVE_MODES])];
    const mode = input.permissionMode === undefined ? undefined : enumField(input.permissionMode, 'permissionMode', allowedModes);
    const token = stringField(input.clientToken, 'clientToken');
    if (input.digestExcluded !== undefined && typeof input.digestExcluded !== 'boolean') invalid('digestExcluded must be boolean.');
    const request = { ...(input.digestExcluded === true ? {digestExcluded:true} : {}), provider, projectPath: path.resolve(projectPath), title, model: requestedModel, effort, permissionMode: mode ? permissionOption(resolveNativeMode(mode)!) : undefined };
    // Check receipts before filesystem/catalog probes: retries must retain the original result even after deletion.
    const replayed = peekReceipt<ReturnType<typeof describe>>({
      userId,
      operation: 'create',
      token,
      input: request,
      validateReplay: validateSessionReplay,
    });
    if (replayed) {
      return replayed;
    }
    if (!(await fs.stat(projectPath).catch(() => null))?.isDirectory()) {
      invalid('projectPath is not an existing directory.');
    }
    if (!providerRuntimeService.hasRuntime(provider)) {
      invalid('Provider runtime is unavailable.');
    }
    const model = await validatedModel(provider, projectPath, requestedModel, effort);
    const nativeMode = mode ? resolveNativeMode(mode)! : permission(userId, provider);
    if (!providerCapabilitiesService.getProviderCapabilities(provider).permissionModes.includes(nativeMode)) {
      invalid('Permission mode is not supported by the provider.');
    }
    const result = receipt(userId, 'create', token, request, () => getConnection().transaction(() => {
      const created = sessionsService.createAppSession(provider, request.projectPath, title ?? 'New session', id => {
        if (isOwnerScopedProvider(provider)) sessionsDb.assignOwner(id, userId);
        if (request.digestExcluded) sessionExtensionsDb.setDigestExcluded(id,true);
        beforeAnnouncement?.(id);
      });
      if (title) {
        sessionsService.renameSessionById(created.sessionId, title);
      }
      providerModelsService.setSessionModel(provider, created.sessionId, model);
      if (effort) providerModelsService.setSessionEffort(provider, created.sessionId, effort);
      sessionsDb.setSessionPermissionMode(created.sessionId, nativeMode);
      return { ...describe(created.sessionId, userId, new Set()), digestExcluded: request.digestExcluded === true };
    })());
    void broadcastSessionUpserted(result.sessionId).catch((error) => console.error('[SessionControl] Broadcast failed', error));
    return result;
  },
  async send(userId: number, id: string, input: Record<string, unknown>) {
    const content = stringField(input.message, 'message', true)!;
    if (content.length > 1000000) {
      invalid('Message exceeds 1,000,000 characters.');
    }
    const ifBusy = enumField(input.ifBusy, 'ifBusy', ['queue', 'reject'], 'queue');
    const token = stringField(input.clientToken, 'clientToken');
    const effort = stringField(input.effort, 'effort')?.trim();
    const request = { sessionId: id, content, ifBusy, effort };
    // Check receipts before session visibility so retries after permanent deletion return 410 RESOURCE_DELETED.
    const replayed = peekReceipt<SubmissionAcknowledgement>({
      userId,
      operation: 'send',
      token,
      input: request,
      validateReplay: validateSessionReplay,
    });
    if (replayed) {
      return replayed;
    }
    visibleSession(id, userId);
    let model: string | undefined;
    if (effort) {
      const row = session(id);
      const provider = row.provider as LLMProvider;
      const current = row.model ?? (await providerModelsService.resolveSessionModel(provider, { sessionId: id })).model;
      model = await validatedModel(provider, row.project_path ?? undefined, current, effort);
    }
    const running = await busyIds();
    if (chatRunRegistry.isMutationReserved(id)) {
      invalid('Session is being modified.', 'SESSION_BUSY', 409);
    }
    return receipt(userId, 'send', token, request, () => {
      const row = session(id);
      if (row.isArchived) {
        invalid('Restore the archived session before sending.', 'SESSION_ARCHIVED', 409);
      }
      if (ifBusy === 'reject' && (running.has(id) || chatRunRegistry.isProcessing(id) || sessionControlDb.pending(id) || sessionControlDb.hasOtherPending(id))) {
        invalid('Session is busy.', 'SESSION_BUSY', 409);
      }
      return this.enqueue(userId, id, content, { model, effort });
    });
  },
  /** Scheduler calls this inside its SQLite transaction; options are validated before storing a task. */
  /**
   * `recordResult: false` (schedules) keeps only the submission's state and
   * error; the reply stays in the session transcript instead of a second copy.
   */
  enqueue(
    userId: number,
    id: string,
    content: string,
    overrides: {
      model?: string | null;
      effort?: string;
      permissionMode?: string | null;
      recordResult?: boolean;
      allowRoz?: boolean;
      unattended?: boolean;
    } = {},
  ): SubmissionAcknowledgement {
    const row = visibleSession(id, userId, { allowRoz: overrides.allowRoz });
    if (row.isArchived) invalid('Restore the archived session before sending.', 'SESSION_ARCHIVED', 409);
    if (chatRunRegistry.isMutationReserved(id)) invalid('Session is being modified.', 'SESSION_BUSY', 409);
    const now = nextSubmissionTimestamp();
    const model = overrides.model ?? row.model;
    const effort = overrides.effort ?? (model === row.model ? row.effort : null);
    const mode = overrides.permissionMode ? resolveNativeMode(overrides.permissionMode) : permission(userId, row.provider as LLMProvider, id);
    if (!mode) invalid('Unsupported permission mode.');
    const submission: SessionSubmission = {
      submissionId: randomUUID(), sessionId: id, userId, content,
      options: {
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        permissionMode: mode,
        ...(overrides.recordResult === false ? { recordResult: false } : {}),
        ...(overrides.unattended ? { unattended: true } : {}),
      },
      state: 'queued', result: [], error: null, createdAt: now, updatedAt: now,
    };
    sessionControlDb.insert(submission);
    return { submissionId: submission.submissionId, sessionId: id, state: submission.state, createdAt: now };
  },
  /** Schedule configuration validates overrides without changing the target session's own settings. */
  async validateOverrides(userId: number, id: string, model: string | null, permissionMode: string | null) {
    const row = visibleSession(id, userId);
    if (row.isArchived) invalid('Restore the archived session first.', 'SESSION_ARCHIVED', 409);
    const provider = row.provider as LLMProvider;
    const nativeMode = permissionMode ? resolveNativeMode(permissionMode) : undefined;
    if (permissionMode && (!nativeMode || !providerCapabilitiesService.getProviderCapabilities(provider).permissionModes.includes(nativeMode))) {
      invalid('Permission mode is not supported by the provider.');
    }
    if (model) {
      await validatedModel(provider, row.project_path ?? undefined, model);
    }
  },
  /** Schedules resolves native selections before its transaction; the returned writer never broadcasts. */
  async prepareEmptySessionCopy(userId: number, id: string) {
    const source = visibleSession(id, userId);
    const provider = source.provider as LLMProvider;
    const projectPath = source.project_path;
    if (!projectPath || !(await fs.stat(projectPath).catch(() => null))?.isDirectory())
      invalid('The previous session project is unavailable.', 'PROJECT_UNAVAILABLE', 409);
    // A native session (notably OpenCode) may have recorded its variant only in provider storage.
    const selection = source.provider_session_id && (!source.model || !source.effort)
      ? await providerModelsService.resolveSessionModel(provider, { sessionId: id })
      : null;
    return () => {
      const current = visibleSession(id, userId);
      if (current.isArchived || current.provider !== provider || current.project_path !== projectPath ||
          current.provider_session_id !== source.provider_session_id || current.model !== source.model ||
          current.effort !== source.effort)
        invalid('Session changed during rotation. Retry.', 'SESSION_CHANGED', 409);

      // Use the app-session insert, not a fork or the announcing create/rename path.
      const sessionId = randomUUID();
      sessionsDb.createAppSession(sessionId, provider, projectPath, current.custom_name ?? undefined);
      if (isOwnerScopedProvider(provider)) sessionsDb.assignOwner(sessionId, userId);
      const model = current.model ?? selection?.model;
      const effort = current.effort ?? selection?.effort;
      if (model) sessionsDb.setSessionModel(sessionId, model);
      if (effort) sessionsDb.setSessionEffort(sessionId, effort);
      sessionsDb.setSessionPermissionMode(sessionId, permission(userId, provider, id));
      return sessionId;
    };
  },
  /** Session changes and schedule rotation hold the same run reservation through the archive write. */
  async withIdleSession<T>(id: string, perform: () => T | Promise<T>): Promise<T> {
    if (!chatRunRegistry.reserveMutation(id)) {
      invalid('Session is being modified.', 'SESSION_BUSY', 409);
    }
    try {
      const running = await busyIds();
      if (running.has(id) || chatRunRegistry.isProcessing(id) || sessionControlDb.pending(id) || sessionControlDb.hasOtherPending(id)) {
        invalid('Session has active work or pending messages. Stop or cancel them first.', 'SESSION_BUSY', 409);
      }
      return await perform();
    } finally {
      chatRunRegistry.releaseMutation(id);
    }
  },
  async change(userId: number, id: string, action: 'archive' | 'restore' | 'delete') {
    visibleSession(id, userId);
    if (action === 'restore') {
      const restored = sessionsService.restoreSessionById(id);
      await broadcastSessionUpserted(id);
      return restored;
    }
    return this.withIdleSession(id, () =>
      sessionsService.deleteOrArchiveSessionById(id, { force: action === 'delete', deletedFromDisk: action === 'delete' }),
    );
  },
  async messages(userId: number, id: string, input: Record<string, unknown>) {
    visibleSession(id, userId);
    const scope = fingerprint({ sessionId: id, kind: 'messages' });
    const position = readCursor(input.startingToken, scope);
    const offset = position?.[0] ?? 0;
    if (!Number.isInteger(offset) || Number(offset) < 0 || position && position.length !== 1) {
      invalid('Invalid starting-token.');
    }
    const result = await sessionsService.fetchHistory(id, { limit: pageSize(input.maxItems), offset: Number(offset) });
    return { items: result.messages, nextToken: result.hasMore ? cursor(scope, [Number(offset) + result.messages.length]) : null };
  },
  submission(userId: number, id: string, submissionId: string) {
    const row = sessionControlDb.get(submissionId, userId);
    if (!row || row.sessionId !== id) {
      invalid('Submission not found.', 'SUBMISSION_NOT_FOUND', 404);
    }
    return row;
  },
};
