import assert from 'node:assert/strict';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { sessionExtensionsDb } from '@/modules/database/index.js';
import { CodexRozHost } from '@/modules/providers/list/codex/codex-roz.provider.js';
import { codexAppServer } from '@/modules/providers/list/codex/codex-app-server.client.js';
import { CodexRpcConnection } from '@/modules/providers/list/codex/codex-rpc.connection.js';
import { codexRuntime } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import type { AnyRecord, ProviderRuntimeContext } from '@/shared/types.js';

function fixture(t: TestContext, script?: (rpc: ReturnType<typeof fakeConnection>) => void, resumed = false) {
  const rpc = fakeConnection(script);
  t.mock.method(sessionExtensionsDb, 'setContextWindowMeta', () => false);
  t.mock.method(codexAppServer, 'connect', async () => rpc as any);
  const messages: AnyRecord[] = [];
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => resumed ? 'native-thread' : null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (raw, sessionId) => new CodexSessionsProvider().normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };
  return { rpc, messages, context, run: (options: AnyRecord = {}, text = 'hello') => codexRuntime.run(text, { sessionId: 'app-session', cwd: process.cwd(), ...options }, { send: message => messages.push(message as AnyRecord) }, context) };
}

function fakeConnection(script?: (rpc: ReturnType<typeof fakeConnection>) => void) {
  let listener: (message: AnyRecord) => void = () => {};
  let closed: (error: Error) => void = () => {};
  const calls: Array<{ method: string; params: AnyRecord }> = [];
  const replies: Array<{ id: unknown; result: AnyRecord }> = [];
  const rpc = {
    calls, replies, closed: false, terminals: [] as AnyRecord[],
    onMessage(fn: typeof listener) { listener = fn; },
    onClose(fn: typeof closed) { closed = fn; },
    emit(method: string, params: AnyRecord, id?: string | number) { listener({ method, params, id }); },
    complete() { rpc.emit('turn/completed', { threadId: 'native-thread', turn: { id: 'turn', status: 'completed' } }); },
    async call(method: string, params: AnyRecord) {
      calls.push({ method, params });
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'native-thread' } };
      if (method === 'config/read') return { config: { model_context_window: 272000 } };
      if (method === 'thread/backgroundTerminals/list') return { data: rpc.terminals, nextCursor: null };
      if (method === 'thread/backgroundTerminals/terminate') { rpc.terminals = []; return { terminated: true }; }
      if (method === 'turn/start') {
        rpc.emit('turn/started', { threadId: 'native-thread', turn: { id: 'turn' } });
        if (script) script(rpc); else rpc.complete();
        return { turn: { id: 'turn' } };
      }
      return {};
    },
    respond(id: unknown, result: AnyRecord) { replies.push({ id, result }); },
    rejectRequest(id: unknown, message: string) { replies.push({ id, result: { error: message } }); },
    async dispose() { rpc.close(); },
    close() { rpc.closed = true; closed(new Error('closed')); },
  };
  return rpc;
}

test('Codex prompt timing checks root and delayed ACK before accepting RPC or delta arrivals', async t => {
  for (const method of ['item/tool/call', 'item/agentMessage/delta', 'item/reasoning/summaryTextDelta', 'none']) {
    const marks: number[] = [];
    let last = 0;
    const { run, context } = fixture(t, rpc => {
      const base = { threadId: 'native-thread', turnId: 'turn' };
      assert.equal(marks.length, 1);
      rpc.emit('item/agentMessage/delta', { ...base, delta: ' ' });
      rpc.emit('item/agentMessage/delta', { ...base, threadId: 'child', delta: 'child' });
      rpc.emit('item/agentMessage/delta', { ...base, turnId: 'prev', delta: 'history' });
      rpc.emit('item/commandExecution/outputDelta', { ...base, delta: 'log' });
      rpc.emit('turn/plan/updated', base);
      if (method !== 'none') rpc.emit(method, { ...base, tool: 'read', callId: 'c', delta: 'a' },
        method === 'item/tool/call' ? 4 : undefined);
      last = performance.now();
      rpc.complete();
    });
    context.promptTiming = { sent: () => marks.push(performance.now()), output: at => marks.push(at!), incomplete() {} };
    await run();
    assert.equal(marks.length, method === 'none' ? 1 : 2);
    if (marks.length === 2) assert.ok(marks[1] >= marks[0] && marks[1] <= last);
  }
});

