import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  sessionsDb,
} from '@/modules/database/index.js';
import { appendFilesInputTag } from '@/shared/image-attachments.js';
import type { NormalizedMessage } from '@/shared/types.js';

import { relocatePiAssistantThread } from '../list/pi/pi-assistant.provider.js';
import { createPiCliLivenessReader } from '../list/pi/pi-cli-liveness.provider.js';
import {
  deletePiSessionData,
  getPiNativeSessionDir,
  piSessionArgs,
  readPiAuthStatus,
  readPiDefaultModel,
  resolvePiSessionFile,
} from '../list/pi/pi-environment.js';
import { piFork, resolvePiEditAnchor, rewindPiSession } from '../list/pi/pi-fork.provider.js';
import { PiMcpProvider } from '../list/pi/pi-mcp.provider.js';
import { formatPiEffortArgs, formatPiModelArgs, PI_DEFAULT_MODEL } from '../list/pi/pi-models.provider.js';
import { buildPiPermissionRule, isHighRiskPiBashCommand, piApprovalStore } from '../list/pi/pi-permissions.js';
import {
  appendPiSessionName,
  findPiTokenUsageInText,
  parsePiSessionFile,
} from '../list/pi/pi-session-file.js';
import { PiSessionSynchronizer } from '../list/pi/pi-session-synchronizer.provider.js';
import { fetchPiSessionHistory } from '../list/pi/pi-sessions.provider.js';
import { searchConversations } from '../services/session-conversations-search.service.js';
import { buildPiToolResult, extractPiToolOutput, normalizePiToolStart } from '../list/pi/pi-tools.adapter.js';
import { PiTurn } from '../list/pi/pi-turn.js';

test('Pi waits across low-level agent_end and retries, and propagates an unexpected process exit', async () => {
  const turn = new PiTurn('app', { send() {} }, () => {});
  const child = new AbortController();
  const waiting = turn.wait(child.signal);
  turn.event({ type: 'agent_end' });
  assert.equal(turn.settled.signal.aborted, false);
  turn.event({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'retry' } });
  turn.event({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
  turn.event({ type: 'agent_settled', aborted: false });
  await waiting;

  const next = new PiTurn('app', { send() {} }, () => {});
  const interrupted = next.wait(child.signal);
  child.abort(new Error('unexpected exit'));
  await assert.rejects(interrupted, /unexpected exit/);
});

test('only the session owner can resolve a pending Pi approval, once and in the same session', () => {
  const frames: NormalizedMessage[] = [];
  const turn = new PiTurn('app-a', { userId: 1, send: (event) => frames.push(event as NormalizedMessage) }, () => {});
  turn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'rpc-1',
    title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'write', input: { path: 'test.txt', content: 'hi' } }),
  });
  const [id] = turn.permissions.keys();
  assert.equal(frames[0]?.toolName, 'Write');
  turn.decide(id, { allow: true, sessionId: 'app-b', userId: 1 });
  turn.decide(id, { allow: true, sessionId: 'app-a', userId: 2 });
  assert.ok(turn.permissions.has(id));
  turn.decide(id, { allow: false, sessionId: 'app-a', userId: 1 });
  turn.decide(id, { allow: true, sessionId: 'app-a', userId: 1 });
  assert.equal(turn.permissions.size, 0);
  assert.equal(frames.length, 2);
});

test('a settled Pi model failure does not become a successful Chat completion', async () => {
  const turn = new PiTurn('app', { send() {} }, () => {});
  turn.event({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'model unavailable' } });
  turn.event({ type: 'agent_settled', aborted: false });
  await assert.rejects(turn.wait(new AbortController().signal), /model unavailable/);
});

