import path from 'node:path';

import type { OpenCodeClient, OpenCodeEvent, SessionMessageInfo, JsonValue } from '@opencode/client';

import type { AnyRecord, BackgroundTaskSummary, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage, isOpenCodeNotFoundError, readOpenCodeErrorMessage } from '@/shared/utils.js';

import { withOpenCodeDb } from './opencode-db.provider.js';
import { OpenCodeEventProjector } from './opencode-events.provider.js';
import type { OpenCodeBackgroundWork } from './opencode-background.provider.js';
import type { OpenCodePermissionGateway } from './opencode-permissions.provider.js';

const CHILD_ROOT_REFRESH_COALESCE_MS = 100;

function findShellMessageId(sessionId: string, shellId: string): string {
  const row = withOpenCodeDb((db) =>
    db.prepare("SELECT id FROM session_message WHERE session_id = ? AND type = 'shell' AND json_extract(data, '$.shellID') = ?")
      .get(sessionId, shellId) as { id: string } | undefined,
  );
  if (!row) throw new Error(`OpenCode shell message not found: ${shellId}`);
  return row.id;
}

/** Runtime delegates native event ownership, ordered snapshot reads and child projection to this router. */
export class OpenCodeTurnEvents {
  private readonly shellMessageIds = new Map<string, string>();
  private readonly ownedSessions = new Set<string>();
  private readonly foreignSessions = new Set<string>();
  private messageQueue = Promise.resolve();
  private sawBusy = false;
  private readonly reportedTasks = new Map<string, BackgroundTaskSummary>();
  private readonly rootToolMessages = new Set<string>();
  private readonly settledChildren = new Set<string>();
  private readonly childToolIds = new Map<string, string>();
  private readonly childProjectors = new Map<string, OpenCodeEventProjector>();
  private readonly toolProgress = new Map<string, Record<string, JsonValue>>();
  private rootToolRefreshTimer?: ReturnType<typeof setTimeout>;

  private flushRootToolRefresh() {
    if (this.rootToolRefreshTimer) {
      clearTimeout(this.rootToolRefreshTimer);
      this.rootToolRefreshTimer = undefined;
    }
    if (this.context.finished() || this.host.aborted) return;
    for (const messageID of this.rootToolMessages) this.forwardMessage(messageID);
  }

  private scheduleRootToolRefresh() {
    if (this.rootToolMessages.size === 0 || this.rootToolRefreshTimer) return;
    this.rootToolRefreshTimer = setTimeout(() => {
      this.rootToolRefreshTimer = undefined;
      this.flushRootToolRefresh();
    }, CHILD_ROOT_REFRESH_COALESCE_MS);
    this.rootToolRefreshTimer.unref();
  }
  private readonly projector: OpenCodeEventProjector;

  constructor(private readonly host: {
    client: OpenCodeClient | null;
    providerSessionId: string | null;
    abortController: AbortController;
    aborted: boolean;
    work: OpenCodeBackgroundWork;
  }, private readonly context: {
    directory: string;
    gateway: OpenCodePermissionGateway;
    ownsGlobalForm(): boolean;
    sessionId(): string;
    normalize: ProviderRuntimeContext['normalizeMessage'];
    send: ProviderRuntimeWriter['send'];
    finished(): boolean;
    fail(message: string): void;
    inboxDelivered?(id: string): void;
    inboxCancelled?(id: string): void;
    foregroundBusy(startedAt: number): void;
    foregroundFinished(): void;
    settleBackground(): void;
    sendTokenUsage(): void;
  }) {
    this.projector = new OpenCodeEventProjector(context.sessionId, context.send, context.normalize);
    if (host.providerSessionId) this.register(host.providerSessionId);
  }

  resetForeground(): void {
    // A trailing session.idle from the last execution is not the next reply.
    this.sawBusy = false;
  }

  // The activity strip folds these onto the original tool call, even when
  // completion arrives through another turn's writer or a reconciliation.
  private publishTaskChanges(status = 'completed'): void {
    const running = new Map(this.host.work.runningTasks.map(task => [task.taskId, task]));
    for (const task of running.values()) {
      if (this.reportedTasks.get(task.taskId)?.toolUseId === task.toolUseId) continue;
      this.reportedTasks.set(task.taskId, task);
      this.context.send(createNormalizedMessage({
        kind: 'task_status', event: 'started', ...task, status: 'running',
        provider: 'opencode', sessionId: this.context.sessionId(),
      }));
    }
    for (const [id, task] of this.reportedTasks) {
      if (running.has(id)) continue;
      this.reportedTasks.delete(id);
      this.context.send(createNormalizedMessage({
        kind: 'task_status', event: 'notification', ...task, status,
        provider: 'opencode', sessionId: this.context.sessionId(),
      }));
    }
  }

