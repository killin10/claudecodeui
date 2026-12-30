import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { WebSocket } from 'ws';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  notificationPreferencesDb,
  rozDb,
  sessionControlDb,
  sessionExtensionsDb,
  sessionsDb,
  userDb,
  userPreferencesDb,
} from '@/modules/database/index.js';
import { dispatchIdentity } from '@/shared/index.js';
import {
  registerDesktopNotificationClient,
  unregisterDesktopNotificationClient,
} from '@/modules/notifications/index.js';
import { registerRozRuntime } from '@/modules/roz/index.js';
import { appendFilesInputTag } from '@/shared/image-attachments.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';
import { createCompactionMessage } from '@/shared/utils.js';

import { bindPiRozTurn, relocatePiRozThread } from '../list/pi/pi-roz.provider.js';
import { createPiCliLivenessReader, parseInteractivePiProcesses } from '../list/pi/pi-cli-liveness.provider.js';
import {
  createPiTurnScratchDir,
  deletePiSessionData,
  getPiNativeSessionDir,
  piHistoryExists,
  piSessionArgs,
  readPiAuthStatus,
  readPiDefaultModel,
  resolvePiAgentConfig,
  resolvePiBranchTargetDir,
  resolvePiSessionFile,
} from '../list/pi/pi-environment.js';
import cloudCliExtension from '../list/pi/pi-extension.js';
import { askPiSideQuestion, piFork, resolvePiEditAnchor, rewindPiSession } from '../list/pi/pi-fork.provider.js';
import { PiMcpProvider } from '../list/pi/pi-mcp.provider.js';
import { formatPiEffortArgs, formatPiModelArgs, PI_DEFAULT_MODEL, piModels } from '../list/pi/pi-models.provider.js';
import { piProvider } from '../list/pi/pi.provider.js';
import { buildPiPermissionRule, isHighRiskPiBashCommand, isPiToolCallApproved, piApprovalStore } from '../list/pi/pi-permissions.js';
import { buildPiRpcArgs, parsePiCompactCommand, piRuntime } from '../list/pi/pi-runtime.js';
import {
  appendPiSessionName,
  extractPiActiveBranch,
  findPiTokenUsageInBranch,
  findPiTokenUsageInText,
  parsePiSessionContent,
  parsePiSessionFile,
} from '../list/pi/pi-session-file.js';
import { PiSessionSynchronizer } from '../list/pi/pi-session-synchronizer.provider.js';
import { fetchPiSessionHistory, projectPiBranchToMessages } from '../list/pi/pi-sessions.provider.js';
import { mergePiBuiltinInvocations, PiSkillsProvider } from '../list/pi/pi-skills.provider.js';
import { buildPiToolResult, extractPiToolOutput, normalizePiToolStart } from '../list/pi/pi-tools.adapter.js';
import { PiTurn } from '../list/pi/pi-turn.js';
import { isProviderNativeHistoryAvailable } from '../services/roz-directory.service.js';
import { registerRozProviderHooks } from '../services/roz-mcp-bridge.service.js';
import { createProviderModelsService } from '../services/provider-models.service.js';
import { createProviderTokenUsageService } from '../services/provider-token-usage.service.js';
import { searchConversations } from '../services/session-conversations-search.service.js';

test('Pi prompt timing excludes tool checks, empty deltas and tool execution', () => {
  for (const first of [{ type: 'thinking_delta', delta: 'think' }, { type: 'text_delta', delta: 'answer' },
    { type: 'toolcall_start' }, { type: 'toolcall_delta', delta: '{' }]) {
    const marks: string[] = [];
    const turn = new PiTurn('app', { send() {} });
    const emit = (assistantMessageEvent: unknown) => turn.event({ type: 'message_update', assistantMessageEvent });
    emit(first);
    turn.beginPrompt({ sent: () => marks.push('sent'), output: () => marks.push('first'),
      incomplete: () => marks.push('partial') });
    emit({ type: 'text_delta', delta: '  ' });
    emit({ type: 'toolcall_delta', delta: '' });
    turn.event({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'abc', args: {} });
    assert.deepEqual(marks, ['sent']);
    emit(first);
    emit({ type: 'text_delta', delta: 'later' });
    assert.deepEqual(marks, ['sent', 'first']);
    turn.finish();
    assert.equal(marks.at(-1), 'partial', 'synthetic failures on teardown are not provider results');
  }
});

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

test('Pi routes coding chats to native session dir, isolates Roz sessions, and deletes safely', async (t) => {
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
  const [, chatDir] = await piSessionArgs('app-chat', null, { projectPath: projectDir, isRoz: false });
  assert.equal(chatDir, expectedNativeDir);

  const [, rozDir] = await piSessionArgs('app-assistant', null, { projectPath: projectDir, isRoz: true });
  assert.notEqual(rozDir, expectedNativeDir);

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

  // Aborted assistant turns do not emit live usage.
  turn.event({
    type: 'message_end',
    message: {
      role: 'assistant',
      stopReason: 'aborted',
      usage: { input: 9999, output: 1, totalTokens: 10000, cost: { total: 0.99 } },
    },
  });
  assert.equal(frames.length, 0);

  turn.event({
    type: 'message_end',
    message: {
      role: 'assistant',
      stopReason: 'toolUse',
      usage: { input: 1000, output: 200, cacheRead: 300, cacheWrite: 50, totalTokens: 1550, cost: { total: 0.005 } },
    },
  });
  assert.equal(frames.length, 1);
  // Mid-turn message usage omits per-message cost so cumulative stats.cost never jumps backwards.
  assert.deepEqual(frames[0]?.tokenBudget, {
    used: 1550,
    total: 128000,
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 300,
    cacheCreationTokens: 50,
    cacheTokens: 350,
    breakdown: { input: 1000, output: 200 },
  });
  assert.deepEqual(persisted, [['app-u', 1550, 128000]]);

  // Cumulative stats.tokens (e.g. 50000 input across turns) must NOT overwrite per-turn breakdown.
  turn.publishUsage(
    {
      tokens: { input: 50000, output: 10000, total: 60000 },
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
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 300,
    cacheCreationTokens: 50,
    cacheTokens: 350,
    breakdown: { input: 1000, output: 200 },
  });

  // Immediately after compaction, contextUsage.tokens is null: never fall back to cumulative stats.tokens.total.
  turn.event({ type: 'compaction_start', reason: 'manual' });
  turn.event({
    type: 'compaction_end',
    reason: 'manual',
    result: { summary: 'Compact summary', tokensBefore: 90000, estimatedTokensAfter: 12000 },
    aborted: false,
  });
  turn.publishUsage(
    {
      tokens: { input: 95000, output: 15000, total: 110000 },
      cost: 0.05,
      contextUsage: { tokens: null, contextWindow: 128000, percent: null },
    },
    (sessionId, used, total) => persisted.push([sessionId, used, total]),
  );
  assert.deepEqual(persisted[2], ['app-u', 0, 128000]);
  assert.deepEqual(frames.at(-1)?.tokenBudget, {
    used: 0,
    total: 128000,
    cost: 0.05,
  });
});

