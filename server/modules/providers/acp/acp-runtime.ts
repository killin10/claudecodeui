import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import type { ContentBlock } from '@agentclientprotocol/sdk';

import { getConnection, getDatabasePath, sessionExtensionsDb } from '@/modules/database/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { appendFilesInputTag, normalizeAttachmentDescriptors, readBase64ImageAttachments } from '@/shared/image-attachments.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AcpTurnBinding, AnyRecord, LLMProvider, NormalizedMessage, ProviderPermissionDecision, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';
import { createCompleteMessage, createNormalizedMessage, errorMessage, notifyBestEffort } from '@/shared/utils.js';

import { AcpClient } from './acp-client.js';
import { AcpPermissions } from './acp-permissions.js';
import { AcpTranscript } from './acp-transcript.js';

type ActiveTurn = {
  client: AcpClient;
  approvals: AcpPermissions;
  nativeId: string | null;
  cancelled: boolean;
  prompt?: Promise<unknown>;
  input: AcpTurnBinding;
};

/** Configuration supplied by a concrete ACP provider adapter when constructing `AcpRuntime`. */
type AcpRuntimeOptions = {
  provider: LLMProvider;
  launch: (permissionMode?: string, bound?: boolean) => { executable: string; args: string[] };
  bindTurn?: (cwd: string, sessionId: string) => AcpTurnBinding | undefined | Promise<AcpTurnBinding | undefined>;
  save: (message: NormalizedMessage) => void;
  saveUsage?: (sessionId: string, used: number, total: number) => void;
  askSideQuestion?: IProviderRuntime['askSideQuestion'];
  beforeNativeAccess?: (id: string) => void | Promise<void>;
  defaultModelId?: string;
  effortConfigId?: string;
  resolveDefaultEffort?: (model?: string) => string | undefined | Promise<string | undefined>;
  mapPermissionMode?: (mode: string) => string;
};

const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

const MAX_FALLBACK_ACP_COSTS = 500;
const fallbackAcpSessionCostUsd = new Map<string, number>();
const legacyAcpSessionCostUsd = new Map<string, number>();
let loadedCostScopePath: string | null = null;

function getAcpCostStorePath(): string {
  return path.join(path.dirname(getDatabasePath()), 'acp-session-costs.json');
}

function isSessionExtensionsReady(): boolean {
  try {
    return Boolean(
      getConnection()
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_extensions'")
        .get(),
    );
  } catch {
    return false;
  }
}

function ensureAcpCostScopeLoaded(): void {
  const storePath = getAcpCostStorePath();
  if (loadedCostScopePath === storePath) return;
  loadedCostScopePath = storePath;
  fallbackAcpSessionCostUsd.clear();
  legacyAcpSessionCostUsd.clear();
  if (!existsSync(storePath)) return;
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as unknown;
    const dbReady = isSessionExtensionsReady();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [sessionId, cost] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) continue;
        if (dbReady) {
          // Never overwrite a cost already persisted in SQLite for this session.
          if (sessionExtensionsDb.readCostUsd(sessionId) !== undefined) continue;
          if (sessionExtensionsDb.saveCostUsd(sessionId, cost)) continue;
        }
        legacyAcpSessionCostUsd.set(sessionId, cost);
      }
    }
    if (dbReady) {
      try {
        rmSync(storePath, { force: true });
      } catch {
        // Best-effort removal of migrated legacy sidecar file.
      }
    }
  } catch {
    // Ignore corrupted legacy sidecar file.
  }
}

function recordAcpSessionCostUsd(sessionId: string, costUsd: number): void {
  ensureAcpCostScopeLoaded();
  legacyAcpSessionCostUsd.delete(sessionId);
  if (sessionExtensionsDb.saveCostUsd(sessionId, costUsd)) {
    fallbackAcpSessionCostUsd.delete(sessionId);
    return;
  }
  // Isolated unit tests without a backing `sessions` row fall back to bounded in-memory state.
  if (fallbackAcpSessionCostUsd.has(sessionId)) {
    fallbackAcpSessionCostUsd.delete(sessionId);
  } else if (fallbackAcpSessionCostUsd.size >= MAX_FALLBACK_ACP_COSTS) {
    const oldest = fallbackAcpSessionCostUsd.keys().next().value;
    if (oldest !== undefined) fallbackAcpSessionCostUsd.delete(oldest);
  }
  fallbackAcpSessionCostUsd.set(sessionId, costUsd);
}

