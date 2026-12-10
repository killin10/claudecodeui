import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { createCommandsRouter } from '../commands.routes.js';

/**
 * Stands in for `providerModelsService`. `resolveSessionModel` mirrors the real
 * precedence closely enough for the command handlers: a model recorded for the
 * session wins, otherwise the client's requested model, otherwise the catalog
 * default.
 */
function createModelsService(
  sessionModels: Record<string, string> = {},
  customOptions?: Array<Record<string, unknown>>,
) {
  return {
    getProviderModels: async (_provider: string, directory?: string) => ({
      OPTIONS: customOptions ?? [{ value: directory ? `${directory}/model` : 'default', label: 'Default' }],
      DEFAULT: directory ? `${directory}/model` : 'default',
    }),
    getCurrentActiveModel: async () => ({ model: 'default' }),
    setSessionModel: () => null,
    resolveSessionModel: async (
      provider: string,
      options: { sessionId?: string | null; requestedModel?: string | null } = {},
    ) => {
      const recorded = options.sessionId ? sessionModels[options.sessionId] : undefined;
      const model = recorded || options.requestedModel || 'default';
      return {
        provider,
        sessionId: options.sessionId ?? null,
        model,
        source: model === 'default' ? 'default' : 'session',
      };
    },
    resolveResumeModel: async () => undefined,
  };
}

async function executeCommand(
  commandName: string,
  context: Record<string, unknown>,
  sessionModels: Record<string, string> = {},
  customOptions?: Array<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const router = createCommandsRouter({
    fileSystem: {
      readFile: async () => JSON.stringify({ name: 'claude-code-ui', version: '0.0.0-test' }),
      access: async () => undefined,
    } as unknown as typeof import('node:fs/promises'),
    homeDirectory: () => '/home/test',
    appRoot: '/app',
    models: createModelsService(sessionModels, customOptions) as never,
    runtime: {
      uptime: () => 0,
      memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
      version: 'v22', platform: 'linux', pid: 1,
    },
  });
  const app = express().use(express.json()).use('/api/commands', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/commands/execute`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandName, context }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Record<string, unknown>;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('models command returns models only for the active provider using injected catalog', async () => {
  const result = await executeCommand('/models', { provider: 'codex' });
  const data = result.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data.available as object), ['codex']);
});

test('memory command passes the selected provider to instruction lookup', async () => {
  const result = await executeCommand('/memory', { provider: 'opencode', projectPath: '/project' });
  assert.deepEqual(result.data, { path: '/project/AGENTS.md', exists: true, message: 'Opening AGENTS.md at /project/AGENTS.md' });
});

test('models command uses the active project catalog', async () => {
  const result = await executeCommand('/models', { provider: 'opencode', projectPath: '/project' });
  assert.deepEqual((result.data as { availableModels: string[] }).availableModels, ['/project/model']);
});

test('models command falls back to claude for unsupported providers', async () => {
  const result = await executeCommand('/models', { provider: 'unknown-provider' });
  const data = result.data as { current: { provider: string } };
  assert.equal(data.current.provider, 'claude');
});

test('models command reports the model recorded for the session', async () => {
  const result = await executeCommand(
    '/models',
    { provider: 'claude', sessionId: 'session-1', model: 'sonnet' },
    { 'session-1': 'haiku' },
  );

  const data = result.data as { current: { model: string } };
  assert.equal(data.current.model, 'haiku');
});

test('models command reports the composer model for a chat with no session yet', async () => {
  const result = await executeCommand('/models', { provider: 'claude', model: 'haiku' });

  const data = result.data as { current: { model: string } };
  assert.equal(data.current.model, 'haiku');
});

test('cost and status commands report the same resolved model as /models', async () => {
  const context = { provider: 'claude', sessionId: 'session-1', model: 'sonnet' };
  const sessionModels = { 'session-1': 'haiku' };

  const cost = await executeCommand('/cost', context, sessionModels);
  const status = await executeCommand('/status', context, sessionModels);

  assert.equal((cost.data as { model: string }).model, 'haiku');
  assert.equal((status.data as { model: string }).model, 'haiku');
});

test('models command preserves presetFor on availableOptions when present', async () => {
  const result = await executeCommand(
    '/models',
    { provider: 'antigravity' },
    {},
    [
      { value: 'neon', label: 'Neon', description: 'Family' },
      { value: 'neon-low', label: 'Neon (Low)', presetFor: 'neon' },
    ],
  );
  const data = result.data as { availableOptions: Array<{ value: string; presetFor?: string }> };
  assert.equal(data.availableOptions[0]?.presetFor, undefined);
  assert.equal('presetFor' in data.availableOptions[0], false);
  assert.equal(data.availableOptions[1]?.presetFor, 'neon');
});

test('models command preserves isCliDefault on availableOptions only when true', async () => {
  const result = await executeCommand(
    '/models',
    { provider: 'pi' },
    {},
    [
      { value: 'pi-default', label: 'Pi CLI default', isCliDefault: true },
      { value: 'openai/gpt-5', label: 'GPT-5' },
    ],
  );
  const data = result.data as { availableOptions: Array<{ value: string; isCliDefault?: boolean }> };
  assert.equal(data.availableOptions[0]?.isCliDefault, true);
  assert.equal('isCliDefault' in data.availableOptions[1], false);
});