test('Pi steering echoes delivered user messages with messageId and emits compaction notices', () => {
  const frames: NormalizedMessage[] = [];
  const saved: NormalizedMessage[] = [];
  const turn = new PiTurn('app-steer', { send: (msg) => frames.push(msg as NormalizedMessage) }, (msg) => saved.push(msg));

  // Initial prompt user message is never echoed back onto the live stream.
  turn.event({ type: 'message_start', message: { role: 'user', content: 'initial' } });
  assert.equal(frames.length, 0);

  // Queued steer is persisted and echoed with its exact messageId and steerMessageId once Pi consumes it.
  turn.queueSteer({ messageId: 'steer-uuid-1', content: 'focus on tests', images: [], files: [] });
  turn.event({ type: 'message_start', message: { role: 'user', content: 'focus on tests' } });
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.kind, 'text');
  assert.equal(frames[0]?.role, 'user');
  assert.equal(frames[0]?.id, 'steer-uuid-1');
  assert.equal(frames[0]?.steerMessageId, 'steer-uuid-1');
  assert.equal(frames[0]?.content, 'focus on tests');
  assert.equal(saved.length, 1);

  turn.event({ type: 'compaction_start', reason: 'threshold' });
  turn.event({
    type: 'compaction_end',
    reason: 'threshold',
    result: { summary: 'Kept key edits and test notes.', tokensBefore: 120000, estimatedTokensAfter: 18000 },
    aborted: false,
  });
  assert.equal(frames[1]?.kind, 'text');
  assert.equal(frames[1]?.compact?.phase, 'running');
  assert.equal(frames[1]?.compact?.trigger, 'auto');
  assert.equal(frames[2]?.kind, 'text');
  assert.equal(frames[2]?.id, frames[1]?.id);
  assert.equal(frames[2]?.compact?.phase, 'done');
  assert.equal(frames[2]?.compact?.trigger, 'auto');
  assert.equal(frames[2]?.compact?.preTokens, 120000);
  assert.equal(frames[2]?.compact?.postTokens, 18000);
  assert.equal(typeof frames[2]?.compact?.durationMs, 'number');
  // Header stays single-line with token delta while summary arrives as a companion isCompactSummary row.
  assert.equal(String(frames[2]?.content).includes('\n'), false);
  assert.match(String(frames[2]?.content), /120\.0k → 18\.0k tokens/);
  assert.equal(frames[3]?.id, `${frames[2]?.id}:summary`);
  assert.equal(frames[3]?.kind, 'text');
  assert.equal(frames[3]?.role, 'assistant');
  assert.equal(frames[3]?.isCompactSummary, true);
  assert.equal(frames[3]?.content, 'Kept key edits and test notes.');

  // Legacy auto_compaction_* aliases and failure/abort reporting also emit structured compaction messages.
  turn.event({ type: 'auto_compaction_start' });
  turn.event({ type: 'auto_compaction_end', aborted: true });
  assert.equal(frames[4]?.compact?.phase, 'running');
  assert.equal(frames[5]?.compact?.phase, 'failed');
  assert.equal(frames[5]?.compact?.error, 'Compaction aborted');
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

  // Relocating a Pi Roz thread rewrites header.cwd atomically.
  assert.equal(await relocatePiRozThread('native-1', '/relocated/dir'), true);
  assert.equal((await parsePiSessionFile(sourceFile)).header.cwd, '/relocated/dir');
  assert.equal(await relocatePiRozThread('nonexistent-id', '/relocated/dir'), false);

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

  // Unauthenticated when neither auth.json, models.json, nor provider env vars have credentials.
  assert.deepEqual(await readPiAuthStatus(agentDir, { env: {} }), { authenticated: false, method: null });
  // Environment-variable API keys report api_key readiness without requiring auth.json.
  assert.deepEqual(await readPiAuthStatus(agentDir, { env: { OPENAI_API_KEY: 'sk-test-env' } }), {
    authenticated: true,
    method: 'api_key',
  });
  assert.deepEqual(await readPiAuthStatus(agentDir, { env: { ANTHROPIC_API_KEY: '   ' } }), {
    authenticated: false,
    method: null,
  });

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

test('Pi RPC args enable user resources and MCP for both coding chats and Roz runs', async (t) => {
  const userChatMcpArgs = buildPiRpcArgs({
    agentDir: '/real/.pi/agent',
    sessionArgs: ['--session-dir', '/tmp/sessions'],
    extensionPath: '/tmp/pi-extension.js',
    modelArgs: [],
    effortArgs: [],
    systemPromptArgs: [],
    isRoz: false,
    hasRozEndpoint: false,
    hasUserMcpConfig: true,
    unattended: false,
    permissionMode: 'default',
    bindingTools: [],
  });
  assert.ok(userChatMcpArgs.includes('--approve'));
  assert.equal(userChatMcpArgs.includes('--no-approve'), false);
  assert.ok(userChatMcpArgs.includes('builtin:mcp'));
  assert.ok(userChatMcpArgs.includes('builtin:codemode'));
  assert.ok(userChatMcpArgs.includes('builtin:tool-search'));
  assert.equal(userChatMcpArgs.includes('--mcp-project-servers'), false);
  const userTools = userChatMcpArgs[userChatMcpArgs.indexOf('--tools') + 1]?.split(',') ?? [];
  for (const required of ['codemode', 'tool_search', 'mcp__*', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']) {
    assert.ok(userTools.includes(required), `missing ${required} in --tools`);
  }

  const noMcpArgs = buildPiRpcArgs({
    agentDir: '/real/.pi/agent',
    sessionArgs: ['--session-dir', '/tmp/sessions'],
    extensionPath: '/tmp/pi-extension.js',
    modelArgs: [],
    effortArgs: [],
    systemPromptArgs: [],
    isRoz: false,
    hasRozEndpoint: false,
    hasUserMcpConfig: false,
    unattended: false,
    permissionMode: 'default',
    bindingTools: [],
  });
  assert.ok(noMcpArgs.includes('--no-mcp'));
  assert.equal(noMcpArgs.includes('builtin:codemode'), false);
  assert.equal(noMcpArgs.includes('builtin:tool-search'), false);

  // Roz runs with user MCP config get PI_CHAT_BASE_FLAGS + user MCP extensions + USER_MCP_TOOLS alongside bindingTools.
  const rozWithUserMcpArgs = buildPiRpcArgs({
    agentDir: '/real/.pi/agent',
    sessionArgs: ['--session-dir', '/tmp/sessions'],
    extensionPath: '/tmp/pi-extension.js',
    modelArgs: [],
    effortArgs: [],
    systemPromptArgs: [],
    isRoz: true,
    hasRozEndpoint: true,
    hasUserMcpConfig: true,
    unattended: true,
    permissionMode: 'default',
    bindingTools: ['mcp__cloudcli_roz__report'],
  });
  assert.ok(rozWithUserMcpArgs.includes('--approve'));
  assert.equal(rozWithUserMcpArgs.includes('--no-approve'), false);
  assert.equal(rozWithUserMcpArgs.includes('-ns'), false);
  assert.equal(rozWithUserMcpArgs.includes('-np'), false);
  assert.ok(rozWithUserMcpArgs.includes('builtin:mcp'));
  assert.ok(rozWithUserMcpArgs.includes('builtin:codemode'));
  assert.ok(rozWithUserMcpArgs.includes('builtin:tool-search'));
  const rozWithUserTools = rozWithUserMcpArgs[rozWithUserMcpArgs.indexOf('--tools') + 1]?.split(',') ?? [];
  assert.ok(rozWithUserTools.includes('codemode'));
  assert.ok(rozWithUserTools.includes('mcp__*'));
  assert.ok(rozWithUserTools.includes('mcp__cloudcli_roz__report'));
  assert.equal(rozWithUserTools.includes('ask_user_question'), false);

  // Roz runs without user MCP config still enable builtin:mcp and bindingTools only.
  const rozOnlyMcpArgs = buildPiRpcArgs({
    agentDir: '/real/.pi/agent',
    sessionArgs: ['--session-dir', '/tmp/sessions'],
    extensionPath: '/tmp/pi-extension.js',
    modelArgs: [],
    effortArgs: [],
    systemPromptArgs: [],
    isRoz: true,
    hasRozEndpoint: true,
    hasUserMcpConfig: false,
    unattended: true,
    permissionMode: 'default',
    bindingTools: ['mcp__cloudcli_roz__report'],
  });
  assert.ok(rozOnlyMcpArgs.includes('--approve'));
  assert.ok(rozOnlyMcpArgs.includes('builtin:mcp'));
  assert.equal(rozOnlyMcpArgs.includes('builtin:codemode'), false);
  assert.equal(rozOnlyMcpArgs.includes('builtin:tool-search'), false);
  const rozOnlyTools = rozOnlyMcpArgs[rozOnlyMcpArgs.indexOf('--tools') + 1]?.split(',') ?? [];
  assert.deepEqual(rozOnlyTools, ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash', 'mcp__cloudcli_roz__report']);

  // resolvePiAgentConfig resolves directly against PI_CODING_AGENT_DIR without creating temporary agent copies.
  const root = await mkdtemp(path.join(tmpdir(), 'pi-agent-config-'));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(path.join(root, 'settings.json'), JSON.stringify({ defaultProvider: 'openai', defaultModel: 'gpt-6' }));
  const resolved = await resolvePiAgentConfig();
  assert.equal(resolved.agentDir, root);
  assert.equal(resolved.defaultModelId, 'openai/gpt-6');
  assert.deepEqual(resolved.defaultArgs, ['--provider', 'openai', '--model', 'gpt-6']);
});

test('Pi consumes its native bearer from the subprocess environment instead of the scope file', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-scope-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'turn-scope.json');
  await writeFile(file, JSON.stringify({ endpoint: 'http://localhost', isRoz: true, tools: [], token: 'stale' }));
  process.env.CLOUDCLI_PI_TURN_FILE = file;
  process.env.CLOUDCLI_PI_ROZ_BEARER = 'live';
  let registered;
  cloudCliExtension({
    registerMcpServer(_name, config) { registered = config; },
    getActiveTools: () => [],
    registerTool() {},
    registerCommand() {},
    on() {},
  });
  assert.equal(process.env.CLOUDCLI_PI_ROZ_BEARER, undefined);
  assert.deepEqual(registered, { url: 'http://localhost', exposure: 'direct', headers: { Authorization: 'Bearer live' } });
});

test('Pi extension allows read-only MCP discovery/resource tools and preserves denial reason & plan feedback', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-ext-'));
  t.after(async () => rm(root, { recursive: true, force: true }));

  async function loadExtension(scope: Record<string, unknown>, activeTools: string[] = []) {
    const scopeFile = path.join(root, `scope-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(scopeFile, JSON.stringify(scope));
    process.env.CLOUDCLI_PI_TURN_FILE = scopeFile;
    let toolCallHandler: ((event: { toolName: string; input: unknown }, ctx: { ui: unknown }) => Promise<unknown>) | undefined;
    const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
    const commands = new Map<string, { handler: (args: string, ctx: { ui: { notify(msg: string, level: string): void } }) => Promise<void> }>();
    cloudCliExtension({
      registerMcpServer() {},
      getActiveTools: () => activeTools,
      registerTool(tool) {
        tools.set(tool.name, tool as unknown as { execute: (...args: unknown[]) => Promise<unknown> });
      },
      registerCommand(name, command) {
        commands.set(name, command);
      },
      on(event, callback) {
        if (event === 'tool_call') toolCallHandler = callback as typeof toolCallHandler;
      },
    });
    return { toolCallHandler: toolCallHandler!, tools, commands };
  }

  // 1. In plan mode: tool_search and MCP resource tools are read-only; codemode/mcp__* are blocked; exit_plan_mode preserves revision feedback.
  const planExt = await loadExtension({ ready: 'r1', mode: 'plan', isRoz: false, tools: [] });
  const noopUi = {
    notify() {},
    confirm: async () => false,
    input: async () => JSON.stringify({ allow: false, message: 'Add rollback steps before deploying' }),
  };
  assert.equal(await planExt.toolCallHandler({ toolName: 'tool_search', input: { query: 'docs' } }, { ui: noopUi }), undefined);
  assert.equal(await planExt.toolCallHandler({ toolName: 'list_mcp_resources', input: {} }, { ui: noopUi }), undefined);
  assert.equal(await planExt.toolCallHandler({ toolName: 'read_mcp_resource', input: {} }, { ui: noopUi }), undefined);
  const blockedMcp = await planExt.toolCallHandler({ toolName: 'mcp__docs__write', input: {} }, { ui: noopUi }) as { block?: boolean };
  assert.equal(blockedMcp?.block, true);

  const planResult = await planExt.tools.get('exit_plan_mode')!.execute(
    'call-1',
    { plan: '## Plan' },
    undefined,
    undefined,
    { ui: noopUi },
  ) as { content: Array<{ text: string }>; details: { approved: boolean; feedback?: string } };
  assert.equal(planResult.details.approved, false);
  assert.equal(planResult.details.feedback, 'Add rollback steps before deploying');
  assert.match(planResult.content[0].text, /Add rollback steps before deploying/);

  // 2. In default mode: denial message from ctx.ui.input prefixes "User denied tool use:" for ToolRenderer matching.
  const defaultExt = await loadExtension({ ready: 'r2', mode: 'default', isRoz: false, tools: [] });
  const denyUi = {
    notify() {},
    confirm: async () => false,
    input: async () => JSON.stringify({ allow: false, message: 'Use pnpm instead of npm' }),
  };
  const denied = await defaultExt.toolCallHandler({ toolName: 'bash', input: { command: 'npm install' } }, { ui: denyUi }) as {
    block?: boolean;
    reason?: string;
  };
  assert.deepEqual(denied, { block: true, reason: 'User denied tool use: Use pnpm instead of npm' });

  const blankDenyUi = {
    notify() {},
    confirm: async () => false,
    input: async () => JSON.stringify({ allow: false }),
  };
  const blankDenied = await defaultExt.toolCallHandler({ toolName: 'powershell', input: { command: 'Get-ChildItem' } }, { ui: blankDenyUi }) as {
    block?: boolean;
    reason?: string;
  };
  assert.deepEqual(blankDenied, { block: true, reason: 'CloudCLI denied this tool call.' });

  // 3. Structured input response from PiTurn carries denial message and plan revision feedback.
  const rpcSent: unknown[] = [];
  const turn = new PiTurn('app-msg', { userId: null, send() {} }, {});
  turn.rpc = { signal: new AbortController().signal, send: (record: unknown) => rpcSent.push(record) } as never;

  turn.event({
    type: 'extension_ui_request',
    method: 'input',
    id: 'perm-msg-1',
    title: 'CloudCLI tool permission',
    placeholder: JSON.stringify({ toolName: 'bash', input: { command: 'npm install' } }),
  });
  const [permId] = turn.permissions.keys();
  // Omitted sessionId and null userId both resolve cleanly (P0-2).
  assert.equal(turn.decide(permId, { allow: false, message: 'Use pnpm instead' }), true);
  assert.deepEqual(rpcSent[0], {
    type: 'extension_ui_response',
    id: 'perm-msg-1',
    value: JSON.stringify({ allow: false, message: 'Use pnpm instead' }),
  });

  turn.event({
    type: 'extension_ui_request',
    method: 'input',
    id: 'plan-msg-1',
    title: 'CloudCLI exit plan mode',
    placeholder: JSON.stringify({ plan: '## Plan' }),
  });
  const [planId] = turn.permissions.keys();
  assert.equal(turn.decide(planId, { allow: false, message: 'Include migration rollback' }), true);
  assert.deepEqual(rpcSent[1], {
    type: 'extension_ui_response',
    id: 'plan-msg-1',
    value: JSON.stringify({ allow: false, message: 'Include migration rollback' }),
  });

  // 4. /cloudcli-check-tools filters strictly to mcp__cloudcli_roz__* so user MCP tools coexist cleanly.
  const rozExt = await loadExtension(
    {
      ready: 'r-assistant',
      mode: 'bypassPermissions',
      isRoz: true,
      tools: ['mcp__cloudcli_roz__report', 'mcp__cloudcli_roz__memory'],
    },
    [
      'read',
      'bash',
      'codemode',
      'mcp__github__list_issues',
      'mcp__cloudcli_roz__memory',
      'mcp__cloudcli_roz__report',
    ],
  );
  const notified: string[] = [];
  await rozExt.commands.get('cloudcli-check-tools')!.handler('', {
    ui: { notify: (message) => notified.push(message) },
  });
  assert.deepEqual(notified, ['r-assistant:tools']);
});

test('Pi history projects structured compaction entries, computes JSONL tokenUsage, and adds /compact invocation', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-history-compact-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'hist.db');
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

  const longSummary = 'Summary of previous turns: ' + 'detail '.repeat(30) + 'END_MARKER';
  const projected = projectPiBranchToMessages('s1', [
    {
      type: 'compaction',
      id: 'c1',
      parentId: null,
      timestamp: '2026-12-09T04:00:00.000Z',
      summary: longSummary,
      tokensBefore: 145000,
    },
  ]);
  assert.equal(projected.length, 2);
  assert.equal(projected[0]?.kind, 'text');
  assert.deepEqual(projected[0]?.compact, { phase: 'done', preTokens: 145000 });
  assert.equal(projected[0]?.content, 'Context compacted · 145.0k tokens');
  assert.equal(projected[1]?.id, 'pi-compaction:c1:summary');
  assert.equal(projected[1]?.kind, 'text');
  assert.equal(projected[1]?.role, 'assistant');
  assert.equal(projected[1]?.isCompactSummary, true);
  assert.ok(projected[1]?.content?.includes('END_MARKER'), 'compaction summary must not be truncated at 120 chars');

  // The header formats pre/post token deltas independently of the summary.
  const directCompact = createCompactionMessage({
    id: 'cmp-direct',
    sessionId: 's1',
    provider: 'opencode',
    compact: { phase: 'done', preTokens: 82100, postTokens: 12400, durationMs: 2500 },
  });
  assert.equal(directCompact.content, 'Context compacted · 82.1k → 12.4k tokens · 2.5s');

  // External Pi JSONL session (no stored session_extensions usage) still returns tokenUsage in fetchPiSessionHistory.
  const nativeId = 'external-usage-1';
  const sessionId = sessionsDb.createSession(nativeId, 'pi', root, 'External Pi session');
  const nativeDir = getPiNativeSessionDir(root);
  await mkdir(nativeDir, { recursive: true });
  const jsonlPath = path.join(nativeDir, `2026-12-09T04-00-00-000Z_${nativeId}.jsonl`);
  await writeFile(jsonlPath, [
    JSON.stringify({ type: 'session', version: 3, id: nativeId, timestamp: '2026-12-09T04:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-09T04:00:01.000Z', message: { role: 'user', content: 'hi' } }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-12-09T04:00:02.000Z',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-6',
        content: [{ type: 'text', text: 'hello' }],
        usage: { input: 400, output: 100, cacheRead: 50, cacheWrite: 10, totalTokens: 560 },
      },
    }),
    // Abandoned branch with huge usage must NOT leak when the active leaf switches back to a1 -> u2 -> a2.
    JSON.stringify({
      type: 'message',
      id: 'abandoned-a',
      parentId: 'u1',
      timestamp: '2026-12-09T04:00:03.000Z',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-6',
        content: [{ type: 'text', text: 'abandoned' }],
        usage: { input: 90000, output: 1000, totalTokens: 91000 },
      },
    }),
    JSON.stringify({ type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-12-09T04:00:04.000Z', message: { role: 'user', content: 'active branch' } }),
    // Aborted assistant message on the active branch must be skipped so previous valid usage stands.
    JSON.stringify({
      type: 'message',
      id: 'a2-aborted',
      parentId: 'u2',
      timestamp: '2026-12-09T04:00:05.000Z',
      message: {
        role: 'assistant',
        provider: 'openai',
        model: 'gpt-6',
        stopReason: 'aborted',
        content: [],
        usage: { input: 99999, output: 1, totalTokens: 100000 },
      },
    }),
  ].join('\n') + '\n');
  sessionsDb.repointSessionToProviderSession(sessionId, { providerSessionId: nativeId, jsonlPath });

  const history = await fetchPiSessionHistory(sessionId);
  const tokenUsage = history.tokenUsage as Record<string, unknown> | undefined;
  assert.equal(tokenUsage?.used, 560);
  assert.equal(tokenUsage?.inputTokens, 400);
  assert.equal(tokenUsage?.outputTokens, 100);
  assert.equal(tokenUsage?.cacheReadTokens, 50);
  assert.equal(tokenUsage?.cacheCreationTokens, 10);
  assert.equal(tokenUsage?.cacheTokens, 60);

  // Trailing compaction returns explicit `{ used: 0, compacted: true }` so neither fetchPiSessionHistory
  // nor providerTokenUsageService falls back to stale storedUsage or re-reads a large file.
  const compactedText = [
    JSON.stringify({ type: 'session', version: 3, id: 'x', timestamp: '2026-12-09T04:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: null, message: { role: 'assistant', provider: 'openai', model: 'gpt-6', usage: { input: 90000, output: 1000, totalTokens: 91000 } } }),
    JSON.stringify({ type: 'compaction', id: 'c1', parentId: 'a1', tokensBefore: 91000, summary: 'compacted' }),
  ].join('\n') + '\n';
  const tailCompacted = findPiTokenUsageInText(compactedText);
  assert.equal(tailCompacted?.used, 0);
  assert.equal(tailCompacted?.compacted, true);
  assert.equal(tailCompacted?.model, 'openai/gpt-6');
  const parsedCompacted = parsePiSessionContent(compactedText);
  const branchCompacted = findPiTokenUsageInBranch(extractPiActiveBranch(parsedCompacted.entries, parsedCompacted.leafId));
  assert.equal(branchCompacted?.used, 0);
  assert.equal(branchCompacted?.compacted, true);

  // Save stale pre-compaction usage in SQLite, then write compacted JSONL and verify both readers return used: 0 (not 91000).
  sessionExtensionsDb.saveUsage(sessionId, 91000, 128000);
  await writeFile(jsonlPath, compactedText);
  const compactedHistory = await fetchPiSessionHistory(sessionId);
  assert.deepEqual(compactedHistory.tokenUsage, { used: 0, total: 128000 });

  let fullReads = 0;
  const usageService = createProviderTokenUsageService({
    getSessionById: () => sessionsDb.getSessionById(sessionId),
    fileExists: () => true,
    readTextFileTail: async () => ({
      content: JSON.stringify({ type: 'compaction', id: 'c1', parentId: 'a1', tokensBefore: 91000, summary: 'compacted' }) + '\n',
      isComplete: false,
    }),
    readTextFile: async () => {
      fullReads += 1;
      return compactedText;
    },
  });
  const compactedServiceUsage = await usageService.getSessionTokenUsage(sessionId);
  assert.deepEqual(compactedServiceUsage, { used: 0, total: 128000 });
  assert.equal(fullReads, 0, 'compaction seen in tail must not trigger a full-file re-read');

  // /compact parsing and autocomplete invocation ordering (built-in commands before skills).
  assert.deepEqual(parsePiCompactCommand('/compact'), {});
  assert.deepEqual(parsePiCompactCommand('/compact   keep API notes  '), { customInstructions: 'keep API notes' });
  assert.equal(parsePiCompactCommand('/compaction'), null);
  assert.equal(parsePiCompactCommand('hello'), null);

  const merged = mergePiBuiltinInvocations([
    { name: '/skill:review', description: 'Review', kind: 'skill' },
    { name: '/prompt-fix', description: 'Fix prompt', kind: 'command' },
  ]);
  assert.deepEqual(merged.map((item) => item.name), ['/compact', '/prompt-fix', '/skill:review']);
  const deduped = mergePiBuiltinInvocations([{ name: '/compact', description: 'Custom', kind: 'command' }]);
  assert.equal(deduped.filter((item) => item.name === '/compact').length, 1);
});

test('piModels.getCurrentActiveModel reads native JSONL model and marks global settings.json as fallback', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-active-model-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'models.db');
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  await mkdir(path.join(root, 'pi-agent'), { recursive: true });
  await writeFile(path.join(root, 'pi-agent', 'settings.json'), JSON.stringify({
    defaultProvider: 'anthropic',
    defaultModel: 'claude-sonnet-4',
  }));
  await initializeDatabase();
  t.after(async () => {
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });

  // No session / new session -> global default is marked isFallback + source: 'default'.
  assert.deepEqual(await piModels.getCurrentActiveModel(), {
    model: 'anthropic/claude-sonnet-4',
    isFallback: true,
    source: 'default',
  });

  // resolveSessionModel must honor requestedModel on a new Pi session instead of clobbering it with settings.json default.
  const modelService = createProviderModelsService({
    resolveProvider: () => ({
      models: {
        catalogPolicy: piModels.catalogPolicy,
        getSupportedModels: async () => ({
          DEFAULT: PI_DEFAULT_MODEL,
          OPTIONS: [
            { value: PI_DEFAULT_MODEL, label: 'Pi CLI default' },
            { value: 'openai/gpt-5', label: 'openai/gpt-5' },
          ],
        }),
        getCurrentActiveModel: (sessionId) => piModels.getCurrentActiveModel(sessionId),
      },
    }),
  });
  const newSessionResolved = await modelService.resolveSessionModel('pi', {
    sessionId: 'brand-new-pi-session',
    requestedModel: 'openai/gpt-5',
  });
  assert.equal(newSessionResolved.model, 'openai/gpt-5');
  assert.equal(newSessionResolved.source, 'session');

  // External session with JSONL model_change + thinking_level_change -> returns session model with isFallback: false.
  const nativeId = 'external-model-1';
  const sessionId = sessionsDb.createSession(nativeId, 'pi', root, 'External model session');
  const nativeDir = getPiNativeSessionDir(root);
  await mkdir(nativeDir, { recursive: true });
  const jsonlPath = path.join(nativeDir, `2026-12-09T05-00-00-000Z_${nativeId}.jsonl`);
  await writeFile(jsonlPath, [
    JSON.stringify({ type: 'session', version: 3, id: nativeId, timestamp: '2026-12-09T05:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'model_change', id: 'm1', parentId: null, timestamp: '2026-12-09T05:00:01.000Z', provider: 'openai', modelId: 'gpt-6' }),
    JSON.stringify({ type: 'thinking_level_change', id: 't1', parentId: 'm1', timestamp: '2026-12-09T05:00:02.000Z', thinkingLevel: 'high' }),
  ].join('\n') + '\n');
  sessionsDb.repointSessionToProviderSession(sessionId, { providerSessionId: nativeId, jsonlPath });

  assert.deepEqual(await piModels.getCurrentActiveModel(sessionId), {
    model: 'openai/gpt-6',
    effort: 'high',
    isFallback: false,
    source: 'session',
  });
});

test('piRuntime handles /compact RPC, session-scoped approvals across turns, omitted sessionId resolve, and action-required/abort notifications', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-e2e-runtime-'));
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'project');
  const agentDir = path.join(root, 'pi-agent');
  await mkdir(binDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const logPath = path.join(root, 'fake-pi-log.jsonl');
  const fakeScript = path.join(binDir, 'fake-pi.cjs');
  await writeFile(fakeScript, `
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = process.env.FAKE_PI_LOG;
const mode = process.env.FAKE_PI_MODE || 'normal';
const scopeFile = process.env.CLOUDCLI_PI_TURN_FILE;
const scope = scopeFile && fs.existsSync(scopeFile) ? JSON.parse(fs.readFileSync(scopeFile, 'utf8')) : { ready: 'ready', approvedRules: [] };
fs.appendFileSync(logPath, JSON.stringify({ event: 'spawn', argv: process.argv.slice(2), scopeFile, approvedRules: scope.approvedRules || [] }) + '\\n');

function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
// Announce extension installed immediately.
emit({ type: 'extension_ui_request', id: 'ready-1', method: 'notify', message: scope.ready });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ event: 'cmd', cmd }) + '\\n');
  if (cmd.type === 'get_state') {
    const reportedFile = process.env.FAKE_PI_SESSION_FILE || '';
    emit({
      type: 'response',
      id: cmd.id,
      command: 'get_state',
      success: true,
      data: {
        sessionId: 'native-pi-e2e',
        sessionFile: reportedFile,
        model: { provider: 'openai', id: 'gpt-6', contextWindow: 128000 },
      },
    });
    return;
  }
  if (cmd.type === 'compact') {
    emit({ type: 'compaction_start', reason: 'manual' });
    emit({
      type: 'compaction_end',
      reason: 'manual',
      result: { summary: 'Compacted via RPC', tokensBefore: 80000, estimatedTokensAfter: 10000 },
      aborted: false,
    });
    emit({
      type: 'response',
      id: cmd.id,
      command: 'compact',
      success: true,
      data: { summary: 'Compacted via RPC', tokensBefore: 80000, estimatedTokensAfter: 10000 },
    });
    return;
  }
  if (cmd.type === 'get_session_stats') {
    emit({
      type: 'response',
      id: cmd.id,
      command: 'get_session_stats',
      success: true,
      data: {
        tokens: { input: 80000, output: 10000, total: 90000 },
        cost: 0.25,
        contextUsage: { tokens: null, contextWindow: 128000, percent: null },
      },
    });
    return;
  }
  if (cmd.type === 'prompt') {
    emit({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: { disposition: 'started' } });
    if (mode === 'hang') return;
    if (mode === 'permission') {
      emit({
        type: 'extension_ui_request',
        id: 'perm-1',
        method: 'input',
        title: 'CloudCLI tool permission',
        placeholder: JSON.stringify({ toolName: 'bash', input: { command: 'npm test' } }),
      });
      return;
    }
    emit({ type: 'agent_settled', aborted: false });
    return;
  }
  if (cmd.type === 'extension_ui_response') {
    emit({ type: 'agent_settled', aborted: false });
  }
});
`, 'utf8');
  const wrapperPath = path.join(binDir, 'pi');
  await writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, 'utf8');
  await chmod(wrapperPath, 0o755);

  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousPath = process.env.PATH;
  const previousLog = process.env.FAKE_PI_LOG;
  const previousMode = process.env.FAKE_PI_MODE;
  const previousSessionFile = process.env.FAKE_PI_SESSION_FILE;

  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'e2e.db');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath || ''}`;
  process.env.FAKE_PI_LOG = logPath;
  await initializeDatabase();

  const notifications: Array<{ body: string; data: { code: string; provider: string; sessionId: string | null } }> = [];
  const fakeSocket = {
    OPEN: 1,
    readyState: 1,
    send: (raw: string) => notifications.push(JSON.parse(raw).payload),
    close: () => {},
  } as unknown as WebSocket;

  const userId = Number(userDb.createUser('pi-notify-user', 'x').id);
  notificationPreferencesDb.updatePreferences(userId, {
    channels: { desktop: true },
    events: { actionRequired: true, stop: true, error: true },
  });
  registerDesktopNotificationClient({ userId, deviceId: 'pi-device', ws: fakeSocket });

  t.after(async () => {
    unregisterDesktopNotificationClient(fakeSocket);
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    process.env.PATH = previousPath;
    if (previousLog === undefined) delete process.env.FAKE_PI_LOG;
    else process.env.FAKE_PI_LOG = previousLog;
    if (previousMode === undefined) delete process.env.FAKE_PI_MODE;
    else process.env.FAKE_PI_MODE = previousMode;
    if (previousSessionFile === undefined) delete process.env.FAKE_PI_SESSION_FILE;
    else process.env.FAKE_PI_SESSION_FILE = previousSessionFile;
    await rm(root, { recursive: true, force: true });
  });

  const makeContext = (): ProviderRuntimeContext => {
    const bound = new Map<string, string>();
    return {
      resolveProviderSessionId: (sid) => (sid ? bound.get(sid) ?? null : null),
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: PI_DEFAULT_MODEL }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
      // Keep bound map updated through writer.setSessionId below.
      _bound: bound,
    } as ProviderRuntimeContext & { _bound: Map<string, string> };
  };

  // 1. Turn 1: permission request triggers action_required notification, resolves WITHOUT sessionId, and persists 'session' rule.
  process.env.FAKE_PI_MODE = 'permission';
  const sessionA = sessionsDb.createSession('pi-e2e-a', 'pi', projectDir, 'Session A');
  const framesA: NormalizedMessage[] = [];
  const ctxA = makeContext() as ProviderRuntimeContext & { _bound: Map<string, string> };
  const writerA = {
    userId,
    send: (msg: unknown) => framesA.push(msg as NormalizedMessage),
    setSessionId: (nativeId: string) => ctxA._bound.set(sessionA, nativeId),
  };
  const run1 = piRuntime.run('run tests', { sessionId: sessionA, projectPath: projectDir }, writerA, ctxA);
  const waitFor = async (check: () => boolean, label: string) => {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > 5_000) throw new Error(`Timed out waiting for ${label}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  await waitFor(() => (piRuntime.permissions?.listPending(sessionA).length ?? 0) === 1, 'pending permission');
  const pendingReq = piRuntime.permissions!.listPending(sessionA)[0] as NormalizedMessage;
  assert.ok(notifications.some((n) => n.data.code === 'permission.required' && n.data.provider === 'pi' && n.data.sessionId === sessionA));
  // Resolve with omitted sessionId!
  piRuntime.permissions!.resolve(pendingReq.requestId!, { allow: true, rememberEntry: 'session', userId });
  await run1;

  // 2. Turn 2 in same sessionA: session-scoped approval is carried into turn-scope.json AND auto-approves without prompting!
  const framesA2: NormalizedMessage[] = [];
  const ctxA2 = makeContext() as ProviderRuntimeContext & { _bound: Map<string, string> };
  const writerA2 = {
    userId,
    send: (msg: unknown) => framesA2.push(msg as NormalizedMessage),
    setSessionId: (nativeId: string) => ctxA2._bound.set(sessionA, nativeId),
  };
  await piRuntime.run('run tests again', { sessionId: sessionA, projectPath: projectDir }, writerA2, ctxA2);
  assert.equal(framesA2.some((m) => m.kind === 'permission_request'), false);

  // 3a. /compact on an unbound brand-new session rejects upfront WITHOUT spawning Pi or bricking the session.
  const emptyCompactSession = sessionsDb.createSession('pi-e2e-empty-compact', 'pi', projectDir, 'Empty Compact');
  sessionsDb.detachProviderSession(emptyCompactSession);
  const ctxEmptyCompact = makeContext() as ProviderRuntimeContext & { _bound: Map<string, string> };
  const emptyCompactFrames: NormalizedMessage[] = [];
  await assert.rejects(
    piRuntime.run('/compact', { sessionId: emptyCompactSession, projectPath: projectDir }, {
      userId,
      send: (msg) => emptyCompactFrames.push(msg as NormalizedMessage),
      setSessionId: (nativeId: string) => ctxEmptyCompact._bound.set(emptyCompactSession, nativeId),
    }, ctxEmptyCompact),
    /Cannot compact an empty session before the first message/,
  );
  assert.equal(ctxEmptyCompact._bound.has(emptyCompactSession), false);

  // 3b. Pre-prompt failure on a brand-new session with an un-flushed state.sessionFile detaches the phantom binding.
  const phantomSession = sessionsDb.createSession('pi-e2e-phantom', 'pi', projectDir, 'Phantom Session');
  sessionsDb.detachProviderSession(phantomSession);
  const unFlushedJsonl = path.join(getPiNativeSessionDir(projectDir), '2026-12-09T09-00-00-000Z_native-pi-e2e.jsonl');
  process.env.FAKE_PI_MODE = 'normal';
  process.env.FAKE_PI_SESSION_FILE = unFlushedJsonl;
  const ctxPhantom = makeContext() as ProviderRuntimeContext & { _bound: Map<string, string> };
  await assert.rejects(
    piRuntime.run('describe this image', {
      sessionId: phantomSession,
      projectPath: projectDir,
      images: [{ name: 'missing.png', path: path.join(projectDir, 'does-not-exist.png'), mediaType: 'image/png' }],
    }, {
      userId,
      send: () => {},
      setSessionId: (nativeId: string) => {
        ctxPhantom._bound.set(phantomSession, nativeId);
        sessionsDb.repointSessionToProviderSession(phantomSession, { providerSessionId: nativeId, jsonlPath: null });
      },
    }, ctxPhantom),
    /attached images could not be read/,
  );
  delete process.env.FAKE_PI_SESSION_FILE;
  const afterPhantom = sessionsDb.getSessionById(phantomSession);
  assert.equal(afterPhantom?.provider_session_id, null);
  assert.equal(afterPhantom?.jsonl_path, null);

  // 3c. /compact command on a bound session invokes native RPC `compact` instead of `prompt` and publishes post-compaction usage (used: 0).
  const compactNativeDir = getPiNativeSessionDir(projectDir);
  await mkdir(compactNativeDir, { recursive: true });
  const compactJsonl = path.join(compactNativeDir, '2026-12-09T09-01-00-000Z_native-pi-e2e.jsonl');
  await writeFile(compactJsonl, JSON.stringify({ type: 'session', version: 3, id: 'native-pi-e2e', timestamp: '2026-12-09T09:01:00.000Z', cwd: projectDir }) + '\n');
  sessionsDb.repointSessionToProviderSession(sessionA, { providerSessionId: 'native-pi-e2e', jsonlPath: compactJsonl });
  process.env.FAKE_PI_MODE = 'normal';
  const framesCompact: NormalizedMessage[] = [];
  const ctxC = makeContext() as ProviderRuntimeContext & { _bound: Map<string, string> };
  ctxC._bound.set(sessionA, 'native-pi-e2e');
  const writerC = {
    userId,
    send: (msg: unknown) => framesCompact.push(msg as NormalizedMessage),
    setSessionId: (nativeId: string) => ctxC._bound.set(sessionA, nativeId),
  };
  await piRuntime.run('/compact focus on tests', { sessionId: sessionA, projectPath: projectDir }, writerC, ctxC);
  assert.ok(framesCompact.some((m) => m.compact?.phase === 'done' && m.compact?.preTokens === 80000 && m.compact?.postTokens === 10000));
  assert.ok(framesCompact.some((m) => m.isCompactSummary === true && m.content === 'Compacted via RPC'));
  const postCompactBudget = framesCompact.find((m) => m.text === 'token_budget')?.tokenBudget as { used?: number; total?: number } | undefined;
  assert.deepEqual(postCompactBudget, { used: 0, total: 128000, cost: 0.25 });

  // 4. Aborting an active Pi turn emits run.stopped with aborted (NOT run.failed).
  notifications.length = 0;
  process.env.FAKE_PI_MODE = 'hang';
  const sessionAbort = sessionsDb.createSession('pi-e2e-abort', 'pi', projectDir, 'Abort session');
  const ctxAbort = makeContext() as ProviderRuntimeContext & { _bound: Map<string, string> };
  let abortBound = false;
  const writerAbort = {
    userId,
    send: () => {},
    setSessionId: (nativeId: string) => {
      ctxAbort._bound.set(sessionAbort, nativeId);
      abortBound = true;
    },
  };
  const abortRun = piRuntime.run('hang forever', { sessionId: sessionAbort, projectPath: projectDir }, writerAbort, ctxAbort);
  await waitFor(() => abortBound, 'abort session to bind');
  assert.equal(await piRuntime.abort(sessionAbort), true);
  await abortRun;
  assert.deepEqual(notifications.map((n) => n.data.code), ['run.stopped']);
  assert.match(notifications[0].body, /aborted$/);

  // Inspect fake-pi log to confirm: real --agent-dir was passed, turn-scope.json lived in scratch dir (not agentDir),
  // Turn 2 got Bash(npm:*) in approvedRules, /compact sent RPC compact, and sessionAbort did not inherit sessionA's rules.
  const logged = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const spawns = logged.filter((row) => row.event === 'spawn');
  assert.equal(spawns.length, 5); // turn1, turn2, phantom, compact, abort (empty /compact never spawned)
  assert.equal(spawns[0].argv[spawns[0].argv.indexOf('--agent-dir') + 1], agentDir);
  assert.equal(path.dirname(spawns[0].scopeFile) === agentDir, false);
  assert.match(path.basename(path.dirname(spawns[0].scopeFile)), /^cloudcli-pi-turn-/);
  assert.deepEqual(spawns[0].approvedRules, []);
  assert.deepEqual(spawns[1].approvedRules, ['Bash(npm:*)']);
  assert.deepEqual(spawns[4].approvedRules, []);
  const compactCmd = logged.find((row) => row.event === 'cmd' && row.cmd.type === 'compact');
  assert.equal(compactCmd?.cmd.customInstructions, 'focus on tests');
});

test('PiSkillsProvider prefixes skill commands with /skill: and invalidates invocation cache on add/remove', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-skills-prefix-'));
  const agentDir = path.join(root, 'pi-agent');
  const workspaceDir = path.join(root, 'workspace');
  const binDir = path.join(root, 'bin');
  const probeCountFile = path.join(root, 'probe-count.txt');
  await mkdir(path.join(agentDir, 'skills'), { recursive: true });
  await mkdir(path.join(workspaceDir, '.pi', 'skills', 'proj-lint'), { recursive: true });
  await mkdir(binDir, { recursive: true });

  await writeFile(
    path.join(workspaceDir, '.pi', 'skills', 'proj-lint', 'SKILL.md'),
    '---\nname: proj-lint\ndescription: Lint project files\n---\nRun lint.\n',
    'utf8',
  );

  const fakeScript = path.join(binDir, 'fake-pi-skills.cjs');
  await writeFile(fakeScript, `
const fs = require('node:fs');
const readline = require('node:readline');
if (process.argv.includes('--version')) {
  process.stdout.write('1.8.0\\n');
  process.exit(0);
}
const countFile = process.env.FAKE_PI_PROBE_COUNT;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === 'get_commands') {
    const prev = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0;
    const next = prev + 1;
    fs.writeFileSync(countFile, String(next), 'utf8');
    process.stdout.write(JSON.stringify({
      type: 'response',
      id: cmd.id,
      command: 'get_commands',
      success: true,
      data: {
        commands: [{ name: '/skill:probe-' + next, description: 'Probe #' + next, source: 'skill' }],
      },
    }) + '\\n');
  }
});
`, 'utf8');
  const wrapperPath = path.join(binDir, 'pi');
  await writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, 'utf8');
  await chmod(wrapperPath, 0o755);

  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousPath = process.env.PATH;
  const previousCount = process.env.FAKE_PI_PROBE_COUNT;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath || ''}`;
  process.env.FAKE_PI_PROBE_COUNT = probeCountFile;
  t.after(async () => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    process.env.PATH = previousPath;
    if (previousCount === undefined) delete process.env.FAKE_PI_PROBE_COUNT;
    else process.env.FAKE_PI_PROBE_COUNT = previousCount;
    await rm(root, { recursive: true, force: true });
  });

  const provider = new PiSkillsProvider();
  const added = await provider.addSkills({
    entries: [{
      directoryName: 'deploy-check',
      content: '---\nname: deploy-check\ndescription: Verify deployment\n---\nCheck rollout.',
    }],
  });
  assert.equal(added[0]?.command, '/skill:deploy-check');

  const listed = await provider.listSkills({ workspacePath: workspaceDir });
  assert.equal(listed.find((skill) => skill.name === 'deploy-check')?.command, '/skill:deploy-check');
  assert.equal(listed.find((skill) => skill.name === 'proj-lint')?.command, '/skill:proj-lint');

  // First invocation call probes Pi; second uses cache; addSkills/removeSkill clear cache and re-probe.
  const inv1 = await provider.listInvocations({ workspacePath: workspaceDir });
  const inv1Cached = await provider.listInvocations({ workspacePath: workspaceDir });
  assert.equal(inv1.some((cmd) => cmd.name === '/skill:probe-1'), true);
  assert.equal(inv1Cached.some((cmd) => cmd.name === '/skill:probe-1'), true);
  assert.equal(await readFile(probeCountFile, 'utf8'), '1');

  await provider.addSkills({
    entries: [{
      directoryName: 'second-skill',
      content: '---\nname: second-skill\ndescription: Second\n---\nBody.',
    }],
  });
  const inv2 = await provider.listInvocations({ workspacePath: workspaceDir });
  assert.equal(inv2.some((cmd) => cmd.name === '/skill:probe-2'), true);
  assert.equal(await readFile(probeCountFile, 'utf8'), '2');

  const removed = await provider.removeSkill({ directoryName: 'second-skill' });
  assert.equal(removed.removed, true);
  const inv3 = await provider.listInvocations({ workspacePath: workspaceDir });
  assert.equal(inv3.some((cmd) => cmd.name === '/skill:probe-3'), true);
  assert.equal(await readFile(probeCountFile, 'utf8'), '3');
});

