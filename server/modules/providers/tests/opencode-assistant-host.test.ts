import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('OpenCode main host accepts additional MCP tools and rejects a missing required capability', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-host-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  const { closeConnection, initializeDatabase } = await import('@/modules/database/index.js');
  const { registerAssistantProviderHooks } = await import('@/modules/providers/index.js');
  t.after(async () => { registerAssistantProviderHooks(null); closeConnection(); await rm(root, { recursive: true, force: true }); });
  await initializeDatabase();
  const url = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
  registerAssistantProviderHooks({
    getMcpEndpointUrl: () => url,
    requiredTools: () => ['create_task', 'list_tasks', 'get_task', 'reply_to_task', 'read_artifact'],
  });
  const { prepareAssistantHost } = await import('../list/opencode/assistant-host.provider.js');
  const client = {
    session: { instructions: { entry: { put: async () => {} } } },
    config: { get: async () => [{ type: 'document', info: { mcp: { servers: { assistant: { type: 'remote', url } } } } }] },
  } as unknown as Parameters<typeof prepareAssistantHost>[0];
  const names = ['create_task', 'list_tasks', 'get_task', 'reply_to_task', 'read_artifact', 'delete_task', 'future_tool'];
  t.mock.method(globalThis, 'fetch', async () => Response.json({ result: { tools: names.map(name => ({ name })) } }));
  const probe = () => prepareAssistantHost(client, root, 'main', { owner: 1, task: '', capability: 'test' }, new AbortController().signal);
  await probe();
  names[0] = 'unrelated_tool';
  await assert.rejects(probe, /task tools/);
});

test('OpenCode main host uses the registered in-process MCP handler without HTTP loopback', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-host-inproc-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  const { closeConnection, initializeDatabase } = await import('@/modules/database/index.js');
  const { registerAssistantProviderHooks } = await import('@/modules/providers/index.js');
  t.after(async () => {
    registerAssistantProviderHooks(null);
    closeConnection();
    await rm(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  const { prepareAssistantHost } = await import('../list/opencode/assistant-host.provider.js');
  const url = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
  const client = {
    session: { instructions: { entry: { put: async () => {} } } },
    config: { get: async () => [{ type: 'document', info: { mcp: { servers: { assistant: { type: 'remote', url } } } } }] },
  } as unknown as Parameters<typeof prepareAssistantHost>[0];
  let fetchCalled = false;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalled = true;
    throw new Error('fetch should not be called when in-process handler is registered');
  });
  registerAssistantProviderHooks({
    getMcpEndpointUrl: () => url,
    handleMcp: async () => ({
      status: 200,
      payload: {
        result: {
          tools: ['create_task', 'list_tasks', 'get_task', 'reply_to_task', 'read_artifact'].map((name) => ({ name })),
        },
      },
    }),
  });
  await prepareAssistantHost(client, root, 'main', { owner: 1, task: '', capability: 'test' }, new AbortController().signal);
  assert.equal(fetchCalled, false);
});

test('relocateAssistantThread returns false for unsupported providers instead of falling into OpenCode', async () => {
  const { relocateAssistantThread } = await import('@/modules/providers/index.js');
  assert.equal(await relocateAssistantThread('antigravity', 'thread-1', '/tmp/next'), false);
  assert.equal(await relocateAssistantThread('claude', 'thread-1', '/tmp/next'), false);
  assert.equal(await relocateAssistantThread('antigravity', '', '/tmp/next'), true);
});

test('acquireSharedOpenCodeServer honors an aborted signal without spawning', async () => {
  const { acquireSharedOpenCodeServer } = await import('../list/opencode/opencode-server.provider.js');
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(() => acquireSharedOpenCodeServer(controller.signal), /cancelled/);
});