test('Pi tools normalize onto CloudCLI ToolRenderer shapes and extract readable text instead of raw JSON', () => {
  assert.deepEqual(normalizePiToolStart('bash', { command: 'ls -la', description: 'List' }), {
    toolName: 'Bash',
    toolInput: { command: 'ls -la', description: 'List' },
  });
  assert.deepEqual(normalizePiToolStart('read', { path: 'src/a.ts', offset: 1, limit: 20 }), {
    toolName: 'Read',
    toolInput: { file_path: 'src/a.ts', offset: 1, limit: 20 },
  });
  assert.deepEqual(normalizePiToolStart('edit', {
    path: 'src/a.ts',
    edits: [
      { oldText: 'a', newText: 'b' },
      { oldText: 'c', newText: 'd' },
    ],
  }), {
    toolName: 'Edit',
    toolInput: { file_path: 'src/a.ts', old_string: 'a\n---\nc', new_string: 'b\n---\nd' },
  });
  assert.deepEqual(normalizePiToolStart('grep', { pattern: 'foo', path: 'server/' }), {
    toolName: 'Grep',
    toolInput: { pattern: 'foo', path: 'server/' },
  });
  assert.deepEqual(normalizePiToolStart('find', { pattern: '*.ts', path: 'src/' }), {
    toolName: 'Glob',
    toolInput: { pattern: '*.ts', path: 'src/' },
  });

  const structured = { content: [{ type: 'text', text: 'src/a.ts:10: foo\nsrc/b.ts:2: foo\nsrc/a.ts:15: foo' }] };
  assert.equal(extractPiToolOutput(structured), 'src/a.ts:10: foo\nsrc/b.ts:2: foo\nsrc/a.ts:15: foo');
  const grepResult = buildPiToolResult('Grep', structured, false);
  assert.deepEqual(grepResult.toolUseResult, { filenames: ['src/a.ts', 'src/b.ts'], numFiles: 2 });

  const frames: NormalizedMessage[] = [];
  const saved: NormalizedMessage[] = [];
  const turn = new PiTurn('app', { send: (msg) => frames.push(msg as NormalizedMessage) }, (msg) => saved.push(msg));
  turn.event({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'echo hi' } });
  turn.event({
    type: 'tool_execution_update',
    toolCallId: 't1',
    toolName: 'bash',
    partialResult: { content: [{ type: 'text', text: 'hi' }] },
  });
  turn.event({
    type: 'tool_execution_end',
    toolCallId: 't1',
    toolName: 'bash',
    isError: false,
    result: { content: [{ type: 'text', text: 'hi\ndone' }] },
  });

  assert.equal(frames[0]?.toolName, 'Bash');
  assert.equal(frames[1]?.toolProgress, 'hi');
  assert.equal(frames[2]?.toolResult?.content, 'hi\ndone');
  assert.equal(frames[2]?.status, 'completed');
  assert.equal(saved.length, 3);
});

test('Pi routes coding chats to native session dir, isolates assistant sessions, and deletes safely', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-native-binding-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.DATABASE_PATH = path.join(root, 'isolated.db');
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  t.after(async () => {
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });

  const projectDir = path.join(root, 'my-repo');
  const expectedNativeDir = getPiNativeSessionDir(projectDir);
  const [, chatDir] = await piSessionArgs('app-chat', null, { projectPath: projectDir, isAssistant: false });
  assert.equal(chatDir, expectedNativeDir);

  const [, assistantDir] = await piSessionArgs('app-assistant', null, { projectPath: projectDir, isAssistant: true });
  assert.notEqual(assistantDir, expectedNativeDir);

  const native = '8a42044f-994e-446b-ad12-b1f31165ea40';
  const filename = path.join(chatDir, `2026-12-09T00-00-00-000Z_${native}.jsonl`);
  await writeFile(filename, JSON.stringify({ type: 'session', id: native, cwd: projectDir }) + '\n');
  assert.deepEqual(
    await piSessionArgs('app-chat', native, { projectPath: projectDir }),
    ['--session-dir', chatDir, '--session', filename],
  );
  await assert.rejects(piSessionArgs('app-chat', native.slice(0, 8), { projectPath: projectDir }), /missing or ambiguous/);

  assert.equal(await deletePiSessionData('../bad'), false);
  assert.equal(await deletePiSessionData(native), true);
  assert.equal(existsSync(filename), false);
  assert.equal(await deletePiSessionData(native), false);
});

test('Pi model helpers read configured defaultProvider/defaultModel and validate provider/model syntax', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pi-settings-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  assert.equal(await readPiDefaultModel(dir), null);
  await writeFile(path.join(dir, 'settings.json'), JSON.stringify({
    defaultProvider: 'zai-coding-cn',
    defaultModel: 'glm-5.3',
  }));
  assert.equal(await readPiDefaultModel(dir), 'zai-coding-cn/glm-5.3');
  assert.deepEqual(formatPiModelArgs(PI_DEFAULT_MODEL, ['--provider', 'a', '--model', 'b']), ['--provider', 'a', '--model', 'b']);
  assert.deepEqual(formatPiModelArgs('openai/gpt-5', []), ['--provider', 'openai', '--model', 'gpt-5']);
  assert.throws(() => formatPiModelArgs('invalid', []), /provider\/model/);
});