test('resolvePiAgentConfig uses real agent dir directly and createPiTurnScratchDir isolates ephemeral turn files', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-agent-settings-'));
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = root;
  t.after(async () => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });

  // Fresh non-existent directory resolves cleanly without throwing.
  const missingDir = path.join(root, 'not-created-yet');
  const missingConfig = await resolvePiAgentConfig(missingDir);
  assert.deepEqual(missingConfig, { agentDir: missingDir, defaultModelId: null, defaultArgs: [] });

  const userSettings = {
    defaultProvider: 'anthropic',
    defaultModel: 'claude-sonnet-4',
    defaultThinkingLevel: 'high',
  };
  await writeFile(path.join(root, 'settings.json'), JSON.stringify(userSettings, null, 2), 'utf8');

  const resolved = await resolvePiAgentConfig();
  assert.equal(resolved.agentDir, root);
  assert.equal(resolved.defaultModelId, 'anthropic/claude-sonnet-4');
  assert.deepEqual(resolved.defaultArgs, ['--provider', 'anthropic', '--model', 'claude-sonnet-4']);

  const scratch = await createPiTurnScratchDir();
  assert.equal(existsSync(scratch.directory), true);
  assert.notEqual(scratch.directory, root);
  assert.match(path.basename(scratch.directory), /^cloudcli-pi-turn-/);
  await scratch.cleanup();
  assert.equal(existsSync(scratch.directory), false);
});

