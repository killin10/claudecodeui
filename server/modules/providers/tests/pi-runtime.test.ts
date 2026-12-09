import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NormalizedMessage } from '@/shared/types.js';

import {
  deletePiSessionData,
  isolateForkedPiSessionFile,
  piSessionArgs,
  readPiAuthStatus,
  readPiDefaultModel,
  resolvePiSessionFile,
} from '../list/pi/pi-environment.js';
import { piFork } from '../list/pi/pi-fork.provider.js';
import { PiMcpProvider } from '../list/pi/pi-mcp.provider.js';
import { formatPiEffortArgs, formatPiModelArgs, PI_DEFAULT_MODEL } from '../list/pi/pi-models.provider.js';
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

test('two app sessions never resolve one another’s native file, and deletePiSessionData cleans up empty buckets', async (t) => {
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

  assert.equal(await deletePiSessionData('../bad'), false);
  assert.equal(await deletePiSessionData(native), true);
  assert.equal(existsSync(filename), false);
  assert.equal(existsSync(first), false);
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

test('Pi session-scoped approval auto-approves subsequent requests for the same tool without re-prompting', () => {
  const frames: NormalizedMessage[] = [];
  const rpcSent: unknown[] = [];
  const approved = new Set<string>();
  const turn = new PiTurn('app-s', { userId: 7, send: (msg) => frames.push(msg as NormalizedMessage) }, () => {}, approved);
  turn.rpc = { signal: new AbortController().signal, send: (record: unknown) => rpcSent.push(record) } as never;

  turn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'rpc-1',
    title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'bash', input: { command: 'ls' } }),
  });
  assert.equal((frames[0]?.context as { approvalPersistence?: string } | undefined)?.approvalPersistence, 'session');
  const [reqId] = turn.permissions.keys();
  turn.decide(reqId, { allow: true, rememberEntry: 'session', sessionId: 'app-s', userId: 7 });
  assert.equal(approved.has('bash'), true);
  assert.deepEqual(rpcSent[0], { type: 'extension_ui_response', id: 'rpc-1', confirmed: true });

  // Second bash request in the same turn is auto-approved immediately with no UI prompt.
  const beforeFrames = frames.length;
  turn.event({
    type: 'extension_ui_request',
    method: 'confirm',
    id: 'rpc-2',
    title: 'CloudCLI tool permission',
    message: JSON.stringify({ toolName: 'bash', input: { command: 'pwd' } }),
  });
  assert.equal(frames.length, beforeFrames);
  assert.equal(turn.permissions.size, 0);
  assert.deepEqual(rpcSent[1], { type: 'extension_ui_response', id: 'rpc-2', confirmed: true });
});

test('Pi publishUsage emits token_budget with cost and persists context usage', () => {
  const frames: NormalizedMessage[] = [];
  const persisted: Array<[string, number, number]> = [];
  const turn = new PiTurn('app-u', { send: (msg) => frames.push(msg as NormalizedMessage) }, () => {});
  turn.publishUsage(
    {
      tokens: { input: 1200, output: 300, total: 1500 },
      cost: 0.012,
      contextUsage: { tokens: 4200, contextWindow: 128000, percent: 3.28 },
    },
    (sessionId, used, total) => persisted.push([sessionId, used, total]),
  );

  assert.deepEqual(persisted, [['app-u', 4200, 128000]]);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.kind, 'status');
  assert.equal(frames[0]?.text, 'token_budget');
  assert.deepEqual(frames[0]?.tokenBudget, {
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

test('Pi effort args and forked session isolation enforce safe paths and whole-session forks', async (t) => {
  assert.deepEqual(formatPiEffortArgs('high'), ['--thinking', 'high']);
  assert.deepEqual(formatPiEffortArgs('minimal'), ['--thinking', 'minimal']);
  assert.deepEqual(formatPiEffortArgs('off'), ['--thinking', 'off']);
  assert.deepEqual(formatPiEffortArgs('invalid-level'), []);

  await assert.rejects(
    piFork.forkSession({
      sessionId: 'app-1',
      providerSessionId: 'native-1',
      jsonlPath: null,
      projectPath: '/tmp',
      upToAnchorId: 'msg-1',
    }),
    /whole-session forks/,
  );

  const root = await mkdtemp(path.join(tmpdir(), 'pi-fork-iso-'));
  const previous = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(root, 'isolated.db');
  t.after(async () => {
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  });

  const tempForkFile = path.join(root, '2026-12-09_fork-native-id.jsonl');
  await writeFile(tempForkFile, JSON.stringify({ type: 'session', id: 'fork-native-id' }) + '\n');
  const isolated = await isolateForkedPiSessionFile(tempForkFile, 'fork-native-id');
  assert.equal(existsSync(isolated), true);
  assert.equal(existsSync(tempForkFile), false);

  // Forked session resolves cleanly via its stored isolated path, while external paths are rejected.
  assert.equal(await resolvePiSessionFile('new-app-id', 'fork-native-id', isolated), isolated);
  await assert.rejects(
    resolvePiSessionFile('new-app-id', 'fork-native-id', '/etc/passwd'),
    /missing or ambiguous/,
  );
  assert.equal(await deletePiSessionData('fork-native-id'), true);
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
  assert.deepEqual(await readPiAuthStatus(agentDir), { authenticated: true, method: 'oauth' });
});
