import { codexContextWindow } from '@/modules/providers/list/codex/codex-window.provider.js';
import { codexAppServer, type CodexRpcConnection } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { CodexRunEvents } from '@/modules/providers/list/codex/codex-events.provider.js';
import { codexPermissions, CodexRunPermissions } from '@/modules/providers/list/codex/codex-permissions.provider.js';
import { notifyBackgroundWorkCompleted, notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { appendFilesInputTag, buildCodexInputItems, normalizeImageDescriptors } from '@/shared/image-attachments.js';
import { createCompleteMessage } from '@/shared/utils.js';
import type { AnyRecord, ProviderRuntimeContext, ProviderRuntimeWriter, SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';

import { CodexRozHost } from './codex-roz.provider.js';

const active = new Map<string, CodexRun>();
const MAX_RUN_MS = 4 * 60 * 60 * 1000;
// Native agents can deliver their answer in a new parent turn after becoming idle.
const BACKGROUND_DELIVERY_GRACE_MS = 5000;

// Notifications and RPC requests can beat the turn/start response. Hold only
// first arrival times until the ACK identifies the actual root turn.
class CodexPromptTiming {
  private readonly early = new Map<string, number>();
  private turnId?: string;
  private done = false;

  constructor(private timing: NonNullable<ProviderRuntimeContext['promptTiming']>, private root: string) {
    timing.sent();
  }

  confirm(id: unknown) {
    if (typeof id !== 'string' || !id) {
      this.done = true;
      return;
    }
    this.turnId = id;
    const at = this.early.get(id);
    if (at !== undefined) {
      this.timing.output(at);
      this.done = true;
    }
    this.early.clear();
  }

  event(method: string, params: AnyRecord, request: boolean) {
    if (params.threadId !== this.root) return;
    // Dynamic RPC tools are not projected as normalized cards.
    if (method === 'item/tool/call' && request) this.timing.incomplete();
    const id = params.turnId;
    if (this.done || typeof id !== 'string' || !id || id.length > 128 || (this.turnId && this.turnId !== id)) return;
    if (request) {
      if (method !== 'item/tool/call' || !params.tool) return;
    } else if (method === 'item/started') {
      if (!params.item?.id || !['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall',
        'webSearch', 'collabAgentToolCall', 'imageView', 'imageGeneration'].includes(params.item.type)) return;
    } else if (!['item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'item/plan/delta'].includes(method)
      || typeof params.delta !== 'string' || !params.delta.trim()) return;
    if (this.turnId) {
      this.timing.output();
      this.done = true;
    } else if (!this.early.has(id)) {
      if (this.early.size === 4) this.done = true; // Never time a later delta after losing an arrival.
      else this.early.set(id, performance.now());
    }
  }
}

/** One owned thread tree; kept alive through background work and its delivery turns. */
class CodexRun {
  connection?: CodexRpcConnection;
  readonly events: CodexRunEvents;
  lifetime?: Promise<void>;
  private roz: CodexRozHost | null = null;
  private reportedComplete = false;
  private readonly steering = new Map<string, Promise<boolean>>();
  private generation = 0;
  private readonly output: ProviderRuntimeWriter;
  private permissions?: CodexRunPermissions;
  private threadId = '';
  private stopped = false;
  private mainComplete = false;
  private failure?: Error;
  private turnOptions?: AnyRecord;
  private awaitingPlan = false;
  private readonly subscribedChildren = new Set<string>();
  private reconciling = false;
  private childTerminalProbes = 0;
  private finish?: () => void;
  private deadline?: ReturnType<typeof setTimeout>;
  private settleTimer?: ReturnType<typeof setTimeout>;
  private currentTurn?: { resolve: () => void; reject: (error: Error) => void };
  constructor(private options: AnyRecord, private writer: ProviderRuntimeWriter, private context: ProviderRuntimeContext) {
    const readWriter = () => this.writer;
    this.output = {
      send: message => readWriter().send(message),
      get userId() {
        return readWriter().userId;
      },
    };
    this.events = new CodexRunEvents(this.output, () => this.context, () => this.sessionId, () => this.threadId);
  }

  get sessionId(): string {
    return this.options.sessionId || this.threadId;
  }

  private resetDeadline(): void {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => this.fail(new Error('Codex run exceeded its four-hour time limit')), MAX_RUN_MS);
  }

  start(command: string): Promise<void> {
    const turn = new Promise<void>((resolve, reject) => {
      this.currentTurn = { resolve, reject };
    });
    this.lifetime = this.runHost(command);
    return turn;
  }

  private async runHost(command: string): Promise<void> {
    let reconciliation: ReturnType<typeof setInterval> | undefined;
    let terminalError: Error | undefined;
    try {
      const completed = new Promise<void>(resolve => {
        this.finish = resolve;
      });
      this.resetDeadline();
      this.roz = CodexRozHost.forSession(this.options.projectPath || this.options.cwd, this.sessionId);
      this.connection = await codexAppServer.connect();
      if (this.stopped) {
        return;
      }
      this.permissions = new CodexRunPermissions(
        this.connection,
        this.output,
        () => this.sessionId,
        this.options.permissionMode ?? 'default',
        this.options.unattended === true,
      );
      this.connection.onClose(error => {
        if (!this.stopped) {
          this.fail(error);
        }
      });
      let timing: CodexPromptTiming | undefined;
      this.connection.onMessage(message => {
        try {
          if (timing && !this.stopped && message.method && message.params) {
            timing.event(message.method, message.params, message.id !== undefined);
          }
          if (message.method && message.id !== undefined) {
            if (this.roz && message.method === 'item/tool/call' && message.params?.tool?.startsWith('roz_')) {
              this.handleRozRequest(message.id, message.method, message.params ?? {});
              return;
            }
            this.permissions!.handle(message.id, message.method, message.params ?? {});
          } else if (message.method) {
            this.notification(message.method, message.params ?? {});
          }
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        }
      });
      const turn = await this.prepare(command);
      this.turnOptions = turn;
      if (this.stopped) {
        return;
      }
      if (this.failure) {
        throw this.failure;
      }
      reconciliation = setInterval(() => {
        void this.reconcileChildren();
      }, 2000);
      if (this.context.promptTiming) timing = new CodexPromptTiming(this.context.promptTiming, this.threadId);
      const started = await this.connection.call('turn/start', turn);
      timing?.confirm(started?.turn?.id);
      await completed;
      if (this.failure) {
        throw this.failure;
      }
      if (!this.stopped) {
        this.reportComplete();
        if (this.events.hadChildren) {
          notifyBackgroundWorkCompleted({ userId: this.writer.userId ?? null, provider: 'codex', sessionId: this.sessionId as AnyRecord['sessionId'], sessionName: this.options.sessionSummary });
        }
      }
    } catch (error) {
      if (!this.stopped) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.events.emit({ kind: 'error', content: failure.message });
        this.writer.send(createCompleteMessage({ provider: 'codex', sessionId: this.threadId || this.sessionId, exitCode: 1 }));
        notifyRunFailed({ userId: this.writer.userId ?? null, provider: 'codex', sessionId: this.sessionId as AnyRecord['sessionId'], sessionName: this.options.sessionSummary, error: failure });
        terminalError = failure;
      }
    } finally {
      clearTimeout(this.deadline);
      this.deadline = undefined;
      clearInterval(reconciliation);
      clearTimeout(this.settleTimer);
      this.permissions?.resolved();
      this.events.stopAll();
      this.stopped = true;
      await this.connection?.dispose();
      if (active.get(this.sessionId) === this) {
        active.delete(this.sessionId);
      }
      const turn = this.currentTurn;
      this.currentTurn = undefined;
      if (terminalError) {
        turn?.reject(terminalError);
      } else {
        turn?.resolve();
      }
    }
  }

  private handleRozRequest(id: string | number, method: string, params: AnyRecord) {
    if (method !== 'item/tool/call' || params.threadId !== this.threadId) {
      this.connection!.rejectRequest(id, 'Unavailable in Roz sessions.');
      return;
    }
    void this.roz!.toolCall(params).then(
      result => this.connection!.respond(id, result),
      error => this.connection!.respond(id, { success: false, contentItems: [{ type: 'inputText', text: String(error) }] }),
    );
  }

  async abort(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (!this.reportedComplete && !this.failure) {
      notifyRunStopped({ userId: this.writer.userId ?? null, provider: 'codex',
        sessionId: this.sessionId as AnyRecord['sessionId'], sessionName: this.options.sessionSummary,
        stopReason: 'aborted' });
    }
    this.permissions?.resolved();
    try {
      await Promise.all([...this.events.activeTurns].map(([threadId, turnId]) => this.connection?.call('turn/interrupt', { threadId, turnId })));
    } catch (error) {
      console.warn('[Codex] Interrupt failed; closing the owned server:', error);
    } finally {
      this.connection?.close();
      this.finish?.();
    }
  }

  async stopTask(taskId: string): Promise<boolean> {
    if (!this.connection || !this.events.tasks.has(taskId)) {
      return false;
    }
    const terminal = this.events.terminals.get(taskId);
    if (terminal) {
      const result = await this.connection.call('thread/backgroundTerminals/terminate', terminal);
      if (!result.terminated) {
        return false;
      }
      this.events.finishTerminal(taskId, 'stopped');
      this.checkComplete();
      return true;
    }
    const turnId = this.events.activeTurns.get(taskId);
    if (!turnId) {
      // Metadata is local to this owned server; never resume an external thread to interrupt it.
      const result = await this.connection.call('thread/read', { threadId: taskId, includeTurns: true });
      const running = result.thread?.turns?.findLast((turn: AnyRecord) => turn.status === 'inProgress');
      if (!running?.id) {
        return false;
      }
      await this.connection.call('turn/interrupt', { threadId: taskId, turnId: running.id });
    } else {
      await this.connection.call('turn/interrupt', { threadId: taskId, turnId });
    }
    this.events.taskState(taskId, 'stopped');
    this.checkComplete();
    return true;
  }
  steer(command: string, options: AnyRecord): Promise<boolean> {
    const messageId = typeof options.messageId === 'string' && options.messageId.length > 0
      ? options.messageId
      : null;
    if (!messageId) {
      return this.sendSteer(command, options);
    }
    const existing = this.steering.get(messageId);
    if (existing) return existing;
    const submitted = this.sendSteer(command, options);
    this.steering.set(messageId, submitted);
    return submitted;
  }

  private async sendSteer(command: string, options: AnyRecord): Promise<boolean> {
    const turnId = this.events.activeTurns.get(this.threadId);
    if ((this.roz && options.rozReply !== true) || !turnId || !this.connection || this.stopped || this.reportedComplete || this.mainComplete) {
      return false;
    }
    const cwd = this.options.cwd || this.options.projectPath || process.cwd();
    const images = normalizeImageDescriptors(options.images);
    const text = appendFilesInputTag(command, options.files);
    const input = buildCodexInputItems(text || 'Please analyze the attached image(s).', images, cwd)
      .map(item => item.type === 'text' ? { ...item, text_elements: [] } : { ...item, type: 'localImage' });
    try {
      const result = await this.connection.call('turn/steer', {
        threadId: this.threadId, expectedTurnId: turnId,
        clientUserMessageId: options.messageId, input,
      }, { disconnectOnTimeout: false });
      if (result?.turnId !== turnId) throw new Error('Codex returned an unexpected steering turn ID');
      // Native completion can win before terminal probes finish and the submission settles.
      return !this.roz || (!this.stopped && this.events.activeTurns.get(this.threadId) === turnId);
    } catch (error) {
      // Only a native precondition rejection is safe to resend as a new turn.
      if (error instanceof Error && 'code' in error && error.code === -32600
        && /no active turn|turn.*mismatch|expected.*turn/i.test(error.message)) return false;
      throw error;
    }
  }

  private async prepare(command: string): Promise<AnyRecord> {
    const { sessionId, model, effort, files, images } = this.options;
    const cwd = this.options.cwd || this.options.projectPath || process.cwd();
    const providerSessionId = this.context.resolveProviderSessionId(sessionId);
    const resolvedModel = await this.context.resolveResumeModel(sessionId, model);
    const mode = this.options.permissionMode ?? 'default';
    const sandbox = mode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write';
    const approvalPolicy = mode === 'bypassPermissions' ? 'never' : 'on-request';
    const approvalsReviewer = mode === 'auto' ? 'auto_review' : 'user';
    const catalog = await this.context.getProviderModels();
    const selectedModel = resolvedModel || catalog.DEFAULT;
    const levels = catalog.OPTIONS.find(option => option.value === selectedModel)?.effort;
    const requestedEffort = this.roz && effort === 'default' ? levels?.default : effort;
    const resolvedEffort = levels?.values.some(level => level.value === requestedEffort) ? requestedEffort : null;
    const result = await this.connection!.call(providerSessionId ? 'thread/resume' : 'thread/start', {
      ...(providerSessionId ? { threadId: providerSessionId, excludeTurns: true } : {}),
      model: selectedModel, cwd, sandbox, approvalPolicy, approvalsReviewer,
      ...await this.roz?.threadOptions(Boolean(providerSessionId)),
    });
    if (!result.thread?.id) {
      throw new Error('Codex returned no thread id');
    }
    this.threadId = result.thread.id;
    const settings = await this.connection!.call('config/read', { cwd }).catch(() => undefined);
    this.events.model = selectedModel;
    this.events.contextWindow = await codexContextWindow(selectedModel, cwd, settings?.config);
    active.set(this.sessionId, this);
    this.writer.setSessionId?.(this.threadId);
    if (!providerSessionId) {
      this.events.emit({ kind: 'session_created', sessionId: this.threadId, newSessionId: this.threadId });
    }
    const normalizedImages = normalizeImageDescriptors(images);
    const text = appendFilesInputTag(this.roz?.userPrompt ?? command, files) || (normalizedImages.length ? 'Please analyze the attached image(s).' : command);
    const input = buildCodexInputItems(text.trim() ? text : 'Please analyze the attached image(s).', normalizedImages, cwd)
      .map(item => item.type === 'text' ? { ...item, text_elements: [] } : { ...item, type: 'localImage' });
    // Resume of an already-loaded thread retains its old settings. Apply the
    // requested policy at turn/start as well, including when tightening access.
    const sandboxPolicy = mode === 'bypassPermissions'
      ? { type: 'dangerFullAccess' }
      : result.sandbox?.type === 'workspaceWrite'
        ? result.sandbox
        : { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    return {
      threadId: this.threadId, input, model: selectedModel, effort: resolvedEffort,
      approvalPolicy, approvalsReviewer, sandboxPolicy,
      ...this.roz?.turnOptions(),
      collaborationMode: { mode: mode === 'plan' ? 'plan' : 'default', settings: { model: selectedModel, reasoning_effort: resolvedEffort, developer_instructions: null } },
    };
  }

  private notification(method: string, params: AnyRecord): void {
    if (method === 'serverRequest/resolved') {
      this.permissions?.resolved(params.requestId);
    }
    this.events.handle(method, params);
    if (method === 'turn/started' && params.threadId === this.threadId) {
      this.mainComplete = false;
      this.generation++;
    }
    if (method === 'turn/completed') {
      this.permissions?.resolved(undefined, params.threadId);
      if (params.threadId !== this.threadId && this.events.taskCards.has(params.threadId)) {
        void this.refreshFinishedChild(params.threadId);
      }
      if (params.threadId === this.threadId) {
        if (params.turn.status === 'completed') {
          void this.completeTurn(this.generation).catch(error => this.fail(error));
        } else {
          this.fail(new Error(params.turn.error?.message ?? `Codex turn ${params.turn.status}`));
        }
      }
    }
    if (method === 'error' && !params.willRetry && (!params.threadId || params.threadId === this.threadId)) {
      this.fail(new Error(params.error?.message ?? 'Codex error'));
    }
    this.checkComplete();
  }
  private async reconcileChildren(): Promise<void> {
    if (this.reconciling || this.stopped || !this.connection) {
      return;
    }
    this.reconciling = true;
    try {
      for (const [threadId, task] of [...this.events.tasks]) {
        if (task.taskType !== 'agent') {
          continue;
        }
        if (this.stopped) {
          break;
        }
        const subscribe = !this.subscribedChildren.has(threadId);
        const result = await this.connection.call(subscribe ? 'thread/resume' : 'thread/read', {
          threadId, ...(subscribe ? { excludeTurns: true } : { includeTurns: false }),
        });
        this.subscribedChildren.add(threadId);
        const status = result.thread?.status?.type;
        if (status === 'idle') {
          this.events.taskState(threadId, 'completed');
        }
        if (status === 'systemError') {
          this.events.taskState(threadId, 'failed');
        }
      }
      await this.refreshAllTerminals();
      this.checkComplete();
    } catch (error) {
      if (!this.stopped) {
        console.warn('[Codex] Child reconciliation failed:', error);
      }
    } finally {
      this.reconciling = false;
    }
  }

  canContinue(nativeId: string | null): boolean {
    return !this.roz && this.mainComplete && !this.awaitingPlan && !this.stopped && !this.failure && nativeId === this.threadId;
  }

  async continueRun(command: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<void> {
    // Turn N-1 already reported completion; resolve its caller before handing the host to Turn N
    // so a failure in Turn N never rejects Turn N-1's already-completed caller.
    const previousTurn = this.currentTurn;
    this.currentTurn = undefined;
    previousTurn?.resolve();

    const turn = new Promise<void>((resolve, reject) => {
      this.currentTurn = { resolve, reject };
    });
    // Prevent an unhandled rejection if runHost() fails while prepare() or turn/start is awaited.
    turn.catch(() => undefined);
    this.mainComplete = false;
    this.generation++;
    this.reportedComplete = false;
    clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
    this.steering.clear();
    this.resetDeadline();
    // Retract only stale parent-thread approvals; keep live background child-thread approvals answerable.
    this.permissions?.resolved(undefined, this.threadId);
    this.options = options;
    this.writer = writer;
    this.context = context;
    this.permissions?.setPermissionMode(options.permissionMode ?? 'default');
    try {
      this.turnOptions = await this.prepare(command);
      if (this.stopped) {
        return turn;
      }
      await this.connection!.call('turn/start', this.turnOptions);
    } catch (error) {
      if (!this.stopped) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    }
    return turn;
  }
  private async completeTurn(generation: number): Promise<void> {
    await this.refreshAllTerminals();
    if (generation !== this.generation || this.stopped) {
      return;
    }
    this.mainComplete = true;
    this.offerPlan();
    if (!this.awaitingPlan) {
      this.reportComplete();
    }
    this.checkComplete();
  }

  private reportComplete(): void {
    if (this.reportedComplete) {
      return;
    }
    this.reportedComplete = true;
    this.writer.send(createCompleteMessage({ provider: 'codex', sessionId: this.threadId, actualSessionId: this.threadId, exitCode: 0 }));
    notifyRunStopped({ userId: this.writer.userId ?? null, provider: 'codex', sessionId: this.sessionId as AnyRecord['sessionId'], sessionName: this.options.sessionSummary, stopReason: 'completed' });
  }
  private async refreshFinishedChild(threadId: string): Promise<void> {
    this.childTerminalProbes++;
    try {
      await this.refreshTerminals(threadId);
    } catch (error) {
      if (!this.stopped) {
        console.warn('[Codex] Finished child terminal lookup unavailable:', error);
      }
    } finally {
      this.childTerminalProbes--;
      this.checkComplete();
    }
  }
  private async refreshAllTerminals(): Promise<void> {
    const owners = new Set([this.threadId, ...this.events.terminals.values()].map(value => typeof value === 'string' ? value : value.threadId));
    for (const [id, task] of this.events.tasks) {
      if (task.taskType === 'agent') {
        owners.add(id);
      }
    }
    for (const id of owners) {
      await this.refreshTerminals(id);
    }
  }
  private async refreshTerminals(threadId: string): Promise<void> {
    const terminals: AnyRecord[] = [];
    let cursor: string | null = null;
    const cursors = new Set<string>();
    do {
      const result = await this.connection!.call('thread/backgroundTerminals/list', { threadId, cursor, limit: 100 });
      if (!Array.isArray(result?.data)) {
        throw new Error('Invalid Codex background terminal list');
      }
      terminals.push(...result.data);
      cursor = result.nextCursor ?? null;
      if (cursor && (cursors.has(cursor) || cursors.size >= 100)) {
        throw new Error('Codex terminal pagination did not terminate');
      }
      if (cursor) {
        cursors.add(cursor);
      }
    } while (cursor);
    this.events.setTerminals(threadId, terminals);
  }

  private offerPlan(): void {
    if (
      this.turnOptions?.collaborationMode.mode !== 'plan'
      || !this.events.proposedPlan
      || this.awaitingPlan
      || this.options.unattended === true
      || Boolean(this.roz)
    ) {
      return;
    }
    this.awaitingPlan = true;
    this.permissions!.proposePlan(this.events.proposedPlan, decision => {
      this.awaitingPlan = false;
      this.mainComplete = false;
      this.events.proposedPlan = undefined;
      const previous = this.turnOptions!;
      this.turnOptions = {
        ...previous,
        input: [{ type: 'text', text: decision.allow ? 'Implement the plan.' : decision.message || 'Please revise the plan.', text_elements: [] }],
        collaborationMode: { ...previous.collaborationMode, mode: decision.allow ? 'default' : 'plan' },
      };
      void this.connection!.call('turn/start', this.turnOptions).catch(error => this.fail(error));
    });
  }

  private checkComplete(): void {
    if (!this.mainComplete || this.events.tasks.size || this.failure || this.awaitingPlan || this.childTerminalProbes > 0) {
      clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
      return;
    }
    if (this.settleTimer) {
      return;
    }
    this.settleTimer = setTimeout(() => this.finish?.(), this.events.hadChildren ? BACKGROUND_DELIVERY_GRACE_MS : 0);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.finish?.();
  }
}
/** Codex provider's main runtime and replayable approval/background-work gateways. */
async function askCodexSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  _context: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  if (!request.providerSessionId) {
    return { status: 'error', error: 'This Codex session has no provider thread to ask a side question on yet.', answer: '' };
  }

  let answer = '';
  try {
    const text = await codexAppServer.askSideQuestion({
      threadId: request.providerSessionId,
      cwd: request.projectPath || '',
      model: request.model || '',
      question: request.question,
      signal: request.signal,
    }, (delta) => {
      answer += delta;
      sink.delta(delta);
    });
    return { status: 'done', answer: text };
  } catch (error) {
    return { status: 'error', error: error instanceof Error ? error.message : String(error), answer };
  }
}


export const codexRuntime = {
  askSideQuestion: askCodexSideQuestion,
  async steer(sessionId: string, command: string, options: AnyRecord): Promise<boolean> {
    return await active.get(sessionId)?.steer(command, options) ?? false;
  },
  async run(command: string, options: AnyRecord, writer: ProviderRuntimeWriter, context: ProviderRuntimeContext): Promise<void> {
    const previous = active.get(options.sessionId);
    if (previous?.canContinue(context.resolveProviderSessionId(options.sessionId))) {
      await previous.continueRun(command, options, writer, context);
      return;
    }
    if (previous) {
      await previous.abort();
      try {
        await previous.lifetime;
      } catch {
        // Ignore prior run failures so a rejected previous lifetime never blocks a new turn.
      }
    }
    const run = new CodexRun(options, writer, context);
    if (options.sessionId) {
      active.set(options.sessionId, run);
    }
    await run.start(command);
  },
  async abort(sessionId: string): Promise<boolean> {
    const run = active.get(sessionId);
    if (!run) {
      return false;
    }
    await run.abort();
    return true;
  },
  permissions: codexPermissions,
  listBackgroundWork() {
    return [...active].filter(([, run]) => run.events.tasks.size > 0).map(([sessionId, run]) => ({ sessionId, tasks: [...run.events.tasks.values()] }));
  },
  async stopBackgroundTask(sessionId: string, taskId: string): Promise<boolean> {
    return await active.get(sessionId)?.stopTask(taskId) ?? false;
  },
};