test('Pi history projects bashExecution and visible custom_message entries, and anchor fork preserves matching toolResults', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-history-fork-safety-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.DATABASE_PATH = path.join(root, 'fork-safety.db');
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  t.after(async () => {
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  });

  // 1. Project bashExecution (success, error/cancelled, truncated) and custom_message (visible + hidden).
  const projected = projectPiBranchToMessages('s-hist', [
    {
      type: 'message',
      id: 'b1',
      parentId: null,
      timestamp: '2026-12-09T06:00:00.000Z',
      message: {
        role: 'bashExecution',
        command: 'git status -s',
        output: ' M server/index.ts',
        exitCode: 0,
        cancelled: false,
        truncated: false,
      },
    },
    {
      type: 'message',
      id: 'b2',
      parentId: 'b1',
      timestamp: '2026-12-09T06:00:01.000Z',
      message: {
        role: 'bashExecution',
        command: 'npm test',
        output: 'FAIL',
        exitCode: 1,
        cancelled: false,
        truncated: true,
        fullOutputPath: '/tmp/pi-out.log',
      },
    },
    {
      type: 'message',
      id: 'b3',
      parentId: 'b2',
      timestamp: '2026-12-09T06:00:02.000Z',
      message: {
        role: 'bashExecution',
        command: 'sleep 100',
        output: '',
        exitCode: undefined,
        cancelled: true,
        truncated: false,
      },
    },
    {
      type: 'custom_message',
      id: 'cm-hidden',
      parentId: 'b3',
      timestamp: '2026-12-09T06:00:03.000Z',
      customType: 'internal-ext',
      content: 'Hidden context',
      display: false,
    },
    {
      type: 'custom_message',
      id: 'cm-visible',
      parentId: 'cm-hidden',
      timestamp: '2026-12-09T06:00:04.000Z',
      customType: 'review-ext',
      content: [
        { type: 'text', text: 'Extension note: checks passed.' },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ],
      display: true,
    },
  ]);

  assert.equal(projected.length, 4);
  assert.equal(projected[0]?.kind, 'tool_use');
  assert.equal(projected[0]?.toolName, 'Bash');
  assert.deepEqual(projected[0]?.toolInput, { command: 'git status -s' });
  assert.equal(projected[0]?.status, 'completed');
  assert.deepEqual(projected[0]?.toolResult, { content: ' M server/index.ts', isError: false });
  assert.equal(projected[0]?.transcriptAnchorId, 'b1');

  assert.equal(projected[1]?.status, 'error');
  assert.equal(projected[1]?.toolResult?.isError, true);
  assert.match(String(projected[1]?.toolResult?.content), /FAIL/);
  assert.match(String(projected[1]?.toolResult?.content), /\/tmp\/pi-out\.log/);

  assert.equal(projected[2]?.status, 'error');
  assert.match(String(projected[2]?.toolResult?.content), /cancelled/i);

  assert.equal(projected.some((m) => m.content === 'Hidden context'), false);
  assert.equal(projected[3]?.kind, 'text');
  assert.equal(projected[3]?.role, 'assistant');
  assert.equal(projected[3]?.content, 'Extension note: checks passed.');
  assert.equal(Array.isArray(projected[3]?.images) ? projected[3].images.length : 0, 1);
  assert.equal(projected[3]?.transcriptAnchorId, 'cm-visible');

  // 2. Anchor fork landing on an assistant toolCall entry automatically retains its matching toolResults.
  const projectDir = path.join(root, 'repo');
  const sessionArgs = await piSessionArgs('app-tc', null, { projectPath: projectDir });
  const sourceFile = path.join(sessionArgs[1], '2026-12-09T06-00-00-000Z_native-tc.jsonl');
  await writeFile(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: 'native-tc', timestamp: '2026-12-09T06:00:00.000Z', cwd: projectDir }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-09T06:00:01.000Z', message: { role: 'user', content: 'inspect' } }),
    JSON.stringify({
      type: 'message',
      id: 'a1',
      parentId: 'u1',
      timestamp: '2026-12-09T06:00:02.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'a.ts' } },
          { type: 'toolCall', id: 'tc2', name: 'grep', arguments: { pattern: 'foo' } },
        ],
      },
    }),
    JSON.stringify({ type: 'message', id: 'tr1', parentId: 'a1', timestamp: '2026-12-09T06:00:03.000Z', message: { role: 'toolResult', toolCallId: 'tc1', toolName: 'read', content: [{ type: 'text', text: 'content a' }], isError: false } }),
    JSON.stringify({ type: 'message', id: 'tr2', parentId: 'tr1', timestamp: '2026-12-09T06:00:04.000Z', message: { role: 'toolResult', toolCallId: 'tc2', toolName: 'grep', content: [{ type: 'text', text: 'match' }], isError: false } }),
    JSON.stringify({ type: 'message', id: 'a2', parentId: 'tr2', timestamp: '2026-12-09T06:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }),
    JSON.stringify({ type: 'message', id: 'u2', parentId: 'a2', timestamp: '2026-12-09T06:00:06.000Z', message: { role: 'user', content: 'next' } }),
  ].join('\n') + '\n', 'utf8');

  const forked = await piFork.forkSession({
    sessionId: 'app-tc',
    providerSessionId: 'native-tc',
    jsonlPath: sourceFile,
    projectPath: projectDir,
    upToAnchorId: 'a1',
  });
  const parsedFork = await parsePiSessionFile(forked.jsonlPath!);
  assert.deepEqual(parsedFork.entries.map((entry) => entry.id), ['u1', 'a1', 'tr1', 'tr2']);
  assert.equal(parsedFork.entries[2]?.parentId, 'a1');
  assert.equal(parsedFork.entries[3]?.parentId, 'tr1');
});

