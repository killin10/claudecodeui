import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  OpenCodeClient as OpencodeClient,
} from '@opencode/client';

import { resolveActiveRozContext } from '@/modules/providers/services/roz-mcp-bridge.service.js';
import { sensorUserTurn } from '@/modules/providers/services/roz-turn-preflight.js';
import { parseOpenCodeModel } from '@/modules/providers/list/opencode/opencode-config.js';
import {
  normalizeAttachmentDescriptors,
} from '@/shared/image-attachments.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled,
} from '@/modules/notifications/index.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  readOpenCodeErrorMessage,
  withOpenCodeStage,
} from '@/shared/utils.js';
import type {
  AnyRecord,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

import { rozHostConfig, prepareRozHost } from './roz-host.provider.js';
import { askOpenCodeSideQuestion } from './opencode-side-question.provider.js';
import { readOpenCodeModelCatalog } from './opencode-catalog.provider.js';
import { prepareOpenCodeSession } from './opencode-agent.provider.js';
import { sendOpenCodeInput } from './opencode-inputs.provider.js';
import { readOpenCodeExecution } from './opencode-completion.provider.js';
import { withOpenCodeDb } from './opencode-db.provider.js';
import { OpenCodeBackgroundWork } from './opencode-background.provider.js';
import { openCodeModels } from './opencode-models.provider.js';
import { reapDarwinOpenCodeServers } from './opencode-process.provider.js';
import { acquireSharedOpenCodeServer, startOpenCodeServer } from './opencode-server.provider.js';
import { readOpenCodeUsage, recordOpenCodeContextWindows } from './opencode-usage.provider.js';
import { OpenCodeSteering } from './opencode-steering.provider.js';
import { OpenCodeTurnEvents } from './opencode-turn-events.provider.js';
import { OpenCodePermissionGateway, resolveOpenCodePrompt, getPendingOpenCodePrompts, cancelOpenCodePrompts } from './opencode-permissions.provider.js';

// The notifications module is still JavaScript, and its defaults (`dedupeKey = null`,
// `sessionId = null`) infer as the only accepted types; these state the shapes
// callers really pass.
const notificationEvent = createNotificationEvent as (event: AnyRecord) => unknown;
const reportRunStopped = notifyRunStopped as (input: AnyRecord) => void;
const reportBackgroundCompleted = notifyBackgroundWorkCompleted as (input: AnyRecord) => void;
const reportRunFailed = notifyRunFailed as (input: AnyRecord) => void;

const PROVIDER = 'opencode';

const NOT_INSTALLED_MESSAGE = 'OpenCode CLI is not installed. Install it from https://opencode.ai/docs/';


/** Budget for the initial V2 event-stream handshake. */
const SERVER_START_TIMEOUT_MS = 60_000;

/**
 * How long the event stream may take to confirm it is connected. The first
 * request for a project waits while OpenCode opens it (config, plugins, MCP
 * servers), which a project with slow plugins can stretch well past a few
 * seconds, so it gets the same budget as the server start.
 */
const EVENT_STREAM_CONNECT_TIMEOUT_MS = SERVER_START_TIMEOUT_MS;

/**
 * Names, in each turn server's environment, the CloudCLI process that started
 * it, so a later CloudCLI can tell the servers of a process that died without
 * stopping them.
 */
const OWNER_PID_ENV = 'CLOUDCLI_OPENCODE_OWNER_PID';

/** How long stopping a turn waits for OpenCode's session abort before stopping the server anyway. */
const SESSION_ABORT_TIMEOUT_MS = 5_000;

/** Repair missed background events without starting another native host. */
const BACKGROUND_RECONCILE_INTERVAL_MS = 5_000;

type OpenCodeServer = { url: string; closed?: Promise<void>; close(): void; isCurrent?(): boolean };

function customWorkingDirectory({ cwd, projectPath }: AnyRecord): string | undefined {
  return cwd && projectPath && path.resolve(cwd) !== path.resolve(projectPath) ? cwd : undefined;
}

/** One live turn, including any background work retained after foreground completion. */
type OpenCodeTurn = {
  owner: OpenCodeRun;
  key: string;
  /** Ends the event stream and stops a server that is still starting. */
  abortController: AbortController;
  server: OpenCodeServer | null;
  client: OpencodeClient | null;
  providerSessionId: string | null;
  aborted: boolean;
  /** Settles once a requested stop has finished (session interrupted, host released). */
  abortFinished: Promise<void> | null;
  /** Shared by stop and replacement callers, without rejecting cleanup itself. */
  stopError?: Error;
  /** Wakes a turn that is waiting for OpenCode to finish. */
  finish(): void;
  work: OpenCodeBackgroundWork;
  directory: string;
  steer(command: string, options: AnyRecord): Promise<boolean>;
};

// A completed foreground turn can retain its server while child sessions run.
const liveTurns = new Set<OpenCodeTurn>();
// Fence retries after a failed stop on a pooled host. Reaping the host also drops its fences.
const unconfirmedStops = new WeakMap<OpencodeClient, Set<string>>();

/** Reads the latest native context budget for completion/status events. */
function readOpenCodeTokenUsage(sessionId: string | null, appSessionId?: string | null) {
  if (!sessionId) return null;
  try {
    return withOpenCodeDb((db) => readOpenCodeUsage(db, sessionId, false, appSessionId)) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Server lifetime
// ---------------------------------------------------------------------------

let exitHookInstalled = false;

/**
 * Stops the servers of turns still running when CloudCLI exits. The shutdown
 * handlers end with `process.exit`, which runs this synchronously; the SDK
 * signals its child at once (a process-tree kill on Windows).
 */
function installExitHook(): void {
  if (exitHookInstalled) {
    return;
  }

  exitHookInstalled = true;
  process.on('exit', () => {
    for (const turn of liveTurns) {
      turn.abortController.abort();
      turn.server?.close();
    }
  });
}

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Stops turn servers that a CloudCLI process started and never stopped because
 * it was killed (SIGKILL, the OOM killer) before its exit hook could run. Such a
 * server never exits by itself, unlike the `opencode run` process it replaces.
 *
 * A process is only stopped when its environment names a CloudCLI owner that
 * is gone and its arguments are a turn server's (`serve --hostname=127.0.0.1
 * --port=…`), so commands the agent left running in the background are never
 * touched. The owner pid only means something inside the PID namespace that
 * issued it: a CloudCLI on the host also sees a container's processes in
 * /proc, and their owner pid would look dead from out here, so processes of
 * another (or an unreadable) namespace are skipped. On macOS use local host
 * records and Darwin process metadata instead. On Linux the
 * environment is read from /proc, which tests point at a fake tree.
 *
 * Used by the server entrypoint once at startup, through the providers module.
 */
export async function reapOrphanedOpenCodeServers(procRoot = '/proc'): Promise<number> {
  if (process.platform === 'darwin') return reapDarwinOpenCodeServers(isProcessAlive);
  if (process.platform !== 'linux') {
    return 0;
  }

  const ownNamespace = await readlink(path.join(procRoot, 'self', 'ns', 'pid')).catch(() => null);
  if (!ownNamespace) {
    return 0;
  }

  let reaped = 0;
  const entries = await readdir(procRoot).catch(() => [] as string[]);
  for (const entry of entries) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) {
      continue;
    }

    const pid = Number(entry);
    // Other users' processes are unreadable and skipped.
    const [environ, cmdline, namespace] = await Promise.all([
      readFile(path.join(procRoot, entry, 'environ'), 'utf8').catch(() => ''),
      readFile(path.join(procRoot, entry, 'cmdline'), 'utf8').catch(() => ''),
      readlink(path.join(procRoot, entry, 'ns', 'pid')).catch(() => null),
    ]);
    const owner = environ.split('\0').find((variable) => variable.startsWith(`${OWNER_PID_ENV}=`));
    const ownerPid = Number(owner?.slice(OWNER_PID_ENV.length + 1));
    const args = cmdline.split('\0');
    const isTurnServer = args.includes('serve')
      && args.includes('--hostname=127.0.0.1')
      && args.some((arg) => arg.startsWith('--port='));
    if (
      !isTurnServer
      || namespace !== ownNamespace
      || !Number.isInteger(ownerPid)
      || ownerPid <= 0
      || isProcessAlive(ownerPid)
    ) {
      continue;
    }

    try {
      process.kill(pid, 'SIGTERM');
      reaped += 1;
    } catch {
      // Gone already.
    }
  }

  return reaped;
}

/**
 * Whether a failed start is worth one more try: two servers migrating the
 * shared database at once can make one of them fail with `database is locked`,
 * and another process can take the reserved port before the server binds it.
 */
function isRetryableStartFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database is locked|SQLITE_BUSY|EADDRINUSE|address already in use/i.test(message);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Lets microtasks queued by the caller (the abort handler's terminal `complete`) run first. */
const nextMacrotask = () => new Promise<void>((resolve) => setImmediate(resolve));

// ---------------------------------------------------------------------------
// Turn
// ---------------------------------------------------------------------------

/** One run owns its host, foreground completion, and any retained background work. */
class OpenCodeRun {
  private startedAt = Date.now();
  private caller!: { resolve(): void; reject(reason: unknown): void };
  private lifetime!: Promise<void>;
  private readonly appSessionId: string | null;
  private readonly directory: string;
  private readonly turn: OpenCodeTurn;
  private readonly gateway: OpenCodePermissionGateway;
  private readonly events: OpenCodeTurnEvents;
  private readonly steering: OpenCodeSteering;
  private readonly errors = new Set<string>();
  private projectId: string | undefined;
  private ended = false;
  private error: string | null = null;
  private rootIdle = false;
  private foregroundStarted = false;
  private preparingContinuation = false;
  private isRoz = false;
  private sideChat = false;
  private shared = false;
  private completeSent = false;
  private retainedBackground = false;
  private automaticReply = false;
  private backgroundTimer: ReturnType<typeof setTimeout> | undefined;
  private reconciliationTimer: ReturnType<typeof setInterval> | undefined;
  private reconciling = false;
  private eventLoop: Promise<void> = Promise.resolve();
  private finish!: () => void;
  private readonly finished = new Promise<void>((resolve) => { this.finish = resolve; });

  constructor(private command: string, private options: AnyRecord,
    private writer: ProviderRuntimeWriter, private context: ProviderRuntimeContext) {
    this.appSessionId = typeof options.sessionId === 'string' && options.sessionId ? options.sessionId : null;
    this.directory = options.cwd || options.projectPath || process.cwd();
    const resolvedId = context.resolveProviderSessionId(this.appSessionId);
    // Old migrations backfilled pending application UUIDs; those never reached OpenCode.
    const pending = resolvedId === this.appSessionId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(resolvedId ?? '');
    const nativeId = pending ? null : resolvedId;
    this.turn = {
      owner: this,
      key: this.appSessionId ?? nativeId ?? `opencode-${Date.now()}`,
      abortController: new AbortController(), server: null, client: null,
      providerSessionId: nativeId, aborted: false, abortFinished: null,
      steer: (command, options) => this.steer(command, options),
      finish: this.finish, work: new OpenCodeBackgroundWork(), directory: this.directory,
    };
    this.steering = new OpenCodeSteering({
      client: () => this.turn.client!, sessionId: () => this.turn.providerSessionId!,
      directory: this.directory, signal: this.turn.abortController.signal,
      settled: () => { if (this.rootIdle && !this.ended && !this.error && !this.turn.aborted) this.finishForeground(); },
      fail: error => {
        console.error('[OpenCode] Steering failed:', this.sessionId(), error);
        this.fail(`OpenCode steering: ${readOpenCodeErrorMessage(error)}`);
      },
      notice: (messageId, state) => this.send(createNormalizedMessage({
        kind: 'status', text: `steer_${state}`, steerMessageId: messageId,
        sessionId: this.sessionId(), provider: PROVIDER,
      })),
    });
    this.gateway = new OpenCodePermissionGateway(this.turn, {
      appSessionId: this.appSessionId, userId: writer.userId ?? null, directory: this.directory,
      permissionMode: options.permissionMode, unattended: options.unattended === true,
      isRoz: () => this.isRoz,
      sessionSummary: options.sessionSummary,
      sessionId: this.sessionId, projectId: () => this.projectId, stopped: () => this.ended,
      send: this.send, fail: this.fail, notify: this.notify,
    });
    this.events = new OpenCodeTurnEvents(this.turn, {
      directory: this.directory, gateway: this.gateway, sessionId: this.sessionId,
      // Global MCP elicitation has no session ID. Never guess between concurrent chats.
      ownsGlobalForm: () => !Array.from(liveTurns).some(other => other !== this.turn
        && other.server?.url === this.turn.server?.url && path.resolve(other.directory) === path.resolve(this.directory)),
      normalize: (raw, sessionId) => this.context.normalizeMessage(raw, sessionId).map(row => ({
        ...row, steerMessageId: this.steering.messageId(row.id),
      })),
      inboxDelivered: id => this.steering.delivered(id),
      inboxCancelled: id => this.steering.cancelled(id),
      send: this.send, finished: () => this.ended, fail: this.fail,
      foregroundBusy: this.foregroundBusy,
      foregroundFinished: this.finishForeground,
      settleBackground: this.settleBackground, sendTokenUsage: this.sendTokenUsage,
    });
  }

  private foregroundBusy = (startedAt: number) => {
    this.rootIdle = false;
    this.foregroundStarted = !this.preparingContinuation;
    if (!this.completeSent || this.isRoz || this.ended || this.error || this.turn.aborted) return;
    // Only a gateway that registered a distinct, abortable run may advertise Stop.
    const writer = this.writer.beginFollowup?.();
    if (!writer) return;
    this.writer = writer;
    this.startedAt = startedAt;
    this.completeSent = false;
    this.automaticReply = true;
    this.send(createNormalizedMessage({
      kind: 'status', text: 'Running', canInterrupt: true, provider: PROVIDER, sessionId: this.sessionId(),
    }));
  };

  canContinue(options: AnyRecord, context: ProviderRuntimeContext): boolean {
    return this.shared && !this.isRoz && !this.ended && !this.error && !this.turn.aborted
      && this.rootIdle && this.completeSent && this.turn.work.pending && !this.steering.pending
      && !!this.appSessionId && options.sessionId === this.appSessionId && !!this.turn.providerSessionId
      && context.resolveProviderSessionId(this.appSessionId) === this.turn.providerSessionId
      && !this.options.config && !options.config && !customWorkingDirectory(options)
      && path.resolve(options.cwd || options.projectPath || process.cwd()) === path.resolve(this.directory)
      && this.turn.server?.isCurrent?.() === true && !resolveActiveRozContext(this.directory, this.appSessionId);
  }

  private nextCaller(): Promise<void> {
    return new Promise<void>((resolve, reject) => { this.caller = { resolve, reject }; });
  }

  continueRun(command: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<void> {
    // The old complete is final. Only the new caller can inherit errors from here on.
    this.caller.resolve();
    const result = this.nextCaller();
    clearTimeout(this.backgroundTimer);
    this.backgroundTimer = undefined;
    this.rootIdle = false;
    this.completeSent = false;
    this.foregroundStarted = false;
    this.automaticReply = false;
    this.startedAt = Date.now();
    this.command = command;
    this.options = options;
    this.writer = writer;
    this.context = context;
    this.steering.reset();
    this.preparingContinuation = true;
    this.gateway.beginTurn(options, writer.userId);
    const caller = this.caller;
    void this.prepareAndSend(this.turn.client!).catch(error => {
      if (caller === this.caller && !this.turn.aborted && !this.ended) this.fail(readOpenCodeErrorMessage(error));
    });
    return result;
  }

  async retire(): Promise<void> {
    if (!this.ended && !this.error) await abortOpenCodeTurn(this.turn);
    // The previous caller owns any error. Wait for stream and lease cleanup before replacing it.
    await this.lifetime;
    if (this.turn.stopError) throw this.turn.stopError;
  }

  run(previous?: OpenCodeRun): Promise<void> {
    const result = this.nextCaller();
    this.lifetime = this.runHost(previous).then(() => this.caller.resolve(), error => this.caller.reject(error));
    return result;
  }

  private async runHost(previous?: OpenCodeRun): Promise<void> {
    liveTurns.add(this.turn);
    installExitHook();
    try {
      // Register before waiting so Stop can also cancel a not-yet-submitted replacement.
      if (previous) await previous.retire();
      this.turn.abortController.signal.throwIfAborted();
      await this.prepareAndSend();
      this.reconciliationTimer = setInterval(() => { void this.reconcileBackground(); }, BACKGROUND_RECONCILE_INTERVAL_MS);
      this.reconciliationTimer.unref();
      await this.finished;
      await this.events.flush();
    } catch (error) {
      if (!this.turn.aborted) {
        const message = !this.turn.server && !(await this.context.isProviderInstalled())
          ? NOT_INSTALLED_MESSAGE : readOpenCodeErrorMessage(error);
        this.fail(message);
      }
    } finally {
      await this.cleanup();
    }
    await this.reportOutcome();
  }

  private async steer(command: string, options: AnyRecord): Promise<boolean> {
    if ((this.isRoz && options.rozReply !== true) || !this.foregroundStarted || this.rootIdle || this.error || this.ended || this.turn.aborted || this.completeSent || !this.turn.client || !this.turn.providerSessionId) {
      return false;
    }
    const accepted = await this.steering.send(command, options);
    return accepted && (!this.isRoz || !(this.ended || this.completeSent || this.turn.aborted || this.error));
  }

  private sessionId = () => this.appSessionId ?? this.turn.providerSessionId ?? this.turn.key;
  private send = (message: unknown) => {
    this.writer.send(message);
  };
  private notify = (event: AnyRecord) => notifyUserIfEnabled({ userId: this.writer.userId ?? null, event: notificationEvent(event) });

  private fail = (content: string) => {
    if (!this.errors.has(content)) {
      this.errors.add(content);
      this.send(createNormalizedMessage({ kind: 'error', content, sessionId: this.sessionId(), provider: PROVIDER }));
    }
    this.error ??= content;
    this.finish();
  };

  private sendTokenUsage = () => {
    const tokenBudget = readOpenCodeTokenUsage(this.turn.providerSessionId, this.appSessionId);
    if (tokenBudget) this.send(createNormalizedMessage({
      kind: 'status', text: 'token_budget', tokenBudget, sessionId: this.sessionId(), provider: PROVIDER,
    }));
  };

  private finishForeground = () => {
    // A background delivery can run the parent while we are selecting the next
    // model/agent. Its terminal event cannot acknowledge an unsent prompt.
    if (this.preparingContinuation) return;
    this.rootIdle = true;
    this.sendTokenUsage();
    if (this.steering.pending) {
      this.steering.wakePending();
      return;
    }
    if (!this.turn.work.pending) {
      this.finish();
      return;
    }
    if (!this.completeSent) {
      this.completeSent = true;
      this.automaticReply = false;
      this.retainedBackground = true;
      reportRunStopped({ ...this.notificationDetails(), stopReason: 'completed' });
      this.send(createCompleteMessage({ provider: PROVIDER, sessionId: this.sessionId(), exitCode: 0 }));
      if (!this.completeSent) return; // A synchronous writer may have handed off already.
    }
    // Background tools retain their event stream and permission gateway until delivery.
    this.backgroundTimer ??= setTimeout(() => this.fail('OpenCode background work exceeded the 30 minute limit.'), 30 * 60_000);
    this.backgroundTimer.unref();
  };

  private settleBackground = () => {
    if (this.rootIdle && !this.turn.work.pending && !this.steering.pending) this.finish();
  };

  private async reconcileBackground(): Promise<void> {
    if (this.reconciling || this.ended || !this.turn.providerSessionId) return;
    if (!this.turn.work.pending && !this.completeSent && !this.automaticReply) return;
    this.reconciling = true;
    try {
      const id = this.turn.providerSessionId;
      const snapshot = withOpenCodeDb((db) => db.transaction(() => ({
        root: readOpenCodeExecution(db, id, this.startedAt),
        changed: this.turn.work.reconcile(db),
      }))());
      if (!snapshot || this.ended || this.turn.aborted) return;
      const { root } = snapshot;
      const writer = this.writer;
      if (this.completeSent && root?.status === 'running' && root.at >= this.startedAt) {
        // The database is shared across processes; only this host's active
        // endpoint can confirm that Stop will reach a missed root wakeup.
        this.rootIdle = false;
        const active = await this.turn.client!.session.active({ signal: AbortSignal.timeout(2000) }).catch(() => undefined);
        if (this.ended || this.turn.aborted || writer !== this.writer) return;
        if (!this.rootIdle && active?.[id]?.type === 'running') this.foregroundBusy(root.at);
      }
      if (snapshot.changed) await this.events.refreshBackgroundCards();
      if (this.ended || this.turn.aborted || writer !== this.writer) return;
      // A user prompt may have taken over while the background cards were loading.
      if (!root && this.completeSent) this.rootIdle = false;
      if (root && root.status !== 'running' && root.at >= this.startedAt) {
        if (this.automaticReply) {
          if (root.status === 'completed') this.finishForeground();
          else this.fail(`OpenCode background reply ${root.status}`);
        } else if (this.completeSent) this.rootIdle = true;
      }
      this.settleBackground();
    } catch (error) {
      // Preserve the last known state and retry; a failed read never completes work.
      console.warn('[OpenCode] Background reconciliation failed:', this.turn.providerSessionId, error);
    } finally {
      this.reconciling = false;
    }
  }

  private registerSession(sessionID: string): void {
    this.turn.providerSessionId = sessionID;
    this.events.register(sessionID);
    if (!this.appSessionId) this.turn.key = sessionID;
    this.writer.setSessionId?.(sessionID);
    this.send(createNormalizedMessage({ kind: 'session_created', newSessionId: sessionID, sessionId: sessionID, provider: PROVIDER }));
  }

  private async selectModel(client: OpencodeClient) {
    const model = await this.context.resolveResumeModel(this.appSessionId ?? undefined, this.options.model);
    const reference = parseOpenCodeModel(model);
    if (!reference || !this.options.effort) return reference;
    if (this.options.effort === 'default') return { ...reference, variant: 'default' };
    const cached = this.shared && openCodeModels.getCachedModels(this.directory);
    if (cached && cached.OPTIONS.some(option => option.value === `${reference.providerID}/${reference.id}`
      && option.effort?.values.some(entry => entry.value === this.options.effort))) {
      return { ...reference, variant: this.options.effort };
    }
    const signal = AbortSignal.any([this.turn.abortController.signal, AbortSignal.timeout(60_000)]);
    const models = await readOpenCodeModelCatalog(client, this.directory, signal);
    if (!models.length) throw new Error('OpenCode model catalog is empty after startup. Please retry.');
    const native = models.find((entry) => entry.enabled && entry.providerID === reference.providerID && entry.id === reference.id);
    if (!native) throw new Error(`OpenCode model ${model} is unavailable in this project.`);
    const variant = this.options.effort;
    const variants = native.variants.map((entry) => entry.id);
    if (!variants.includes(variant)) {
      throw new Error(`OpenCode model ${model} does not support variant ${variant}. Available: ${variants.join(', ') || 'default only'}.`);
    }
    return { ...reference, variant };
  }

  private async startHost(roz: ReturnType<typeof resolveActiveRozContext>): Promise<OpencodeClient> {
    this.turn.abortController.signal.throwIfAborted();
    this.isRoz = Boolean(roz);
    this.sideChat = Boolean(roz?.sideChat);
    const config = roz ? rozHostConfig(roz) : undefined;
    const customCwd = customWorkingDirectory(this.options);
    this.shared = !roz && !config && !customCwd;
    const signal = this.turn.abortController.signal;
    const start = () => this.shared ? acquireSharedOpenCodeServer(signal) : startOpenCodeServer(signal, customCwd, config, this.sideChat);
    const started = await start().catch(error => {
      if (this.turn.aborted || !isRetryableStartFailure(error)) throw error;
      return start();
    });
    this.turn.server = started.server;
    this.turn.client = started.client;
    this.turn.abortController.signal.throwIfAborted();
    return started.client;
  }

  private async connectEvents(client: OpencodeClient): Promise<void> {
    let connected!: () => void;
    const ready = new Promise<void>((resolve) => { connected = resolve; });
    this.eventLoop = this.consumeEvents(client, connected);
    await Promise.race([
      withTimeout(ready, EVENT_STREAM_CONNECT_TIMEOUT_MS, 'The OpenCode event stream connection timed out.'),
      this.finished.then(() => { throw new Error(this.error ?? 'The OpenCode event stream ended before it connected.'); }),
    ]);
  }

  private async consumeEvents(client: OpencodeClient, connected: () => void): Promise<void> {
    let streamError: unknown;
    try {
      await withOpenCodeStage('event stream', async () => {
        for await (const event of client.event.subscribe({ signal: this.turn.abortController.signal })) {
          if (event.type === 'server.connected') {
            connected();
            void this.reconcileBackground();
            continue;
          }
          try {
            await this.events.handleEvent(event);
          } catch (error) {
            console.error('[OpenCode] Failed to handle an event:', event.type, error);
            if (!this.turn.aborted) this.fail(`Cannot handle OpenCode event ${event.type}: ${readOpenCodeErrorMessage(error)}`);
          }
          }
      });
    } catch (error) {
      streamError = error;
    }
    if (!this.turn.aborted && !this.ended) {
      this.fail(streamError ? `Lost the connection to the OpenCode server: ${readOpenCodeErrorMessage(streamError)}`
        : 'The OpenCode server stopped unexpectedly.');
    }
  }

  private async prepareAndSend(retainedClient?: OpencodeClient): Promise<void> {
    const files = [...normalizeAttachmentDescriptors(this.options.images), ...normalizeAttachmentDescriptors(this.options.files)]
      .map((file) => ({ uri: pathToFileURL(path.resolve(this.directory, file.path)).href, ...(file.name ? { name: file.name } : {}) }));
    const text = typeof this.command === 'string' ? this.command.trim() : '';
    if (!text && files.length === 0) throw new Error('OpenCode needs a message to run.');
    const roz = retainedClient ? null : resolveActiveRozContext(this.directory, this.appSessionId);
    const signal = this.turn.abortController.signal;
    const client = retainedClient ?? await withOpenCodeStage('startup', () => this.startHost(roz));
    if (!retainedClient) {
      const id = this.turn.providerSessionId;
      if (id && unconfirmedStops.get(client)?.has(id)) {
        await waitForRootIdle(client, id, AbortSignal.any([signal, AbortSignal.timeout(SESSION_ABORT_TIMEOUT_MS)]))
          .catch(error => { throw new Error(`OpenCode could not confirm idle after a previous stop: ${readOpenCodeErrorMessage(error)}`); });
        signal.throwIfAborted();
        if (this.turn.aborted) return;
      }
      await withOpenCodeStage('event stream', () => this.connectEvents(client));
    }
    const model = await withOpenCodeStage('model catalog', () => this.selectModel(client));
    const nativeSession = await withOpenCodeStage('session preparation', () => prepareOpenCodeSession(client, {
      reviewer: roz?.role === 'reviewer',
      sessionID: this.turn.providerSessionId, appSessionId: this.appSessionId, directory: this.directory,
      permissionMode: this.options.permissionMode, permissionModeExplicit: this.options.permissionModeExplicit === true, model,
    }, signal));
    this.projectId = nativeSession.projectID;
    const sensorPrompt = roz && sensorUserTurn(roz);
    const rozContextInjected = roz
      ? await withOpenCodeStage('session preparation', () => prepareRozHost(client, this.directory, nativeSession.id, roz, signal, this.appSessionId))
      : false;
    if (!this.turn.providerSessionId) this.registerSession(nativeSession.id);
    signal.throwIfAborted();
    if (this.turn.aborted) return;
    // Cached windows are persisted synchronously. Cold discovery is bounded by the turn signal.
    void recordOpenCodeContextWindows(client, nativeSession.id, this.directory, signal, this.appSessionId, this.shared)
      .catch(error => {
        if (!signal.aborted) console.warn('[OpenCode] Could not record model context windows:', error);
      });
    const input = {
      sessionID: nativeSession.id,
      text: sensorPrompt ?? (roz && !rozContextInjected ? (roz.context ?? text) : text),
      ...(files.length ? { files } : {}),
    };
    if (retainedClient) {
      this.events.resetForeground();
      this.preparingContinuation = false;
    }
    await withOpenCodeStage('prompt', () => {
      if (!roz) return sendOpenCodeInput(client, this.directory, input, signal);
      if (this.context.promptTiming) this.events.beginPrompt(this.context.promptTiming);
      return client.session.prompt(input, { signal }).then(() => undefined);
    });
  }

  private async cleanup(): Promise<void> {
    this.ended = true;
    this.steering.close();
    if (!this.turn.aborted && this.error && (this.foregroundStarted || this.turn.work.tasks.size > 0)) {
      await interruptTurnWork(this.turn);
    }
    clearTimeout(this.backgroundTimer);
    clearInterval(this.reconciliationTimer);
    this.gateway.close();
    if (this.turn.aborted) await this.turn.abortFinished;
    this.turn.abortController.abort();
    this.turn.server?.close();
    // Side Chat admission counts live private hosts, not just the foreground text stream.
    if (this.sideChat) await this.turn.server?.closed;
    await this.eventLoop;
    liveTurns.delete(this.turn);
    this.gateway.close();
  }

  private notificationDetails() {
    return { userId: this.writer.userId ?? null, provider: PROVIDER,
      sessionId: this.sessionId(), sessionName: this.options.sessionSummary };
  }

  private async reportOutcome(): Promise<void> {
    const details = this.notificationDetails();
    if (this.turn.aborted) {
      // The websocket abort handler owns the terminal complete frame.
      await this.turn.abortFinished;
      await nextMacrotask();
      if (!this.completeSent) reportRunStopped({ ...details, stopReason: 'aborted' });
      return;
    }
    if (!this.completeSent) this.send(createCompleteMessage({ provider: PROVIDER, sessionId: this.sessionId(), exitCode: this.error ? 1 : 0 }));
    if (!this.error) {
      if (!this.completeSent) reportRunStopped({ ...details, stopReason: 'completed' });
      if (this.retainedBackground && !this.automaticReply) reportBackgroundCompleted(details);
      return;
    }
    reportRunFailed({ ...details, error: this.error });
    throw new Error(this.error);
  }
}

/** Runtime dispatcher entry point; the run instance owns setup, execution and cleanup. */
async function runOpenCodeTurn(command: string, options: AnyRecord = {}, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<void> {
  const previous = Array.from(liveTurns).reverse().find(turn => turn.key === options.sessionId)?.owner;
  if (previous?.canContinue(options, context)) return previous.continueRun(command, options, writer, context);
  return new OpenCodeRun(command, options, writer, context).run(previous);
}

// Interrupt acknowledges the request before V2 leaves the agent loop. Hold the
// lease until the old execution can no longer reach a replacement subscription.
async function waitForRootIdle(client: OpencodeClient, sessionID: string, signal: AbortSignal): Promise<void> {
  await client.session.wait({ sessionID }, { signal });
  unconfirmedStops.get(client)?.delete(sessionID);
}

/**
 * Stops the turn running for a session: withdraws its open prompts, aborts the
 * OpenCode session so a running tool command ends too, then releases the host lease.
 * The caller sends the terminal `complete` (aborted: true) once this returns.
 */
async function interruptTurnWork(turn: OpenCodeTurn): Promise<void> {
  const client = turn.client;
  if (!client) return;
  const ids = new Set([...(turn.providerSessionId ? [turn.providerSessionId] : []), ...turn.work.tasks.keys()]);
  await Promise.all(Array.from(ids, async (sessionID) => {
    const signal = AbortSignal.timeout(SESSION_ABORT_TIMEOUT_MS);
    try {
      if (sessionID === turn.providerSessionId) {
        await client.session.interrupt({ sessionID }, { signal });
        await waitForRootIdle(client, sessionID, signal);
      } else {
        await turn.work.stop(client, sessionID, turn.directory, signal);
      }
    } catch (error) {
      if (sessionID === turn.providerSessionId) {
        const pending = unconfirmedStops.get(client) ?? new Set<string>();
        pending.add(sessionID);
        unconfirmedStops.set(client, pending);
        const reason = signal.aborted ? 'timed out' : 'failed';
        turn.stopError = new Error(`OpenCode stop ${reason} waiting for the previous execution to become idle: ${readOpenCodeErrorMessage(error)}`);
      }
      console.warn(`[OpenCode] Failed to stop ${sessionID}; releasing its host lease:`, readOpenCodeErrorMessage(error));
    }
  }));
}

async function abortOpenCodeSession(sessionId: string): Promise<boolean> {
  const turns = Array.from(liveTurns).filter((turn) => turn.key === sessionId);
  await Promise.all(turns.map(abortOpenCodeTurn));
  const failure = turns.find(turn => turn.stopError)?.stopError;
  if (failure) throw failure;
  return turns.length > 0;
}

async function abortOpenCodeTurn(turn: OpenCodeTurn): Promise<void> {
  // A second stop (Stop pressed twice, Esc twice) waits for the first one, so
  // the run is reported stopped only once the turn really has been.
  if (turn.aborted) {
    await turn.abortFinished;
    return;
  }

  // Flagged synchronously so the turn emits no `complete` of its own.
  turn.aborted = true;
  turn.abortFinished = (async () => {
    cancelOpenCodePrompts([turn.key, turn.providerSessionId]);

    await interruptTurnWork(turn);

    turn.abortController.abort();
    turn.server?.close();
  })();
  turn.finish();

  await turn.abortFinished;
}

/**
 * Applies the chat's answer to a pending OpenCode permission or question.
 * Called for every provider's requests, so unknown ids are ignored.
 */
/**
 * Whether a turn is running for a session. Used by the OpenCode sessions
 * provider, which treats subagents of a running turn as still in progress.
 */
export function isOpenCodeSessionActive(sessionId: string): boolean {
  return Array.from(liveTurns).some((turn) => turn.key === sessionId || turn.work.runningTasks.some((task) => task.taskId === sessionId));
}

/**
 * The OpenCode runtime facet. Used by the OpenCode provider wrapper, through
 * which providerRuntimeService runs chat turns, scheduled messages and
 * /api/agent runs, and routes the chat's permission answers.
 */
export const opencodeRuntime = {
  askSideQuestion: askOpenCodeSideQuestion,
  run: runOpenCodeTurn,
  async steer(sessionId: string, command: string, options: AnyRecord): Promise<boolean> {
    const turn = [...liveTurns].find(candidate => candidate.key === sessionId && !candidate.aborted);
    return turn ? turn.steer(command, options) : false;
  },
  abort: abortOpenCodeSession,
  listBackgroundWork: () => Array.from(liveTurns)
    .map((turn) => ({ sessionId: turn.key, tasks: turn.work.runningTasks }))
    .filter((work) => work.tasks.length > 0),
  async stopBackgroundTask(sessionId: string, taskId: string): Promise<boolean> {
    const turn = Array.from(liveTurns).find((candidate) => candidate.key === sessionId && candidate.work.tasks.has(taskId));
    if (!turn?.client) return false;
    await turn.work.stop(turn.client, taskId, turn.directory, AbortSignal.timeout(SESSION_ABORT_TIMEOUT_MS));
    // The terminal event removes the task only once native cleanup finishes.
    return true;
  },
  permissions: {
    resolve: resolveOpenCodePrompt,
    listPending: getPendingOpenCodePrompts,
  },
};
