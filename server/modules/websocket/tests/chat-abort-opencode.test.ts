import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { closeConnection, initializeDatabase, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * Stopping an OpenCode turn from the chat, end to end through the chat gateway
 * and the real provider runtime against a fake `opencode serve` (the providers
 * module's test fixture, put on PATH as `opencode`): the open prompt is
 * withdrawn, and the chat gets exactly one terminal `complete`, the aborted one
 * the abort handler sends — not the failed one the gateway sends for a runtime
 * that settles before the abort has been reported.
 */

const SESSION_ID = 'opencode-chat';
const FIXTURE_PATH = fileURLToPath(new URL('../../providers/tests/fixtures/fake-opencode-serve.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');

type Frame = Record<string, unknown>;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Frame[];
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => {
    const frame = JSON.parse(data) as Frame;
    socket.frames.push(frame);
    socket.emit('frame', frame);
  };
  return socket;
}

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

/** Waits for a matching frame; rejects instead of hanging the file when none comes. */
const waitForFrame = (
  socket: ReturnType<typeof createFakeSocket>,
  matches: (frame: Frame) => boolean,
  timeoutMs = 15_000,
) =>
  new Promise<Frame>((resolve, reject) => {
    const existing = socket.frames.find(matches);
    if (existing) {
      resolve(existing);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onFrame = (frame: Frame) => {
      if (matches(frame)) {
        clearTimeout(timer);
        socket.off('frame', onFrame);
        resolve(frame);
      }
    };
    timer = setTimeout(() => {
      socket.off('frame', onFrame);
      reject(new Error(`No matching frame within ${timeoutMs} ms.`));
    }, timeoutMs);
    socket.on('frame', onFrame);
  });

const sendFrame = (socket: ReturnType<typeof createFakeSocket>, payload: Frame) =>
  socket.emit('message', Buffer.from(JSON.stringify(payload)));

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const permissionScenario = (id: string, extra: Frame = {}) => JSON.stringify({
  // Each fixture server is a fresh process; native sessions survive real restarts.
  sessions: { ses_fake_new: { agent: 'build' } },
  ...extra,
  steps: [{ type: 'permission', id, permission: 'bash', patterns: ['sleep 100'], always: ['sleep *'] }],
});

/** A chat gateway on a temp database, with a fake `opencode` first on PATH. */
async function withOpenCodeGateway(runTest: (socket: ReturnType<typeof createFakeSocket>) => Promise<void>) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'chat-abort-opencode-'));
  const binDir = path.join(tempRoot, 'bin');
  const projectDir = path.join(tempRoot, 'project');
  await Promise.all([mkdir(binDir), mkdir(projectDir)]);
  if (process.platform === 'win32') {
    await writeFile(path.join(binDir, 'opencode.cmd'), `@echo off\r\n"${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" %*\r\n`);
  } else {
    await writeFile(path.join(binDir, 'opencode'), `#!/bin/sh\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`);
    await chmod(path.join(binDir, 'opencode'), 0o755);
  }

  const pathKey = findEnvKey('PATH');
  const pathExtKey = findEnvKey('PATHEXT');
  const saved: Record<string, string | undefined> = {
    [pathKey]: process.env[pathKey],
    [pathExtKey]: process.env[pathExtKey],
    HOME: process.env.HOME,
    DATABASE_PATH: process.env.DATABASE_PATH,
    FAKE_OPENCODE_SCENARIO: process.env.FAKE_OPENCODE_SCENARIO,
  };
  process.env[pathKey] = `${binDir}${path.delimiter}${saved[pathKey] || ''}`;
  if (process.platform === 'win32' && !saved[pathExtKey]?.toUpperCase().includes('.CMD')) {
    process.env[pathExtKey] = `.COM;.EXE;.BAT;.CMD${saved[pathExtKey] ? `;${saved[pathExtKey]}` : ''}`;
  }
  process.env.HOME = tempRoot;

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();

  try {
    // Permission notifications persist preferences for the authenticated user.
    const user = userDb.createUser('opencode-abort-test', 'unused-test-password-hash');
    sessionsDb.createAppSession(SESSION_ID, 'opencode', projectDir);
    const socket = createFakeSocket();
    // The real runtime service and provider registry, so the abort travels
    // through the same layers as in production.
    handleChatConnection(socket as never, { user: { id: Number(user.id) } } as never, { runtime: providerRuntimeService });
    await runTest(socket);
  } finally {
    // A test that failed half-way leaves its turn and fake server running.
    await providerRuntimeService.abort('opencode', SESSION_ID).catch(() => false);
    connectedClients.clear();
    chatRunRegistry.clearAll();
    closeConnection();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

/** Waits until the session has no running run, then a little longer for any late frame. */
async function waitForSettledRun() {
  const deadline = Date.now() + 15_000;
  while (chatRunRegistry.isProcessing(SESSION_ID) && Date.now() < deadline) {
    await delay(20);
  }
  await delay(300);
}

test('stopping an OpenCode turn sends one aborted complete and withdraws its prompt', async () => {
  await withOpenCodeGateway(async (socket) => {
    process.env.FAKE_OPENCODE_SCENARIO = permissionScenario('per_abort');
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'Hi', options: { model: 'fake/model' } });
    await waitForFrame(socket, (frame) => frame.kind === 'permission_request');

    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForSettledRun();

    const completes = socket.frames.filter((frame) => frame.kind === 'complete');
    assert.equal(completes.length, 1, 'exactly one terminal complete');
    assert.equal(completes[0].aborted, true);
    assert.equal(completes[0].exitCode, 0);
    assert.equal(socket.frames.find((frame) => frame.kind === 'permission_cancelled')?.requestId, 'per_abort');
    assert.equal(socket.frames.some((frame) => frame.kind === 'error' || frame.kind === 'protocol_error'), false);
    assert.deepEqual(providerRuntimeService.getPendingApprovalsForSession(SESSION_ID), []);
  });
});