test('Pi fine-grained always approval scopes Bash rules by command prefix and persists to disk', async (t) => {
  assert.deepEqual(buildPiPermissionRule('bash', { command: 'npm test' }), { rule: 'Bash(npm:*)', pattern: 'npm test' });
  assert.deepEqual(buildPiPermissionRule('bash', { command: 'ls' }), { rule: 'Bash(ls)', pattern: 'ls' });
  assert.deepEqual(buildPiPermissionRule('bash', { command: 'echo ok && rm -rf /tmp/x' }), {
    rule: 'Bash(echo ok && rm -rf /tmp/x)',
    pattern: 'echo ok && rm -rf /tmp/x',
  });
  assert.deepEqual(buildPiPermissionRule('edit', { path: 'src/a.ts' }), { rule: 'Edit', pattern: 'src/a.ts' });

  const root = await mkdtemp(path.join(tmpdir(), 'pi-approvals-'));
  const approvalsFile = path.join(root, 'pi-approvals.json');
  t.after(async () => rm(root, { recursive: true, force: true }));

  const frames: NormalizedMessage[] = [];
  const rpcSent: unknown[] = [];
  const approved = new Set<string>();
  const remembered: string[] = [];
  const turn = new PiTurn('app-s', { userId: 7, send: (msg) => frames.push(msg as NormalizedMessage) }, {
    save: () => {},
    approvedRules: approved,
    onRememberRule: async (rule) => {
      remembered.push(rule);
      await piApprovalStore.addRule(7, rule, approvalsFile);
    },
  });
  turn.rpc = { signal: new AbortController().signal, send: (record: unknown) => rpcSent.push(record) } as never;

  turn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'rpc-1',
    title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'bash', input: { command: 'npm test' } }),
  });
  const ctx = frames[0]?.context as { always?: string[]; patterns?: string[] } | undefined;
  assert.deepEqual(ctx?.always, ['Bash(npm:*)']);
  assert.deepEqual(ctx?.patterns, ['npm test']);
  const [reqId] = turn.permissions.keys();
  turn.decide(reqId, { allow: true, rememberEntry: 'always', sessionId: 'app-s', userId: 7 });
  assert.equal(approved.has('Bash(npm:*)'), true);
  assert.deepEqual(rpcSent[0], { type: 'extension_ui_response', id: 'rpc-1', confirmed: true });
  // Wait a microtask for async persistence.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(remembered, ['Bash(npm:*)']);
  assert.deepEqual(await piApprovalStore.listRules(7, approvalsFile), ['Bash(npm:*)']);

  // Another `npm ...` command in the same turn is auto-approved immediately.
  const beforeFrames = frames.length;
  turn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'rpc-2',
    title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'bash', input: { command: 'npm run build' } }),
  });
  assert.equal(frames.length, beforeFrames);
  assert.equal(turn.permissions.size, 0);
  assert.deepEqual(rpcSent[1], { type: 'extension_ui_response', id: 'rpc-2', confirmed: true });

  // A different command (`git push`) still requires explicit approval.
  turn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'rpc-3',
    title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'bash', input: { command: 'git push' } }),
  });
  assert.equal(turn.permissions.size, 1);
});

test('Pi emits live mid-turn token_budget on message_end and reconciles on publishUsage', () => {
  const frames: NormalizedMessage[] = [];
  const persisted: Array<[string, number, number]> = [];
  const turn = new PiTurn('app-u', { send: (msg) => frames.push(msg as NormalizedMessage) }, {
    save: () => {},
    onLiveUsage: (sessionId, used, total) => persisted.push([sessionId, used, total]),
  });
  turn.contextWindow = 128000;

  turn.event({
    type: 'message_end',
    message: {
      role: 'assistant',
      stopReason: 'toolUse',
      usage: { input: 1000, output: 200, totalTokens: 1200, cost: { total: 0.005 } },
    },
  });
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0]?.tokenBudget, {
    used: 1200,
    total: 128000,
    cost: 0.005,
    inputTokens: 1000,
    outputTokens: 200,
  });
  assert.deepEqual(persisted, [['app-u', 1200, 128000]]);

  turn.publishUsage(
    {
      tokens: { input: 1200, output: 300, total: 1500 },
      cost: 0.012,
      contextUsage: { tokens: 4200, contextWindow: 128000, percent: 3.28 },
    },
    (sessionId, used, total) => persisted.push([sessionId, used, total]),
  );

  assert.deepEqual(persisted[1], ['app-u', 4200, 128000]);
  assert.deepEqual(frames[1]?.tokenBudget, {
    used: 4200,
    total: 128000,
    cost: 0.012,
    inputTokens: 1200,
    outputTokens: 300,
  });
});

