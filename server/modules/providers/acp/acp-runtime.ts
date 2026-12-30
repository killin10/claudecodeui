import { createHash } from 'node:crypto';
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

type Launch = { executable: string; args: string[] };

type AppliedConfiguration = {
  configuredKey: string;
  appliedModel: string | undefined;
};

type IdleSession = {
  client: AcpClient;
  pinned: boolean;
  configuration?: AppliedConfiguration;
  key: string;
  nativeId: string;
  acceptsImages?: boolean;
  timer: NodeJS.Timeout;
  expires: number;
};

type ActiveTurn = {
  launch: Launch;
  keepAlive: boolean;
  key: string;
  acceptsImages?: boolean;
  client: AcpClient;
  configuration?: AppliedConfiguration;
  approvals: AcpPermissions;
  nativeId: string | null;
  cancelled: boolean;
  prompt?: Promise<unknown>;
  firstOutput?: () => void;
  input: AcpTurnBinding;
};

/** Configuration supplied by a concrete ACP provider adapter when constructing `AcpRuntime`. */
type AcpRuntimeOptions = {
  provider: LLMProvider;
  launch: (permissionMode?: string, bound?: boolean) => Launch;
  idleMs?: number;
  maxIdle?: number;
  /** External launch state. Return null when it cannot be verified; never reuse or park that turn. */
  configFingerprint?: () => Promise<string | null>;
  bindTurn?: (cwd: string, sessionId: string) => AcpTurnBinding | undefined | Promise<AcpTurnBinding | undefined>;
  save: (message: NormalizedMessage) => void;
  saveUsage?: (sessionId: string, used: number, total: number) => void;
  askSideQuestion?: IProviderRuntime['askSideQuestion'];
  beforeNativeAccess?: (id: string) => void | Promise<void>;
  defaultModelId?: string;
  effortConfigId?: string;
  resolveDefaultEffort?: (model?: string, label?: string) => string | undefined | Promise<string | undefined>;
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
    void client.close(true);
  }
  liveAcpClients.clear();
});

function validateChatOptions(command: string, options: AnyRecord, writer: ProviderRuntimeWriter) {
  if (!options.sessionId || !writer.setSessionId) throw new Error('ACP needs a Chat session.');
  if (!command.trim() && !options.images?.length && !options.files?.length) throw new Error('ACP needs text or an attachment.');
}

/** Registry adapters supply only trusted launch settings and the transcript sink. No agent command comes from a frame. */
export class AcpRuntime implements IProviderRuntime {
  private readonly idle = new Map<string, IdleSession>();
  private readonly idleMs: number;
  private readonly maxIdle: number;
  // Keep closing children here until exit, even after TTL/LRU removes their idle entry.
  private readonly clients = new Map<string, AcpClient>();
  private stopped = false;
  private forking = new Set<string>();
  private starting = new Map<string, { cancelled: boolean }>();
  private active = new Map<string, ActiveTurn>();
  private readonly provider: LLMProvider;
  private readonly launch: AcpRuntimeOptions['launch'];
  private readonly configFingerprint?: AcpRuntimeOptions['configFingerprint'];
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
    this.idleMs = options.idleMs ?? 2 * 60 * 60_000;
    this.maxIdle = options.maxIdle ?? 3;
    this.provider = options.provider;
    this.launch = options.launch;
    this.configFingerprint = options.configFingerprint;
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

  private spawn(sessionId: string, launch: Launch, cwd: string) {
    const client = new AcpClient(launch.executable, launch.args, cwd);
    liveAcpClients.add(client);
    this.clients.set(sessionId, client);
    client.signal.addEventListener('abort', () => {
      if (this.idle.get(sessionId)?.client === client) this.take(sessionId);
      void client.close().then(() => {
        if (this.clients.get(sessionId) === client) this.clients.delete(sessionId);
        liveAcpClients.delete(client);
      });
    }, { once: true });
    return client;
  }

  private take(sessionId: string) {
    const entry = this.idle.get(sessionId);
    if (entry) {
      this.idle.delete(sessionId);
      clearTimeout(entry.timer);
    }
    return entry;
  }

  private park(sessionId: string, turn: ActiveTurn, nativeId: string) {
    const { key, client, acceptsImages, configuration, input } = turn;
    const pinned = input.pinned === true;
    const idleMs = input.idleMs ?? this.idleMs;
    const timer = setTimeout(() => {
      if (this.idle.get(sessionId)?.client === client) void this.take(sessionId)?.client.close();
    }, idleMs);
    timer.unref();
    this.idle.set(sessionId, { key, client, nativeId, acceptsImages, configuration, pinned, timer, expires: Date.now() + idleMs });

    // Re-parking moves a session to the end. Evict only within its own pool.
    const pool = [...this.idle].filter(([, entry]) => entry.pinned === pinned);
    if (pool.length > (pinned ? 1 : this.maxIdle)) {
      const [oldest] = pool[0];
      void this.take(oldest)?.client.close();
    }
  }