/** Returns the latest USD cost reported via ACP `usage_update` for `sessionId`, if any. Used by `provider-token-usage.service.ts` and `antigravity.provider.ts`. */
export function getAcpSessionCostUsd(sessionId: string): number | undefined {
  ensureAcpCostScopeLoaded();
  const persisted = sessionExtensionsDb.readCostUsd(sessionId);
  if (persisted !== undefined) return persisted;
  const fallback = fallbackAcpSessionCostUsd.get(sessionId);
  if (fallback !== undefined) return fallback;
  return legacyAcpSessionCostUsd.get(sessionId);
}

/**
 * Removes any persisted or cached USD cost for `sessionId`.
 * Used by `sessions.service.ts` on context clear and permanent delete.
 */
export function clearAcpSessionCostUsd(sessionId: string): void {
  ensureAcpCostScopeLoaded();
  sessionExtensionsDb.clearCostUsd(sessionId);
  fallbackAcpSessionCostUsd.delete(sessionId);
  legacyAcpSessionCostUsd.delete(sessionId);
}

const liveAcpClients = new Set<AcpClient>();
process.once('exit', () => {
  for (const client of liveAcpClients) {
    void client.close();
  }
  liveAcpClients.clear();
});

function validateChatOptions(command: string, options: AnyRecord, writer: ProviderRuntimeWriter) {
  if (!options.sessionId || !writer.setSessionId) throw new Error('ACP needs a Chat session.');
  if (!command.trim() && !options.images?.length && !options.files?.length) throw new Error('ACP needs text or an attachment.');
}

/** Registry adapters supply only trusted launch settings and the transcript sink. No agent command comes from a frame. */
export class AcpRuntime implements IProviderRuntime {
  private forking = new Set<string>();
  private starting = new Map<string, { cancelled: boolean }>();
  private active = new Map<string, ActiveTurn>();
  private readonly provider: LLMProvider;
  private readonly launch: AcpRuntimeOptions['launch'];
  private readonly bindTurn?: AcpRuntimeOptions['bindTurn'];
  private readonly save: (message: NormalizedMessage) => void;
  private readonly saveUsage?: (sessionId: string, used: number, total: number) => void;
  readonly askSideQuestion?: IProviderRuntime['askSideQuestion'];
  private readonly beforeNativeAccess?: (id: string) => void | Promise<void>;
  private readonly defaultModelId?: string;
  private readonly effortConfigId?: string;
  private readonly resolveDefaultEffort?: AcpRuntimeOptions['resolveDefaultEffort'];
  private readonly mapPermissionMode?: (mode: string) => string;

  constructor(options: AcpRuntimeOptions) {
    this.provider = options.provider;
    this.launch = options.launch;
    this.bindTurn = options.bindTurn;
    this.save = options.save;
    this.saveUsage = options.saveUsage;
    this.askSideQuestion = options.askSideQuestion;
    this.beforeNativeAccess = options.beforeNativeAccess;
    this.defaultModelId = options.defaultModelId;
    this.effortConfigId = options.effortConfigId;
    this.resolveDefaultEffort = options.resolveDefaultEffort;
    this.mapPermissionMode = options.mapPermissionMode;
  }

  isBusy(sessionId: string) { return this.active.has(sessionId) || this.starting.has(sessionId) || this.forking.has(sessionId); }

  readonly permissions = {
    listPending: (sessionId: string) => this.active.get(sessionId)?.approvals.list() ?? [],
    resolve: (requestId: string, decision: ProviderPermissionDecision) => {
      if (decision.sessionId) this.active.get(decision.sessionId)?.approvals.resolve(requestId, decision);
    },
  };

  async fork(sessionId: string, nativeId: string, cwd: string) {
    if (this.isBusy(sessionId)) throw new Error('Wait for the current operation before forking this session.');
    const { executable, args } = this.launch();
    const client = new AcpClient(executable, args, cwd, {
      update: () => {},
      permission: async () => ({ outcome: { outcome: 'cancelled' } }),
    });
    liveAcpClients.add(client);
    this.forking.add(sessionId);
    try {
      await this.beforeNativeAccess?.(sessionId);
      return await client.fork(nativeId);
    } finally {
      await client.close();
      liveAcpClients.delete(client);
      this.forking.delete(sessionId);
    }
  }