for (const resumed of [false, true]) {
  const mode = resumed ? 'plan' : 'bypassPermissions';
  test('Codex reviewer uses native ' + mode + ' on ' + (resumed ? 'resume' : 'start'), async t => {
    const host = Reflect.construct(CodexRozHost, [{ owner: 1, task: 'task', role: 'reviewer', capability: '', context: null }]);
    t.mock.method(CodexRozHost, 'forSession', () => host);
    const { run, rpc, messages } = fixture(t, undefined, resumed);
    await run({ permissionMode: mode, unattended: true });
    const start = rpc.calls[0];
    assert.equal(start.method, resumed ? 'thread/resume' : 'thread/start');
    assert.equal(start.params.sandbox, resumed ? 'workspace-write' : 'danger-full-access');
    assert.equal(start.params.approvalPolicy, resumed ? 'on-request' : 'never');
    assert.equal(start.params.config, undefined);
    const turn = rpc.calls.find(call => call.method === 'turn/start')!.params;
    assert.equal(turn.approvalPolicy, start.params.approvalPolicy);
    assert.equal(turn.sandboxPolicy.type, resumed ? 'workspaceWrite' : 'dangerFullAccess');
    assert.equal(turn.collaborationMode.mode, resumed ? 'plan' : 'default');
    assert.ok(!messages.some(message => message.kind === 'permission_request'));
  });

  for (const permissionMode of [undefined, 'default', 'auto', 'unknown', 'acceptEdits', 'bypassPermissions', 'plan']) {
    test(`Codex ${resumed ? 'resumes' : 'starts'} with native permissions ${permissionMode}`, async t => {
      const { run, rpc, messages } = fixture(t, undefined, resumed);
      await run({ permissionMode });
      const start = rpc.calls[0];
      assert.equal(start.method, resumed ? 'thread/resume' : 'thread/start');
      assert.equal(start.params.sandbox, permissionMode === 'bypassPermissions' ? 'danger-full-access' : 'workspace-write');
      assert.equal(start.params.approvalPolicy, permissionMode === 'bypassPermissions' ? 'never' : 'on-request');
      assert.equal(start.params.approvalsReviewer, permissionMode === 'auto' ? 'auto_review' : 'user');
      const turn = rpc.calls.find(call => call.method === 'turn/start')!.params;
      assert.equal(turn.approvalPolicy, start.params.approvalPolicy);
      assert.equal(turn.approvalsReviewer, start.params.approvalsReviewer);
      assert.equal(turn.sandboxPolicy.type, permissionMode === 'bypassPermissions' ? 'dangerFullAccess' : 'workspaceWrite');
      assert.equal(turn.collaborationMode.mode, permissionMode === 'plan' ? 'plan' : 'default');
      assert.ok(messages.some(message => message.kind === 'complete' && message.exitCode === 0));
      assert.equal(rpc.closed, true);
    });
  }
}

for (const text of ['', '  \n\t']) {
  test(`Codex image-only turn ${JSON.stringify(text)}`, async t => {
    const { run, rpc } = fixture(t);
    const imagePath = path.join(process.cwd(), 'public', 'favicon.png');
    await run({ images: [{ path: imagePath, mimeType: 'image/png' }] }, text);
    assert.deepEqual(rpc.calls.find(call => call.method === 'turn/start')!.params.input, [
      { type: 'text', text: 'Please analyze the attached image(s).', text_elements: [] },
      { type: 'localImage', path: imagePath },
    ]);
  });
}

