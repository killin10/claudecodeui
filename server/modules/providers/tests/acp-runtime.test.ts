import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AcpRuntime } from '@/modules/providers/acp/acp-runtime.js';
import { AcpTranscript } from '@/modules/providers/acp/acp-transcript.js';
import {
  ANTIGRAVITY_DEFAULT_MODEL_ID,
  ANTIGRAVITY_EFFORT_CONFIG_ID,
  antigravityApprovalArgs,
  mapAntigravityPermissionMode,
} from '@/modules/providers/list/antigravity/antigravity-cli.js';
import type { NormalizedMessage } from '@/shared/types.js';

function fixture(t: TestContext, mode = '', previousId: string | null = null) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'acp-fixture-'));
  const script = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
  const launch = (permissionMode?: string) => ({ executable: process.execPath, args: [script, mode, ...antigravityApprovalArgs(permissionMode)] });
  const transcript = new Map<string, NormalizedMessage>();
  const frames: NormalizedMessage[] = [];
  const visibleHistory: Array<string | undefined> = [];
  const usage: Array<[string, number, number]> = [];
  const runtime = new AcpRuntime({
    provider: 'antigravity',
    launch,
    save: row => transcript.set(row.id, row),
    saveUsage: (id, used, total) => usage.push([id, used, total]),
    defaultModelId: ANTIGRAVITY_DEFAULT_MODEL_ID,
    effortConfigId: ANTIGRAVITY_EFFORT_CONFIG_ID,
    mapPermissionMode: mapAntigravityPermissionMode,
    bindTurn: () => mode.startsWith('assistant-') ? {
      mcpServers: [{ type: 'http', name: 'assistant', url: 'http://127.0.0.1', headers: [{ name: 'Authorization', value: 'Bearer fixture-turn' }] }],
      promptPrefix: [{ type: 'text', text: 'role instructions\nfresh context' }], request: 'Original user request',
    } : undefined,
  });
  const sessionId = 'app-id';
  const options = { projectPath: cwd, sessionId };
  let nativeId = previousId;
  const context = { resolveProviderSessionId: () => nativeId };
  let announce!: (id: string) => void;
  const permission = new Promise<string>(resolve => { announce = resolve; });
  const writer = {
    userId: 1, setSessionId: (id: string) => { nativeId = id; },
    send: (frame: unknown) => {
      const row = frame as NormalizedMessage;
      if (row.kind === 'complete') assert.equal(runtime.isBusy(sessionId), false, 'completion releases the next turn');
      frames.push(row);
      if (row.kind === 'text' || row.kind === 'thinking') visibleHistory.push(transcript.get(row.id)?.content);
      if (row.requestId && row.kind === 'permission_request') announce(row.requestId);
    },
  };
  const run = (selection = {}) => runtime.run('Test edit', { ...options, ...selection }, writer, context);
  t.after(async () => {
    await runtime.abort(sessionId);
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, frames, run, usage, transcript, visibleHistory, runtime, sessionId, permission,
    requests: () => readFileSync(path.join(cwd, 'requests'), 'utf8').trim().split('\n') };
}

test('a bound turn fails before opening a session if the peer cannot install HTTP MCP servers', async t => {
  const f = fixture(t, 'assistant-no-http');
  await assert.rejects(f.run(), /session-scoped HTTP tools/);
  assert.deepEqual(f.requests(), ['initialize']);
  assert.equal(f.frames.at(-1)?.success, false);
});

for (const method of ['new', 'resume', 'load']) {
  test(`assistant session/${method} receives only the trusted MCP binding`, async t => {
    const f = fixture(t, `assistant-${method}`, method === 'new' ? null : 'native-fixture-id');
    const done = f.run({ mcpServers: [{ command: 'unexpected' }] });
    f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
    await done;
    assert.deepEqual(f.requests(), ['initialize', `session/${method}`, 'session/prompt']);
    assert.equal([...f.transcript.values()].find(row => row.role === 'user')?.content, 'Original user request');
    assert.doesNotMatch(JSON.stringify(f.frames), /fixture-turn|fresh context/);
  });
}

test('chat options cannot attach assistant tools to an ordinary session', async t => {
  const f = fixture(t);
  const done = f.run({ mcpServers: [{ command: 'unexpected' }] });
  f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  assert.equal(f.frames.at(-1)?.success, true);
});

for (const allow of [true, false]) {
  test(`one owner-scoped ACP ${allow ? 'approval' : 'denial'} settles the original tool`, { timeout: 10_000 }, async t => {
    const f = fixture(t);
    const done = f.run();
    const id = await f.permission;
    assert.equal(f.frames.find(row => row.role === 'assistant')?.model, 'fixture-default');
    assert.deepEqual(f.visibleHistory, ['Hello', 'Hello world']);
    const decision = { userId: 1, sessionId: f.sessionId, allow };
    await assert.rejects(f.run(), /already has a turn/);
    await assert.rejects(f.runtime.fork(f.sessionId, 'native-fixture-id', f.cwd), /current operation/);
    f.runtime.permissions.resolve(id, { ...decision, userId: 2 });
    f.runtime.permissions.resolve(id, { ...decision, sessionId: 'other' });
    assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 1);
    f.runtime.permissions.resolve(id, decision);
    f.runtime.permissions.resolve(id, decision);
    await done;
    assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/prompt']);
    assert.deepEqual(f.usage, [[f.sessionId, 321, 2048]]);
    assert.deepEqual(f.frames.find(row => row.text === 'token_budget')?.tokenBudget, { used: 321, total: 2048 });
    const text = f.frames.filter(row => row.kind === 'text');
    assert.deepEqual(text.map(row => row.content), ['Hello', 'Hello world']);
    assert.equal(text[0].id, text[1].id);
    assert.equal(f.frames.at(-1)?.success, true);
    const tools = [...f.transcript.values()].filter(row => row.kind === 'tool_use');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].toolResult?.isError, !allow);
    if (allow) assert.deepEqual(tools[0].toolInput, { file_path: 'note', old_string: '', new_string: 'hello' });
    assert.equal(existsSync(path.join(f.cwd, 'note')), allow);
    assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 0);
  });
}