test('a chat.abort timeout reports only the stopped session even after switching chats', async () => {
  await withOpenCodeGateway(async socket => {
    process.env.FAKE_OPENCODE_SCENARIO = permissionScenario('per_timeout', { drainMs: 8000 });
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'start' });
    await waitForFrame(socket, frame => frame.kind === 'permission_request');
    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    const other = chatRunRegistry.startRun({
      appSessionId: 'other', provider: 'opencode', providerSessionId: null, userId: 1, connection: socket as never,
    });
    assert.ok(other);
    await waitForFrame(socket, frame => frame.kind === 'protocol_error');
    await waitForSettledRun();
    const errors = socket.frames.filter(frame => frame.kind === 'protocol_error' || frame.kind === 'error');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].sessionId, SESSION_ID);
    assert.match(String(errors[0].error), /timed out.*idle/i);
    const terminal = socket.frames.filter(frame => frame.kind === 'complete');
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0].sessionId, SESSION_ID);
    assert.equal(terminal[0].aborted, true);
    assert.equal(terminal[0].exitCode, 1);
    assert.equal(other.status, 'running');
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  });
});

test('a detached notification opens a live, subscribable and stoppable root execution', async () => {
  await withOpenCodeGateway(async socket => {
    process.env.FAKE_OPENCODE_SCENARIO = JSON.stringify({
      steps: [{ type: 'background-shell', shellID: 'sh_root' }], holdFollowup: true, drainMs: 150,
    });
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'start' });
    await waitForFrame(socket, frame => frame.kind === 'complete');
    const original = chatRunRegistry.getRun(SESSION_ID);
    assert.equal(original?.status, 'completed');
    await waitForFrame(socket, frame => frame.content === 'followup running');
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true);
    assert.notEqual(chatRunRegistry.getRun(SESSION_ID), original);
    const live = (await sessionsService.listRunningSessions()).find(entry => entry.sessionId === SESSION_ID);
    assert.equal(live?.canInterrupt, true, 'poll must override a background-only snapshot');
    assert.ok(!live.background);
    assert.ok(socket.frames.some(frame => frame.kind === 'status' && frame.canInterrupt === true));
    const reconnect = createFakeSocket();
    handleChatConnection(reconnect as never, { user: { id: 1 } } as never, { runtime: providerRuntimeService });
    sendFrame(reconnect, { type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] });
    const ack = await waitForFrame(reconnect, frame => frame.kind === 'chat_subscribed');
    assert.equal(ack.isProcessing, true);
    assert.notEqual(ack.runId, original?.runId);
    assert.equal(ack.prompt, undefined);
    assert.equal(ack.detached, undefined);
    assert.ok(!socket.frames.some(frame => frame.kind === 'chat_detached_started'));
    assert.ok(reconnect.frames.some(frame => frame.content === 'followup running'));
    assert.ok(!reconnect.frames.some(frame => frame.kind === 'complete'));
    sendFrame(reconnect, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForFrame(reconnect, frame => frame.kind === 'complete' && frame.aborted === true);
    await waitForSettledRun();
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
    assert.equal(socket.frames.filter(frame => frame.kind === 'complete').length, 2);
    assert.equal(socket.frames.filter(frame => frame.aborted === true && frame.exitCode === 0).length, 1);
    assert.ok(!socket.frames.some(frame => frame.kind === 'error' || frame.kind === 'protocol_error'));
  });
});