test('a resumed Roz thread uses native approvals and preserves configured tools', async t => {
  const host = Reflect.construct(CodexRozHost, [{ owner: 1, task: 'task', capability: '', context: null }]);
  t.mock.method(CodexRozHost, 'forSession', () => host);
  const { run, rpc, messages } = fixture(t, rpc => {
    rpc.emit('item/commandExecution/requestApproval', { threadId: 'native-thread', command: 'example' }, 12);
  }, true);
  const running = run({ permissionMode: 'default' });
  await new Promise(resolve => setImmediate(resolve));
  const request = messages.find(message => message.kind === 'permission_request')!;
  assert.ok(request);
  assert.equal(rpc.calls[0].params.config, undefined);
  assert.equal(rpc.calls[0].params.environments, undefined);
  assert.equal(rpc.calls[0].params.sandbox, 'workspace-write');
  assert.equal(rpc.calls.find(call => call.method === 'turn/start')!.params.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(rpc.calls.find(call => call.method === 'turn/start')!.params.approvalPolicy, 'on-request');
  codexRuntime.permissions.resolve(request.requestId, { allow: false });
  assert.deepEqual(rpc.replies[0], { id: 12, result: { decision: 'decline' } });
  rpc.complete();
  await running;
});

test('Codex approvals survive reconnect, return the decision, and disappear', async t => {
  const { run, rpc, messages } = fixture(t, rpc => rpc.emit('item/commandExecution/requestApproval', { threadId: 'native-thread', command: 'touch /outside/test' }, 10));
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  const request = messages.find(message => message.kind === 'permission_request')!;
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 1);
  codexRuntime.permissions.resolve(request.requestId, { allow: false });
  assert.deepEqual(rpc.replies[0], { id: 10, result: { decision: 'decline' } });
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 0);
  rpc.complete();
  await running;
});

test('acceptEdits approves edits but still asks about commands; bypass still asks questions', async t => {
  const { run, rpc, messages } = fixture(t, rpc => {
    rpc.emit('item/fileChange/requestApproval', { threadId: 'native-thread' }, 1);
    rpc.emit('item/commandExecution/requestApproval', { threadId: 'native-thread', command: 'deploy' }, 2);
    rpc.complete();
  });
  await run({ permissionMode: 'acceptEdits' });
  assert.deepEqual(rpc.replies[0], { id: 1, result: { decision: 'accept' } });
  assert.ok(messages.some(message => message.kind === 'permission_request' && message.toolName === 'Bash'));
});

test('Codex questions translate answer lists to stable native question ids', async t => {
  const { run, rpc, messages } = fixture(t, rpc => rpc.emit('item/tool/requestUserInput', {
    threadId: 'native-thread', questions: [{ id: 'color', question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: '' }] }],
  }, 'question-id'));
  const running = run({ permissionMode: 'bypassPermissions' });
  await new Promise(resolve => setImmediate(resolve));
  const request = messages.find(message => message.kind === 'permission_request')!;
  assert.equal(request.toolName, 'AskUserQuestion');
  codexRuntime.permissions.resolve(request.requestId, { allow: true, updatedInput: { answers: [['Red']] } });
  assert.deepEqual(rpc.replies[0].result, { answers: { color: { answers: ['Red'] } } });
  rpc.complete();
  await running;
});

test('abort closes the native process and retracts approvals without reporting success', async t => {
  const { run, rpc, messages } = fixture(t, rpc => rpc.emit('item/commandExecution/requestApproval', { threadId: 'native-thread' }, 3));
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await codexRuntime.abort('app-session'), true);
  await running;
  assert.equal(rpc.closed, true);
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 0);
  assert.ok(messages.some(message => message.kind === 'permission_cancelled'));
  assert.ok(!messages.some(message => message.kind === 'complete' && message.exitCode === 0));
});

