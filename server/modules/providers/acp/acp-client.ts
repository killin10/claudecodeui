import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { Readable, Writable } from 'node:stream';

import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type {
  AgentCapabilities, ContentBlock, ClientConnection, NewSessionRequest, RequestPermissionRequest, RequestPermissionResponse, SessionConfigOption, SessionNotification,
} from '@agentclientprotocol/sdk';

/** Provider-supplied configuration values applied to an opened ACP session. */
type AcpConfigureOptions = {
  model?: string;
  defaultModelId?: string;
  mode?: string;
  mapMode?: (mode: string) => string;
  effort?: string;
  effortConfigId?: string;
  defaultEffort?: string;
};

type SelectConfigOption = Extract<SessionConfigOption, { type: 'select' }>;

function flattenSelectOptionValues(option: SelectConfigOption): Array<{ value: string; meta?: Record<string, unknown> | null }> {
  const entries: Array<{ value: string; meta?: Record<string, unknown> | null }> = [];
  for (const item of option.options) {
    if ('options' in item && Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (typeof nested.value === 'string') {
          entries.push({ value: nested.value, meta: nested._meta });
        }
      }
    } else if ('value' in item && typeof item.value === 'string') {
      entries.push({ value: item.value, meta: item._meta });
    }
  }
  return entries;
}

function resolveDefaultEffortValue(effortOption: SelectConfigOption, explicitDefault?: string): string | undefined {
  const choices = flattenSelectOptionValues(effortOption);
  const supported = new Set(choices.map((entry) => entry.value));
  const isSupported = (value: string | undefined): value is string =>
    Boolean(value && (supported.size === 0 || supported.has(value)));

  const normalizedExplicit = explicitDefault?.trim();
  if (normalizedExplicit && normalizedExplicit !== 'default' && isSupported(normalizedExplicit)) {
    return normalizedExplicit;
  }

  const metaDefault = typeof effortOption._meta?.defaultValue === 'string'
    ? effortOption._meta.defaultValue.trim()
    : typeof effortOption._meta?.default === 'string'
      ? effortOption._meta.default.trim()
      : undefined;
  if (isSupported(metaDefault)) {
    return metaDefault;
  }

  const markedChoice = choices.find((entry) => entry.meta?.isDefault === true || entry.meta?.default === true);
  if (markedChoice) {
    return markedChoice.value;
  }

  if (supported.has('default')) {
    return 'default';
  }
  if (supported.has('medium')) {
    return 'medium';
  }
  return undefined;
}

type Handlers = {
  update(notification: SessionNotification): void;
  permission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
};

/** Providers own each stdio connection exclusively; a parked connection has no turn handlers. */
export class AcpClient {
  private readonly connection: ClientConnection;
  private readonly child;
  private readonly exited: Promise<void>;
  private disposed = false;
  private openedModel?: string;
  private openedConfigOptions?: SessionConfigOption[];

  private readModel(options?: SessionConfigOption[] | null) {
    const model = options?.find(option => option.id === 'model' && option.type === 'select');
    return model && 'currentValue' in model && typeof model.currentValue === 'string' ? model.currentValue : undefined;
  }

  private readSelectOption(configId: string): SelectConfigOption | undefined {
    const match = this.openedConfigOptions?.find(
      (option): option is SelectConfigOption => option.id === configId && option.type === 'select',
    );
    return match;
  }

  constructor(executable: string, args: string[], private readonly cwd: string, private handlers?: Handlers) {
    if (!isAbsolute(cwd) || !isAbsolute(executable)) throw new Error('ACP requires absolute project and executable paths.');
    // Keep the session's MCP descendants in a private process group on POSIX.
    this.child = spawn(executable, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
    const app = client({ name: 'CloudCLI' })
      .onNotification('session/update', ({ params }) => {
        try {
          this.handlers?.update(params);
        } catch (error) {
          this.connection.close(error);
        }
      })
      .onRequest('session/request_permission', ({ params, signal }) =>
        this.handlers?.permission(params, signal) ?? { outcome: { outcome: 'cancelled' } });
    this.connection = app.connect(ndJsonStream(
      Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
    ));
    this.child.once('exit', () => this.connection.close(new Error('ACP process exited.')));
    this.child.on('error', error => this.connection.close(error));
    this.child.stdin.on('error', error => this.connection.close(error));
    this.exited = new Promise(resolve => this.child.once('close', (code, signal) => {
      this.connection.close(new Error(`ACP process exited (${signal ?? code}).`));
      resolve();
    }));
  }

  setHandlers(handlers?: Handlers) {
    // The SDK's read loop inherits the dispatch identity that spawned the child.
    // Capture this turn's context instead, including for permission callbacks.
    this.handlers = handlers && {
      update: AsyncLocalStorage.bind(handlers.update),
      permission: AsyncLocalStorage.bind(handlers.permission),
    };
  }

  get signal() { return this.connection.signal; }

  get alive() {
    return !this.disposed && !this.signal.aborted && !this.child.killed
      && this.child.exitCode === null && this.child.signalCode === null
      && this.child.stdin.writable && this.child.stdout.readable;
  }

  async initialize() {
    const result = await this.connection.agent.request('initialize', {
      protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: 'CloudCLI', version: '1' },
    }, this.deadline(30_000));
    if (result.protocolVersion !== PROTOCOL_VERSION) throw new Error(`Unsupported ACP version: ${result.protocolVersion}`);
    return result;
  }

