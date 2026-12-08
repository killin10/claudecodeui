import { spawn } from 'node:child_process';
import readline from 'node:readline';

import type { AnyRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

/** How long a single request may take before the child is killed. */
const REQUEST_TIMEOUT_MS = 30_000;

type RpcMessage = {
  id?: string | number;
  method?: string;
  params?: AnyRecord;
  result?: unknown;
  error?: {
    code?: number;
    message?: string;
  };
};

type CodexLaunchSpec = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
};

type CodexRpcConnectionOptions = {
  resolveCommand: () => CodexLaunchSpec;
  experimentalApi?: boolean;
  structuredErrors?: boolean;
  rejectServerRequestsMessage?: string;
  signal?: AbortSignal;
};

/**
 * One owned Codex app-server process handling bidirectional JSON-RPC requests
 * and notifications. Closing it rejects pending calls and notifies listeners.
 * Used by `codex-app-server.client.ts`, `codex-runtime.provider.ts`, and
 * `codex-permissions.provider.ts`.
 */
export class CodexRpcConnection {
  private readonly child;
  private readonly reader;
  private readonly structuredErrors: boolean;
  private readonly rejectServerRequestsMessage?: string;
  private readonly signal?: AbortSignal;
  private readonly onSignalAbort?: () => void;
  private nextId = 1;
  private closed = false;
  private closeReason: string | null = null;
  private diagnostic = '';
  private readonly exited: Promise<void>;
  private readonly pending = new Map<number, {
    method: string;
    resolve(value: any): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly listeners = new Set<(message: RpcMessage) => void>();
  private readonly closeListeners = new Set<(error: Error) => void>();

  private constructor(options: CodexRpcConnectionOptions) {
    this.structuredErrors = options.structuredErrors ?? false;
    this.rejectServerRequestsMessage = options.rejectServerRequestsMessage;
    this.signal = options.signal;
    const launch = options.resolveCommand();
    this.child = spawn(launch.command, [...launch.args, 'app-server'], { env: launch.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.exited = new Promise(resolve => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.child.once('exit', settle);
      this.child.once('close', settle);
    });
    this.reader = readline.createInterface({ input: this.child.stdout });
    this.reader.on('line', line => this.receive(line));
    this.child.on('error', error => this.close(this.formatTransportError(error.message)));
    this.child.on('exit', (code, signal) => {
      const reason = `codex app-server exited (code ${code ?? 'null'}, signal ${signal ?? 'null'})`;
      this.close(this.formatTransportError(reason));
    });
    this.child.stdin.on('error', error => this.close(this.formatTransportError(error.message)));
    this.child.stdout.on('error', error => this.close(this.formatTransportError(error.message)));
    // Consume diagnostics without exposing credentials or unrelated CLI warnings.
    this.child.stderr.on('data', chunk => {
      this.diagnostic = (this.diagnostic + String(chunk)).slice(-2000);
    });
    this.child.stderr.on('error', error => {
      if (!this.structuredErrors) this.close(error);
    });
    if (this.signal) {
      this.onSignalAbort = () => this.child.kill();
      this.signal.addEventListener('abort', this.onSignalAbort, { once: true });
    }
  }

  static async open(options: CodexRpcConnectionOptions): Promise<CodexRpcConnection> {
    const connection = new CodexRpcConnection(options);
    const experimentalApi = options.experimentalApi ?? true;
    try {
      await connection.call('initialize', {
        clientInfo: { name: 'cloudcli', title: 'CloudCLI', version: '1' },
        capabilities: experimentalApi ? { experimentalApi: true } : {},
      });
      connection.write({ method: 'initialized', params: {} });
      return connection;
    } catch (error) {
      await connection.dispose();
      throw error;
    }
  }

  private formatTransportError(reason: string): Error {
    const tail = this.diagnostic.trim().split('\n').at(-1) ?? '';
    if (this.structuredErrors) {
      return new AppError(`${reason}${tail ? ` — ${tail}` : ''}`, {
        code: 'CODEX_APP_SERVER_ERROR',
        statusCode: 502,
      });
    }
    return new Error(`Codex app-server exited (${reason}): ${tail}`);
  }

  onMessage(listener: (message: RpcMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onClose(listener: (error: Error) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  call(method: string, params: unknown, options: { disconnectOnTimeout?: boolean } = {}): Promise<any> {
    if (this.closed) {
      return Promise.reject(
        this.structuredErrors
          ? new AppError(`Codex app-server is not running: ${this.closeReason ?? 'closed'}`, {
              code: 'CODEX_APP_SERVER_UNAVAILABLE',
              statusCode: 502,
            })
          : new Error('Codex app-server is closed'),
      );
    }
    const id = this.nextId++;
    const disconnectOnTimeout = options.disconnectOnTimeout ?? true;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = this.structuredErrors
          ? new AppError(`Codex app-server did not answer "${method}" within ${REQUEST_TIMEOUT_MS}ms.`, {
              code: 'CODEX_APP_SERVER_TIMEOUT',
              statusCode: 504,
            })
          : new Error(`Codex app-server timed out: ${method}`);
        if (!disconnectOnTimeout || this.structuredErrors) {
          this.pending.delete(id);
          reject(error);
          return;
        }
        this.close(error);
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ id, method, params: params as AnyRecord });
    });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ id, result });
  }

  rejectRequest(id: string | number, message: string): void {
    this.write({ id, error: { code: -32601, message } });
  }

  close(error = new Error('Codex app-server connection closed')): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeReason = error.message;
    if (this.signal && this.onSignalAbort) {
      this.signal.removeEventListener('abort', this.onSignalAbort);
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    this.reader.close();
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      if (stream && !stream.destroyed) {
        stream.destroy();
      }
    }
    this.child.kill();
    for (const listener of this.closeListeners) {
      listener(error);
    }
    this.listeners.clear();
    this.closeListeners.clear();
  }

  async dispose(): Promise<void> {
    this.close();
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
    timer.unref?.();
    try {
      await this.exited;
    } finally {
      clearTimeout(timer);
    }
  }

  private write(message: RpcMessage): void {
    if (!this.closed) {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    }
  }

  private receive(line: string): void {
    if (!line.trim()) {
      return;
    }
    let message: RpcMessage;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      message = parsed;
    } catch {
      // Ignore non-JSON CLI banners emitted on stdout.
      return;
    }
    // Request ids are independent in each direction. A server request must
    // never resolve one of our calls merely because its number happens to match.
    if (typeof message.method === 'string') {
      if (this.rejectServerRequestsMessage && message.id !== undefined) {
        this.rejectRequest(message.id, this.rejectServerRequestsMessage);
        return;
      }
      try {
        for (const listener of this.listeners) {
          listener(message);
        }
      } catch (error) {
        this.close(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    const entry = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
    if (!entry) {
      return;
    }
    this.pending.delete(message.id as number);
    clearTimeout(entry.timer);
    if (message.error) {
      if (this.structuredErrors) {
        entry.reject(new AppError(message.error.message || `Codex app-server rejected "${entry.method}".`, {
          code: 'CODEX_APP_SERVER_ERROR',
          statusCode: 502,
          details: { method: entry.method, rpcCode: message.error.code },
        }));
      } else {
        entry.reject(Object.assign(new Error(message.error.message || 'Codex request failed'), { code: message.error.code }));
      }
    } else {
      entry.resolve(message.result);
    }
  }
}