test('native text deltas reuse one id and context usage uses last rather than cumulative tokens', async t => {
  const { run, messages } = fixture(t, rpc => {
    rpc.emit('item/started', { threadId: 'native-thread', item: { type: 'agentMessage', id: 'answer', text: '' } });
    rpc.emit('item/agentMessage/delta', { threadId: 'native-thread', itemId: 'answer', delta: 'Hello' });
    rpc.emit('item/agentMessage/delta', { threadId: 'native-thread', itemId: 'answer', delta: ' world' });
    rpc.emit('thread/tokenUsage/updated', { threadId: 'native-thread', tokenUsage: { total: { totalTokens: 810000 }, last: { inputTokens: 30000, outputTokens: 1000, totalTokens: 31000 }, modelContextWindow: 1000000 } });
    rpc.complete();
  });
  await run();
  assert.equal(messages.filter(message => message.kind === 'text').at(-1)?.content, 'Hello world');
  assert.equal(new Set(messages.filter(message => message.kind === 'text').map(message => message.id)).size, 1);
  const budget = messages.find(message => message.tokenBudget)?.tokenBudget;
  assert.equal(budget.used, 31000);
  assert.equal(budget.total, 272000);
});

test('background agent keeps parent alive and can be stopped independently', async t => {
  const { run, rpc } = fixture(t, rpc => {
    rpc.emit('item/completed', { threadId: 'native-thread', item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
    rpc.emit('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
    rpc.complete();
  });
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rpc.closed, false);
  assert.equal(codexRuntime.listBackgroundWork()[0].tasks[0].taskId, 'child');
  assert.equal(await codexRuntime.stopBackgroundTask('app-session', 'child'), true);
  assert.ok(rpc.calls.some(call => call.method === 'turn/interrupt' && call.params.threadId === 'child'));
  assert.equal(codexRuntime.listBackgroundWork().length, 0);
  await codexRuntime.abort('app-session');
  await running;
});

test('native Plan uses the shared Build decision to start an implementation turn', async t => {
  let turns = 0;
  const { run, rpc, messages } = fixture(t, rpc => {
    if (turns++ === 0) rpc.emit('item/completed', { threadId: 'native-thread', item: { type: 'plan', id: 'plan', text: 'Change the test file.' } });
    rpc.complete();
  });
  const running = run({ permissionMode: 'plan' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rpc.closed, false);
  const request = messages.find(message => message.kind === 'permission_request' && message.toolName === 'ExitPlanMode')!;
  assert.ok(request);
  codexRuntime.permissions.resolve(request.requestId, { allow: true });
  await running;
  const starts = rpc.calls.filter(call => call.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.equal(starts[1].params.collaborationMode.mode, 'default');
  assert.equal(starts[1].params.input[0].text, 'Implement the plan.');
});

test('a new user turn reuses the owned server while a child is still running', async t => {
  let turns = 0;
  const { run, rpc, messages, context } = fixture(t, rpc => {
    if (turns++ === 0) rpc.emit('item/completed', { threadId: 'native-thread', item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
    rpc.complete();
  });
  const first = run();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(messages.some(message => message.kind === 'complete'));
  assert.equal(rpc.closed, false);
  context.resolveProviderSessionId = () => 'native-thread';
  const nextMessages: AnyRecord[] = [];
  const next = codexRuntime.run('Follow up', { sessionId: 'app-session', permissionMode: 'bypassPermissions' }, { send: message => nextMessages.push(message as AnyRecord) }, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rpc.calls.filter(call => call.method === 'thread/start').length, 1);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/start').length, 2);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/start')[1].params.approvalPolicy, 'never');
  assert.deepEqual(rpc.calls.filter(call => call.method === 'turn/start')[1].params.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.ok(nextMessages.some(message => message.kind === 'complete'));
  assert.equal(codexRuntime.listBackgroundWork()[0].tasks.length, 1);
  const restricted = codexRuntime.run('Use the sandbox again', { sessionId: 'app-session', permissionMode: 'default' }, { send: () => {} }, context);
  await new Promise(resolve => setImmediate(resolve));
  const restrictedTurn = rpc.calls.filter(call => call.method === 'turn/start')[2].params;
  assert.equal(restrictedTurn.approvalPolicy, 'on-request');
  assert.equal(restrictedTurn.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(restrictedTurn.sandboxPolicy.networkAccess, false);
  await codexRuntime.abort('app-session');
  await Promise.all([first, next, restricted]);
});

test('native background commands stay visible after the reply and stop through their native process id', async t => {
  const { run, rpc, messages } = fixture(t, rpc => {
    rpc.terminals = [{ processId: 'process-1', itemId: 'command-1', command: 'sleep 100' }];
    rpc.complete();
  });
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(messages.some(message => message.kind === 'complete'));
  const task = codexRuntime.listBackgroundWork()[0].tasks[0];
  assert.equal(task.taskType, 'command');
  assert.equal(await codexRuntime.stopBackgroundTask('app-session', task.taskId), true);
  assert.ok(rpc.calls.some(call => call.method === 'thread/backgroundTerminals/terminate' && call.params.processId === 'process-1'));
  assert.equal(codexRuntime.listBackgroundWork().length, 0);
  await codexRuntime.abort('app-session');
  await running;
});

test('a settled child releases the server even while reconciliation continues polling', { timeout: 15000 }, async t => {
  const { run, rpc } = fixture(t, rpc => {
    rpc.emit('item/completed', { threadId: 'native-thread', item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
    rpc.complete();
  });
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  rpc.emit('turn/completed', { threadId: 'child', turn: { id: 'child-turn', status: 'completed' } });
  await running;
  assert.equal(rpc.closed, true);
  assert.equal(codexRuntime.listBackgroundWork().length, 0);
});


test('remembering a Codex approval uses its native session-scoped decision', async t => {
  const { run, rpc, messages } = fixture(t, rpc => rpc.emit('item/commandExecution/requestApproval', { threadId: 'native-thread', command: 'npm test', availableDecisions: ['accept', 'acceptForSession', 'decline'] }, 42));
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  const request = messages.find(message => message.kind === 'permission_request')!;
  assert.equal(request.context.approvalPersistence, 'session');
  codexRuntime.permissions.resolve(request.requestId, { allow: true, rememberEntry: 'session' });
  assert.deepEqual(rpc.replies[0], { id: 42, result: { decision: 'acceptForSession' } });
  rpc.complete();
  await running;
});


test('persistent Codex command approval uses only the prefix proposed by the native server', async t => {
  const { run, rpc, messages } = fixture(t, rpc => rpc.emit('item/commandExecution/requestApproval', {
    threadId: 'native-thread', command: 'git status', proposedExecpolicyAmendment: ['git', 'status'],
  }, 43));
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  const request = messages.find(message => message.kind === 'permission_request')!;
  assert.deepEqual(request.context.always, ['["git","status"]']);
  codexRuntime.permissions.resolve(request.requestId, { allow: true, rememberEntry: 'always', updatedInput: { command: 'rm' } });
  assert.deepEqual(rpc.replies[0].result, { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } } });
  rpc.complete();
  await running;
});

for (const withImages of [false, true]) {
  test(`Codex steers the root turn with stable correlation (images=${withImages})`, async t => {
    const { run, rpc, messages } = fixture(t, () => {});
    const running = run();
    await new Promise(resolve => setImmediate(resolve));
    const originalCall = rpc.call.bind(rpc);
    t.mock.method(rpc, 'call', async (method: string, params: AnyRecord) => {
      if (method !== 'turn/steer') return originalCall(method, params);
      rpc.calls.push({ method, params });
      rpc.emit('item/completed', { threadId: 'native-thread', item: {
        type: 'userMessage', id: 'native-user-id', clientId: params.clientUserMessageId, content: params.input,
      } });
      return { turnId: 'turn' };
    });
    // A child turn must never become the steering target.
    rpc.emit('turn/started', { threadId: 'child-thread', turn: { id: 'child-turn' } });
    const options = { messageId: 'request-id', ...(withImages ? { images: [{ path: path.join(process.cwd(), 'public/favicon.png'), mimeType: 'image/png' }] } : {}) };
    assert.equal(await codexRuntime.steer('app-session', 'change course', options), true);
    assert.equal(await codexRuntime.steer('app-session', 'change course', options), true);
    const calls = rpc.calls.filter(call => call.method === 'turn/steer');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].params.threadId, 'native-thread');
    assert.equal(calls[0].params.expectedTurnId, 'turn');
    assert.equal(calls[0].params.clientUserMessageId, 'request-id');
    assert.equal(calls[0].params.model, undefined);
    const echo = messages.find(message => message.steerMessageId === 'request-id');
    assert.equal(echo?.id, 'native-user-id');
    assert.equal(echo?.content, 'change course');
    if (withImages) assert.equal(echo?.images[0].path, path.join(process.cwd(), 'public/favicon.png'));
    rpc.emit('turn/completed', { threadId: 'child-thread', turn: { id: 'child-turn', status: 'completed' } });
    rpc.complete();
    await running;
    assert.equal(await codexRuntime.steer('app-session', 'late', { messageId: 'late-id' }), false);
  });
}

test('Codex only accepts a controlled Roz correction while the same native turn is live', async t => {
  const host = Reflect.construct(CodexRozHost, [{ owner: 1, task: 'task', role: 'executor', capability: '', context: null }]);
  t.mock.method(CodexRozHost, 'forSession', () => host);
  const { run, rpc } = fixture(t, () => {});
  const running = run({ unattended: true });
  await new Promise(resolve => setImmediate(resolve));
  const original = rpc.call.bind(rpc);
  t.mock.method(rpc, 'call', async (method: string, params: AnyRecord) => {
    if (method !== 'turn/steer') return original(method, params);
    if (params.clientUserMessageId === 'late') rpc.complete();
    return { turnId: 'turn' };
  });
  assert.equal(await codexRuntime.steer('app-session', 'direct', { messageId: 'direct' }), false);
  assert.equal(await codexRuntime.steer('app-session', 'reply', { messageId: 'reply', rozReply: true }), true);
  assert.equal(await codexRuntime.steer('app-session', 'late', { messageId: 'late', rozReply: true }), false);
  await running;
});

test('Codex steering only falls back on an explicit inactive-turn rejection', async t => {
  const { run, rpc } = fixture(t, () => {});
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  const originalCall = rpc.call.bind(rpc);
  let failure = Object.assign(new Error('no active turn'), { code: -32600 });
  t.mock.method(rpc, 'call', async (method: string, params: AnyRecord) => {
    if (method === 'turn/steer') throw failure;
    return originalCall(method, params);
  });
  assert.equal(await codexRuntime.steer('app-session', 'late', { messageId: 'late' }), false);
  failure = Object.assign(new Error('connection lost after write'), { code: -1 });
  await assert.rejects(codexRuntime.steer('app-session', 'unknown', { messageId: 'unknown' }), /connection lost/);
  assert.equal(rpc.closed, false);
  rpc.complete();
  await running;
});

test('continueRun isolates turn 2 failures from turn 1 and clears stale approvals and steering cache', async t => {
  let turns = 0;
  const { run, rpc, messages, context } = fixture(t, rpc => {
    turns += 1;
    if (turns === 1) {
      rpc.emit('item/completed', { threadId: 'native-thread', item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
      rpc.emit('item/commandExecution/requestApproval', { threadId: 'child', command: 'echo hi' }, 99);
      rpc.complete();
    } else {
      rpc.emit('turn/completed', { threadId: 'native-thread', turn: { id: 'turn-2', status: 'failed', error: { message: 'turn 2 boom' } } });
    }
  });
  const first = run();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(messages.some(message => message.kind === 'complete' && message.exitCode === 0));
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 1);

  context.resolveProviderSessionId = () => 'native-thread';
  const secondMessages: AnyRecord[] = [];
  const second = codexRuntime.run(
    'Follow up',
    { sessionId: 'app-session', cwd: process.cwd() },
    { send: message => secondMessages.push(message as AnyRecord) },
    context,
  );

  // Turn 1 resolves cleanly when handed off and does not reject with Turn 2's failure.
  await first;
  await assert.rejects(second, /turn 2 boom/);
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 0);
  assert.ok(secondMessages.some(message => message.kind === 'permission_cancelled'));
  assert.ok(secondMessages.some(message => message.kind === 'error' && message.content === 'turn 2 boom'));
  assert.ok(secondMessages.some(message => message.kind === 'complete' && message.exitCode === 1));
  assert.equal(rpc.closed, true);
});

test('starting a new turn recovers cleanly when the previous run is failing and tearing down', async t => {
  let connectCount = 0;
  let releaseDispose!: () => void;
  const disposeGate = new Promise<void>(resolve => { releaseDispose = resolve; });
  const firstRpc = fakeConnection(rpc => {
    rpc.emit('turn/completed', { threadId: 'native-thread', turn: { id: 'turn-1', status: 'failed', error: { message: 'first failed' } } });
  });
  firstRpc.dispose = async () => {
    await disposeGate;
    firstRpc.close();
  };
  const secondRpc = fakeConnection();
  t.mock.method(sessionExtensionsDb, 'setContextWindowMeta', () => false);
  t.mock.method(codexAppServer, 'connect', async () => (++connectCount === 1 ? firstRpc : secondRpc) as any);
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => 'test-model',
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'test-model' }),
    normalizeMessage: (raw, sessionId) => new CodexSessionsProvider().normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
  };

  const first = codexRuntime.run('first', { sessionId: 'app-session', cwd: process.cwd() }, { send: () => {} }, context);
  await new Promise(resolve => setImmediate(resolve));

  const secondMessages: AnyRecord[] = [];
  const second = codexRuntime.run(
    'second',
    { sessionId: 'app-session', cwd: process.cwd() },
    { send: message => secondMessages.push(message as AnyRecord) },
    context,
  );
  releaseDispose();

  await assert.rejects(first, /first failed/);
  await second;
  assert.equal(connectCount, 2);
  assert.ok(secondMessages.some(message => message.kind === 'complete' && message.exitCode === 0));
});

test('untagged steer calls are not cached under undefined or empty messageId', async t => {
  const { run, rpc } = fixture(t, () => {});
  const running = run();
  await new Promise(resolve => setImmediate(resolve));
  const originalCall = rpc.call.bind(rpc);
  t.mock.method(rpc, 'call', async (method: string, params: AnyRecord) => {
    if (method !== 'turn/steer') return originalCall(method, params);
    rpc.calls.push({ method, params });
    return { turnId: 'turn' };
  });

  assert.equal(await codexRuntime.steer('app-session', 'first untagged', {}), true);
  assert.equal(await codexRuntime.steer('app-session', 'second untagged', {}), true);
  assert.equal(await codexRuntime.steer('app-session', 'empty id', { messageId: '' }), true);
  assert.equal(rpc.calls.filter(call => call.method === 'turn/steer').length, 3);

  rpc.complete();
  await running;
});

test('continueRun does not emit unhandledRejection when runHost fails during async prepare()', async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });

  let turns = 0;
  const { run, rpc, context } = fixture(t, rpc => {
    turns += 1;
    if (turns === 1) {
      rpc.emit('item/completed', { threadId: 'native-thread', item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
      rpc.complete();
    }
  });
  const first = run();
  await new Promise(resolve => setImmediate(resolve));

  context.resolveProviderSessionId = () => 'native-thread';
  let releasePrepare!: () => void;
  const prepareGate = new Promise<void>(resolve => { releasePrepare = resolve; });
  context.resolveResumeModel = async () => {
    await prepareGate;
    return 'test-model';
  };

  const second = codexRuntime.run(
    'Follow up while disconnecting',
    { sessionId: 'app-session', cwd: process.cwd() },
    { send: () => {} },
    context,
  );
  // Let continueRun enter await this.prepare(command), then disconnect the host before prepare resolves.
  await new Promise(resolve => setImmediate(resolve));
  rpc.close();
  // Yield across timer/microtask turns before releasing prepare() so an unguarded turn rejection would fire unhandledRejection.
  await new Promise(resolve => setTimeout(resolve, 25));
  releasePrepare();

  await first;
  await assert.rejects(second, /closed/);
  assert.deepEqual(unhandled, []);
});