test('Pi handles Windows powershell normalization, steer deduplication/cancellation/rejection for Roz, side questions, handled usage, and --name', async (t) => {
  // 1. Windows powershell tool normalizes to Bash and shares Bash permission rules.
  assert.deepEqual(normalizePiToolStart('powershell', { command: 'Get-Process', description: 'List processes' }), {
    toolName: 'Bash',
    toolInput: { command: 'Get-Process', description: 'List processes' },
  });
  assert.deepEqual(buildPiPermissionRule('powershell', { command: 'Get-ChildItem src' }), {
    rule: 'Bash(Get-ChildItem:*)',
    pattern: 'Get-ChildItem src',
  });

  // 2. Unconsumed pendingSteers emit steer_cancelled on PiTurn.finish() and assistant turns reject steering.
  const finishFrames: NormalizedMessage[] = [];
  const finishTurn = new PiTurn('app-steer-cancel', { send: (msg) => finishFrames.push(msg as NormalizedMessage) }, {});
  finishTurn.rpc = { signal: new AbortController().signal, send() {} } as never;
  assert.equal(finishTurn.canSteer(), true);
  finishTurn.isRoz = true;
  assert.equal(finishTurn.canSteer(), false);
  assert.equal(finishTurn.canSteer(true), false);
  finishTurn.event({ type: 'message_start', message: { role: 'user' } });
  assert.equal(finishTurn.canSteer(), false);
  assert.equal(finishTurn.canSteer(true), true);
  finishTurn.isRoz = false;
  finishTurn.queueSteer({ messageId: 'unconsumed-1', content: 'change course', images: [], files: [] });
  finishTurn.queueSteer({ messageId: 'unconsumed-2', content: 'also check docs', images: [], files: [] });
  finishTurn.finish();
  assert.deepEqual(
    finishFrames
      .filter((frame) => frame.kind === 'status' && frame.text === 'steer_cancelled')
      .map((frame) => frame.steerMessageId),
    ['unconsumed-1', 'unconsumed-2'],
  );

  // 3. buildPiRpcArgs passes --name only for non-Roz sessions with a non-empty name.
  const namedArgs = buildPiRpcArgs({
    agentDir: '/tmp/agent',
    sessionArgs: ['--session-dir', '/tmp/sessions'],
    sessionName: 'Refactor auth flow',
    extensionPath: '/tmp/pi-extension.js',
    modelArgs: [],
    effortArgs: [],
    systemPromptArgs: [],
    isRoz: false,
    hasRozEndpoint: false,
    hasUserMcpConfig: false,
    unattended: false,
    permissionMode: 'default',
    bindingTools: [],
  });
  assert.equal(namedArgs[namedArgs.indexOf('--name') + 1], 'Refactor auth flow');
  const rozNamedArgs = buildPiRpcArgs({
    agentDir: '/tmp/agent',
    sessionArgs: ['--session-dir', '/tmp/sessions'],
    sessionName: 'Should be omitted',
    extensionPath: '/tmp/pi-extension.js',
    modelArgs: [],
    effortArgs: [],
    systemPromptArgs: [],
    isRoz: true,
    hasRozEndpoint: false,
    hasUserMcpConfig: false,
    unattended: true,
    permissionMode: 'default',
    bindingTools: [],
  });
  assert.equal(rozNamedArgs.includes('--name'), false);

  // 4. E2E runtime checks with fake Pi:
  //    - steer() deduplicates concurrent calls with the same messageId & echoes steerMessageId on handled steers
  //    - prompt returning disposition: 'handled' still publishes token_budget usage
  //    - new session passes --name <custom_name>
  //    - askPiSideQuestion uses --tools read,grep,find,ls (not --no-tools) and inherits sessionRow.model
  const root = await mkdtemp(path.join(tmpdir(), 'pi-iter2-e2e-'));
  const binDir = path.join(root, 'bin');
  const projectDir = path.join(root, 'project');
  const agentDir = path.join(root, 'pi-agent');
  await mkdir(binDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'anthropic',
    defaultModel: 'claude-default',
  }), 'utf8');

  const logPath = path.join(root, 'fake-pi-iter2.jsonl');
  const fakeScript = path.join(binDir, 'fake-pi-iter2.cjs');
  await writeFile(fakeScript, `
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = process.env.FAKE_PI_LOG;
const mode = process.env.FAKE_PI_MODE || 'normal';
const scopeFile = process.env.CLOUDCLI_PI_TURN_FILE;
const scope = scopeFile && fs.existsSync(scopeFile) ? JSON.parse(fs.readFileSync(scopeFile, 'utf8')) : { ready: 'ready' };
fs.appendFileSync(logPath, JSON.stringify({ event: 'spawn', argv: process.argv.slice(2) }) + '\\n');
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
if (scope.ready) {
  emit({ type: 'extension_ui_request', id: 'ready-1', method: 'notify', message: scope.ready });
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  fs.appendFileSync(logPath, JSON.stringify({ event: 'cmd', cmd }) + '\\n');
  if (cmd.type === 'get_state') {
    emit({
      type: 'response',
      id: cmd.id,
      command: 'get_state',
      success: true,
      data: {
        sessionId: 'native-iter2',
        sessionFile: '',
        model: { provider: 'openai', id: 'gpt-6', contextWindow: 128000 },
      },
    });
    return;
  }
  if (cmd.type === 'get_session_stats') {
    emit({
      type: 'response',
      id: cmd.id,
      command: 'get_session_stats',
      success: true,
      data: {
        cost: 0.04,
        contextUsage: { tokens: 1234, contextWindow: 128000, percent: 0.96 },
      },
    });
    return;
  }
  if (cmd.type === 'clone') {
    emit({ type: 'response', id: cmd.id, command: 'clone', success: true, data: { cancelled: false } });
    return;
  }
  if (cmd.type === 'prompt') {
    if (mode === 'handled') {
      emit({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: { disposition: 'handled' } });
      return;
    }
    emit({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: { disposition: 'started' } });
    if (mode === 'side') {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Read-only side answer.' } });
      emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
      emit({ type: 'agent_settled', aborted: false });
      return;
    }
    if (mode === 'steer-wait' || mode === 'steer-terminal') return;
    emit({ type: 'agent_settled', aborted: false });
    return;
  }
  if (cmd.type === 'steer') {
    if (mode === 'steer-terminal') {
      const reply = { type: 'response', id: cmd.id, command: 'steer', success: true, data: { disposition: 'queued' } };
      process.stdout.write(JSON.stringify(reply) + '\\n' + JSON.stringify({ type: 'agent_settled', aborted: false }) + '\\n');
      return;
    }
    setTimeout(() => {
      emit({ type: 'response', id: cmd.id, command: 'steer', success: true, data: { disposition: 'handled' } });
      emit({ type: 'agent_settled', aborted: false });
    }, 30);
    return;
  }
});
`, 'utf8');
  const wrapperPath = path.join(binDir, 'pi');
  await writeFile(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, 'utf8');
  await chmod(wrapperPath, 0o755);

  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  const previousPath = process.env.PATH;
  const previousLog = process.env.FAKE_PI_LOG;
  const previousMode = process.env.FAKE_PI_MODE;
  const previousSessionFile = process.env.FAKE_PI_SESSION_FILE;

  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'iter2.db');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath || ''}`;
  process.env.FAKE_PI_LOG = logPath;
  await initializeDatabase();

  t.after(async () => {
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    process.env.PATH = previousPath;
    if (previousLog === undefined) delete process.env.FAKE_PI_LOG;
    else process.env.FAKE_PI_LOG = previousLog;
    if (previousMode === undefined) delete process.env.FAKE_PI_MODE;
    else process.env.FAKE_PI_MODE = previousMode;
    if (previousSessionFile === undefined) delete process.env.FAKE_PI_SESSION_FILE;
    else process.env.FAKE_PI_SESSION_FILE = previousSessionFile;
    await rm(root, { recursive: true, force: true });
  });

  const makeCtx = () => {
    const bound = new Map<string, string>();
    return {
      resolveProviderSessionId: (sid?: string | null) => (sid ? bound.get(sid) ?? null : null),
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: PI_DEFAULT_MODEL }),
      normalizeMessage: () => [],
      isProviderInstalled: async () => true,
      _bound: bound,
    } as ProviderRuntimeContext & { _bound: Map<string, string> };
  };

  // 4a. prompt disposition === 'handled' publishes usage AND new session passes --name.
  process.env.FAKE_PI_MODE = 'handled';
  const sessionHandled = sessionsDb.createSession('pi-handled-1', 'pi', projectDir, 'My Named Pi Session');
  const handledFrames: NormalizedMessage[] = [];
  const ctxHandled = makeCtx();
  await piRuntime.run('/custom-cmd', { sessionId: sessionHandled, projectPath: projectDir }, {
    send: (msg) => handledFrames.push(msg as NormalizedMessage),
    setSessionId: (id) => ctxHandled._bound.set(sessionHandled, id),
  }, ctxHandled);
  const handledBudget = handledFrames.find((m) => m.text === 'token_budget')?.tokenBudget as { used?: number; total?: number } | undefined;
  assert.deepEqual(handledBudget, { used: 1234, total: 128000, cost: 0.04 });

  // 4b. Concurrent steer() calls with same messageId deduplicate to ONE RPC steer and echo steerMessageId.
  process.env.FAKE_PI_MODE = 'steer-wait';
  const sessionSteer = sessionsDb.createSession('pi-steer-dedupe', 'pi', projectDir, 'Steer Session');
  const steerFrames: NormalizedMessage[] = [];
  const ctxSteer = makeCtx();
  let steerBound = false;
  const runPromise = piRuntime.run('start task', { sessionId: sessionSteer, projectPath: projectDir }, {
    send: (msg) => steerFrames.push(msg as NormalizedMessage),
    setSessionId: (id) => {
      ctxSteer._bound.set(sessionSteer, id);
      steerBound = true;
    },
  }, ctxSteer);
  const waitUntil = async (fn: () => boolean) => {
    const deadline = Date.now() + 5_000;
    while (!fn()) {
      if (Date.now() > deadline) throw new Error('Timed out waiting');
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  await waitUntil(() => steerBound);
  const [ok1, ok2] = await Promise.all([
    piRuntime.steer!(sessionSteer, 'focus on error handling', { messageId: 'dedupe-id-1' }),
    piRuntime.steer!(sessionSteer, 'focus on error handling', { messageId: 'dedupe-id-1' }),
  ]);
  assert.equal(ok1, true);
  assert.equal(ok2, true);
  await runPromise;
  const echoedSteer = steerFrames.find((m) => m.role === 'user' && m.id === 'dedupe-id-1');
  assert.equal(echoedSteer?.steerMessageId, 'dedupe-id-1');

  // Pi can acknowledge its queue and end the agent in one RPC batch, before
  // the submission terminal. Roz must keep the durable next run in this race.
  process.env.FAKE_PI_MODE = 'steer-terminal';
  const terminal = sessionsDb.createSession('pi-steer-terminal', 'pi', projectDir, 'Ending');
  const ctxTerminal = makeCtx();
  const ending = piRuntime.run('start', { sessionId: terminal, projectPath: projectDir }, {
    send: () => {},
    setSessionId: id => ctxTerminal._bound.set(terminal, id),
  }, ctxTerminal);
  await waitUntil(() => ctxTerminal._bound.has(terminal));
  assert.equal(await piRuntime.steer!(terminal, 'late', { messageId: 'late', rozReply: true }), false);
  await ending;

  // 4c. askPiSideQuestion uses --tools read,grep,find,ls and inherits sessionRow.model when request.model is null.
  process.env.FAKE_PI_MODE = 'side';
  const nativeSideId = 'native-side-1';
  const sideAppSession = sessionsDb.createSession(nativeSideId, 'pi', projectDir, 'Side Session');
  sessionsDb.setSessionModel(sideAppSession, 'openai/gpt-6-mini');
  const sideDir = getPiNativeSessionDir(projectDir);
  await mkdir(sideDir, { recursive: true });
  const sideFile = path.join(sideDir, `2026-12-09T07-00-00-000Z_${nativeSideId}.jsonl`);
  await writeFile(sideFile, JSON.stringify({ type: 'session', version: 3, id: nativeSideId, timestamp: '2026-12-09T07:00:00.000Z', cwd: projectDir }) + '\n', 'utf8');
  sessionsDb.repointSessionToProviderSession(sideAppSession, { providerSessionId: nativeSideId, jsonlPath: sideFile });

  const deltas: string[] = [];
  const sideOutcome = await askPiSideQuestion({
    appSessionId: sideAppSession,
    providerSessionId: nativeSideId,
    projectPath: projectDir,
    question: 'What does index.ts export?',
    model: null,
    signal: new AbortController().signal,
  }, {
    delta: (chunk) => deltas.push(chunk),
  });
  assert.equal(sideOutcome.status, 'done');
  assert.equal(sideOutcome.answer, 'Read-only side answer.');
  assert.deepEqual(deltas, ['Read-only side answer.']);

  const logged = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const spawns = logged.filter((row) => row.event === 'spawn');
  assert.equal(spawns[0].argv[spawns[0].argv.indexOf('--name') + 1], 'My Named Pi Session');
  const steerCmds = logged.filter((row) => row.event === 'cmd' && row.cmd.type === 'steer');
  assert.deepEqual(steerCmds.map(row => row.cmd.message), ['focus on error handling', 'late']);

  const sideSpawn = spawns.at(-1);
  assert.equal(sideSpawn.argv.includes('--no-tools'), false);
  assert.equal(sideSpawn.argv[sideSpawn.argv.indexOf('--tools') + 1], 'read,grep,find,ls');
  assert.equal(sideSpawn.argv[sideSpawn.argv.indexOf('--provider') + 1], 'openai');
  assert.equal(sideSpawn.argv[sideSpawn.argv.indexOf('--model') + 1], 'gpt-6-mini');
});

test('resolvePiEditAnchor preserves compaction, branch_summary, and custom_message entries before the edited prompt', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-edit-preserve-'));
  const previousDb = process.env.DATABASE_PATH;
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'preserve.db');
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

  const nativeId = 'native-preserve-1';
  const sessionId = sessionsDb.createSession(nativeId, 'pi', root, 'Preserve anchors');
  const nativeDir = getPiNativeSessionDir(root);
  await mkdir(nativeDir, { recursive: true });
  const sourceFile = path.join(nativeDir, `2026-12-09T10-00-00-000Z_${nativeId}.jsonl`);
  await writeFile(sourceFile, [
    JSON.stringify({ type: 'session', version: 3, id: nativeId, timestamp: '2026-12-09T10:00:00.000Z', cwd: root }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-09T10:00:01.000Z', message: { role: 'user', content: 'initial' } }),
    JSON.stringify({ type: 'compaction', id: 'c1', parentId: 'u1', timestamp: '2026-12-09T10:00:02.000Z', summary: 'compacted context', tokensBefore: 50000 }),
    JSON.stringify({ type: 'message', id: 'u2', parentId: 'c1', timestamp: '2026-12-09T10:00:03.000Z', message: { role: 'user', content: 'after compaction' } }),
    JSON.stringify({ type: 'branch_summary', id: 'bs1', parentId: 'u2', timestamp: '2026-12-09T10:00:04.000Z', summary: 'branch recap' }),
    JSON.stringify({ type: 'message', id: 'u3', parentId: 'bs1', timestamp: '2026-12-09T10:00:05.000Z', message: { role: 'user', content: 'after branch summary' } }),
    JSON.stringify({ type: 'custom_message', id: 'cm1', parentId: 'u3', timestamp: '2026-12-09T10:00:06.000Z', content: 'extension note', display: true }),
    JSON.stringify({ type: 'message', id: 'u4', parentId: 'cm1', timestamp: '2026-12-09T10:00:07.000Z', message: { role: 'user', content: 'after custom message' } }),
  ].join('\n') + '\n');
  sessionsDb.repointSessionToProviderSession(sessionId, { providerSessionId: nativeId, jsonlPath: sourceFile });

  assert.deepEqual(await resolvePiEditAnchor(sessionId, 'u2'), { found: true, resumeThroughId: 'c1' });
  assert.deepEqual(await resolvePiEditAnchor(sessionId, 'u3'), { found: true, resumeThroughId: 'bs1' });
  assert.deepEqual(await resolvePiEditAnchor(sessionId, 'u4'), { found: true, resumeThroughId: 'cm1' });
});

test('parseInteractivePiProcesses skips auth/update subcommands without false-matching prompt words', () => {
  const psOutput = [
    '101 pi --mode rpc --agent-dir /Users/me/.pi/agent',
    '102 /opt/homebrew/bin/pi auth check --provider openai --json',
    '103 node /usr/local/bin/pi update',
    '104 pi -p "summarize auth changes"',
    '105 pi --print "update changelog"',
    '201 pi "fix auth"',
    '202 pi fix auth bug',
    '203 /opt/homebrew/bin/pi --session sess-123 update docs',
    '204 pi',
  ].join('\n');

  assert.deepEqual(parseInteractivePiProcesses(psOutput), [
    { pid: 201 },
    { pid: 202 },
    { pid: 203, sessionTarget: 'sess-123' },
    { pid: 204 },
  ]);
});

test('Pi extension omits exit_plan_mode wording in Roz/unattended plan mode and readPiAuthStatus falls back past invalid OAuth', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-final-edge-'));
  const binDir = path.join(root, 'bin');
  const agentDir = path.join(root, 'pi-agent');
  await mkdir(binDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  // Fake `pi auth check` reporting OAuth not ready so we verify fallback behavior.
  const fakePi = path.join(binDir, 'pi');
  await writeFile(fakePi, `#!/bin/sh\necho '{"ready":false}'\n`, 'utf8');
  await chmod(fakePi, 0o755);

  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevPath = process.env.PATH;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PATH = `${binDir}${path.delimiter}${prevPath || ''}`;
  t.after(async () => {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    process.env.PATH = prevPath;
    await rm(root, { recursive: true, force: true });
  });

  // 1. Expired/unready OAuth alone -> authenticated: false, method: 'oauth'
  await writeFile(path.join(agentDir, 'auth.json'), JSON.stringify({
    openai: { type: 'oauth', access: 'stale-token' },
  }));
  const onlyBadOauth = await readPiAuthStatus(agentDir, { env: {} });
  assert.deepEqual(onlyBadOauth, { authenticated: false, method: 'oauth' });

  // 2. Same unready OAuth + valid env API key -> falls back cleanly to authenticated: true
  const envFallback = await readPiAuthStatus(agentDir, { env: { ANTHROPIC_API_KEY: 'sk-ant-valid' } });
  assert.deepEqual(envFallback, { authenticated: true, method: 'api_key' });

  // 3. Same unready OAuth + valid secondary api_key entry in auth.json -> authenticated: true
  await writeFile(path.join(agentDir, 'auth.json'), JSON.stringify({
    openai: { type: 'oauth', access: 'stale-token' },
    anthropic: { type: 'api_key', key: 'sk-ant-key' },
  }));
  const secondaryEntry = await readPiAuthStatus(agentDir, { env: {} });
  assert.deepEqual(secondaryEntry, { authenticated: true, method: 'api_key' });

  // 4. Plan-mode block reason omits exit_plan_mode for unattended/Roz runs.
  const runPlanBlock = async (binding: Record<string, unknown>) => {
    const scopePath = path.join(root, `scope-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(scopePath, JSON.stringify(binding), 'utf8');
    const prevTurnFile = process.env.CLOUDCLI_PI_TURN_FILE;
    process.env.CLOUDCLI_PI_TURN_FILE = scopePath;
    let toolCallHandler: ((event: { toolName: string; input: unknown }, ctx: unknown) => Promise<unknown>) | undefined;
    try {
      cloudCliExtension({
        registerMcpServer: () => {},
        getActiveTools: () => [],
        registerTool: () => {},
        registerCommand: () => {},
        on: (name, cb) => {
          if (name === 'tool_call') toolCallHandler = cb as unknown as typeof toolCallHandler;
        },
      });
    } finally {
      if (prevTurnFile === undefined) delete process.env.CLOUDCLI_PI_TURN_FILE;
      else process.env.CLOUDCLI_PI_TURN_FILE = prevTurnFile;
    }
    return toolCallHandler?.({ toolName: 'bash', input: { command: 'ls' } }, {}) as Promise<{ block?: boolean; reason?: string }>;
  };

  const unattendedBlock = await runPlanBlock({ ready: 'r1', mode: 'plan', unattended: true, tools: [] });
  assert.equal(unattendedBlock?.block, true);
  assert.equal(unattendedBlock?.reason?.includes('exit_plan_mode'), false);

  const interactiveBlock = await runPlanBlock({ ready: 'r2', mode: 'plan', isRoz: false, unattended: false, tools: [] });
  assert.equal(interactiveBlock?.block, true);
  assert.equal(interactiveBlock?.reason?.includes('exit_plan_mode'), true);
});

test('Pi saved Bash permission rules match subcommand wildcards, exact commands, and bare commands safely in both store and extension', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-bash-rules-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const rules = new Set([
    'Bash(npm test:*)',
    'Bash(git status)',
    'Bash(git:*)',
    'Bash(pnpm lint *)',
  ]);

  // 1. Server-side matcher (`isPiToolCallApproved`)
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'npm test' }), true);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'npm test --watch' }), true);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'npm   test  --run' }), true);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'npm install' }), false);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'npm test && rm -rf /' }), false);
  assert.equal(isPiToolCallApproved(new Set(['Bash(echo rm -rf /)']), 'bash', { command: 'echo\nrm -rf /' }), false);
  assert.equal(isPiToolCallApproved(new Set(['Bash(git status)']), 'bash', { command: 'git\nstatus' }), false);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'git status' }), true);
  assert.equal(isPiToolCallApproved(new Set(['Bash(git status)']), 'bash', { command: 'git status --short' }), false);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'git' }), true);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'git diff HEAD' }), true);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'github' }), false);
  assert.equal(isPiToolCallApproved(rules, 'bash', { command: 'pnpm lint --fix' }), true);

  // 2. Extension-side matcher (`cloudCliExtension` in default mode)
  const scopePath = path.join(root, 'scope.json');
  await writeFile(scopePath, JSON.stringify({
    ready: 'r-rules',
    mode: 'default',
    isRoz: false,
    tools: [],
    approvedRules: [...rules],
  }), 'utf8');
  const prevTurnFile = process.env.CLOUDCLI_PI_TURN_FILE;
  process.env.CLOUDCLI_PI_TURN_FILE = scopePath;
  let toolCallHandler: ((event: { toolName: string; input: unknown }, ctx: { ui: { input: () => Promise<string> } }) => Promise<unknown>) | undefined;
  try {
    cloudCliExtension({
      registerMcpServer: () => {},
      getActiveTools: () => [],
      registerTool: () => {},
      registerCommand: () => {},
      on: (name, cb) => {
        if (name === 'tool_call') toolCallHandler = cb as unknown as typeof toolCallHandler;
      },
    });
  } finally {
    if (prevTurnFile === undefined) delete process.env.CLOUDCLI_PI_TURN_FILE;
    else process.env.CLOUDCLI_PI_TURN_FILE = prevTurnFile;
  }

  let promptCount = 0;
  const denyUi = {
    ui: {
      input: async () => {
        promptCount++;
        return JSON.stringify({ allow: false });
      },
    },
  };

  assert.equal(await toolCallHandler?.({ toolName: 'bash', input: { command: 'npm test --watch' } }, denyUi), undefined);
  assert.equal(await toolCallHandler?.({ toolName: 'bash', input: { command: 'npm test' } }, denyUi), undefined);
  assert.equal(await toolCallHandler?.({ toolName: 'bash', input: { command: 'git' } }, denyUi), undefined);
  assert.equal(await toolCallHandler?.({ toolName: 'bash', input: { command: 'git status' } }, denyUi), undefined);
  assert.equal(promptCount, 0);

  // Compound command and newline command separator still prompt even when rule prefix/tokens match.
  const compoundResult = await toolCallHandler?.({ toolName: 'bash', input: { command: 'npm test && echo pwned' } }, denyUi) as { block?: boolean };
  assert.equal(compoundResult?.block, true);
  assert.equal(promptCount, 1);

  const newlineResult = await toolCallHandler?.({ toolName: 'bash', input: { command: 'git\nstatus' } }, denyUi) as { block?: boolean };
  assert.equal(newlineResult?.block, true);
  assert.equal(promptCount, 2);
});

test('Pi Roz keeps userPrompt clean, uses persistent reportToken, unwraps legacy context, and isolates history/branch/cost/auto-MCP', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-assistant-parity-'));
  const prevDb = process.env.DATABASE_PATH;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.PI_CODING_AGENT_DIR = path.join(root, 'pi-agent');
  closeConnection();
  await initializeDatabase();
  t.after(async () => {
    registerRozProviderHooks(null);
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    await rm(root, { recursive: true, force: true });
  });

  // 1. bindPiRozTurn: clean userPrompt, context in systemPrompt, persistent reportToken for background report script.
  const db = getConnection();
  const user = userDb.createUser('pi-pa-owner', 'hash');
  const ownerId = Number(user.id);
  const workspaceDir = path.join(root, 'roz-workspaces', 'owner');
  await mkdir(workspaceDir, { recursive: true });
  const appSessionId = sessionsDb.createSession('pi-pa-session-1', 'pi', workspaceDir, 'Task session');
  rozDb.ensureWorkspace(ownerId, workspaceDir);
  const taskId = 'task-pi-1';
  const now = Date.now();
  db.prepare(
    `INSERT INTO roz_tasks (id, owner, title, requirement, criteria, approval, model, revision, status, summary, updated, cwd, provider, permission_mode, effort)
     VALUES (?, ?, 'T', 'Req', 'Crit', 0, 'pi-default', 1, 'running', '', ?, ?, 'pi', 'auto', '')`,
  ).run(taskId, ownerId, now, workspaceDir);
  const rozSessionId = 'agent-sess-pi-1';
  const reportToken = 'a'.repeat(64);
  const turnCapability = 'b'.repeat(64);
  db.prepare(
    `INSERT INTO roz_sessions (id, owner, task_id, generation, is_current, provider, model, permission_mode, effort, directory, cwd, session_id, report_token)
     VALUES (?, ?, ?, 1, 1, 'pi', 'pi-default', 'auto', '', ?, ?, ?, ?)`,
  ).run(rozSessionId, ownerId, taskId, workspaceDir, workspaceDir, appSessionId, reportToken);
  const submissionId = 'sub-pi-pa-1';
  sessionControlDb.insert({
    submissionId,
    sessionId: appSessionId,
    userId: ownerId,
    content: 'Check status',
    options: { provider: 'pi' },
    state: 'running',
    result: [],
    error: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });
  db.prepare(
    `INSERT INTO roz_runs (id, seq, owner, task_id, kind, priority, revision, roz_session_id, state, session_id, submission_id, provider, model, permission_mode, effort, input, capability, reporting_mode)
     VALUES ('run-pi-pa-1', 1, ?, ?, 'task', 50, 1, ?, 'active', ?, ?, 'pi', 'pi-default', 'auto', '', ?, ?, 'tools')`,
  ).run(
    ownerId,
    taskId,
    rozSessionId,
    appSessionId,
    submissionId,
    JSON.stringify({ instructions: 'Be helpful', request: 'Check status', task: { id: taskId } }),
    turnCapability,
  );

  const capturedReportArgs: Array<{ session: string; token: string }> = [];
  registerRozRuntime();
  registerRozProviderHooks({
    instructions: () => 'ROLE_INSTRUCTIONS',
    backgroundReportInstructions: async (session, token) => {
      capturedReportArgs.push({ session, token });
      return `REPORT_HELPER(${token.slice(0, 6)})`;
    },
  }, { merge: true });

  const binding = await dispatchIdentity.run(submissionId, () =>
    bindPiRozTurn(workspaceDir, appSessionId, 'ignored'),
  );
  assert.equal(binding.isRoz, true);
  assert.equal(binding.request, 'Check status');
  assert.equal(binding.userPrompt, 'Check status');
  assert.ok(binding.token && binding.token !== turnCapability && binding.token !== reportToken);
  assert.ok(rozDb.findLiveRunByCapability(binding.token));
  assert.ok(binding.tools?.includes('mcp__cloudcli_roz__read_memory'));
  assert.ok(binding.tools?.includes('mcp__cloudcli_roz__read_artifact'));
  assert.ok(binding.tools?.includes('mcp__cloudcli_roz__list_followups'));
  assert.ok(!binding.tools?.includes('mcp__cloudcli_roz__create_followup'));
  assert.deepEqual(capturedReportArgs, [{ session: appSessionId, token: reportToken }]);
  assert.match(binding.systemPrompt ?? '', /ROLE_INSTRUCTIONS/);
  assert.match(binding.systemPrompt ?? '', /REPORT_HELPER\(aaaaaa\)/);
  assert.match(binding.systemPrompt ?? '', /CloudCLI run context \(data\):/);

  // 2. Legacy JSON prefix unwrapped only for Roz sessions.
  const wrappedBranch = [
    {
      type: 'message',
      id: 'u-legacy',
      parentId: null,
      timestamp: '2026-12-10T00:00:00.000Z',
      message: {
        role: 'user',
        content: 'CloudCLI run context (data):\n{"interactive":true,"instructions":"secret"}\n\nHello assistant',
      },
    },
  ];
  const assistantMessages = projectPiBranchToMessages(appSessionId, wrappedBranch, { isRoz: true });
  assert.equal(assistantMessages[0]?.content, 'Hello assistant');
  const legacyImageOnlyMessages = projectPiBranchToMessages(appSessionId, [
    {
      type: 'message',
      id: 'u-legacy-img',
      parentId: null,
      timestamp: '2026-12-10T00:00:01.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'CloudCLI run context (data):\n{"interactive":true,"instructions":"secret"}' },
          { type: 'image', data: 'AA==', mimeType: 'image/png' },
        ],
      },
    },
  ], { isRoz: true });
  assert.equal(legacyImageOnlyMessages[0]?.content, '');
  assert.equal(Array.isArray(legacyImageOnlyMessages[0]?.images) ? legacyImageOnlyMessages[0].images.length : 0, 1);
  assert.deepEqual(formatPiEffortArgs('default', 'medium'), ['--thinking', 'medium']);
  assert.deepEqual(formatPiEffortArgs('default', null), []);
  const normalMessages = projectPiBranchToMessages('normal-sess', wrappedBranch, { isRoz: false });
  assert.match(String(normalMessages[0]?.content), /^CloudCLI run context \(data\):/);

  // 3. piHistoryExists / isProviderNativeHistoryAvailable and isolated branch target dir.
  const nativeId = '9b52044f-994e-446b-ad12-b1f31165ea99';
  const rozDir = await resolvePiBranchTargetDir(workspaceDir, 'fallback', {
    isRoz: true,
    appSessionId,
  });
  assert.notEqual(rozDir, getPiNativeSessionDir(workspaceDir));
  const jsonlPath = path.join(rozDir, `2026-12-10T00-00-00-000Z_${nativeId}.jsonl`);
  await writeFile(jsonlPath, JSON.stringify({ type: 'session', id: nativeId, cwd: workspaceDir }) + '\n', 'utf8');
  assert.equal(piHistoryExists(nativeId), true);
  assert.equal(isProviderNativeHistoryAvailable('pi', nativeId), true);
  await rm(jsonlPath, { force: true });
  assert.equal(piHistoryExists(nativeId), false);
  assert.equal(isProviderNativeHistoryAvailable('pi', nativeId), false);

  // 4. Cumulative branch cost extraction (both numeric and object `{ total }` usage.cost) including post-compaction.
  const usageWithCost = findPiTokenUsageInBranch([
    {
      type: 'message',
      id: 'a1',
      parentId: null,
      message: { role: 'assistant', usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0.012 } } },
    },
    {
      type: 'message',
      id: 'a2',
      parentId: 'a1',
      message: { role: 'assistant', usage: { input: 200, output: 80, totalTokens: 280, cost: 0.025 } },
    },
  ]);
  assert.equal(usageWithCost?.used, 280);
  assert.ok(Math.abs((usageWithCost?.cost ?? 0) - 0.037) < 1e-9);

  const compactedUsage = findPiTokenUsageInBranch([
    {
      type: 'message',
      id: 'a1',
      parentId: null,
      message: { role: 'assistant', usage: { input: 100, output: 50, totalTokens: 150, cost: { total: 0.015 } } },
    },
    {
      type: 'compaction',
      id: 'c1',
      parentId: 'a1',
    },
  ]);
  assert.equal(compactedUsage?.compacted, true);
  assert.ok(Math.abs((compactedUsage?.cost ?? 0) - 0.015) < 1e-9);

  // 5. Extension `auto` mode auto-approves user MCP and codemode tools without prompting.
  const scopePath = path.join(root, 'auto-scope.json');
  await writeFile(scopePath, JSON.stringify({
    ready: 'r-auto',
    mode: 'auto',
    isRoz: true,
    tools: ['mcp__cloudcli_roz__deliver_result'],
    approvedRules: [],
  }), 'utf8');
  const prevTurnFile = process.env.CLOUDCLI_PI_TURN_FILE;
  process.env.CLOUDCLI_PI_TURN_FILE = scopePath;
  let toolCallHandler: ((event: { toolName: string; input: unknown }, ctx: { ui: { input: () => Promise<string> } }) => Promise<unknown>) | undefined;
  try {
    cloudCliExtension({
      registerMcpServer: () => {},
      getActiveTools: () => [],
      registerTool: () => {},
      registerCommand: () => {},
      on: (name, cb) => {
        if (name === 'tool_call') toolCallHandler = cb as unknown as typeof toolCallHandler;
      },
    });
  } finally {
    if (prevTurnFile === undefined) delete process.env.CLOUDCLI_PI_TURN_FILE;
    else process.env.CLOUDCLI_PI_TURN_FILE = prevTurnFile;
  }
  let autoPrompts = 0;
  const denyUi = {
    ui: {
      input: async () => {
        autoPrompts++;
        return JSON.stringify({ allow: false });
      },
    },
  };
  assert.equal(await toolCallHandler?.({ toolName: 'mcp__github__list_issues', input: {} }, denyUi), undefined);
  assert.equal(await toolCallHandler?.({ toolName: 'codemode', input: {} }, denyUi), undefined);
  assert.equal(autoPrompts, 0);
});

test('Pi effort reset on resumed sessions, multi-provider OAuth cache, and unauthenticated error message', async (t) => {
  // 1. Resuming a Pi session with effort === 'default' and no defaultThinkingLevel resets to 'medium'.
  assert.deepEqual(formatPiEffortArgs('default', null, { isResuming: true }), ['--thinking', 'medium']);
  assert.deepEqual(formatPiEffortArgs('default', 'low', { isResuming: true }), ['--thinking', 'low']);
  assert.deepEqual(formatPiEffortArgs('default', null, { isResuming: false }), []);
  assert.deepEqual(formatPiEffortArgs(undefined, null, { isResuming: true }), []);

  // 2. Per-provider OAuth cache avoids thrashing across multiple OAuth entries in auth.json,
  //    and piProvider.auth.getStatus() populates a clear error when installed but unauthenticated.
  const root = await mkdtemp(path.join(tmpdir(), 'pi-oauth-cache-'));
  const binDir = path.join(root, 'bin');
  const agentDir = path.join(root, 'pi-agent');
  const callsFile = path.join(root, 'auth-checks.log');
  await mkdir(binDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });

  const fakePi = path.join(binDir, 'pi');
  await writeFile(
    fakePi,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "pi 1.8.0"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "check" ]; then
  echo "$4" >> "${callsFile}"
  echo '{"status":"not_ready"}'
  exit 1
fi
exit 0
`,
    'utf8',
  );
  await chmod(fakePi, 0o755);

  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevPath = process.env.PATH;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PATH = `${binDir}${path.delimiter}${prevPath || ''}`;
  t.after(async () => {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    process.env.PATH = prevPath;
    await rm(root, { recursive: true, force: true });
  });

  // 2a. Missing credentials when installed -> authenticated: false with clear error message.
  const missingStatus = await piProvider.auth.getStatus();
  assert.equal(missingStatus.installed, true);
  assert.equal(missingStatus.authenticated, false);
  assert.match(missingStatus.error ?? '', /pi auth login|API key/i);

  // 2b. Two unready OAuth entries: first call probes each once, second call hits per-provider cache for both.
  await writeFile(path.join(agentDir, 'auth.json'), JSON.stringify({
    openai: { type: 'oauth', access: 'expired-1' },
    google: { type: 'oauth', access: 'expired-2' },
  }));
  const firstCheck = await readPiAuthStatus(agentDir, { env: {} });
  assert.deepEqual(firstCheck, { authenticated: false, method: 'oauth' });
  const secondCheck = await readPiAuthStatus(agentDir, { env: {} });
  assert.deepEqual(secondCheck, { authenticated: false, method: 'oauth' });

  const recordedChecks = (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean);
  assert.deepEqual(recordedChecks, ['openai', 'google']);

  // 2c. piProvider.auth.getStatus() with unready OAuth reports clear OAuth error message.
  const oauthStatus = await piProvider.auth.getStatus();
  assert.equal(oauthStatus.installed, true);
  assert.equal(oauthStatus.authenticated, false);
  assert.equal(oauthStatus.method, 'oauth');
  assert.match(oauthStatus.error ?? '', /OAuth.*pi auth login/i);
});

