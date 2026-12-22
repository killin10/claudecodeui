import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  getConnection,
  initializeDatabase,
  rozDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import {
  registerRozProviderHooks,
  resolveActiveRozContext,
} from '@/modules/providers/services/roz-mcp-bridge.service.js';
import { createProviderRuntimeService, registerRuntimeRunInterceptor } from '@/modules/providers/services/provider-runtime.service.js';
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

function createService(
  providers: IProvider[],
  overrides: NonNullable<Parameters<typeof createProviderRuntimeService>[0]> = {},
) {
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
    ...overrides,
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

test('fails closed on Roz sessions and workspaces when Roz runtime hooks are unregistered', { concurrency: false }, async (t) => {
  const prevDb = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'provider-runtime-fail-closed-'));
  const ordinaryDir = path.join(root, 'ordinary-project');
  const rozWorkspaceDir = path.join(root, 'roz-workspaces', 'owner');
  await mkdir(ordinaryDir, { recursive: true });
  await mkdir(rozWorkspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  await initializeDatabase();
  registerRozProviderHooks(null);

  t.after(async () => {
    registerRozProviderHooks(null);
    closeConnection();
    if (prevDb === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDb;
    }
    await rm(root, { recursive: true, force: true });
  });

  const ownerId = Number(userDb.createUser('fail-closed-owner', 'hash').id);
  const rozSessionId = sessionsDb.createSession('pa-session-locked', 'claude', rozWorkspaceDir, 'Assistant');
  rozDb.ensureWorkspace(ownerId, rozWorkspaceDir);
  getConnection()
    .prepare(
      `INSERT INTO roz_sessions (id, owner, task_id, generation, is_current, provider, model, permission_mode, effort, directory, cwd, session_id, report_token)
       VALUES ('agent-sess-locked', ?, NULL, 1, 1, 'claude', '', 'default', '', ?, ?, ?, '')`,
    )
    .run(ownerId, rozWorkspaceDir, rozWorkspaceDir, rozSessionId);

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
    assert.equal(appError.code, 'ROZ_SESSION_LOCKED');
    assert.equal(appError.statusCode, 403);
    return true;
  };

  // Unregistered runtime interceptor must fail closed for a Roz workspace or session.
  await assert.rejects(
    service.run('claude', 'blocked-by-workspace', { projectPath: rozWorkspaceDir }, writer),
    isLockedError,
  );
  await assert.rejects(
    service.run('claude', 'blocked-by-session', { sessionId: rozSessionId, projectPath: ordinaryDir }, writer),
    isLockedError,
  );
  assert.deepEqual(rawRuns, [], 'raw provider.runtime.run must never execute for an unregistered assistant target');

  // Unregistered resolveActiveRozContext must also fail closed for a Roz workspace or session.
  assert.throws(() => resolveActiveRozContext(rozWorkspaceDir, null), isLockedError);
  assert.throws(() => resolveActiveRozContext(ordinaryDir, rozSessionId), isLockedError);

  // Ordinary sessions and workspaces continue working seamlessly.
  assert.equal(resolveActiveRozContext(ordinaryDir, 'ordinary-session'), null);
  assert.equal(
    await service.run('claude', 'allowed-ordinary', { sessionId: 'ordinary-session', projectPath: ordinaryDir }, writer),
    'raw-complete',
  );
  assert.deepEqual(rawRuns, ['allowed-ordinary']);
});

test('intercepted Roz runs keep their hold until the interceptor settles', async (t) => {
  let releaseRun!: () => void;
  const intercepted = new Promise<void>(resolve => { releaseRun = resolve; });
  t.after(registerRuntimeRunInterceptor(() => intercepted));
  let holds = 0;
  const service = createService([createProvider('pi', createRuntime())], {
    holdKeepAwake() {
      holds++;
      return () => { holds--; };
    },
  });
  const run = service.run('pi', 'intercepted', {}, { send() {} });
  await Promise.resolve();
  assert.equal(holds, 1);
  releaseRun();
  await run;
  assert.equal(holds, 0);
});

test('holds the computer awake for exactly as long as each run is in progress', async () => {
  const events: string[] = [];
  let holdCount = 0;
  const holdKeepAwake = () => {
    const hold = ++holdCount;
    events.push(`hold ${hold}`);
    return () => {
      events.push(`release ${hold}`);
    };
  };
  let finishRun: (value: unknown) => void = () => undefined;
  const runtime = createRuntime({
    run(command) {
      events.push(`run ${command}`);
      if (command === 'fails') {
        return Promise.reject(new Error('CLI exited with code 1'));
      }
      if (command === 'throws') {
        throw new Error('spawn failed');
      }
      return new Promise((resolve) => {
        finishRun = resolve;
      });
    },
  });
  const service = createService([createProvider('claude', runtime)], { holdKeepAwake });
  const writer = { send() {} };

  const pending = service.run('claude', 'long', {}, writer);
  await Promise.resolve();
  assert.deepEqual(events, ['hold 1', 'run long']);

  finishRun('complete');
  assert.equal(await pending, 'complete');
  assert.deepEqual(events, ['hold 1', 'run long', 'release 1']);

  // Failed runs (the promise rejects, or the runtime throws before returning
  // one) release their hold as well.
  await assert.rejects(service.getRunner('claude')('fails', {}, writer), /code 1/);
  await assert.rejects(service.run('claude', 'throws', {}, writer), /spawn failed/);
  assert.deepEqual(events.slice(3), ['hold 2', 'run fails', 'release 2', 'hold 3', 'run throws', 'release 3']);
});