test('continueRun retracts stale parent approvals while keeping live child-thread approvals answerable', async t => {
  let turns = 0;
  const { run, rpc, messages, context } = fixture(t, rpc => {
    turns += 1;
    if (turns === 1) {
      rpc.emit('item/completed', { threadId: 'native-thread', item: { type: 'collabAgentToolCall', id: 'spawn', tool: 'spawnAgent', receiverThreadIds: ['child'], agentsStates: { child: { status: 'running' } } } });
      rpc.complete();
    }
  });
  const first = run({ permissionMode: 'default' });
  await new Promise(resolve => setImmediate(resolve));

  // Emit a live child-thread approval and a stale parent-thread approval after Turn 1 completed.
  rpc.emit('item/commandExecution/requestApproval', { threadId: 'child', command: 'echo child' }, 101);
  rpc.emit('item/commandExecution/requestApproval', { threadId: 'native-thread', command: 'echo stale-parent' }, 102);
  const childReq = messages.find(m => m.kind === 'permission_request' && m.input?.command === 'echo child')!;
  const parentReq = messages.find(m => m.kind === 'permission_request' && m.input?.command === 'echo stale-parent')!;
  assert.ok(childReq && parentReq);
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 2);

  context.resolveProviderSessionId = () => 'native-thread';
  const secondMessages: AnyRecord[] = [];
  const second = codexRuntime.run(
    'Follow up in acceptEdits mode',
    { sessionId: 'app-session', cwd: process.cwd(), permissionMode: 'acceptEdits' },
    { send: message => secondMessages.push(message as AnyRecord) },
    context,
  );
  await new Promise(resolve => setImmediate(resolve));

  // Parent approval was retracted, while child approval remains pending and answerable over JSON-RPC.
  assert.ok(messages.some(m => m.kind === 'permission_cancelled' && m.requestId === parentReq.requestId));
  assert.ok(!messages.some(m => m.kind === 'permission_cancelled' && m.requestId === childReq.requestId));
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 1);

  codexRuntime.permissions.resolve(childReq.requestId, { allow: true });
  assert.deepEqual(rpc.replies[0], { id: 101, result: { decision: 'accept' } });
  assert.ok(secondMessages.some(m => m.kind === 'permission_resolved' && m.requestId === childReq.requestId));
  assert.equal(codexRuntime.permissions.listPending('app-session').length, 0);

  // Updated permission mode ('acceptEdits') applies to Turn 2 on the reused permissions instance.
  rpc.emit('item/fileChange/requestApproval', { threadId: 'native-thread' }, 103);
  assert.deepEqual(rpc.replies[1], { id: 103, result: { decision: 'accept' } });

  await codexRuntime.abort('app-session');
  await Promise.all([first, second]);
});

test('CodexRpcConnection.dispose completes quickly even when a grandchild inherits stdout/stderr', async () => {
  const script = `
    const { spawn } = require('node:child_process');
    const readline = require('node:readline');
    const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
      stdio: ['ignore', 1, 2],
      detached: true,
    });
    grandchild.unref();
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
      } else if (msg.method === 'test/grandchildPid') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { pid: grandchild.pid } }) + '\\n');
      }
    });
    setTimeout(() => {}, 10000);
  `;

  let grandchildPid: number | undefined;
  const connection = await CodexRpcConnection.open({
    resolveCommand: () => ({ command: process.execPath, args: ['-e', script], env: process.env }),
  });
  try {
    const response = await connection.call('test/grandchildPid', {});
    grandchildPid = response.pid;
    assert.equal(typeof grandchildPid, 'number');

    const startedAt = Date.now();
    await connection.dispose();
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 3000, `Expected dispose() to settle promptly without waiting on grandchild stdio, took ${elapsedMs}ms`);
  } finally {
    if (grandchildPid) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* already exited */ }
    }
  }
});
