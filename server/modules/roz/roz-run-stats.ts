import { safeRunToolName } from '@/shared/index.js';
import type { NormalizedMessage, ProviderRuntimeWriter, RozRun, RozRunStats } from '@/shared/index.js';

type Key = Pick<RozRun, 'owner' | 'id' | 'submission'>;
type Call = { name: string; start: number; failed?: boolean; awaitingResult?: boolean };
type Entry = { owner: number; submission: string; stats?: RozRunStats };
const pending = new Map<string, Entry>();

function match(key: Key) {
  const entry = pending.get(key.id);
  return entry?.owner === key.owner && entry.submission === key.submission ? entry : undefined;
}

function elapsed(start: number, end: number) {
  const ms = Math.round(end - start);
  return end >= start && Number.isSafeInteger(ms) ? ms : undefined;
}

class ToolTrace {
  // Null reserves the ID of an orphan final so a late start cannot revive it.
  private readonly calls = new Map<string, Call | null>();
  private started = 0;
  private readonly top: [string, number][] = [];
  private finished = 0;
  private failed = 0;
  partial = false;
  private frozen = false;

  constructor(private provider: string, private now: () => number) {}

  observe(message: Partial<NormalizedMessage>) {
    if (this.frozen || !message || message.parentToolUseId) return;
    const { kind, toolId: id, toolName, status, toolResult } = message;
    if (kind === 'complete' && (message.aborted || message.success === false)) this.partial = true;
    if (kind !== 'tool_use' && kind !== 'tool_result') return;
    if (typeof id !== 'string' || !id.length || id.length > 128 || !id.trim()) {
      this.partial = true;
      return;
    }
    const codex = this.provider === 'codex';
    if (codex && toolName === 'TodoWrite' && id.endsWith(':plan')) return;
    // Codex file changes are projected as one card per file, not per call.
    // Subagent status cards can also be synthesized from child activity.
    if (codex && (message.subagent || toolName === 'Edit' || toolName === 'Write')) {
      this.partial = true;
      return;
    }
    const call = this.calls.get(id);
    const failure = status === 'error' || status === 'failed' || message.isError === true || toolResult?.isError === true;
    const terminal = kind === 'tool_result' || failure || status === 'completed' || !!toolResult;
    if (call === null) return;
    const unknown = status && !['in_progress', 'inProgress', 'pending', 'running', 'completed', 'error', 'failed'].includes(status);
    if (!call) {
      if (this.calls.size >= 256) {
        this.frozen = this.partial = true;
        return;
      }
      if (terminal || unknown) {
        this.partial = true;
        this.calls.set(id, null);
        return;
      }
      this.started++;
      this.calls.set(id, { name: safeRunToolName(toolName), start: this.now() });
      return;
    }
    if (unknown) this.partial = true;
    if (!terminal || unknown) return;
    // The Codex command adapter emits tool_result for *streaming* stdout too.
    // Only a terminal card authorizes the paired result (including exit code).
    if (codex) {
      if (kind === 'tool_use') {
        call.awaitingResult = true;
        return;
      }
      if (!call.awaitingResult) return;
    }
    if (!failure && message.isError !== false && toolResult?.isError !== false && status !== 'completed') {
      this.partial = true;
      return;
    }
    if (call.failed !== undefined) {
      if (failure !== call.failed) this.partial = true;
      return;
    }
    call.failed = failure;
    this.finished++;
    if (failure) this.failed++;
    const duration = elapsed(call.start, this.now());
    if (duration === undefined) {
      this.partial = true;
      return;
    }
    const before = this.top.findIndex(([, ms]) => ms < duration);
    if (before < 0 && this.top.length === 3) return;
    if (this.top.length === 3) this.top.pop();
    this.top.splice(before < 0 ? this.top.length : before, 0, [call.name, duration]);
  }

  snapshot(ttftMs?: number, reviewRound?: number): RozRunStats | undefined {
    const calls = this.started;
    if (!calls && ttftMs === undefined && !reviewRound) return;
    const facts = { v: 1 as const, ...(ttftMs !== undefined && { ttftMs }), ...(reviewRound && { reviewRound }) };
    if (!calls || this.partial || this.finished !== calls) {
      return { ...facts, coverage: 'partial', ...(calls && { calls }) };
    }
    return { ...facts, coverage: 'complete', calls, failed: this.failed, top: this.top };
  }
}

/** The Roz interceptor owns live observations. Results reads only sealed values,
 * releasing after commit. The worker sweeps abandoned dispatches on its usual tick. */
export const runObservations = {
  begin(key: Key, provider: string, output: ProviderRuntimeWriter, reviewRound?: number, now = () => performance.now()) {
    if (!key.submission || pending.has(key.id) || pending.size >= 256) return;
    if (!['pi', 'opencode', 'codex', 'antigravity', 'claude'].includes(provider)) return;
    const entry: Entry = { owner: key.owner, submission: key.submission };
    pending.set(key.id, entry);
    const trace = new ToolTrace(provider, now);
    let start: number | undefined;
    let firstSeen = false;
    let ttftMs: number | undefined;
    let sealed = false;
    let discarded = false;
    const timing = {
      sent() {
        if (sealed || discarded || start !== undefined) return;
        try { start = now(); } catch { discarded = true; }
      },
      output(arrivedAt?: number) {
        if (sealed || discarded || start === undefined || firstSeen) return;
        firstSeen = true;
        try { ttftMs = elapsed(start, arrivedAt ?? now()); } catch { discarded = true; }
      },
      incomplete() { trace.partial = true; },
    };
    const writer: ProviderRuntimeWriter = {
      get userId() { return output.userId; },
      get isWebSocketWriter() { return output.isWebSocketWriter; },
      setSessionId: output.setSessionId?.bind(output),
      beginFollowup: output.beginFollowup?.bind(output),
      send(data) {
        if (!sealed && !discarded && (start !== undefined || provider === 'claude')) {
          try { trace.observe(data as NormalizedMessage); } catch { discarded = true; }
        }
        return output.send(data);
      },
    };
    return {
      timing, writer,
      seal() {
        if (sealed) return;
        sealed = true;
        if (!discarded) entry.stats = trace.snapshot(ttftMs, reviewRound);
      },
    };
  },
  peek(key: Key) { return match(key)?.stats; },
  release(key: Key) {
    if (match(key)) pending.delete(key.id);
  },
  sweep(runs: RozRun[]) {
    if (!pending.size) return;
    const stale = new Set(pending.keys());
    for (const run of runs) {
      if (run.state === 'active' && match(run)) stale.delete(run.id);
    }
    for (const id of stale) pending.delete(id);
  },
};
