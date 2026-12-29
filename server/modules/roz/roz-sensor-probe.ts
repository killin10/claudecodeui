import { spawn } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

import type { RozSensorBatch, RozSensorConfig } from '../../../shared/roz.js';

type Event = RozSensorBatch['events'][number];
type Result = { status: 'error'; reason: string } |
  { status: 'noop' | 'change'; reason: string; cursor: Record<string, unknown>; events: Event[] };

const key = /^[a-zA-Z0-9._:/@+-]{1,256}$/;
const failure = (reason: string): Result => ({ status: 'error', reason });
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function only(value: Record<string, unknown>, fields: string[]) {
  return Object.keys(value).every(field => fields.includes(field));
}
function validEvent(value: unknown): value is Event {
  return object(value) && only(value, ['eventKey','entityKey','type','data'])
    && typeof value.eventKey === 'string' && key.test(value.eventKey)
    && (value.entityKey === undefined || (typeof value.entityKey === 'string' && key.test(value.entityKey)))
    && typeof value.type === 'string' && /^[A-Za-z][A-Za-z0-9._-]{0,79}$/.test(value.type)
    && object(value.data) && Buffer.byteLength(JSON.stringify(value.data)) <= 8192;
}

/** Recovery and duplicate checks reject missing, incomplete or malformed stored batches. */
export function validSensorBatch(value: unknown): value is RozSensorBatch {
  return object(value) && value.v === 1 && Array.isArray(value.events)
    && value.events.length >= 1 && value.events.length <= 32 && value.events.every(validEvent);
}

/** Decode a complete bounded stream. Used by the probe runner and protocol tests. */
export function decodeProbe(stdout: Buffer, exitCode: number | null): Result {
  if (stdout.length > 131072) return failure('STDOUT_LIMIT');
  if (exitCode !== 0 && exitCode !== 2) return failure('BAD_EXIT');
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout),
      (_, v) => {
        if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('Non-finite number');
        return v;
      });
    if (!object(value) || value.v !== 1) return failure('BAD_VERSION');
    if (exitCode === 2) {
      return value.status === 'error' && only(value, ['v','status','code']) && typeof value.code === 'string'
        && /^[A-Z][A-Z0-9_]{0,63}$/.test(value.code) ? failure(value.code) : failure('INVALID_ERROR');
    }
    const { cursor, reason, status } = value;
    if (!object(cursor) || Buffer.byteLength(JSON.stringify(cursor)) > 16384) return failure('INVALID_CURSOR');
    if (status === 'noop' && only(value, ['v','status','cursor','reason']) && typeof reason === 'string'
        && reason.trim() && [...reason].length <= 160 && !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(reason))
      return { status, cursor, reason, events: [] };
    if (status !== 'change' || !only(value, ['v','status','cursor','events']) || !validSensorBatch(value))
      return failure('INVALID_CHANGE');
    const unique = new Map<string, Event>();
    for (const event of value.events) {
      const previous = unique.get(event.eventKey);
      if (previous && !isDeepStrictEqual(previous, event)) return failure('EVENT_KEY_CONFLICT');
      if (!previous) unique.set(event.eventKey, event);
    }
    return { status, cursor, reason: 'all_duplicates', events: [...unique.values()] };
  } catch {
    return failure('INVALID_JSON');
  }
}

/** The Roz scheduler owns the slot until stdio closes and any cancelled process group is reaped. */
export async function runProbe(config: RozSensorConfig, cwd: string, scheduledFor: string, cursor: unknown, signal: AbortSignal) {
  let exitCode: number | null = null;
  let termination: NodeJS.Signals | null = null;
  const outcome = (result: Result) => ({ result, exitCode, signal: termination });
  try {
    const input = Buffer.from(JSON.stringify({ v: 1, now: new Date().toISOString(), scheduledFor, cursor, maxEvents: 32 }));
    if (input.length > 32768) return outcome(failure('STDIN_LIMIT'));
    if (signal.aborted) return outcome(failure('CANCELLED'));
    const [program, ...args] = config.command;
    const grouped = process.platform !== 'win32';
    const child = spawn(program, args, { cwd, shell: false, detached: grouped, stdio: 'pipe' });
    const chunks: Buffer[] = [];
    let size = 0;
    let diagnostic = 0;
    let error = '';
    let grace: Promise<void> | undefined;
    function send(sig: NodeJS.Signals | 0) {
      if (!child.pid) return false;
      try {
        return grouped ? process.kill(-child.pid, sig) : child.kill(sig);
      } catch { return false; }
    }
    function stop(reason: string) {
      if (error) return;
      error = reason;
      if (!send('SIGTERM')) return;
      // The leader may exit before a descendant that ignored SIGTERM and closed its pipes.
      grace = new Promise(resolve => {
        const until = Date.now() + 2000;
        const check = setInterval(() => {
          if (Date.now() >= until) send('SIGKILL');
          else if (send(0)) return;
          clearInterval(check);
          resolve();
        }, 40);
      });
    }
    const timeout = setTimeout(() => stop('TIMEOUT'), (config.timeoutSec ?? 30) * 1000);
    const cancel = () => stop('CANCELLED');
    signal.addEventListener('abort', cancel, { once: true });
    child.on('error', () => stop('SPAWN_ERROR'));
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 131072) stop('STDOUT_LIMIT');
      else if (!error) chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      diagnostic += chunk.length;
      if (diagnostic > 8192) stop('STDERR_LIMIT');
    });
    child.stdout.on('error', () => stop('STDOUT_ERROR'));
    child.stderr.on('error', () => stop('STDERR_ERROR'));
    child.stdin.on('error', () => stop('STDIN_ERROR'));
    await new Promise<void>(resolve => {
      child.once('close', (code, sig) => {
        exitCode = code !== null && code >= 0 ? code : null;
        termination = sig;
        resolve();
      });
      child.stdin.end(input);
    });
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
    // A probe may exit without waiting for a child that detached its stdio.
    if (!error && grouped && send(0)) stop('UNFINISHED_CHILD');
    await grace;
    return outcome(error ? failure(error) : decodeProbe(Buffer.concat(chunks), exitCode));
  } catch {
    return outcome(failure('SPAWN_ERROR'));
  }
}
