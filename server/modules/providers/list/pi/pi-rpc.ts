import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import type { AnyRecord } from '@/shared/types.js';

/**
 * Owns one Pi JSONL RPC subprocess (`--mode rpc`).
 * Keeps transport concerns decoupled from CLI sandbox/resource flags supplied by callers.
 * Used by `list/pi/pi-models.provider.ts`, `list/pi/pi-runtime.ts`, and `list/pi/pi.provider.ts`.
 */
export class PiRpc {
  private readonly child;
  private readonly pending = new Map<string, (error: Error | null, data?: AnyRecord) => void>();
  private failure?: Error;
  private readonly exited: Promise<void>;
  private readonly events = new AbortController();

  get signal() { return this.events.signal; }

  constructor(args: string[], cwd: string, env: NodeJS.ProcessEnv, onEvent: (record: AnyRecord) => void) {
    this.child = spawn('pi', ['--mode', 'rpc', ...args], {
      cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.exited = new Promise((resolve) => this.child.once('close', () => resolve()));
    this.child.once('error', (error) => this.fail(error));
    this.child.stdin.on('error', (error) => this.fail(error));
    // Never forward raw stderr: provider diagnostics can include MCP connection data.
    this.child.stderr.resume();
    void this.read(this.child.stdout, onEvent).catch((error) => this.fail(error));
  }

  private async read(stdout: Readable, onEvent: (record: AnyRecord) => void) {
    stdout.setEncoding('utf8');
    let tail = '';
    for await (const chunk of stdout) {
      const records = (tail + chunk).split('\n');
      tail = records.pop()!;
      for (const line of records) {
        if (!line.trim()) continue;
        const record = JSON.parse(line);
        if (record.type === 'response') {
          this.pending.get(record.id)?.(
            record.success ? null : new Error(record.error || 'Pi rejected the command.'),
            record.data,
          );
        } else {
          onEvent(record);
        }
      }
    }
    this.fail(new Error('Pi RPC exited before the operation finished.'));
  }

  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    this.events.abort(error);
    for (const finish of this.pending.values()) finish(error);
  }

  send(record: AnyRecord) {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify(record) + '\n');
  }

  request(type: string, fields: AnyRecord = {}, timeoutMs = 30_000): Promise<AnyRecord> {
    if (this.failure) return Promise.reject(this.failure);
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error(`Pi ${type} timed out.`)), timeoutMs);
      const finish = (error: Error | null, data?: AnyRecord) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(data ?? {});
      };
      this.pending.set(id, finish);
      this.send({ ...fields, type, id });
    });
  }

  async close() {
    this.child.stdin.end();
    const kill = delay(2_000, undefined, { ref: false }).then(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
    });
    await Promise.race([this.exited, kill]);
    await this.exited;
  }
}