test('maintainOpenCodeBackgroundHost(false, true) immediately disposes a starting shared host without idling 2s', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'cloudcli-opencode-shutdown-'));
  const pidFile = path.join(dir, 'opencode.pid');
  const binPath = path.join(dir, 'opencode');
  await writeFile(
    binPath,
    `#!${process.execPath}\nconst fs = require('node:fs');\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 30000);\n`,
  );
  await chmod(binPath, 0o755);

  const prevPath = process.env.PATH;
  const prevScenario = process.env.FAKE_OPENCODE_SCENARIO;
  process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ''}`;
  process.env.FAKE_OPENCODE_SCENARIO = `shutdown-race-${Date.now()}`;
  let spawnedPid: number | undefined;

  t.after(async () => {
    const { maintainOpenCodeBackgroundHost } = await import('../list/opencode/opencode-server.provider.js');
    maintainOpenCodeBackgroundHost(false, true);
    if (spawnedPid) {
      try { process.kill(spawnedPid, 'SIGKILL'); } catch { /* already exited */ }
    }
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevScenario === undefined) delete process.env.FAKE_OPENCODE_SCENARIO;
    else process.env.FAKE_OPENCODE_SCENARIO = prevScenario;
    await rm(dir, { recursive: true, force: true });
  });

  const { maintainOpenCodeBackgroundHost } = await import('../list/opencode/opencode-server.provider.js');
  maintainOpenCodeBackgroundHost(true);

  // Wait until the fake opencode server has actually spawned and is still in awaitReady().
  for (let i = 0; i < 100; i++) {
    const raw = await readFile(pidFile, 'utf8').catch(() => '');
    if (raw.trim()) {
      spawnedPid = Number(raw.trim());
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(spawnedPid && Number.isInteger(spawnedPid), 'fake opencode server should have spawned');

  const shutdownAt = Date.now();
  maintainOpenCodeBackgroundHost(false, true);

  let exited = false;
  for (let i = 0; i < 60; i++) {
    try {
      process.kill(spawnedPid, 0);
    } catch {
      exited = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const elapsedMs = Date.now() - shutdownAt;
  assert.equal(exited, true, 'starting shared host should be killed immediately on shutdown');
  assert.ok(elapsedMs < 1200, `Expected immediate disposal without 2s idle timer, took ${elapsedMs}ms`);
});

test('OpenCode task host keys background report instructions by appSessionId when supplied', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-host-report-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  const { closeConnection, initializeDatabase } = await import('@/modules/database/index.js');
  const { registerAssistantProviderHooks } = await import('@/modules/providers/index.js');
  t.after(async () => {
    registerAssistantProviderHooks(null);
    closeConnection();
    await rm(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  const { prepareAssistantHost } = await import('../list/opencode/assistant-host.provider.js');
  const url = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
  const client = {
    session: { instructions: { entry: { put: async () => {} } } },
    config: { get: async () => [{ type: 'document', info: { mcp: { servers: { assistant: { type: 'remote', url } } } } }] },
  } as unknown as Parameters<typeof prepareAssistantHost>[0];
  const recordedSessions: string[] = [];
  registerAssistantProviderHooks({
    getMcpEndpointUrl: () => url,
    handleMcp: async () => ({
      status: 200,
      payload: {
        result: {
          tools: ['notify_user', 'ask_user', 'deliver_result'].map((name) => ({ name })),
        },
      },
    }),
    backgroundReportInstructions: async (session) => {
      recordedSessions.push(session);
      return 'report';
    },
  });
  await prepareAssistantHost(
    client,
    root,
    'ses_native_123',
    { owner: 1, task: 'task-1', capability: 'a'.repeat(64) },
    new AbortController().signal,
    'app-session-uuid-1',
  );
  assert.deepEqual(recordedSessions, ['app-session-uuid-1']);
});

test('codexPermissions and OpenCodePermissionGateway reject cross-user or cross-session decisions', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-perms-owner-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  const { closeConnection, getConnection, initializeDatabase } = await import('@/modules/database/index.js');
  t.after(async () => {
    closeConnection();
    await rm(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  const ownerId = Number(
    getConnection().prepare("INSERT INTO users(username, password_hash) VALUES ('perm-owner', 'unused')").run().lastInsertRowid,
  );
  const otherId = ownerId + 1;
  const { codexPermissions, CodexRunPermissions } = await import('../list/codex/codex-permissions.provider.js');
  const { OpenCodePermissionGateway, resolveOpenCodePrompt } = await import('../list/opencode/opencode-permissions.provider.js');

  // Codex: owner owns request; another user or wrong session must be ignored, owner succeeds.
  const codexReplies: unknown[] = [];
  const fakeConnection = {
    respond: (_id: unknown, result: unknown) => codexReplies.push(result),
    rejectRequest: () => {},
  };
  const codexSent: Array<{ requestId?: string; kind?: string }> = [];
  const codexPerms = new CodexRunPermissions(
    fakeConnection as never,
    { userId: ownerId, send: (msg) => codexSent.push(msg as { requestId?: string; kind?: string }) },
    () => 'codex-session-1',
    'default',
  );
  codexPerms.handle(7, 'item/commandExecution/requestApproval', { threadId: 't1', command: 'echo hi' });
  const codexRequestId = codexSent.find((m) => m.kind === 'permission_request')?.requestId;
  assert.ok(codexRequestId);

  codexPermissions.resolve(codexRequestId, { allow: true, userId: otherId });
  codexPermissions.resolve(codexRequestId, { allow: true, userId: ownerId, sessionId: 'other-session' });
  assert.equal(codexReplies.length, 0);

  codexPermissions.resolve(codexRequestId, { allow: true, userId: ownerId, sessionId: 'codex-session-1' });
  assert.equal(codexReplies.length, 1);

  // OpenCode: owner owns prompt; another user or wrong session must be ignored, owner succeeds.
  const opencodeReplies: unknown[] = [];
  const gateway = new OpenCodePermissionGateway(
    {
      client: {
        permission: {
          reply: async (payload: unknown) => {
            opencodeReplies.push(payload);
          },
        },
      } as never,
      providerSessionId: 'ses_1',
      abortController: new AbortController(),
      aborted: false,
    },
    {
      appSessionId: 'oc-session-1',
      userId: ownerId,
      directory: '/tmp',
      permissionMode: 'default',
      sessionSummary: 'test',
      sessionId: () => 'oc-session-1',
      projectId: () => 'proj-1',
      stopped: () => false,
      send: () => {},
      fail: () => {},
      notify: () => {},
    },
  );
  gateway.handlePermissionAsked({
    id: 'perm_owner_test_1',
    sessionID: 'ses_1',
    action: 'bash',
    resources: ['echo hi'],
    metadata: {},
  } as never);

  resolveOpenCodePrompt('perm_owner_test_1', { allow: true, userId: otherId });
  resolveOpenCodePrompt('perm_owner_test_1', { allow: true, userId: ownerId, sessionId: 'other-session' });
  assert.equal(opencodeReplies.length, 0);

  resolveOpenCodePrompt('perm_owner_test_1', { allow: true, userId: ownerId, sessionId: 'oc-session-1' });
  assert.equal(opencodeReplies.length, 1);
  gateway.close();
});

test('OpenCode main host splits assistant.context into instruction entries, removes empty keys, and falls back when oversized', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-host-context-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  const { closeConnection, initializeDatabase } = await import('@/modules/database/index.js');
  const { registerAssistantProviderHooks } = await import('@/modules/providers/index.js');
  t.after(async () => {
    registerAssistantProviderHooks(null);
    closeConnection();
    await rm(root, { recursive: true, force: true });
  });
  await initializeDatabase();
  const { prepareAssistantHost } = await import('../list/opencode/assistant-host.provider.js');
  const url = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
  const puts: Array<{ key: string; value: unknown }> = [];
  const removes: string[] = [];
  const client = {
    session: {
      instructions: {
        entry: {
          put: async (payload: { key: string; value: unknown }) => {
            puts.push({ key: payload.key, value: payload.value });
          },
          remove: async (payload: { key: string }) => {
            removes.push(payload.key);
          },
        },
      },
    },
    config: { get: async () => [{ type: 'document', info: { mcp: { servers: { assistant: { type: 'remote', url } } } } }] },
  } as unknown as Parameters<typeof prepareAssistantHost>[0];
  registerAssistantProviderHooks({
    getMcpEndpointUrl: () => url,
    handleMcp: async () => ({
      status: 200,
      payload: {
        result: {
          tools: ['create_task', 'list_tasks', 'get_task', 'reply_to_task', 'read_artifact'].map((name) => ({ name })),
        },
      },
    }),
  });

  // Turn 1: full context with profile, taskUpdates, and quotedEvent.
  const injected1 = await prepareAssistantHost(
    client,
    root,
    'ses_ctx',
    {
      owner: 1,
      task: '',
      capability: 'test',
      context: JSON.stringify({
        interactive: true,
        instructions: 'Be concise',
        profile: '',
        memory: 'Likes tables',
        taskUpdates: { recent: [{ taskId: 't1', body: 'done' }] },
        quotedEvent: { taskId: 't1', body: 'done' },
        request: '我有哪些未读的私聊消息？',
      }),
    },
    new AbortController().signal,
  );
  assert.equal(injected1, true);
  assert.deepEqual(
    puts.filter((p) => p.key !== 'cloudcli-assistant'),
    [
      { key: 'cloudcli-assistant-profile', value: { instructions: 'Be concise', memory: 'Likes tables' } },
      { key: 'cloudcli-assistant-context', value: { taskUpdates: { recent: [{ taskId: 't1', body: 'done' }] } } },
      { key: 'cloudcli-assistant-quote', value: { taskId: 't1', body: 'done' } },
    ],
  );
  assert.deepEqual(removes, []);

  // Turn 2: profile cleared and no quotedEvent -> both keys are removed while injection still succeeds.
  puts.length = 0;
  removes.length = 0;
  const injected2 = await prepareAssistantHost(
    client,
    root,
    'ses_ctx',
    {
      owner: 1,
      task: '',
      capability: 'test',
      context: JSON.stringify({
        interactive: true,
        instructions: '',
        profile: '',
        memory: '',
        request: 'follow-up',
      }),
    },
    new AbortController().signal,
  );
  assert.equal(injected2, true);
  assert.deepEqual(
    puts.filter((p) => p.key !== 'cloudcli-assistant'),
    [],
  );
  assert.deepEqual(removes, [
    'cloudcli-assistant-profile',
    'cloudcli-assistant-context',
    'cloudcli-assistant-quote',
  ]);

  // Turn 3: oversized entry (> 256 KiB) clears context keys and returns false so runtime falls back to prompt text.
  puts.length = 0;
  removes.length = 0;
  const injected3 = await prepareAssistantHost(
    client,
    root,
    'ses_ctx',
    {
      owner: 1,
      task: '',
      capability: 'test',
      context: JSON.stringify({
        interactive: true,
        instructions: '',
        profile: '',
        memory: 'x'.repeat(270_000),
        request: 'too large',
      }),
    },
    new AbortController().signal,
  );
  assert.equal(injected3, false);
  assert.deepEqual(
    puts.filter((p) => p.key !== 'cloudcli-assistant'),
    [],
  );
  assert.deepEqual(removes, [
    'cloudcli-assistant-profile',
    'cloudcli-assistant-context',
    'cloudcli-assistant-quote',
  ]);
});