test('Pi steering echoes delivered user messages with messageId and emits compaction notices', () => {
  const frames: NormalizedMessage[] = [];
  const saved: NormalizedMessage[] = [];
  const turn = new PiTurn('app-steer', { send: (msg) => frames.push(msg as NormalizedMessage) }, (msg) => saved.push(msg));

  // Initial prompt user message is never echoed back onto the live stream.
  turn.event({ type: 'message_start', message: { role: 'user', content: 'initial' } });
  assert.equal(frames.length, 0);

  // Queued steer is persisted and echoed with its exact messageId once Pi consumes it.
  turn.queueSteer({ messageId: 'steer-uuid-1', content: 'focus on tests', images: [], files: [] });
  turn.event({ type: 'message_start', message: { role: 'user', content: 'focus on tests' } });
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.kind, 'text');
  assert.equal(frames[0]?.role, 'user');
  assert.equal(frames[0]?.id, 'steer-uuid-1');
  assert.equal(frames[0]?.content, 'focus on tests');
  assert.equal(saved.length, 1);

  turn.event({ type: 'auto_compaction_start' });
  turn.event({ type: 'auto_compaction_end', aborted: false });
  assert.equal(frames[1]?.kind, 'status');
  assert.match(String(frames[1]?.text), /Compacting/);
  assert.equal(frames[2]?.kind, 'status');
  assert.match(String(frames[2]?.text), /compacted/);
});