  register(sessionId: string): void { this.ownedSessions.add(sessionId); }

  flush(): Promise<void> { return this.messageQueue; }

  /** Runtime reconciliation republishes cards after correcting missed terminal events. */
  async refreshBackgroundCards(): Promise<void> {
    this.publishTaskChanges();
    for (const messageID of this.rootToolMessages) this.forwardMessage(messageID);
    await this.messageQueue;
  }

  // A resumed child emits no session.created event. Verify its ancestry before
  // routing requests; never accept an unrelated session just because it shares a server.
  private ownsSession = async (sessionID: string): Promise<boolean> => {
    if (!this.host.providerSessionId) return false;
    if (this.ownedSessions.has(sessionID)) return true;
    const ancestors = new Set<string>();
    let current: string | undefined = sessionID;
    while (current && !this.ownedSessions.has(current)) {
      if (ancestors.has(current) || this.foreignSessions.has(current)) return false;
      ancestors.add(current);
      try {
        const session = await this.host.client!.session.get({ sessionID: current }, {
          signal: AbortSignal.any([this.host.abortController.signal, AbortSignal.timeout(5000)]),
        });
        current = session.parentID;
      } catch (error) {
        // An unknown ID may be another chat's disappearing session. A failed
        // lookup must neither authorize the event nor terminate this run.
        if (!isOpenCodeNotFoundError(error) && !this.host.abortController.signal.aborted) {
          console.warn('[OpenCode] Could not verify session ancestry:', sessionID, readOpenCodeErrorMessage(error));
        }
        return false;
      }
    }
    if (!current) {
      // A shared stream broadcasts every delta. Resolve unrelated ancestry just once.
      for (const ancestor of ancestors) this.foreignSessions.add(ancestor);
      return false;
    }
    for (const ancestor of ancestors) this.ownedSessions.add(ancestor);
    return true;
  };

  private applyToolProgress = (message: SessionMessageInfo) => {
    if (message.type !== 'assistant') return;
    for (const part of message.content) {
      if (part.type !== 'tool') continue;
      const key = `${message.id}:${part.id}`;
      if (part.state.status === 'running') {
        part.state.metadata = { ...part.state.metadata, ...this.toolProgress.get(key) };
      } else {
        this.toolProgress.delete(key);
      }
    }
  };

  private trackSpawnedChildren = (message: SessionMessageInfo, messageID: string, nativeSessionId: string) => {
    if (message.type !== 'assistant') return;
    for (const part of message.content) {
      if (part.type !== 'tool' || (part.name !== 'subagent' && part.name !== 'task')) continue;
      if (nativeSessionId === this.host.providerSessionId) this.rootToolMessages.add(messageID);
      const metadata = 'metadata' in part.state ? part.state.metadata : undefined;
      const childID = metadata?.sessionID;
      if (metadata?.status !== 'running' || typeof childID !== 'string' || this.settledChildren.has(childID)) continue;
      this.ownedSessions.add(childID);
      this.childToolIds.set(childID, part.id);
    }
  };

  // Serialize message reads so text, tools and the final completion stay ordered.
  private forwardMessage = (
    messageID: string,
    progress?: { id: string; metadata: Record<string, JsonValue> },
    nativeSessionId = this.host.providerSessionId!,
    parentToolUseId?: string,
  ) => {
    if (progress) {
      const key = `${messageID}:${progress.id}`;
      this.toolProgress.set(key, { ...this.toolProgress.get(key), ...progress.metadata });
    }
    this.messageQueue = this.messageQueue.then(async () => {
      const message = await this.host.client!.session.message.get({
        sessionID: nativeSessionId, messageID,
      }, { signal: this.host.abortController.signal });
      this.applyToolProgress(message);
      this.trackSpawnedChildren(message, messageID, nativeSessionId);
      this.host.work.track(message, nativeSessionId !== this.host.providerSessionId, nativeSessionId);
      for (const normalized of this.context.normalize({ type: 'session.message', message }, this.context.sessionId())) {
        this.projector.publish(parentToolUseId ? { ...normalized, parentToolUseId } : normalized);
      }
      if (message.type === 'assistant' && message.content.some(part => part.type === 'tool')) this.publishTaskChanges();
    }).catch((error) => {
      if (!this.host.aborted) this.context.fail(`Cannot read OpenCode message: ${readOpenCodeErrorMessage(error)}`);
    });
  };