  newSession(mcpServers: NewSessionRequest['mcpServers'] = []) {
    return this.connection.agent.request('session/new', { cwd: this.cwd, mcpServers }, this.deadline(60_000));
  }

  async open(nativeId: string | null, capabilities?: AgentCapabilities | null, mcpServers: NewSessionRequest['mcpServers'] = []) {
    const params: NewSessionRequest = { cwd: this.cwd, mcpServers };
    if (nativeId === null) {
      const { sessionId, configOptions } = await this.newSession(mcpServers);
      this.openedConfigOptions = configOptions ?? undefined;
      this.openedModel = this.readModel(configOptions);
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('ACP session/new returned no session id.');
      return sessionId;
    }
    const deadline = this.deadline(60_000);
    const target = { ...params, sessionId: nativeId };
    if (capabilities?.sessionCapabilities?.resume) {
      const result = await this.connection.agent.request('session/resume', target, deadline);
      this.openedConfigOptions = result.configOptions ?? undefined;
      this.openedModel = this.readModel(result.configOptions);
    } else if (capabilities?.loadSession === true) {
      const result = await this.connection.agent.request('session/load', target, deadline);
      this.openedConfigOptions = result.configOptions ?? undefined;
      this.openedModel = this.readModel(result.configOptions);
    } else {
      throw new Error('This ACP agent cannot reopen the existing session.');
    }
    return nativeId;
  }

  async fork(sessionId: string) {
    const { agentCapabilities } = await this.initialize();
    const caps = agentCapabilities?.sessionCapabilities;
    if (!caps || !('fork' in caps) || !caps.fork) throw new Error('The installed ACP agent cannot fork sessions.');
    const result = await this.connection.agent.request('session/fork', { sessionId, cwd: this.cwd, mcpServers: [] }, this.deadline(60_000));
    if (!result || typeof result !== 'object' || !('sessionId' in result) || typeof result.sessionId !== 'string'
      || !result.sessionId.trim() || result.sessionId === sessionId) throw new Error('ACP did not create an independent session.');
    return result.sessionId;
  }

  async configure(sessionId: string, options: AcpConfigureOptions = {}) {
    let appliedModel = this.openedModel;
    if (options.model && options.model !== options.defaultModelId) {
      await this.connection.agent.request('session/set_model', { sessionId, modelId: options.model }, this.deadline(30_000));
      appliedModel = options.model;
    }
    if (options.effort && options.effortConfigId) {
      let targetEffort: string | undefined;
      if (options.effort === 'default') {
        const effortOption = this.readSelectOption(options.effortConfigId);
        const currentEffort = effortOption && typeof effortOption.currentValue === 'string'
          ? effortOption.currentValue
          : undefined;
        const resetTarget = effortOption
          ? resolveDefaultEffortValue(effortOption, options.defaultEffort)
          : undefined;
        if (currentEffort !== undefined && resetTarget !== undefined && currentEffort !== resetTarget) {
          targetEffort = resetTarget;
        }
      } else {
        targetEffort = options.effort;
      }
      if (targetEffort) {
        const { configOptions } = await this.connection.agent.request('session/set_config_option',
          { sessionId, configId: options.effortConfigId, value: targetEffort }, this.deadline(30_000));
        this.openedConfigOptions = configOptions;
        appliedModel = this.readModel(configOptions) ?? appliedModel;
        const applied = configOptions.find(option => option.id === options.effortConfigId);
        if (!applied || !('currentValue' in applied) || applied.currentValue !== targetEffort) {
          throw new Error(`ACP agent did not apply ${options.effortConfigId} "${targetEffort}".`);
        }
      }
    }
    if (options.mode) {
      const modeId = options.mapMode ? options.mapMode(options.mode) : options.mode;
      await this.connection.agent.request('session/set_mode', { sessionId, modeId }, this.deadline(30_000));
    }
    this.openedModel = appliedModel;
    return appliedModel;
  }

  prompt(sessionId: string, prompt: ContentBlock[], timeoutMs = 3_600_000) {
    return this.connection.agent.request('session/prompt', { sessionId, prompt }, this.deadline(timeoutMs));
  }

  cancel(sessionId: string) {
    return this.connection.agent.notify('session/cancel', { sessionId });
  }

  private kill(signal: NodeJS.Signals) {
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, signal);
      else this.child.kill(signal);
    } catch { /* Already exited. */ }
  }

  close(force = false) {
    if (force) this.kill('SIGKILL');
    if (this.disposed) return this.exited;
    this.disposed = true;
    this.setHandlers();
    this.connection.close();
    this.child.stdin.end();
    if (!force) this.kill('SIGTERM');
    const timer = setTimeout(() => this.kill('SIGKILL'), 2_000);
    timer.unref();
    void this.exited.then(() => {
      clearTimeout(timer);
      // The group leader can exit before its MCP children.
      if (process.platform !== 'win32') this.kill('SIGKILL');
    });
    return this.exited;
  }

  private deadline(ms: number) {
    return { cancellationSignal: AbortSignal.timeout(ms), stopWaitingOnCancel: true };
  }
}
