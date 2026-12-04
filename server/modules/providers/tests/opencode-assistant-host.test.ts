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
