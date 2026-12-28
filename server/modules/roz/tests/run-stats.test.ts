import assert from 'node:assert/strict';
import test from 'node:test';

import { runObservations } from '../roz-run-stats.js';

const key = { owner: 1, id: 'run', submission: 'submit' };

function observe(provider = 'pi', reviewRound?: number) {
  let time = 0;
  const seen: unknown[] = [];
  const sample = runObservations.begin(key, provider, {
    send(event) { seen.push(event); },
  }, reviewRound, () => time)!;
  const send = (toolId: string, status: string, toolName = 'Bash', extra = {}) =>
    sample.writer.send({ kind: 'tool_use', toolId, status, toolName, ...extra });
  return { ...sample, send, seen, at(ms: number) { time = ms; }, finish() {
    sample.seal();
    const stats = runObservations.peek(key);
    runObservations.release(key);
    return stats;
  } };
}

test('only the first prompt and output count, with no startup, ACK or wall clock time', () => {
  const s = observe('pi', 2);
  s.timing.output();
  s.at(4000);
  s.timing.sent();
  s.at(5200);
  s.timing.output();
  s.at(8000);
  s.timing.sent();
  s.timing.output();
  assert.equal(runObservations.peek(key), undefined);
  assert.deepEqual(s.finish(), { v: 1, coverage: 'partial', ttftMs: 1200, reviewRound: 2 });
  const empty = observe();
  empty.timing.sent();
  assert.equal(empty.finish(), undefined);
});

test('concurrent tools: snapshots, duplicate finals, safe names and stable ties', () => {
  const s = observe();
  s.timing.sent();
  s.send('child', 'running', 'Edit', { parentToolUseId: 'other' });
  s.send('1', 'in_progress');
  s.send('2', 'in_progress');
  s.at(30);
  s.send('1', 'in_progress');
  s.send('3', 'in_progress', 'private/command');
  s.send('4', 'in_progress', 'Grep');
  s.at(35);
  s.send('4', 'completed');
  s.at(60);
  s.send('2', 'error');
  s.send('2', 'error');
  s.send('1', 'completed');
  s.at(100);
  s.send('3', 'completed', 'secret');
  assert.equal(s.seen.length, 11);
  assert.deepEqual(s.finish(), { v: 1, coverage: 'complete', calls: 4, failed: 1,
    top: [['其他工具', 70], ['Bash', 60], ['Bash', 60]] });
});

test('Codex streaming results do not close commands and synthetic plans never count', () => {
  const s = observe('codex');
  s.timing.sent();
  s.send('turn:plan', '', 'TodoWrite');
  s.send('c', 'in_progress');
  s.at(5);
  s.writer.send({ kind: 'tool_result', toolId: 'c', isError: false });
  s.at(40);
  s.send('c', 'failed');
  s.writer.send({ kind: 'tool_result', toolId: 'c', isError: true });
  assert.deepEqual(s.finish(), { v: 1, coverage: 'complete', calls: 1, failed: 1, top: [['Bash', 40]] });
});

test('unpaired, contradictory, cancelled or over-capacity observations are lower bounds only', () => {
  for (const provider of ['pi', 'opencode', 'antigravity']) {
    const s = observe(provider);
    s.timing.sent();
    s.send('a', 'running');
    s.send('a', 'completed');
    s.send('a', 'error');
    s.send('b', 'completed');
    s.send('b', 'running');
    s.send('c'.repeat(129), 'running');
    assert.deepEqual(s.finish(), { v: 1, coverage: 'partial', calls: 1 });
  }
  const s = observe();
  s.timing.sent();
  for (let i = 0; i < 5000; i++) {
    s.send(String(i), 'in_progress');
    s.send(String(i), 'completed');
  }
  s.send('0', 'in_progress');
  assert.deepEqual(s.finish(), { v: 1, coverage: 'partial', calls: 256 });
  const cancelled = observe();
  cancelled.timing.sent();
  cancelled.send('x', 'in_progress');
  cancelled.send('x', 'error');
  cancelled.writer.send({ kind: 'complete', aborted: true });
  assert.deepEqual(cancelled.finish(), { v: 1, coverage: 'partial', calls: 1 });
});

test('a result before its start cannot poison later evidence or become a zero-duration tool', () => {
  const s = observe('opencode');
  s.timing.sent();
  s.send('orphan', 'completed');
  s.send('orphan', 'running');
  s.send('other', 'running');
  assert.deepEqual(s.finish(), { v: 1, coverage: 'partial', calls: 1 });
});

test('unknown outcomes, missing ends and invalid clocks never produce exact failure counts', () => {
  for (const outcome of [{ toolResult: {} }, {}, { status: 'cancelled' }]) {
    const s = observe('antigravity');
    s.timing.sent();
    s.send('one', 'in_progress');
    s.writer.send({ kind: 'tool_use', toolId: 'one', ...outcome });
    assert.deepEqual(s.finish(), { v: 1, coverage: 'partial', calls: 1 });
  }
  const invalid = observe();
  invalid.at(600);
  invalid.timing.sent();
  invalid.timing.output(100);
  invalid.timing.output(800);
  assert.equal(invalid.finish(), undefined);
});

test('nested and separate results count explicit failures without inspecting output', () => {
  const s = observe('opencode');
  s.timing.sent();
  s.send('c', 'running');
  s.at(20);
  s.writer.send({ kind: 'tool_use', toolId: 'c', toolResult: { isError: true } });
  assert.deepEqual(s.finish(), { v: 1, coverage: 'complete', calls: 1, failed: 1, top: [['Bash', 20]] });
  const separate = observe('claude');
  separate.writer.send({ kind: 'tool_use', toolId: 'c', toolName: 'Read' });
  separate.at(10);
  separate.writer.send({ kind: 'tool_result', toolId: 'c', isError: false, content: 'error' });
  assert.deepEqual(separate.finish(), { v: 1, coverage: 'complete', calls: 1, failed: 0, top: [['Read', 10]] });
});

test('the handoff is bounded and loses neither writer exceptions nor backpressure', () => {
  const writer = { send() { return 42; } };
  const entries = Array.from({ length: 256 }, (_, i) => ({ ...key, id: String(i) }));
  for (const entry of entries) assert.ok(runObservations.begin(entry, 'pi', writer));
  assert.equal(runObservations.begin(key, 'pi', writer), undefined);
  runObservations.sweep([]);
  const sample = runObservations.begin(key, 'pi', writer)!;
  sample.timing.sent();
  assert.equal(sample.writer.send({ get kind() { throw new Error('invalid event'); } }), 42);
  sample.seal();
  assert.equal(runObservations.peek(key), undefined);
  runObservations.release(key);
  const exception = new Error('transport');
  const broken = runObservations.begin(key, 'pi', { send() { throw exception; } })!;
  assert.throws(() => broken.writer.send({}), exception);
  runObservations.release(key);
});

test('sealed observations cannot cross owner, submission or late dispatch boundaries', () => {
  const s = observe('opencode', 1);
  s.seal();
  s.send('late', 'running');
  assert.equal(runObservations.peek({ ...key, owner: 2 }), undefined);
  assert.equal(runObservations.peek({ ...key, submission: 'other' }), undefined);
  assert.deepEqual(runObservations.peek(key), { v: 1, coverage: 'partial', reviewRound: 1 });
  runObservations.sweep([]);
  assert.equal(runObservations.peek(key), undefined);
});