  async run(command: string, options: AnyRecord, writer: ProviderRuntimeWriter,
    context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId'>) {
    const sessionId = options.sessionId;
    const base = { provider: this.provider, sessionId };
    if (this.forking.has(sessionId)) throw new Error('This ACP session is being forked.');
    if (this.active.has(sessionId) || this.starting.has(sessionId)) throw new Error('This ACP session already has a turn in progress.');
    const transcript = new AcpTranscript(this.provider, sessionId, message => writer.send(message), this.save);
    const startGate = { cancelled: false };
    this.starting.set(sessionId, startGate);
    let turn: ActiveTurn | undefined;
    let exitCode = 0;
    let reportedOutcome = false;
    try {
      validateChatOptions(command, options, writer);
      turn = await this.start(
        sessionId,
        command,
        options.projectPath,
        writer,
        transcript,
        startGate,
        options.permissionMode,
        options.unattended === true,
      );
      if (!turn || startGate.cancelled || turn.cancelled) return;
      await this.beforeNativeAccess?.(sessionId);
      if (turn.cancelled) return;
      await this.prompt(turn, sessionId, options, transcript, writer, context);
      if (turn.cancelled) return;
      transcript.flush();
      reportedOutcome = true;
      notifyBestEffort(() => {
        reportRunStopped({
          userId: writer.userId ?? null,
          provider: this.provider,
          sessionId,
          sessionName: options.sessionSummary,
          stopReason: 'completed',
        });
      });
    } catch (error) {
      if (startGate.cancelled || turn?.cancelled) return;
      exitCode = 1;
      transcript.flush();
      const content = errorMessage(error);
      writer.send(createNormalizedMessage({ ...base, kind: 'error', content }));
      reportedOutcome = true;
      notifyBestEffort(() => {
        reportRunFailed({
          userId: writer.userId ?? null,
          provider: this.provider,
          sessionId,
          sessionName: options.sessionSummary,
          error: content,
        });
      });
      throw error;
    } finally {
      this.starting.delete(sessionId);
      transcript.close();
      if (turn) {
        turn.approvals.cancel();
        await turn.client.close();
        liveAcpClients.delete(turn.client);
        this.active.delete(sessionId);
      }
      const aborted = !reportedOutcome && (startGate.cancelled || Boolean(turn?.cancelled));
      if (aborted) {
        notifyBestEffort(() => {
          reportRunStopped({
            userId: writer.userId ?? null,
            provider: this.provider,
            sessionId,
            sessionName: options.sessionSummary,
            stopReason: 'aborted',
          });
        });
      } else {
        // A client can start the next turn as soon as it sees complete.
        writer.send(createCompleteMessage({ ...base, exitCode }));
      }
    }
  }

  private async openSession(turn: ActiveTurn, sessionId: string,
    writer: ProviderRuntimeWriter, context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId'>) {
    const { agentCapabilities } = await turn.client.initialize();
    if (turn.input.mcpServers.length && !agentCapabilities?.mcpCapabilities?.http) {
      throw new Error('This ACP agent does not support session-scoped HTTP tools.');
    }
    const nativeId = await turn.client.open(context.resolveProviderSessionId(sessionId), agentCapabilities, turn.input.mcpServers);
    writer.setSessionId?.(nativeId);
    if (context.resolveProviderSessionId(sessionId) !== nativeId) throw new Error('Could not save the native ACP session id.');
    // Enable live projection only after load (and all of its historical updates) has completed.
    turn.nativeId = nativeId;
    return { nativeId, acceptsImages: agentCapabilities?.promptCapabilities?.image };
  }

  private async prompt(turn: ActiveTurn, sessionId: string, options: AnyRecord, transcript: AcpTranscript,
    writer: ProviderRuntimeWriter, context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId'>) {
    const { nativeId, acceptsImages } = await this.openSession(turn, sessionId, writer, context);
    if (turn.cancelled) return;
    const defaultEffort = options.effort === 'default' && this.effortConfigId
      ? await this.resolveDefaultEffort?.(options.model)
      : undefined;
    if (turn.cancelled) return;
    transcript.model = await turn.client.configure(nativeId, {
      model: options.model,
      defaultModelId: this.defaultModelId,
      mode: options.permissionMode,
      mapMode: this.mapPermissionMode,
      effort: options.effort,
      effortConfigId: this.effortConfigId,
      defaultEffort,
    });
    if (turn.cancelled) return;
    const { request, promptPrefix } = turn.input;
    const { images, files, input } = await prepareUserInput(request, options, acceptsImages);
    if (turn.cancelled) return;
    transcript.user(request, images, files);
    const prompt = turn.client.prompt(nativeId, [...promptPrefix, ...input]);
    turn.prompt = prompt;
    const { stopReason } = await prompt;
    if (turn.cancelled) return;
    if (stopReason !== 'end_turn') throw new Error(`ACP turn stopped: ${stopReason}`);
    const denied = turn.approvals.unresolvedDenial;
    if (denied) {
      throw new Error(`ACP unattended permission denied (${denied}, ${stopReason})`);
    }
  }

