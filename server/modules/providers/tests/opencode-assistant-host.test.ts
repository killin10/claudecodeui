import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
  registerAssistantProviderHooks({
    requiredTools: () => ['create_task', 'list_tasks', 'get_task', 'reply_to_task', 'read_artifact'],
  });
  const { prepareAssistantHost } = await import('../list/opencode/assistant-host.provider.js');
  const url = 'http://127.0.0.1:' + (process.env.SERVER_PORT || '3001') + '/api/personal-agent-mcp';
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
