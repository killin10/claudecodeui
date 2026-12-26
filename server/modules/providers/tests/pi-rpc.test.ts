import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { PiRpc } from '../list/pi/pi-rpc.js';

// Keep real pipes and process exit, but control preflight events and the parent's clock independently.
async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-rpc-'));
  await writeFile(path.join(dir, 'pi'), `#!/bin/sh
exec "${process.execPath}" -e '
let pending;
const emit = obj => console.log(JSON.stringify(obj));
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const cmd = JSON.parse(line);
  if (cmd.type === "exit") process.exit(1);
  if (cmd.type === "hang") setTimeout(() => process.exit(1), 5000);
  if (cmd.type === "ack") emit({ type: "response", id: pending, success: true, data: { disposition: "started" } });
  else if (cmd.id) pending = cmd.id;
  else emit(cmd);
});'
`, { mode: 0o700 });
  const events = new EventEmitter();
  const rpc = new PiRpc([], dir, { PATH: dir }, event => events.emit(event.type));
  t.after(async () => {
    await rpc.close();
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());
  const emit = async (type: string) => {
    const received = once(events, type);
    rpc.send({ type, reason: 'private reason' });
    await received;
  };
  return { rpc, emit, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test('Pi session startup and prompt ACK can exceed 30s but time out with phase and elapsed time', async t => {
  const { rpc, tick } = await fixture(t);
  for (const type of ['get_state', 'clone', 'prompt'] as const) {
    const pending = rpc.request(type, { message: 'private message', images: ['private image'] });
    tick(119_999);
    tick(24);
    const phase = type === 'prompt' ? 'prompt preflight' : 'session startup';
    await assert.rejects(pending, { message: `Pi ${type} timed out (phase: ${phase}, limit: 120000 ms, elapsed: 120023 ms).` });
  }
});

test('Pi keeps tool checks and steering short and honors explicit timeouts', async t => {
  const { rpc, tick } = await fixture(t);
  const probe = rpc.request('prompt', { message: '/cloudcli-check-tools' });
  const steer = rpc.request('steer', { message: 'private message' });
  const stats = rpc.request('get_session_stats', {}, 5000);
  tick(5000);
  await assert.rejects(stats, /limit: 5000 ms, elapsed: 5000 ms/);
  tick(25_000);
  await assert.rejects(probe, /phase: tool check, limit: 30000 ms/);
  await assert.rejects(steer, /phase: control, limit: 30000 ms/);
});

test('Pi waits for the authoritative ACK across preflight compaction, not just an activity event', async t => {
  const { rpc, emit, tick } = await fixture(t);
  const pending = rpc.request('prompt');
  await emit('compaction_start');
  tick(150_000);
  await emit('compaction_end');
  rpc.send({ type: 'ack' });
  assert.deepEqual(await pending, { disposition: 'started' });
  tick(300_000);
  assert.equal(rpc.signal.aborted, false);
});

test('Pi caps preflight compaction from submission even with repeated events and ignores late ACKs', async t => {
  const { rpc, emit, tick } = await fixture(t);
  const pending = rpc.request('prompt', { message: 'private' });
  tick(29_000);
  await emit('auto_compaction_start');
  tick(91_000);
  await emit('auto_compaction_start');
  tick(180_000);
  await assert.rejects(pending, { message: 'Pi prompt timed out (phase: auto-compaction, limit: 300000 ms, elapsed: 300000 ms).' });
  rpc.send({ type: 'ack' });
  await emit('auto_compaction_end');
  const next = rpc.request('prompt');
  tick(120_000);
  await assert.rejects(next, /phase: prompt preflight, limit: 120000 ms/);
});

test('Pi abort during preflight releases pending requests and reaps a child ignoring EOF', async t => {
  const { rpc, emit, tick } = await fixture(t);
  const pending = rpc.request('prompt');
  await emit('compaction_start');
  await emit('hang');
  rpc.send({ type: 'abort' });
  const closing = rpc.close();
  assert.equal(rpc.close(), closing);
  await assert.rejects(pending, /closed/);
  tick(2000);
  await closing;
  assert.equal(rpc.signal.aborted, true);
});

test('Pi exit rejects pending handshakes without waiting for their timers', async t => {
  const { rpc, emit } = await fixture(t);
  const pending = rpc.request('prompt');
  await emit('compaction_start');
  rpc.send({ type: 'exit' });
  await assert.rejects(pending, /exited/);
  assert.equal(rpc.signal.aborted, true);
  await Promise.all([rpc.close(), rpc.close()]);
  await assert.rejects(rpc.request('get_state'), /exited/);
});