test('piApprovalStore persists in SQLite user_preferences, handles concurrent addRule, migrates legacy JSON once, and cascades on user delete', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pi-approvals-sqlite-'));
  const prevDb = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  closeConnection();
  await initializeDatabase();
  t.after(async () => {
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    await rm(root, { recursive: true, force: true });
  });

  const userA = Number(userDb.createUser('pi-approval-user-a', 'hash').id);
  const userB = Number(userDb.createUser('pi-approval-user-b', 'hash').id);

  // 1. Concurrent addRule calls in SQLite mode never lose updates and do not create pi-approvals.json.
  const concurrentRules = ['Bash(git:*)', 'Bash(npm:*)', 'Edit', 'Write', 'Bash(cargo:*)'];
  await Promise.all(concurrentRules.map((rule) => piApprovalStore.addRule(userA, rule)));
  assert.deepEqual(await piApprovalStore.listRules(userA), [...concurrentRules].sort());
  assert.deepEqual(userPreferencesDb.getPreference(userA, 'pi_bash_approvals'), {
    found: true,
    value: [...concurrentRules].sort(),
  });
  assert.equal(existsSync(path.join(root, 'pi-approvals.json')), false);

  // 2. Concurrent addRule calls in explicit filePath mode also serialize without lost updates.
  const customFile = path.join(root, 'custom-approvals.json');
  await Promise.all(concurrentRules.map((rule) => piApprovalStore.addRule(userA, rule, customFile)));
  assert.deepEqual(await piApprovalStore.listRules(userA, customFile), [...concurrentRules].sort());

  // 3. One-time lazy migration from legacy pi-approvals.json into user_preferences.
  const legacyPath = path.join(root, 'pi-approvals.json');
  await writeFile(
    legacyPath,
    JSON.stringify({ users: { [String(userB)]: ['Bash(ls)', 'Edit'] } }, null, 2),
    'utf8',
  );
  assert.deepEqual(await piApprovalStore.listRules(userB), ['Bash(ls)', 'Edit']);
  assert.deepEqual(userPreferencesDb.getPreference(userB, 'pi_bash_approvals'), {
    found: true,
    value: ['Bash(ls)', 'Edit'],
  });

  // Removing all migrated rules persists `[]` so stale legacy JSON cannot resurrect them.
  assert.deepEqual(await piApprovalStore.removeRule(userB, 'Bash(ls)'), ['Edit']);
  assert.deepEqual(await piApprovalStore.removeRule(userB, 'Edit'), []);
  assert.deepEqual(await piApprovalStore.listRules(userB), []);

  // 4. ON DELETE CASCADE removes user_preferences approvals when the user is deleted.
  getConnection().prepare('DELETE FROM users WHERE id = ?').run(userA);
  assert.deepEqual(userPreferencesDb.getPreference(userA, 'pi_bash_approvals'), { found: false });
});