test('a resumed turn applies its selected model and native permission mode before prompting', async t => {
  const f = fixture(t, 'load', 'native-fixture-id');
  const done = f.run({ model: 'model-high', permissionMode: 'acceptEdits' });
  const id = await f.permission;
  f.runtime.permissions.resolve(id, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  assert.equal([...f.transcript.values()].find(row => row.role === 'assistant')?.model, 'model-high');
  assert.deepEqual(f.requests(), ['initialize', 'session/load', 'session/set_model', 'session/set_mode', 'session/prompt']);
});

test('Antigravity bypass applies to one process and the next default turn asks again', async t => {
  const f = fixture(t, 'load');
  await f.run({ permissionMode: 'bypassPermissions' });
  assert.equal(f.frames.filter(row => row.kind === 'permission_request').length, 0);
  assert.equal(f.frames.at(-1)?.success, true);
  const next = f.run({ permissionMode: 'default' });
  const requestId = await f.permission;
  f.runtime.permissions.resolve(requestId, { sessionId: f.sessionId, userId: 1, allow: false });
  await next;
  assert.equal(f.frames.at(-1)?.success, true);
});

test('ACP sends image bytes and file references and keeps both attachments in history', async t => {
  const f = fixture(t, 'attachments');
  const images = [{ path: path.join(f.cwd, 'sample.png'), mimeType: 'image/png' }];
  const files = [{ path: path.join(f.cwd, 'note.txt') }];
  writeFileSync(images[0].path, 'image fixture');
  const done = f.run({ images, files });
  const id = await f.permission;
  f.runtime.permissions.resolve(id, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  const user = [...f.transcript.values()].find(row => row.role === 'user');
  assert.deepEqual(user?.images, images);
  assert.deepEqual(user?.files, files);
});

test('cancel reaches the peer and invalidates outstanding approvals', { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const done = f.run();
  const id = await f.permission;
  assert.equal(await f.runtime.abort(f.sessionId), true);
  await done;
  f.runtime.permissions.resolve(id, { sessionId: f.sessionId, userId: 1, allow: true });
  assert.ok(f.requests().includes('session/cancel'));
  assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 0);
  assert.equal(existsSync(path.join(f.cwd, 'note')), false);
  assert.ok(!f.frames.some(row => row.success));
});

test('peer exit fails the turn and releases pending requests', { timeout: 10_000 }, async t => {
  const f = fixture(t, 'exit');
  await assert.rejects(f.run());
  assert.equal(f.frames.at(-1)?.success, false);
  assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 0);
  assert.equal(await f.runtime.abort(f.sessionId), false);
});

test('unsupported restore never sends new or prompt', async t => {
  const f = fixture(t, '', 'saved-native-id');
  await assert.rejects(f.run(), /cannot reopen/);
  assert.deepEqual(f.requests(), ['initialize']);
});

test('load-only peers receive the native id; replay is not new output', { timeout: 10_000 }, async t => {
  const f = fixture(t, 'load', 'native-fixture-id');
  const done = f.run();
  f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  assert.deepEqual(f.requests(), ['initialize', 'session/load', 'session/prompt']);
  assert.ok(!f.frames.some(row => row.content?.includes('old history')));
});

test('AcpTranscript coalesces rapid streaming chunks and persists synchronously before emitting on flush and boundaries', async () => {
  const saved: NormalizedMessage[] = [];
  const sent: NormalizedMessage[] = [];
  const savedContentAtSend: Array<string | undefined> = [];
  const store = new Map<string, NormalizedMessage>();

  const transcript = new AcpTranscript(
    'antigravity',
    'session-coalesce',
    (message) => {
      sent.push(message);
      savedContentAtSend.push(store.get(message.id)?.content);
    },
    (message) => {
      saved.push(message);
      store.set(message.id, message);
    },
    40,
  );

  for (const token of ['A', 'B', 'C', 'D', 'E']) {
    transcript.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: token } });
  }
  // Leading chunk persists & emits immediately; rapid follow-ups coalesce instead of writing every token.
  assert.equal(saved.length, 1);
  assert.equal(saved[0].content, 'A');
  assert.equal(sent.length, 1);

  // Timer flushes the coalesced text after the interval while keeping save-before-send.
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(saved.length, 2);
  assert.equal(saved[1].content, 'ABCDE');
  assert.equal(sent.length, 2);
  assert.deepEqual(savedContentAtSend, ['A', 'ABCDE']);

  // Further chunks flush synchronously on flush() without waiting for the timer.
  transcript.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'F' } });
  transcript.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'G' } });
  transcript.flush();
  assert.equal(saved.at(-1)?.content, 'ABCDEFG');
  assert.equal(sent.at(-1)?.content, 'ABCDEFG');
  assert.equal(savedContentAtSend.at(-1), 'ABCDEFG');

  // close() persists buffered chunks without emitting extra live frames.
  const sentBeforeClose = sent.length;
  transcript.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'p1' } });
  transcript.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'p2' } });
  const sentAfterFirstThought = sent.length;
  assert.equal(sentAfterFirstThought, sentBeforeClose + 1);
  transcript.close();
  assert.equal(sent.length, sentAfterFirstThought);
  assert.equal(saved.at(-1)?.content, 'p1p2');
});
