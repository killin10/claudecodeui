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
};

/** The provider runtime owns one stdio connection per turn; no command is read from chat options. */
export class AcpClient {
  private readonly connection: ClientConnection;
  private readonly child;
  private readonly exited: Promise<void>;
  private disposed = false;
  private openedModel?: string;

  private readModel(options?: SessionConfigOption[] | null) {
    const model = options?.find(option => option.id === 'model' && option.type === 'select');
    return model && 'currentValue' in model && typeof model.currentValue === 'string' ? model.currentValue : undefined;
  }

  constructor(executable: string, args: string[], private readonly cwd: string, callbacks: {
    update(notification: SessionNotification): void;
    permission(request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
  }) {
    if (!isAbsolute(cwd) || !isAbsolute(executable)) throw new Error('ACP requires absolute project and executable paths.');
    this.child = spawn(executable, args, { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const app = client({ name: 'CloudCLI' })
      .onNotification('session/update', ({ params }) => {
        try {
          callbacks.update(params);
        } catch (error) {
          this.connection.close(error);
        }
      })
      .onRequest('session/request_permission', ({ params, signal }) => callbacks.permission(params, signal));
    this.connection = app.connect(ndJsonStream(
      Writable.toWeb(this.child.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.child.stdout) as ReadableStream<Uint8Array>,
    ));
    this.child.on('error', error => this.connection.close(error));
    this.child.stdin.on('error', error => this.connection.close(error));
    this.exited = new Promise(resolve => this.child.once('close', (code, signal) => {
      this.connection.close(new Error(`ACP process exited (${signal ?? code}).`));
      resolve();
    }));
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
      this.openedModel = this.readModel(configOptions);
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('ACP session/new returned no session id.');
      return sessionId;
    }
    const deadline = this.deadline(60_000);
    const target = { ...params, sessionId: nativeId };
    if (capabilities?.sessionCapabilities?.resume) {
      const result = await this.connection.agent.request('session/resume', target, deadline);
      this.openedModel = this.readModel(result.configOptions);
    } else if (capabilities?.loadSession === true) {
      const result = await this.connection.agent.request('session/load', target, deadline);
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
    if (options.effort && options.effort !== 'default' && options.effortConfigId) {
      const { configOptions } = await this.connection.agent.request('session/set_config_option',
        { sessionId, configId: options.effortConfigId, value: options.effort }, this.deadline(30_000));
      appliedModel = this.readModel(configOptions) ?? appliedModel;
      const applied = configOptions.find(option => option.id === options.effortConfigId);
      if (!applied || !('currentValue' in applied) || applied.currentValue !== options.effort) {
        throw new Error(`ACP agent did not apply ${options.effortConfigId} "${options.effort}".`);
      }
    }
    if (options.mode) {
      const modeId = options.mapMode ? options.mapMode(options.mode) : options.mode;
      await this.connection.agent.request('session/set_mode', { sessionId, modeId }, this.deadline(30_000));
    }
    return appliedModel;
  }

  prompt(sessionId: string, prompt: ContentBlock[], timeoutMs = 3_600_000) {
    return this.connection.agent.request('session/prompt', { sessionId, prompt }, this.deadline(timeoutMs));
  }

  cancel(sessionId: string) {
    return this.connection.agent.notify('session/cancel', { sessionId });
  }

  close() {
    if (this.disposed) return this.exited;
    this.disposed = true;
    this.connection.close();
    this.child.stdin.end();
    if (this.child.exitCode !== null || this.child.signalCode !== null) return this.exited;
    this.child.kill();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 2_000);
    timer.unref();
    this.child.once('close', () => clearTimeout(timer));
    return this.exited;
  }

  private deadline(ms: number) {
    return { cancellationSignal: AbortSignal.timeout(ms), stopWaitingOnCancel: true };
  }
}