test('Pi effort args, JSONL anchor forking, and relocation maintain valid v3 session trees', async (t) => {
  assert.deepEqual(formatPiEffortArgs('high'), ['--thinking', 'high']);
  assert.deepEqual(formatPiEffortArgs('minimal'), ['--thinking', 'minimal']);
  assert.deepEqual(formatPiEffortArgs('off'), ['--thinking', 'off']);
  assert.deepEqual(formatPiEffortArgs('invalid-level'), []);

  const root = await mkdtemp(path.join(tmpdir(), 'pi-fork-iso-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.DATABASE_PATH = path.join(root, 'isolated.db');
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  t.after(async () => {
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });

  const projectDir = path.join(root, 'project');
  const args = await piSessionArgs('app-1', null, { projectPath: projectDir });
  const bucketDir = args[1];
  const sourceFile = path.join(bucketDir, '2026-12-09T00-00-00-000Z_native-1.jsonl');
  const sampleLines = [
    JSON.stringify({ type: 'session', version: 3, id: 'native-1', timestamp: '2026-12-09T00:00:00.000Z', cwd: '/old/dir' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-09T00:00:01.000Z', message: { role: 'user', content: 'first' } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-09T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'reply 1' }] } }),
    JSON.stringify({ type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-12-09T00:00:03.000Z', message: { role: 'user', content: 'second' } }),
    JSON.stringify({ type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-12-09T00:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'reply 2' }] } }),
  ];
  await writeFile(sourceFile, sampleLines.join('\n') + '\n');

  // Per-message anchor fork stops at `u1` and writes into Pi's native session dir.
  const partialFork = await piFork.forkSession({
    sessionId: 'app-1',
    providerSessionId: 'native-1',
    jsonlPath: null,
    projectPath: projectDir,
    upToAnchorId: 'u1',
  });
  assert.ok(partialFork.jsonlPath && existsSync(partialFork.jsonlPath));
  assert.equal(path.dirname(partialFork.jsonlPath), getPiNativeSessionDir(projectDir));
  const parsedPartial = await parsePiSessionFile(partialFork.jsonlPath);
  assert.equal(parsedPartial.header.id, partialFork.providerSessionId);
  assert.equal(parsedPartial.header.cwd, projectDir);
  assert.equal(parsedPartial.header.parentSession, sourceFile);
  assert.deepEqual(parsedPartial.entries.map((entry) => entry.id), ['u1']);

  // Whole-session fork preserves all four entries.
  const wholeFork = await piFork.forkSession({
    sessionId: 'app-1',
    providerSessionId: 'native-1',
    jsonlPath: null,
    projectPath: projectDir,
  });
  assert.ok(wholeFork.jsonlPath && existsSync(wholeFork.jsonlPath));
  const parsedWhole = await parsePiSessionFile(wholeFork.jsonlPath);
  assert.deepEqual(parsedWhole.entries.map((entry) => entry.id), ['u1', 'a1', 'u2', 'a2']);

  // Missing anchor is rejected cleanly.
  await assert.rejects(
    piFork.forkSession({
      sessionId: 'app-1',
      providerSessionId: 'native-1',
      jsonlPath: null,
      projectPath: projectDir,
      upToAnchorId: 'missing-entry',
    }),
    /was not found/,
  );

  // Forked session resolves via its stored native path, while external paths are rejected.
  assert.equal(await resolvePiSessionFile('new-app-id', wholeFork.providerSessionId, wholeFork.jsonlPath), wholeFork.jsonlPath);
  await assert.rejects(
    resolvePiSessionFile('new-app-id', 'nonexistent-native', '/etc/passwd'),
    /missing or ambiguous/,
  );

  // Relocating a Pi assistant thread rewrites header.cwd atomically.
  assert.equal(await relocatePiAssistantThread('native-1', '/relocated/dir'), true);
  assert.equal((await parsePiSessionFile(sourceFile)).header.cwd, '/relocated/dir');
  assert.equal(await relocatePiAssistantThread('nonexistent-id', '/relocated/dir'), false);

  assert.equal(await deletePiSessionData(partialFork.providerSessionId), true);
  assert.equal(await deletePiSessionData(wholeFork.providerSessionId), true);
});

test('Pi reads native v3 JSONL as single source of truth for history, usage, editing, and forking', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-edit-rewind-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'edit.db');
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  await initializeDatabase();
  t.after(async () => {
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });

  const nativeId = 'native-edit-1';
  const sessionId = sessionsDb.createSession(nativeId, 'pi', root, 'Pi native history test');

  const args = await piSessionArgs(sessionId, null, { projectPath: root });
  await mkdir(args[1], { recursive: true });
  const sourceFile = path.join(args[1], `2026-12-09T00-00-00-000Z_${nativeId}.jsonl`);
  const jsonlText = [
    JSON.stringify({ type: 'session', version: 3, id: nativeId, timestamp: '2026-12-09T00:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-12-09T00:00:00.100Z', provider: 'openai', modelId: 'gpt-6' }),
    JSON.stringify({ type: 'message', id: 's1', parentId: 'm1', timestamp: '2026-12-09T00:00:00.200Z', message: { role: 'system', content: 'hidden system' } }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-12-09T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: appendFilesInputTag('first prompt', [{ name: 'spec.md', path: '/tmp/spec.md' }]) }] } }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-12-09T00:00:02.000Z',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-6',
        content: [
          { type: 'thinking', thinking: 'checking files' },
          { type: 'toolCall', id: 'tc1', name: 'bash', arguments: { command: 'ls' } },
          { type: 'text', text: 'first answer' },
        ],
        usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 10, totalTokens: 170 },
      },
    }),
    JSON.stringify({ type: 'message', id: 'tr1', parentId: 'a1', timestamp: '2026-12-09T00:00:02.500Z', message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'bash', content: [{ type: 'text', text: 'README.md' }], isError: false } }),
    JSON.stringify({ type: 'message', id: 'u2', parentId: 'tr1', timestamp: '2026-12-09T00:00:03.000Z', message: { role: 'user', content: 'User request:\n!git status' } }),
    JSON.stringify({ type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-12-09T00:00:04.000Z', message: { role: 'assistant', provider: 'openai', model: 'gpt-6', content: [{ type: 'text', text: 'second answer' }], usage: { input: 200, output: 50, cacheRead: 30, cacheWrite: 5, totalTokens: 285 } } }),
  ].join('\n') + '\n';
  await writeFile(sourceFile, jsonlText);
  sessionsDb.repointSessionToProviderSession(sessionId, { providerSessionId: nativeId, jsonlPath: sourceFile });

  // Direct JSONL history projection pairs tool calls, strips file tags/wrappers, and exposes native entry anchors.
  const history = await fetchPiSessionHistory(sessionId);
  assert.equal(history.messages.some((m) => m.content === 'hidden system'), false);
  const userMsgs = history.messages.filter((m) => m.role === 'user');
  assert.deepEqual(userMsgs.map((m) => ({ content: m.content, anchor: m.transcriptAnchorId })), [
    { content: 'first prompt', anchor: 'u1' },
    { content: '!git status', anchor: 'u2' },
  ]);
  assert.deepEqual(userMsgs[0]?.files, [{ name: 'spec.md', path: '/tmp/spec.md' }]);
  const toolMsg = history.messages.find((m) => m.kind === 'tool_use');
  assert.equal(toolMsg?.toolName, 'Bash');
  assert.equal(toolMsg?.status, 'completed');
  assert.equal(toolMsg?.toolResult?.content, 'README.md');

  // Native usage tail reader recovers full token breakdown.
  const usage = findPiTokenUsageInText(jsonlText);
  assert.deepEqual(usage, {
    used: 285,
    inputTokens: 200,
    outputTokens: 50,
    cacheReadTokens: 30,
    cacheCreationTokens: 5,
    cacheTokens: 35,
    breakdown: { input: 200, output: 50 },
    model: 'openai/gpt-6',
  });

  // Edit anchor resolution reads the native JSONL branch directly (skipping system/model entries before u1).
  assert.deepEqual(await resolvePiEditAnchor(sessionId, 'missing'), { found: false, resumeThroughId: null });
  assert.deepEqual(await resolvePiEditAnchor(sessionId, 'u1'), { found: true, resumeThroughId: null });
  assert.deepEqual(await resolvePiEditAnchor(sessionId, 'u2'), { found: true, resumeThroughId: 'tr1' });

  // Rewind to `tr1` branches JSONL into native session dir and repoints session without touching session_messages.
  await rewindPiSession(sessionId, 'tr1');
  const afterMidRewind = sessionsDb.getSessionById(sessionId);
  assert.ok(afterMidRewind?.provider_session_id && afterMidRewind.provider_session_id !== nativeId);
  assert.ok(afterMidRewind.jsonl_path && existsSync(afterMidRewind.jsonl_path));
  const rewoundHistory = await fetchPiSessionHistory(sessionId);
  assert.deepEqual(
    rewoundHistory.messages.filter((m) => m.role === 'user').map((m) => m.transcriptAnchorId),
    ['u1'],
  );

  // Rewind to `null` detaches native session cleanly.
  await rewindPiSession(sessionId, null);
  const afterNullRewind = sessionsDb.getSessionById(sessionId);
  assert.equal(afterNullRewind?.provider_session_id, null);
  assert.equal(afterNullRewind?.jsonl_path, null);
});