  async closeSession(sessionId: string) {
    const gate = this.starting.get(sessionId);
    if (gate) gate.cancelled = true;
    const turn = this.active.get(sessionId);
    if (turn) {
      turn.cancelled = true;
      turn.client.setHandlers();
      turn.approvals.cancel();
    }
    this.take(sessionId);
    await this.clients.get(sessionId)?.close();
  }

  async closeAll() {
    this.stopped = true;
    for (const gate of this.starting.values()) gate.cancelled = true;
    for (const turn of this.active.values()) turn.cancelled = true;
    await Promise.all([...this.clients.values()].map(client => client.close()));
  }

  async fork(sessionId: string, nativeId: string, cwd: string) {
    if (this.isBusy(sessionId)) throw new Error('Wait for the current operation before forking this session.');
    this.forking.add(sessionId);
    let client: AcpClient | undefined;
    try {
      this.take(sessionId);
      await this.clients.get(sessionId)?.close();
      await this.beforeNativeAccess?.(sessionId);
      if (this.stopped) throw new Error('ACP runtime stopped.');
      client = this.spawn(sessionId, this.launch(), cwd);
      return await client.fork(nativeId);
    } finally {
      await client?.close();
      this.forking.delete(sessionId);
    }
  }

  async run(command: string, options: AnyRecord, writer: ProviderRuntimeWriter,
    context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId' | 'promptTiming'>) {
    const sessionId = options.sessionId;
    const base = { provider: this.provider, sessionId };
    if (this.stopped) throw new Error('ACP runtime stopped.');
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
      turn = await this.start(sessionId, command, options, writer, startGate, context);
      if (!turn || turn.cancelled) return;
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
      turn?.client.setHandlers();
      try {
        transcript.close();
        turn?.approvals.cancel();
        if (turn && reportedOutcome && !exitCode && !turn.cancelled && !this.stopped
          && turn.keepAlive && turn.nativeId && turn.client.alive) {
          this.park(sessionId, turn, turn.nativeId);
        }
      } finally {
        if (!turn) await this.take(sessionId)?.client.close();
        else if (!this.idle.has(sessionId)) await turn.client.close();
        this.starting.delete(sessionId);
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
    turn.nativeId = nativeId;
    turn.acceptsImages = agentCapabilities?.promptCapabilities?.image;
    writer.setSessionId?.(nativeId);
    if (context.resolveProviderSessionId(sessionId) !== nativeId) throw new Error('Could not save the native ACP session id.');
    return nativeId;
  }

  private async prompt(turn: ActiveTurn, sessionId: string, options: AnyRecord, transcript: AcpTranscript,
    writer: ProviderRuntimeWriter, context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId' | 'promptTiming'>) {
    let nativeId = turn.nativeId;
    let prepared;
    if (nativeId) {
      try {
        prepared = await this.prepare(turn, nativeId, options, transcript);
      } catch (error) {
        // No turn handlers, transcript writes or prompt dispatch until preparation succeeds.
        // Never replay a prompt: the agent could already have performed a side effect.
        if (turn.cancelled || turn.client.alive) throw error;
      }
      if (turn.cancelled) return;
      if (!turn.client.alive) {
        await turn.client.close();
        if (turn.cancelled) return;
        turn.client = this.spawn(sessionId, turn.launch, options.projectPath);
        turn.configuration = undefined;
        turn.nativeId = nativeId = null;
      } else {
        if (context.resolveProviderSessionId(sessionId) !== nativeId) throw new Error('The native ACP session changed.');
        writer.setSessionId?.(nativeId);
      }
    }
    if (!nativeId) {
      nativeId = await this.openSession(turn, sessionId, writer, context);
      if (turn.cancelled) return;
      prepared = await this.prepare(turn, nativeId, options, transcript);
    }
    if (turn.cancelled || !prepared) return;
    const { images, files, input } = prepared;
    const { request, promptPrefix } = turn.input;
    this.bindHandlers(turn, sessionId, writer, transcript, context.promptTiming);
    transcript.user(request, images, files);
    const blocks = [...promptPrefix, ...input];
    if (context.promptTiming) {
      turn.firstOutput = context.promptTiming.output;
      context.promptTiming.sent();
    }
    let stopReason;
    try {
      const prompt = turn.client.prompt(nativeId, blocks);
      turn.prompt = prompt;
      ({ stopReason } = await prompt);
    } finally {
      turn.firstOutput = undefined;
    }
    if (turn.cancelled) return;
    if (stopReason !== 'end_turn') throw new Error(`ACP turn stopped: ${stopReason}`);
    const denied = turn.approvals.unresolvedDenial;
    if (denied) {
      throw new Error(`ACP unattended permission denied (${denied}, ${stopReason})`);
    }
  }

  private async prepare(turn: ActiveTurn, nativeId: string, options: AnyRecord, transcript: AcpTranscript) {
    const defaultEffort = options.effort === 'default' && this.effortConfigId
      ? await this.resolveDefaultEffort?.(options.model, turn.client.modelLabel(options.model))
      : undefined;
    if (turn.cancelled) return;
    // A provider's default can change without changing the session's transport key.
    const configuredKey = JSON.stringify([options.model, options.permissionMode, options.effort, defaultEffort]);
    if (turn.configuration?.configuredKey !== configuredKey) {
      const appliedModel = await turn.client.configure(nativeId, {
        model: options.model,
        defaultModelId: this.defaultModelId,
        mode: options.permissionMode,
        mapMode: this.mapPermissionMode,
        effort: options.effort,
        effortConfigId: this.effortConfigId,
        defaultEffort,
      });
      if (turn.cancelled) return;
      turn.configuration = { configuredKey, appliedModel };
    }
    transcript.model = turn.configuration.appliedModel;
    return prepareUserInput(turn.input.request, options, turn.acceptsImages);
  }

  private async start(sessionId: string, command: string, options: AnyRecord, writer: ProviderRuntimeWriter,
    gate: { cancelled: boolean }, context: Pick<ProviderRuntimeContext, 'resolveProviderSessionId'>): Promise<ActiveTurn | undefined> {
    const { projectPath: cwd, permissionMode } = options;
    const binding = await this.bindTurn?.(cwd, sessionId);
    const unattended = options.unattended === true || binding?.unattended === true;
    if (gate.cancelled) return;
    await this.beforeNativeAccess?.(sessionId);
    if (gate.cancelled) return;
    // Sample before taking the idle slot, not on return: edits during a prompt must invalidate its next reuse.
    const reusable = !unattended && binding?.keepAlive !== false;
    const fingerprint = reusable ? await this.configFingerprint?.() : undefined;
    if (gate.cancelled) return;
    const keepAlive = reusable && fingerprint !== null;
    const launch = this.launch(permissionMode, Boolean(binding));
    const input = binding ?? { request: command, mcpServers: [], promptPrefix: [] };
    // Hash the complete transport configuration, including headers, without retaining credentials.
    const key = createHash('sha256').update(JSON.stringify([
      writer.userId, cwd, launch.executable, launch.args, permissionMode, options.model, options.effort, input.mcpServers, fingerprint,
    ])).digest('hex');
    const approvals = new AcpPermissions(this.provider, sessionId, writer, {
      unattended,
      trustedRozTools: binding?.trustedTools,
      readReport: binding?.readReport,
    });
    const nativeId = context.resolveProviderSessionId(sessionId);
    let cached = this.take(sessionId);
    if (cached && (!keepAlive || cached.key !== key || cached.nativeId !== nativeId
      || cached.expires <= Date.now() || !cached.client.alive)) {
      cached = undefined;
    }
    if (!cached) {
      await this.clients.get(sessionId)?.close();
      if (gate.cancelled) return;
    }
    const turn: ActiveTurn = {
      launch, key, input, approvals, keepAlive, cancelled: false,
      client: cached?.client ?? this.spawn(sessionId, launch, cwd),
      configuration: cached?.configuration,
      nativeId: cached?.nativeId ?? null, acceptsImages: cached?.acceptsImages,
    };
    this.starting.delete(sessionId);
    this.active.set(sessionId, turn);
    return turn;
  }

  private bindHandlers(turn: ActiveTurn, sessionId: string, writer: ProviderRuntimeWriter, transcript: AcpTranscript,
    timing?: ProviderRuntimeContext['promptTiming']) {
    const { approvals } = turn;
    transcript.onStatus = text => {
      if (!turn.cancelled) {
        writer.send(createNormalizedMessage({ provider: this.provider, sessionId, kind: 'status', text, canInterrupt: true }));
      }
    };
    turn.client.setHandlers({
      update: ({ sessionId: native, update }) => {
        if (turn.cancelled || native !== turn.nativeId) return;
        if (timing && update.sessionUpdate === 'tool_call_update' && !transcript.hasTool(update.toolCallId)) {
          timing.incomplete();
        }
        if (turn.firstOutput && (
          (update.sessionUpdate === 'tool_call' && update.toolCallId) ||
          ((update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk')
            && update.content.type === 'text' && update.content.text.trim()))) {
          turn.firstOutput();
          turn.firstOutput = undefined;
        }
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
    });
  }

  async abort(sessionId: string) {
    const startGate = this.starting.get(sessionId);
    if (startGate) {
      startGate.cancelled = true;
      await this.take(sessionId)?.client.close();
      return true;
    }
    const turn = this.active.get(sessionId);
    if (!turn) {
      await this.take(sessionId)?.client.close();
      return false;
    }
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
