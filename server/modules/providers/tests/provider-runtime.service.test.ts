import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  personalAgentDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import {
  registerAssistantProviderHooks,
  resolveActiveAssistantContext,
} from '@/modules/providers/services/assistant-mcp-bridge.service.js';
import { createProviderRuntimeService } from '@/modules/providers/services/provider-runtime.service.js';
import type { IProvider, IProviderRuntime } from '@/shared/interfaces.js';
import type { LLMProvider } from '@/shared/types.js';

function createRuntime(overrides: Partial<IProviderRuntime> = {}): IProviderRuntime {
  return {
    async run() {
      return undefined;
    },
    abort() {
      return false;
    },
    ...overrides,
  };
}

function createProvider(id: LLMProvider, runtime: IProviderRuntime): IProvider {
  return {
    id,
    runtime,
    auth: {
      async getStatus() {
        return {
          provider: id,
          installed: true,
          authenticated: true,
          method: 'test',
          details: {},
        };
      },
    },
    sessions: {
      normalizeMessage(raw: unknown, sessionId: string | null) {
        return [{ kind: 'assistant', content: String(raw), sessionId, provider: id }];
      },
      async fetchHistory() {
        return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
      },
    },
  } as unknown as IProvider;
}

function createService(providers: IProvider[]) {
  const providerMap = new Map(providers.map((provider) => [provider.id, provider]));
  return createProviderRuntimeService({
    listProviders: () => providers,
    resolveProvider(providerName) {
      const provider = providerMap.get(providerName as LLMProvider);
      if (!provider) {
        throw new Error(`Missing provider: ${providerName}`);
      }
      return provider;
    },
    resolveProviderSessionId: (sessionId) => sessionId ? `native-${sessionId}` : null,
    async resolveResumeModel(_provider, _sessionId, requestedModel) {
      return requestedModel?.trim() || undefined;
    },
    async getProviderModels() {
      return {
        OPTIONS: [],
        DEFAULT: 'default-model',
      };
    },
  });
}

test('providerRegistry owns one runtime for every registered provider', () => {
  const providers = providerRegistry.listProviders();

  assert.deepEqual(providers.map((provider) => provider.id), [
    'claude',
    'codex',
    'cursor',
    'opencode',
    'antigravity',
    'pi',
  ]);
  assert.equal(providers.every((provider) => typeof provider.runtime.run === 'function'), true);
  assert.equal(providers.every((provider) => typeof provider.runtime.abort === 'function'), true);
});

test('dispatches runs and aborts through the runtime owned by providerRegistry', async () => {
  const calls: unknown[][] = [];
  const runtime = createRuntime({
    async run(command, options, writer, context) {
      calls.push(['run', command, options, writer]);
      assert.equal(context.resolveProviderSessionId('session-1'), 'native-session-1');
      assert.equal(await context.resolveResumeModel('session-1', 'sonnet'), 'sonnet');
      assert.deepEqual(await context.getProviderModels(), { OPTIONS: [], DEFAULT: 'default-model' });
      assert.equal(context.normalizeMessage('hello', 'session-1')[0]?.provider, 'claude');
      assert.equal(await context.isProviderInstalled(), true);
      return 'complete';
    },
    async abort(sessionId) {
      calls.push(['abort', sessionId]);
      return true;
    },
  });
  const service = createService([createProvider('claude', runtime)]);
  const writer = { send() {} };

  assert.equal(service.hasRuntime('claude'), true);
  assert.equal(service.hasRuntime('unknown'), false);
  assert.equal(await service.getRunner('claude')('hello', { model: 'sonnet' }, writer), 'complete');
  assert.equal(await service.abort('claude', 'session-1'), true);
  assert.deepEqual(calls, [
    ['run', 'hello', { model: 'sonnet' }, writer],
    ['abort', 'session-1'],
  ]);
});