test('PiMcpProvider manages user and project mcp.json and readPiAuthStatus inspects auth.json safely', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-mcp-auth-'));
  const agentDir = path.join(root, 'agent');
  const workspaceDir = path.join(root, 'workspace');
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });

  // Unauthenticated when neither auth.json nor models.json has credentials.
  assert.deepEqual(await readPiAuthStatus(agentDir), { authenticated: false, method: null });

  const mcp = new PiMcpProvider();
  assert.equal(mcp.supportsScope('user'), true);
  assert.equal(mcp.supportsScope('project'), true);
  assert.equal(mcp.supportsScope('local'), false);

  await mcp.upsertServer({
    name: 'fs',
    scope: 'user',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    cwd: workspaceDir,
  });
  await mcp.upsertServer({
    name: 'docs',
    scope: 'project',
    workspacePath: workspaceDir,
    transport: 'http',
    url: 'https://example.com/mcp',
    headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
  });

  const listed = await mcp.listServers({ workspacePath: workspaceDir });
  assert.equal(listed.user.length, 1);
  assert.equal(listed.user[0]?.name, 'fs');
  assert.equal(listed.user[0]?.cwd, workspaceDir);
  assert.equal(listed.project.length, 1);
  assert.equal(listed.project[0]?.name, 'docs');
  assert.equal(listed.project[0]?.url, 'https://example.com/mcp');

  await mcp.removeServer({ name: 'docs', scope: 'project', workspacePath: workspaceDir });
  assert.equal((await mcp.listServersForScope('project', { workspacePath: workspaceDir })).length, 0);

  // Verify auth.json detection prefers defaultProvider method from settings.json.
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'openai', defaultModel: 'gpt-5' }));
  await writeFile(path.join(agentDir, 'auth.json'), JSON.stringify({
    anthropic: { type: 'api_key', key: 'redacted-test' },
    openai: { type: 'oauth', access: 'redacted-oauth' },
  }));
  assert.deepEqual(await readPiAuthStatus(agentDir, { verifyOauth: false }), { authenticated: true, method: 'oauth' });
});