  private forwardShell = (event: Extract<OpenCodeEvent, { type: 'session.shell.started' | 'session.shell.ended' }>, parentToolUseId?: string) => {
    const { shell, sessionID } = event.data;
    const key = `${sessionID}:${shell.id}`;
    const messageId = event.type === 'session.shell.started'
      ? event.id.replace(/^evt_/, 'msg_')
      : this.shellMessageIds.get(key) ?? findShellMessageId(sessionID, shell.id);
    this.shellMessageIds.set(key, messageId);
    this.host.work.trackNativeShell(event, Boolean(parentToolUseId));
    this.publishTaskChanges(event.type === 'session.shell.ended' && shell.exit !== 0 ? 'failed' : 'completed');
    this.forwardMessage(messageId, undefined, sessionID, parentToolUseId);
    if (event.type === 'session.shell.ended') void this.messageQueue.then(this.context.settleBackground);
  };

  private handleChildEvent = async (event: OpenCodeEvent) => {
    const data = event.data as AnyRecord;
    await this.messageQueue;
    const parentToolUseId = this.childToolIds.get(data.sessionID);
    if (parentToolUseId) {
      let childProjector = this.childProjectors.get(data.sessionID);
      if (!childProjector) {
        childProjector = new OpenCodeEventProjector(this.context.sessionId, (message) => this.context.send({ ...message, parentToolUseId }), this.context.normalize);
        this.childProjectors.set(data.sessionID, childProjector);
      }
      if (childProjector.handle(event)) return;
      switch (event.type) {
        case 'session.shell.started':
        case 'session.shell.ended':
          this.forwardShell(event, parentToolUseId);
          break;
        case 'session.text.ended':
        case 'session.reasoning.ended':
        case 'session.tool.called':
        case 'session.tool.success':
        case 'session.tool.failed':
          this.forwardMessage(event.data.assistantMessageID, undefined, data.sessionID, parentToolUseId);
          break;
        case 'session.tool.progress':
          this.forwardMessage(event.data.assistantMessageID, event.data, data.sessionID, parentToolUseId);
          break;
      }
    }
    if (event.type === 'session.execution.started') {
      this.settledChildren.delete(data.sessionID);
      this.host.work.executionStarted(data.sessionID);
      const child = await this.host.client!.session.get({ sessionID: data.sessionID }, { signal: this.host.abortController.signal });
      if (!this.host.work.tasks.has(data.sessionID)) this.host.work.tasks.set(data.sessionID, {
        taskId: data.sessionID, toolUseId: data.sessionID, taskType: 'subagent',
        description: child.title || 'OpenCode subagent', startedAt: event.created, nested: true,
      });
    }
    if (event.type === 'session.execution.succeeded' || event.type === 'session.execution.failed' || event.type === 'session.execution.interrupted') {
      this.settledChildren.add(data.sessionID);
      this.host.work.executionEnded(data.sessionID);
      this.publishTaskChanges(event.type === 'session.execution.failed' ? 'failed'
        : event.type === 'session.execution.interrupted' ? 'stopped' : 'completed');
      this.context.settleBackground();
      this.flushRootToolRefresh();
      return;
    }
    this.scheduleRootToolRefresh();
    return;
  };