test('routes permission decisions through provider-owned runtime capabilities', () => {
  const decisions: unknown[][] = [];
  const claudeRuntime = createRuntime({
    permissions: {
      resolve(requestId, decision) {
        decisions.push([requestId, decision]);
      },
      listPending(sessionId) {
        return [{ requestId: 'request-1', sessionId }];
      },
    },
  });
  const service = createService([
    createProvider('claude', claudeRuntime),
    createProvider('cursor', createRuntime()),
  ]);
  const decision = { allow: true, message: 'approved' };

  service.resolveToolApproval('request-1', decision);

  assert.deepEqual(decisions, [['request-1', decision]]);
  assert.deepEqual(service.getPendingApprovalsForSession('session-1'), [
    { requestId: 'request-1', sessionId: 'session-1' },
  ]);
});

test('fails closed on Personal Agent sessions and workspaces when Personal Agent runtime hooks are unregistered', { concurrency: false }, async (t) => {
  const prevDb = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'provider-runtime-fail-closed-'));
  const ordinaryDir = path.join(root, 'ordinary-project');
  const assistantWorkspaceDir = path.join(root, 'assistant-workspaces', 'owner');
  await mkdir(ordinaryDir, { recursive: true });
  await mkdir(assistantWorkspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  registerAssistantProviderHooks(null);

  t.after(async () => {
    registerAssistantProviderHooks(null);
    closeConnection();
    if (prevDb === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDb;
    }
    await rm(root, { recursive: true, force: true });
  });

  const ownerId = Number(userDb.createUser('fail-closed-owner', 'hash').id);
  const assistantSessionId = sessionsDb.createSession('pa-session-locked', 'claude', assistantWorkspaceDir, 'Assistant');
  personalAgentDb.ensureWorkspace(ownerId, assistantWorkspaceDir);
  getConnection()
    .prepare(
      `INSERT INTO agent_sessions (id, owner, task_id, generation, is_current, provider, model, permission_mode, effort, directory, cwd, session_id, report_token)
       VALUES ('agent-sess-locked', ?, NULL, 1, 1, 'claude', '', 'default', '', ?, ?, ?, '')`,
    )
    .run(ownerId, assistantWorkspaceDir, assistantWorkspaceDir, assistantSessionId);

  const rawRuns: string[] = [];
  const runtime = createRuntime({
    async run(command) {
      rawRuns.push(command);
      return 'raw-complete';
    },
  });
  const service = createService([createProvider('claude', runtime)]);
  const writer = { send() {} };

  const isLockedError = (error: unknown): boolean => {
    const appError = error as { code?: string; statusCode?: number };
    assert.equal(appError.code, 'ASSISTANT_SESSION_LOCKED');
    assert.equal(appError.statusCode, 403);
    return true;
  };

  // Unregistered runtime interceptor must fail closed for assistant workspace or assistant session.
  await assert.rejects(
    service.run('claude', 'blocked-by-workspace', { projectPath: assistantWorkspaceDir }, writer),
    isLockedError,
  );
  await assert.rejects(
    service.run('claude', 'blocked-by-session', { sessionId: assistantSessionId, projectPath: ordinaryDir }, writer),
    isLockedError,
  );
  assert.deepEqual(rawRuns, [], 'raw provider.runtime.run must never execute for an unregistered assistant target');

  // Unregistered resolveActiveAssistantContext must also fail closed for assistant workspace or session.
  assert.throws(() => resolveActiveAssistantContext(assistantWorkspaceDir, null), isLockedError);
  assert.throws(() => resolveActiveAssistantContext(ordinaryDir, assistantSessionId), isLockedError);

  // Ordinary sessions and workspaces continue working seamlessly.
  assert.equal(resolveActiveAssistantContext(ordinaryDir, 'ordinary-session'), null);
  assert.equal(
    await service.run('claude', 'allowed-ordinary', { sessionId: 'ordinary-session', projectPath: ordinaryDir }, writer),
    'raw-complete',
  );
  assert.deepEqual(rawRuns, ['allowed-ordinary']);
});