test('Pi maps ExitPlanMode, AskUserQuestion, generic select UI, and auto-mode risk detection cleanly', () => {
  assert.equal(isHighRiskPiBashCommand('npm test'), false);
  assert.equal(isHighRiskPiBashCommand('git status'), false);
  assert.equal(isHighRiskPiBashCommand('rm -rf /tmp/foo'), true);
  assert.equal(isHighRiskPiBashCommand('git push --force origin main'), true);
  assert.equal(isHighRiskPiBashCommand('sudo ls'), true);

  assert.deepEqual(normalizePiToolStart('exit_plan_mode', { plan: '## Plan\n1. Do X' }), {
    toolName: 'ExitPlanMode',
    toolInput: { plan: '## Plan\n1. Do X' },
  });
  assert.deepEqual(normalizePiToolStart('ask_user_question', { questions: [{ question: 'Pick?', options: [{ label: 'A' }] }] }), {
    toolName: 'AskUserQuestion',
    toolInput: { questions: [{ question: 'Pick?', options: [{ label: 'A' }] }] },
  });

  const frames: NormalizedMessage[] = [];
  const rpcSent: unknown[] = [];
  let planApproved = false;
  const turn = new PiTurn('app-interactive', { userId: 9, send: (msg) => frames.push(msg as NormalizedMessage) }, {
    save: () => {},
    onPlanApproved: () => { planApproved = true; },
  });
  turn.rpc = { signal: new AbortController().signal, send: (record: unknown) => rpcSent.push(record) } as never;

  // 1. ExitPlanMode approval card
  turn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'rpc-plan',
    title: 'CloudCLI exit plan mode',
    message: JSON.stringify({ plan: '## Steps\n- Ship it' }),
  });
  assert.equal(frames[0]?.toolName, 'ExitPlanMode');
  const [planReqId] = turn.permissions.keys();
  turn.decide(planReqId, { allow: true, sessionId: 'app-interactive', userId: 9 });
  assert.equal(planApproved, true);
  assert.deepEqual(rpcSent[0], { type: 'extension_ui_response', id: 'rpc-plan', confirmed: true });

  // 2. Structured AskUserQuestion tool
  turn.event({
    type: 'extension_ui_request',
    method: 'input',
    id: 'rpc-ask',
    title: 'CloudCLI ask user question',
    placeholder: JSON.stringify({ questions: [{ question: 'Target env?', options: [{ label: 'staging' }, { label: 'prod' }] }] }),
  });
  const askFrame = frames.find((f) => f.kind === 'permission_request' && f.toolName === 'AskUserQuestion');
  assert.ok(askFrame);
  const [askReqId] = turn.permissions.keys();
  turn.decide(askReqId, {
    allow: true,
    updatedInput: { answers: { 'Target env?': 'staging' } },
    sessionId: 'app-interactive',
    userId: 9,
  });
  assert.deepEqual(rpcSent[1], {
    type: 'extension_ui_response',
    id: 'rpc-ask',
    value: JSON.stringify({ 'Target env?': 'staging' }),
  });

  // 3. Generic Pi extension `select` UI request
  turn.event({
    type: 'extension_ui_request',
    method: 'select',
    id: 'rpc-select',
    title: 'Choose branch',
    options: ['main', 'develop'],
  });
  const [selectReqId] = turn.permissions.keys();
  turn.decide(selectReqId, {
    allow: true,
    updatedInput: { answers: { 'Choose branch': 'develop' } },
    sessionId: 'app-interactive',
    userId: 9,
  });
  assert.deepEqual(rpcSent[2], { type: 'extension_ui_response', id: 'rpc-select', value: 'develop' });
});

test('PiSessionSynchronizer discovers native sessions, skips empty/superseded files, and supports full-text search', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-sync-search-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'sync.db');
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  await initializeDatabase();
  t.after(async () => {
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });

  const projectDir = path.join(root, 'workspace');
  const nativeDir = getPiNativeSessionDir(projectDir);
  await mkdir(nativeDir, { recursive: true });

  // 1. Real session with model_change, thinking_level_change, and searchable conversation content.
  const activeFile = path.join(nativeDir, '2026-12-09T01-00-00-000Z_pi-sync-1.jsonl');
  await writeFile(activeFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-sync-1', timestamp: '2026-12-09T01:00:00.000Z', cwd: projectDir }),
    JSON.stringify({ type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-12-09T01:00:00.100Z', provider: 'openai', modelId: 'gpt-6-astra' }),
    JSON.stringify({ type: 'thinking_level_change', id: 't1', parentId: 'm1', timestamp: '2026-12-09T01:00:00.200Z', thinkingLevel: 'high' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: 't1', timestamp: '2026-12-09T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Investigate quantum_flux_capacitor timeout' }] } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-09T01:00:02.000Z', message: { role: 'assistant', provider: 'openai', model: 'gpt-6-astra', content: [{ type: 'text', text: 'Found root cause in quantum_flux_capacitor retry loop.' }] } }),
  ].join('\n') + '\n');

  // 2. Empty session (header only) should be ignored.
  const emptyFile = path.join(nativeDir, '2026-12-09T01-01-00-000Z_pi-empty-1.jsonl');
  await writeFile(emptyFile, JSON.stringify({ type: 'session', version: 3, id: 'pi-empty-1', timestamp: '2026-12-09T01:01:00.000Z', cwd: projectDir }) + '\n');

  // 3. Superseded session should be ignored and have its path backfilled.
  const supersededFile = path.join(nativeDir, '2026-12-09T01-02-00-000Z_pi-old-1.jsonl');
  await writeFile(supersededFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-old-1', timestamp: '2026-12-09T01:02:00.000Z', cwd: projectDir }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-09T01:02:01.000Z', message: { role: 'user', content: 'old message' } }),
  ].join('\n') + '\n');
  sessionsDb.markProviderSessionSuperseded({
    providerSessionId: 'pi-old-1',
    provider: 'pi',
    sessionId: 'some-parent',
    jsonlPath: null,
  });

  const synchronizer = new PiSessionSynchronizer();
  // Even when scan_state.last_scanned_at is already ahead (upgrade scenario), first sync discovers native Pi files.
  const count = await synchronizer.synchronize(new Date(Date.now() + 60_000));
  assert.equal(count, 1);

  const row = sessionsDb.getSessionById('pi-sync-1');
  assert.ok(row);
  assert.equal(row.provider, 'pi');
  assert.equal(row.jsonl_path, activeFile);
  assert.equal(row.model, 'openai/gpt-6-astra');
  assert.equal(row.effort, 'high');
  assert.ok(row.custom_name?.includes('quantum_flux_capacitor'));
  assert.equal(sessionsDb.getSessionById('pi-empty-1'), null);
  assert.equal(sessionsDb.getSessionById('pi-old-1'), null);

  // Full-text conversation search finds matches directly in Pi's native JSONL.
  const search = await searchConversations('quantum_flux_capacitor', 20);
  assert.equal(search.totalMatches >= 1, true);
  assert.equal(search.results.some((proj) => proj.sessions.some((s) => s.sessionId === 'pi-sync-1' && s.provider === 'pi')), true);
});