  private async start(
    sessionId: string,
    command: string,
    cwd: string,
    writer: ProviderRuntimeWriter,
    transcript: AcpTranscript,
    startGate: { cancelled: boolean },
    permissionMode?: string,
    unattended = false,
  ): Promise<ActiveTurn | undefined> {
    const binding = await this.bindTurn?.(cwd, sessionId);
    if (startGate.cancelled) return undefined;
    const approvals = new AcpPermissions(this.provider, sessionId, writer, {
      unattended,
      trustedRozTools: binding?.trustedTools,
      readReport: binding?.readReport,
    });
    const { executable, args } = this.launch(permissionMode, Boolean(binding));
    const turn: ActiveTurn = {
      nativeId: null, cancelled: false, approvals,
      input: binding ?? { request: command, mcpServers: [], promptPrefix: [] },
      client: new AcpClient(executable, args, cwd, {
        update: ({ sessionId: native, update }) => {
          if (turn.cancelled || native !== turn.nativeId) return;
          if (update.sessionUpdate === 'usage_update') {
            const { used, size, cost } = update;
            if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) return;
            const costUsd = cost && typeof cost === 'object'
              && typeof cost.amount === 'number'
              && Number.isFinite(cost.amount)
              && cost.amount >= 0
              && (!cost.currency || cost.currency.toUpperCase() === 'USD')
              ? cost.amount
              : undefined;
            if (costUsd !== undefined) {
              recordAcpSessionCostUsd(sessionId, costUsd);
            }
            this.saveUsage?.(sessionId, used, size);
            writer.send(createNormalizedMessage({
              provider: this.provider,
              sessionId,
              kind: 'status',
              text: 'token_budget',
              tokenBudget: { used, total: size, ...(costUsd !== undefined ? { cost: costUsd } : {}) },
            }));
            return;
          }
          // Earlier text, thinking, and parallel tool completions are not recovery.
          if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text' && update.content.text.trim()) {
            approvals.noteAnswer();
          }
          transcript.update(update);
        },
        permission: (request, signal) => {
          if (turn.cancelled || request.sessionId !== turn.nativeId) {
            return Promise.resolve({ outcome: { outcome: 'cancelled' } });
          }
          transcript.flush();
          return approvals.ask(request, signal);
        },
      }),
    };
    liveAcpClients.add(turn.client);
    this.starting.delete(sessionId);
    this.active.set(sessionId, turn);
    return turn;
  }

  async abort(sessionId: string) {
    const startGate = this.starting.get(sessionId);
    if (startGate) {
      startGate.cancelled = true;
      return true;
    }
    const turn = this.active.get(sessionId);
    if (!turn) return false;
    turn.cancelled = true;
    turn.approvals.cancel();
    try {
      if (turn.nativeId) {
        await turn.client.cancel(turn.nativeId).catch(() => undefined);
        // Give a cooperative peer time to stop its tools before disposing of the transport.
        await Promise.race([turn.prompt?.catch(() => undefined), delay(2_000, undefined, { ref: false })]);
      }
    } finally {
      await turn.client.close();
    }
    return true;
  }
}

async function prepareUserInput(request: string, options: AnyRecord, acceptsImages?: boolean) {
  const images = normalizeAttachmentDescriptors(options.images);
  const files = normalizeAttachmentDescriptors(options.files);
  if (images.length && !acceptsImages) throw new Error('This ACP agent does not accept images.');
  const encoded = await readBase64ImageAttachments(images, options.projectPath);
  if (encoded.length !== images.length) throw new Error('One or more attached images could not be read.');
  const input: ContentBlock[] = [
    { type: 'text', text: appendFilesInputTag(request, files) },
    ...encoded.map((image): ContentBlock => ({ type: 'image', mimeType: image.mediaType, data: image.data })),
  ];
  return { images, files, input };
}
