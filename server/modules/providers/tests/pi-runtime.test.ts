import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { piSessionArgs } from '../list/pi/pi-environment.js';
import { PiTurn } from '../list/pi/pi-turn.js';

test('Pi waits across low-level agent_end and retries, and propagates an unexpected process exit', async () => {
  const turn = new PiTurn('app', { send() {} });
  const child = new AbortController();
  const waiting = turn.wait(child.signal);
  turn.event({ type: 'agent_end' });
  assert.equal(turn.settled.signal.aborted, false);
  turn.event({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'retry' } });
  turn.event({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  turn.event({ type: 'agent_settled', aborted: false });
  await waiting;

  const next = new PiTurn('app', { send() {} });
  const interrupted = next.wait(child.signal);
  child.abort(new Error('unexpected exit'));
  await assert.rejects(interrupted, /unexpected exit/);
});

test('only the session owner can resolve a pending Pi approval, once and in the same session', () => {
  const frames: unknown[] = [];
  const turn = new PiTurn('app-a', { userId: 1, send: event => frames.push(event) });
  turn.event({ type: 'extension_ui_request', method: 'confirm', id: 'rpc-1', title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'write', input: { path: 'test.txt' } }) });
  const [id] = turn.permissions.keys();
  turn.decide(id, { allow: true, sessionId: 'app-b', userId: 1 });
  turn.decide(id, { allow: true, sessionId: 'app-a', userId: 2 });
  assert.ok(turn.permissions.has(id));
  turn.decide(id, { allow: false, sessionId: 'app-a', userId: 1 });
  turn.decide(id, { allow: true, sessionId: 'app-a', userId: 1 });
  assert.equal(turn.permissions.size, 0);
  assert.equal(frames.length, 2);
});

test('a settled Pi model failure does not become a successful Chat completion', async () => {
  const turn = new PiTurn('app', { send() {} });
  turn.event({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'model unavailable' } });
  turn.event({ type: 'agent_settled', aborted: false });
  await assert.rejects(turn.wait(new AbortController().signal), /model unavailable/);
});

test('two app sessions never resolve one another’s native file or silently open a prefix', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-native-binding-'));
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(root, 'isolated.db');
  t.after(async () => {
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  });
  const [, first] = await piSessionArgs('app-a', null);
  const [, second] = await piSessionArgs('app-b', null);
  assert.notEqual(first, second);
  const native = '8a42044f-994e-446b-ad12-b1f31165ea40';
  const filename = path.join(first, `time_${native}.jsonl`);
  await writeFile(filename, JSON.stringify({ type: 'session', id: native }) + '\n');
  assert.deepEqual(await piSessionArgs('app-a', native), ['--session-dir', first, '--session', filename]);
  await assert.rejects(piSessionArgs('app-b', native), /missing or ambiguous/);
  await assert.rejects(piSessionArgs('app-a', native.slice(0, 8)), /missing or ambiguous/);
});