test('Pi CLI liveness detects active external turns and ignores idle completed transcripts', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-liveness-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const busyFile = path.join(root, '2026-12-09T02-00-00-000Z_11111111-2222-3333-4444-555555555555.jsonl');
  const idleFile = path.join(root, '2026-12-09T02-00-00-000Z_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl');
  const now = Date.now();
  const recentIso = new Date(now - 2_000).toISOString();

  await writeFile(busyFile, [
    JSON.stringify({ type: 'session', version: 3, id: '11111111-2222-3333-4444-555555555555', timestamp: recentIso, cwd: root }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: recentIso, message: { role: 'user', content: 'still running' } }),
  ].join('\n') + '\n');
  await writeFile(idleFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', timestamp: recentIso, cwd: root }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: recentIso, message: { role: 'user', content: 'done' } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: recentIso, message: { role: 'assistant', content: [{ type: 'text', text: 'finished' }], stopReason: 'stop' } }),
  ].join('\n') + '\n');

  const reader = createPiCliLivenessReader(async () => [busyFile, idleFile], () => now);
  const busy = await reader();
  assert.equal(busy.length, 1);
  assert.equal(busy[0]?.providerSessionId, '11111111-2222-3333-4444-555555555555');
});

test('Pi supports rule removal, unattended auto-cancel, and bidirectional session_info rename', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-polish-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. piApprovalStore.addRule / removeRule
  const approvalsPath = path.join(root, 'pi-approvals.json');
  assert.deepEqual(await piApprovalStore.addRule(7, 'Bash(npm test:*)', approvalsPath), ['Bash(npm test:*)']);
  assert.deepEqual(await piApprovalStore.addRule(7, 'Edit', approvalsPath), ['Bash(npm test:*)', 'Edit']);
  assert.deepEqual(await piApprovalStore.removeRule(7, 'Edit', approvalsPath), ['Bash(npm test:*)']);
  assert.deepEqual(await piApprovalStore.removeRule(7, 'Bash(npm test:*)', approvalsPath), []);

  // 2. Unattended turn immediately denies permissions and cancels interactive UI prompts without hanging
  const rpcSent: unknown[] = [];
  const unattendedTurn = new PiTurn('app-unattended', { send() {} }, { unattended: true });
  unattendedTurn.rpc = { signal: new AbortController().signal, send: (record: unknown) => rpcSent.push(record) } as never;
  unattendedTurn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'u-perm',
    title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'bash', input: { command: 'rm -rf /tmp/x' } }),
  });
  unattendedTurn.event({
    type: 'extension_ui_request',
    method: 'input',
    id: 'u-ask',
    title: 'CloudCLI ask user question',
    placeholder: JSON.stringify({ questions: [{ question: 'Proceed?' }] }),
  });
  assert.equal(unattendedTurn.permissions.size, 0);
  assert.deepEqual(rpcSent, [
    { type: 'extension_ui_response', id: 'u-perm', confirmed: false },
    { type: 'extension_ui_response', id: 'u-ask', cancelled: true },
  ]);

  // 3. Bidirectional rename appends native Pi session_info chained to leafId
  const sessionFile = path.join(root, '2026-12-09T03-00-00-000Z_rename-1.jsonl');
  await writeFile(sessionFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'rename-1', timestamp: '2026-12-09T03:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-09T03:00:01.000Z', message: { role: 'user', content: 'hello' } }),
  ].join('\n') + '\n');
  assert.equal(await appendPiSessionName(sessionFile, 'Renamed From CloudCLI'), true);
  const parsed = await parsePiSessionFile(sessionFile);
  const lastEntry = parsed.entries.at(-1);
  assert.equal(lastEntry?.type, 'session_info');
  assert.equal(lastEntry?.parentId, 'u1');
  assert.equal(lastEntry?.name, 'Renamed From CloudCLI');
});