  private handleRootEvent = async (event: OpenCodeEvent) => {
    const data = event.data as AnyRecord;
    switch (event.type) {
      case 'session.inbox.delivered':
        this.context.inboxDelivered?.(event.data.inboxID);
        this.forwardMessage(event.data.inboxID);
        return;
      case 'session.inbox.cancelled':
        this.context.inboxCancelled?.(event.data.inboxID);
        return;
      case 'session.shell.started':
      case 'session.shell.ended':
        this.forwardShell(event);
        return;
      case 'session.tool.progress':
        this.forwardMessage(event.data.assistantMessageID, event.data);
        return;
      case 'session.text.ended':
      case 'session.reasoning.ended':
      case 'session.tool.called':
      case 'session.tool.success':
      case 'session.tool.failed':
      case 'session.step.ended':
        if (data.sessionID === this.host.providerSessionId) this.forwardMessage(event.data.assistantMessageID);
        return;
      case 'session.execution.failed':
        if (data.sessionID === this.host.providerSessionId) this.context.fail(event.data.error.message);
        return;
      case 'session.execution.started':
        this.sawBusy = true;
        this.context.foregroundBusy(event.created);
        return;
      case 'session.execution.succeeded':
        await this.messageQueue;
        this.host.work.executionEnded(data.sessionID);
        if (this.sawBusy) this.context.foregroundFinished();
        return;
      case 'session.execution.interrupted':
        if (data.sessionID === this.host.providerSessionId) this.context.fail(`OpenCode execution interrupted: ${event.data.reason}`);
        return;
      case 'session.idle':
        if (this.sawBusy) {
          await this.messageQueue;
          this.context.foregroundFinished();
        }
        return;
      case 'session.status':
        if (data.sessionID !== this.host.providerSessionId) return;
        if (event.data.status.type === 'busy') {
          this.sawBusy = true;
          this.context.foregroundBusy(event.created);
        }
        if (event.data.status.type === 'idle' && this.sawBusy) {
          await this.messageQueue;
          this.context.foregroundFinished();
        }
        return;
      default:
        return;
    }
  };

  private firstOutput?: () => void;

  beginPrompt(timing: NonNullable<ProviderRuntimeContext['promptTiming']>) {
    this.firstOutput = timing.output;
    timing.sent();
  }

  // Run synchronously at subscription ingress, before any ancestry lookup,
  // snapshot read or projector. Do not carry an empty turn into auto-replies.
  private observePrompt(event: OpenCodeEvent) {
    if ((event.data as AnyRecord)?.sessionID !== this.host.providerSessionId) return;
    switch (event.type) {
      case 'session.text.delta':
      case 'session.reasoning.delta':
      case 'session.tool.input.delta':
        if (typeof event.data.delta !== 'string' || !event.data.delta.trim()) return;
        break;
      case 'session.tool.input.started':
      case 'session.tool.called':
        if (!event.data.id) return;
        break;
      case 'session.execution.succeeded':
      case 'session.execution.failed':
      case 'session.execution.interrupted':
      case 'session.idle':
        if (this.sawBusy) this.firstOutput = undefined;
        return;
      case 'session.status':
        if (this.sawBusy && event.data.status.type === 'idle') this.firstOutput = undefined;
        return;
      default: return;
    }
    if (!this.sawBusy || !event.data.assistantMessageID) return;
    this.firstOutput?.();
    this.firstOutput = undefined;
  }

  handleEvent = async (event: OpenCodeEvent) => {
    if (this.context.finished() || this.host.aborted) return;
    if (this.firstOutput) this.observePrompt(event);
    if (event.type === 'session.created') {
      if (event.data.parentID && await this.ownsSession(event.data.parentID)) this.ownedSessions.add(event.data.sessionID);
      return;
    }
    if (event.type === 'form.created') {
      const form = event.data.form;
      const directory = event.location?.directory;
      const belongs = form.sessionID === 'global'
        ? this.context.ownsGlobalForm() && directory && path.resolve(directory) === path.resolve(this.context.directory) && form.metadata?.kind === 'mcp-elicitation'
        : await this.ownsSession(form.sessionID);
      if (belongs) {
        this.context.gateway.askQuestion(form, directory ?? this.context.directory);
      }
      return;
    }
    if (event.type === 'form.replied' || event.type === 'form.cancelled') {
      this.context.gateway.settleForm(event.data.id, event.data.sessionID);
      return;
    }
    const data = event.data as AnyRecord;
    if (typeof data.sessionID !== 'string') return;
    if (!this.ownedSessions.has(data.sessionID) && !await this.ownsSession(data.sessionID)) return;
    if (this.context.finished() || this.host.aborted) return;
    if (event.type === 'permission.asked') {
      this.context.gateway.handlePermissionAsked(event.data);
      return;
    }
    if (event.type === 'session.synthetic') {
      this.host.work.notificationDelivered(data.sessionID, data.metadata, event.created);
      this.publishTaskChanges(data.metadata?.state);
    }
    if (event.type === 'permission.replied') this.context.gateway.settlePermission(event.data.requestID, event.data.sessionID);
    if (data.sessionID !== this.host.providerSessionId) {
      await this.handleChildEvent(event);
      return;
    }
    if (data.sessionID === this.host.providerSessionId && event.type === 'session.compaction.ended') this.context.sendTokenUsage();
    if (data.sessionID === this.host.providerSessionId && this.projector.handle(event)) return;
    await this.handleRootEvent(event);
  };

}