test('the followup completes independently and plain background work cannot be aborted as a root', async () => {
  await withOpenCodeGateway(async socket => {
    process.env.FAKE_OPENCODE_SCENARIO = JSON.stringify({ steps: [{ type: 'background-shell', shellID: 'sh_done' }] });
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'start' });
    const first = await waitForFrame(socket, frame => frame.kind === 'complete');
    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForFrame(socket, frame => frame.code === 'NO_ACTIVE_RUN');
    await waitForFrame(socket, frame => frame.content === 'Background result received');
    const last = await waitForFrame(socket, frame => frame.kind === 'complete' && frame !== first);
    assert.equal(last.success, true);
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
    assert.equal(socket.frames.filter(frame => frame.kind === 'complete').length, 2);
    assert.ok(Number(last.seq) > Number(first.seq));
  });
});

test('an explicit send during an automatic reply drains the old root and keeps the new one stoppable', async () => {
  await withOpenCodeGateway(async socket => {
    process.env.FAKE_OPENCODE_SCENARIO = JSON.stringify({
      turns: [[{ type: 'background-shell', shellID: 'sh_switch' }], [{ type: 'text', text: 'next answer' }, { type: 'hang' }]],
      holdFollowup: true, drainMs: 250,
    });
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'start' });
    await waitForFrame(socket, frame => frame.content === 'followup running');
    const followup = chatRunRegistry.getRun(SESSION_ID);
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'next' });
    await waitForFrame(socket, frame => frame.content === 'next answer');
    assert.equal(followup?.writer.beginFollowup?.(), undefined);
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true);
    assert.equal(socket.frames.filter(frame => frame.kind === 'complete').length, 1);
    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForFrame(socket, frame => frame.kind === 'complete' && frame.aborted === true);
    // The abort ack precedes runtime notification cleanup; keep its isolated DB alive.
    await waitForSettledRun();
    assert.ok(!socket.frames.some(frame => frame.kind === 'error' || frame.kind === 'protocol_error'));
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  });
});

test('Stop during a followup handoff cancels the pending prompt as well as the old root', async () => {
  await withOpenCodeGateway(async socket => {
    process.env.FAKE_OPENCODE_SCENARIO = JSON.stringify({
      turns: [[{ type: 'background-shell', shellID: 'sh_cancel' }], [{ type: 'text', text: 'must not run' }]],
      holdFollowup: true, drainMs: 300,
    });
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'start' });
    await waitForFrame(socket, frame => frame.content === 'followup running');
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'cancel me' });
    await delay(30);
    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForFrame(socket, frame => frame.kind === 'complete' && frame.aborted === true);
    await waitForSettledRun();
    assert.ok(!socket.frames.some(frame => frame.content === 'must not run' || frame.kind === 'protocol_error'));
    assert.equal(socket.frames.filter(frame => frame.kind === 'complete').length, 2);
    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  });
});

test('a second stop neither ends the turn early nor the next turn later', async () => {
  await withOpenCodeGateway(async (socket) => {
    // OpenCode takes a while to confirm the stop, so the second Stop (or a
    // second Esc) lands while the first is still in progress.
    process.env.FAKE_OPENCODE_SCENARIO = permissionScenario('per_first', { abortDelayMs: 800 });
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'Hi', options: { model: 'fake/model' } });
    await waitForFrame(socket, (frame) => frame.kind === 'permission_request');

    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await delay(50);
    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });

    const firstComplete = await waitForFrame(socket, (frame) => frame.kind === 'complete');
    assert.equal(firstComplete.aborted, true);
    assert.equal(firstComplete.exitCode, 0, 'the turn is reported stopped only once its stop has finished');

    // The next message, sent the moment the chat sees the turn end.
    process.env.FAKE_OPENCODE_SCENARIO = permissionScenario('per_second');
    sendFrame(socket, { type: 'chat.send', sessionId: SESSION_ID, content: 'Again', options: { model: 'fake/model' } });
    await waitForFrame(socket, (frame) => frame.kind === 'permission_request' && frame.requestId === 'per_second');
    await delay(1000);

    assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true, 'the new turn is still running');
    assert.equal(socket.frames.filter((frame) => frame.kind === 'complete').length, 1);

    sendFrame(socket, { type: 'chat.abort', sessionId: SESSION_ID });
    await waitForSettledRun();
  });
});
