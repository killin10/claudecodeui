import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('OpenCode main host accepts additional MCP tools and rejects a missing required capability', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-host-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  const { closeConnection, initializeDatabase } = await import('@/modules/database/index.js');
  t.after(async () => { closeConnection(); await rm(root, { recursive: true, force: true }); });
  await initializeDatabase();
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
  const { registerAssistantMcpHandler } = await import('@/modules/providers/index.js');
  t.after(async () => {
    registerAssistantMcpHandler(null);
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
  registerAssistantMcpHandler(async () => ({
    status: 200,
    payload: {
      result: {
        tools: ['create_task', 'list_tasks', 'get_task', 'reply_to_task', 'read_artifact'].map((name) => ({ name })),
      },
    },
  }));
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
