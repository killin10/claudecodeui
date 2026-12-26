import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import type { AnyRecord } from '@/shared/types.js';

/** pi-runtime uses this extension command to probe Roz tools, not to start a model turn. */
export const PI_TOOL_CHECK_COMMAND = '/cloudcli-check-tools';

const LIMIT_MS = {
  'session startup': 120_000,
  'prompt preflight': 120_000,
  'tool check': 30_000,
  control: 30_000,
  compaction: 5 * 60_000,
};

function requestPhase(type: string, fields: AnyRecord) {
  // The first RPC also waits for --session loading, model selection and extension binding.
  if (type === 'get_state' || type === 'clone') return 'session startup';
  if (type === 'prompt') return fields.message === PI_TOOL_CHECK_COMMAND ? 'tool check' : 'prompt preflight';
  if (type === 'compact') return 'compaction';
  return 'control';
}

/**
 * Owns one Pi JSONL RPC subprocess (`--mode rpc`).
 * Keeps transport concerns decoupled from CLI sandbox/resource flags supplied by callers.
 * Used by Pi runtime, side questions, drafts, and model and skill discovery.
 */
export class PiRpc {
  private readonly child;
  private readonly pending = new Map<string, (error: Error | null, data?: AnyRecord) => void>();
  private failure?: Error;
  private closing?: Promise<void>;
  private compacting = false;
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
        if (this.failure || !line.trim()) continue;
        const record = JSON.parse(line);
        if (record.type === 'response') {
          this.pending.get(record.id)?.(
            record.success ? null : new Error(record.error || 'Pi rejected the command.'),
            record.data,
          );
        } else {
          if (record.type === 'compaction_start' || record.type === 'auto_compaction_start') this.compacting = true;
          if (record.type === 'compaction_end' || record.type === 'auto_compaction_end') this.compacting = false;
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

  request(type: string, fields: AnyRecord = {}, timeoutMs?: number): Promise<AnyRecord> {
    if (this.failure) return Promise.reject(this.failure);
    const id = randomUUID();
    const phase = requestPhase(type, fields);
    const started = performance.now();
    let limit = timeoutMs ?? LIMIT_MS[phase];
    return new Promise((resolve, reject) => {
      const onTimeout = () => {
        const elapsed = Math.round(performance.now() - started);
        // Pi awaits automatic compaction *before* acknowledging a prompt. Allow the same
        // budget as /compact, measured from submission, never refreshed by progress.
        const compacting = phase === 'prompt preflight' && this.compacting;
        if (compacting && timeoutMs === undefined && limit < LIMIT_MS.compaction) {
          limit = LIMIT_MS.compaction;
          if (elapsed < limit) {
            timeout = setTimeout(onTimeout, limit - elapsed);
            return;
          }
        }
        const stage = compacting ? 'auto-compaction' : phase;
        finish(new Error(`Pi ${type} timed out (phase: ${stage}, limit: ${limit} ms, elapsed: ${elapsed} ms).`));
      };
      let timeout = setTimeout(onTimeout, limit);
      const finish = (error: Error | null, data?: AnyRecord) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(data ?? {});
      };
      this.pending.set(id, finish);
      try {
        this.send({ ...fields, type, id });
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Pi RPC write failed.'));
      }
    });
  }

  close() {
    // Abort and the turn's finally block may race. Reject pending RPCs before waiting for EOF.
    if (this.closing) return this.closing;
    this.fail(new Error('Pi RPC closed.'));
    this.child.stdin.end();
    const kill = setTimeout(() => {
      if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL');
    }, 2_000);
    kill.unref();
    this.closing = this.exited.finally(() => clearTimeout(kill));
    return this.closing;
  }
}
