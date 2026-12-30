import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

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
} from '@/modules/database/index.js';
import {
  registerDesktopNotificationClient,
  unregisterDesktopNotificationClient,
} from '@/modules/notifications/index.js';
import { registerRozRuntime } from '@/modules/roz/index.js';
import { AcpClient } from '@/modules/providers/acp/acp-client.js';
import { AcpPermissions } from '@/modules/providers/acp/acp-permissions.js';
import { AcpRuntime, clearAcpSessionCostUsd, getAcpSessionCostUsd } from '@/modules/providers/acp/acp-runtime.js';
import { AcpTranscript } from '@/modules/providers/acp/acp-transcript.js';
import { getAntigravityMcpFingerprint } from '@/modules/providers/list/antigravity/antigravity-mcp.provider.js';
import { antigravityProvider } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import { bindAntigravityRozTurn } from '@/modules/providers/list/antigravity/antigravity-roz.provider.js';
import {
  ANTIGRAVITY_DEFAULT_MODEL_ID,
  ANTIGRAVITY_EFFORT_CONFIG_ID,
  antigravityApprovalArgs,
  mapAntigravityPermissionMode,
} from '@/modules/providers/list/antigravity/antigravity-cli.js';
import { CodexRunPermissions } from '@/modules/providers/list/codex/codex-permissions.provider.js';
import { OpenCodePermissionGateway } from '@/modules/providers/list/opencode/opencode-permissions.provider.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { callRozMcp, registerRozProviderHooks } from '@/modules/providers/services/roz-mcp-bridge.service.js';
import { createSubmissionResult } from '@/modules/session-control/index.js';
import { dispatchIdentity } from '@/shared/index.js';
import type { NormalizedMessage, SessionSubmission } from '@/shared/types.js';

const script = fileURLToPath(new URL('./fixtures/acp-agent.ts', import.meta.url));
const loader = import.meta.resolve('tsx/esm');
const agentArgs = ['--import', loader, script];

// The peer runs in a temporary cwd, not beside npm test's relative tsconfig.
const tsconfig = process.env.TSX_TSCONFIG_PATH;
if (tsconfig) {
  process.env.TSX_TSCONFIG_PATH = path.resolve(tsconfig);
  test.after(() => { process.env.TSX_TSCONFIG_PATH = tsconfig; });
}

function fixture(
  t: TestContext,
  mode = '',
  previousId: string | null = null,
  extraRuntimeOptions: Partial<ConstructorParameters<typeof AcpRuntime>[0]> = {},
) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'acp-fixture-'));
  const launch = (permissionMode?: string) => ({ executable: process.execPath, args: [...agentArgs, mode, ...antigravityApprovalArgs(permissionMode)] });
  const transcript = new Map<string, NormalizedMessage>();
  const frames: NormalizedMessage[] = [];
  const visibleHistory: Array<string | undefined> = [];
  const usage: Array<[string, number, number]> = [];
  const runtime = new AcpRuntime({
    provider: 'antigravity',
    launch,
    save: row => transcript.set(row.id, row),
    saveUsage: (id, used, total) => usage.push([id, used, total]),
    defaultModelId: ANTIGRAVITY_DEFAULT_MODEL_ID,
    effortConfigId: ANTIGRAVITY_EFFORT_CONFIG_ID,
    mapPermissionMode: mapAntigravityPermissionMode,
    bindTurn: () => mode.startsWith('assistant-') ? {
      mcpServers: [{ type: 'http', name: 'cloudcli_roz', url: 'http://127.0.0.1', headers: [{ name: 'Authorization', value: 'Bearer fixture-turn' }] }],
      promptPrefix: [{ type: 'text', text: 'role instructions\nfresh context' }], request: 'Original user request',
    } : undefined,
    ...extraRuntimeOptions,
  });
  const sessionId = 'app-id';
  const options = { projectPath: cwd, sessionId };
  let nativeId = previousId;
  const context = { resolveProviderSessionId: () => nativeId };
  let announce!: (id: string) => void;
  const permission = new Promise<string>(resolve => { announce = resolve; });
  const writer = {
    userId: 1, setSessionId: (id: string) => { nativeId = id; },
    send: (frame: unknown) => {
      const row = frame as NormalizedMessage;
      if (row.kind === 'complete') assert.equal(runtime.isBusy(sessionId), false, 'completion releases the next turn');
      frames.push(row);
      if (row.kind === 'text' || row.kind === 'thinking') visibleHistory.push(transcript.get(row.id)?.content);
      if (row.requestId && row.kind === 'permission_request') announce(row.requestId);
    },
  };
  const run = (selection = {}) => runtime.run('Test edit', { ...options, ...selection }, writer, context);
  t.after(async () => {
    await runtime.closeAll();
    rmSync(cwd, { recursive: true, force: true });
  });
  return { cwd, frames, run, usage, transcript, visibleHistory, runtime, sessionId, permission, writer, context,
    clearNative: () => { nativeId = null; },
    pids: () => readFileSync(path.join(cwd, 'pids'), 'utf8').trim().split('\n').map(Number),
    requests: () => readFileSync(path.join(cwd, 'requests'), 'utf8').trim().split('\n') };
}

test('ACP prompt timing excludes load replay, usage, wrong sessions and tool progress', async t => {
  for (const mode of ['warm-timing', 'warm-timing-empty']) {
    const f = fixture(t, mode, 'native-fixture-id');
    const marks: string[] = [];
    Object.assign(f.context, { promptTiming: {
      sent: () => marks.push('sent'), output: () => marks.push('first'), incomplete() {},
    } });
    await f.run();
    assert.deepEqual(marks, mode === 'warm-timing' ? ['sent', 'first'] : ['sent']);
  }
});

function exited(pid: number) {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

async function waitFor(check: () => boolean) {
  for (let n = 0; n < 200 && !check(); n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(check());
}

test('warm ACP routes only live prompts to fresh writers and rejects stray idle permissions', async t => {
  const f = fixture(t, 'warm-idle');
  const done = dispatchIdentity.run('first-turn', () => f.run());
  const id = await f.permission;
  f.runtime.permissions.resolve(id, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  const first = f.frames.length;
  const stray = path.join(f.cwd, 'stray');
  await waitFor(() => existsSync(stray));
  assert.equal(readFileSync(stray, 'utf8'), 'cancelled');
  assert.deepEqual(f.runtime.permissions.listPending(f.sessionId), []);
  const second: NormalizedMessage[] = [];
  const identities = new Set<string | undefined>();
  await dispatchIdentity.run('second-turn', () => f.runtime.run('next', { sessionId: f.sessionId, projectPath: f.cwd }, {
    ...f.writer, send(frame) {
      const row = frame as NormalizedMessage;
      identities.add(dispatchIdentity.getStore());
      second.push(row);
      if (row.kind === 'permission_request') {
        assert.notEqual(row.requestId, id);
        f.runtime.permissions.resolve(row.requestId!, { sessionId: f.sessionId, userId: 1, allow: true });
      }
    },
  }, f.context));
  assert.deepEqual([...identities], ['second-turn']);
  assert.equal(f.frames.length, first);
  assert.equal(second.at(-1)?.success, true);
  assert.ok(existsSync(path.join(f.cwd, 'note')));
  assert.doesNotMatch(JSON.stringify([...f.transcript.values()]), /late text/);
  assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/prompt', 'session/prompt']);
  assert.equal(f.pids().length, 1);
});

const bypass = { permissionMode: 'bypassPermissions' };

test('Antigravity never launches agy models during default-effort validation', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const calls = path.join(f.cwd, 'commands');
  writeFileSync(path.join(f.cwd, 'agy'), `#!/bin/sh
echo "$1" >> "${calls}"
[ "$1" = acp ] || exit 1
exec "${process.execPath}" --import "${loader}" "${script}" warm-empty
`, { mode: 0o755 });
  const previous = process.env.PATH;
  const previousDb = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  t.after(() => {
    process.env.PATH = previous;
    closeConnection();
    if (previousDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previousDb;
  });
  await initializeDatabase();
  process.env.PATH = f.cwd + path.delimiter + previous;
  await assert.rejects(antigravityProvider.runtime.run('Test', {
    ...bypass, sessionId: f.sessionId, projectPath: f.cwd, model: 'gemini-4-neon', effort: 'default',
  }, f.writer, {
    ...f.context,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => assert.fail('unexpected catalog lookup'),
    normalizeMessage: () => [],
    isProviderInstalled: async () => true,
  }), /model catalog.*retry/i);
  assert.equal(readFileSync(calls, 'utf8'), 'acp\n');
  assert.deepEqual(f.requests(), ['initialize', 'session/new']);
});

test('an empty ACP catalog fails before dispatch, evicts the child and recovers only on manual retry', async t => {
  const f = fixture(t, 'warm-empty', null, { bindTurn: () => pinnedTurn });
  const options = { ...bypass, model: 'gemini-4-neon', effort: 'high' };
  await assert.rejects(f.run(options), /model catalog.*retry/i);
  assert.deepEqual(f.requests(), ['initialize', 'session/new']);
  assert.deepEqual(f.pids().map(exited), [true]);
  assert.equal(f.transcript.size, 0);
  assert.doesNotMatch(f.frames.find(row => row.kind === 'error')!.content!, /Unknown model ID/i);

  await f.run(options);
  assert.deepEqual(f.pids().map(exited), [true, false]);
  assert.deepEqual(f.requests().slice(2), ['initialize', 'session/load', 'session/set_model', 'session/set_mode', 'session/prompt']);
  assert.equal(readFileSync(path.join(f.cwd, 'model-updates'), 'utf8'), 'gemini-4-neon-high\n');
});

test('a missing model catalog on load never uses an old selection or parks a broken client', async t => {
  const f = fixture(t, 'warm-missing', 'native-fixture-id');
  await assert.rejects(f.run({ ...bypass, model: 'model-high' }), /model catalog.*retry/i);
  assert.deepEqual(f.requests(), ['initialize', 'session/load']);
  assert.deepEqual(f.pids().map(exited), [true]);
});

test('a catalog lost while applying effort cannot leave a configured client in the warm pool', async t => {
  const f = fixture(t, 'warm-drop-catalog');
  await assert.rejects(f.run({ ...bypass, model: 'model-high', effort: 'high' }), /model catalog.*retry/i);
  assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/set_model', 'session/set_config_option']);
  assert.deepEqual(f.pids().map(exited), [true]);
  assert.equal(f.transcript.size, 0);
});

test('side questions use the fork response without another open or model lookup', async t => {
  const f = fixture(t);
  const client = new AcpClient(process.execPath, [...agentArgs, 'fork'], f.cwd);
  try {
    const id = await client.fork('original');
    assert.equal(await client.configure(id, { model: 'model-high' }), 'model-high');
    assert.deepEqual(f.requests(), ['initialize', 'session/fork', 'session/set_model']);
  } finally {
    await client.close();
  }
});

test('an ACP family selects only the requested grouped tier and preserves warm reuse', async t => {
  const f = fixture(t, 'warm-tiers');
  const options = { ...bypass, model: 'gemini-4-neon', effort: 'high' };
  await f.run(options);
  await f.run(options);
  assert.equal(readFileSync(path.join(f.cwd, 'model-updates'), 'utf8'), 'gemini-4-neon-high\n');
  assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/set_model', 'session/set_mode', 'session/prompt', 'session/prompt']);
  assert.equal([...f.transcript.values()].find(row => row.role === 'assistant')?.model, 'gemini-4-neon-high');
});

test('ACP rejects unknown models and missing or unavailable tiers without guessing or prompting', async t => {
  for (const [model, effort] of [
    ['gemini-4-neon', 'medium'], ['gemini-4-neon', 'default'], ['gemini-4-neon', undefined], ['unknown', 'high'],
  ]) {
    const f = fixture(t, 'warm-tiers');
    await assert.rejects(f.run({ ...bypass, model, effort }), /select.*model.*effort/i);
    assert.deepEqual(f.requests(), ['initialize', 'session/new']);
    assert.deepEqual(f.pids().map(exited), [true]);
  }
});

test('ACP changes to native id, permission, cwd, launch or MCP discard the warm child; unattended never parks', async t => {
  let url = 'http://127.0.0.1';
  let extra = 'first';
  const f = fixture(t, 'assistant-load', null, {
    launch: () => ({ executable: process.execPath, args: [...agentArgs, 'assistant-load', '--sandbox', '--dangerously-skip-permissions', extra] }),
    bindTurn: () => ({
      mcpServers: [{ type: 'http', name: 'cloudcli_roz', url, headers: [{ name: 'Authorization', value: 'Bearer fixture-turn' }] }],
      promptPrefix: [{ type: 'text', text: 'role instructions fresh context' }], request: 'test',
    }),
  });
  await f.run();
  await f.run();
  assert.equal(f.pids().length, 1);
  url += '/changed';
  await f.run();
  extra = 'changed';
  await f.run();
  await f.run(bypass);
  f.clearNative();
  await f.run(bypass);
  const sub = path.join(f.cwd, 'sub');
  mkdirSync(sub);
  await f.run({ ...bypass, projectPath: sub });
  assert.equal(f.pids().length, 5);
  assert.ok(f.pids().every(exited));
  await f.run(bypass);
  await f.run({ ...bypass, unattended: true });
  await f.run({ ...bypass, unattended: true });
  assert.equal(f.pids().length, 8);
  assert.ok(f.pids().every(exited));
});

const pinnedTurn = { pinned: true, idleMs: 12 * 60 * 60_000, request: 'main', promptPrefix: [], mcpServers: [] };

test('ACP replaces the warm process tree when the provider fingerprint changes', { skip: process.platform === 'win32' }, async t => {
  let fingerprint = 'before';
  const f = fixture(t, 'warm-tree', null, { configFingerprint: async () => fingerprint });
  await f.run(bypass);
  const file = path.join(f.cwd, 'descendant');
  await waitFor(() => existsSync(file));
  const descendant = Number(readFileSync(file, 'utf8'));
  assert.ok(descendant > 0 && !exited(descendant));
  fingerprint = 'after';
  await f.run(bypass);
  assert.deepEqual(f.pids().map(exited), [true, false]);
  await waitFor(() => exited(descendant));
  await f.run(bypass);
  assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/set_mode', 'session/prompt',
    'initialize', 'session/load', 'session/set_mode', 'session/prompt', 'session/prompt']);
});

for (const sessionId of ['ordinary', 'main']) {
  test(`Antigravity ${sessionId} detects MCP file creation, same-size edits and deletion before reuse`, async t => {
    const f = fixture(t, 'warm', null, {
      bindTurn: (_, id) => id === 'main' ? pinnedTurn : undefined,
      configFingerprint: getAntigravityMcpFingerprint,
    });
    t.mock.method(os, 'homedir', () => f.cwd);
    const file = path.join(f.cwd, '.gemini/config/mcp_config.json');
    const runTwice = async (starts: number) => {
      await f.run({ ...bypass, sessionId });
      await f.run({ ...bypass, sessionId });
      const pids = f.pids();
      assert.equal(pids.length, starts);
      assert.ok(pids.slice(0, -1).every(exited));
      assert.equal(exited(pids[starts - 1]), false);
      assert.equal(f.requests().filter(method => method === 'session/set_mode').length, starts);
    };
    await runTwice(1);
    await providerMcpService.upsertProviderMcpServer('antigravity', {
      scope: 'user', name: 'test', transport: 'http', url: 'https://one.example',
    });
    await runTwice(2);
    writeFileSync(file, readFileSync(file, 'utf8').replace('one.example', 'two.example'));
    await runTwice(3);
    rmSync(file);
    await runTwice(4);
  });
}

test('an unreadable MCP file prevents reuse and parking until the path recovers', async t => {
  const f = fixture(t, 'warm', null, { configFingerprint: getAntigravityMcpFingerprint });
  t.mock.method(os, 'homedir', () => f.cwd);
  const file = path.join(f.cwd, '.gemini/config/mcp_config.json');
  await f.run(bypass);
  // A non-directory parent causes ENOTDIR even when the tests run as root.
  mkdirSync(path.join(f.cwd, '.gemini'));
  writeFileSync(path.dirname(file), 'not a directory');
  await f.run(bypass);
  assert.deepEqual(f.pids().map(exited), [true, true]);
  rmSync(path.dirname(file));
  await f.run(bypass);
  await f.run(bypass);
  assert.deepEqual(f.pids().map(exited), [true, true, false]);
});

test('large MCP files still allow warm reuse without reading the entire file each turn', async t => {
  const f = fixture(t, 'warm', null, { configFingerprint: getAntigravityMcpFingerprint });
  t.mock.method(os, 'homedir', () => f.cwd);
  const file = path.join(f.cwd, '.gemini/config/mcp_config.json');
  mkdirSync(path.dirname(file), { recursive: true });
  const padding = ' '.repeat(1024 * 1024);
  writeFileSync(file, '{}' + padding);
  await f.run(bypass);
  await f.run(bypass);
  assert.deepEqual(f.pids().map(exited), [false]);
  writeFileSync(file, '{"mcpServers":{}}' + padding);
  await f.run(bypass);
  assert.deepEqual(f.pids().map(exited), [true, false]);
});

test('abort during fingerprint lookup closes the idle child without starting a replacement', async t => {
  let cancel = false;
  const f = fixture(t, 'warm', null, {
    configFingerprint: async () => {
      if (cancel) await f.runtime.abort(f.sessionId);
      return 'stable';
    },
  });
  await f.run(bypass);
  cancel = true;
  await f.run(bypass);
  assert.deepEqual(f.pids().map(exited), [true]);
  assert.equal(f.runtime.isBusy(f.sessionId), false);
});

test('ordinary and pinned ACP children expire after two and twelve idle hours respectively', async t => {
  const f = fixture(t, 'warm', null, {
    bindTurn: (_, id) => id === 'main' ? pinnedTurn : undefined,
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  for (const [sessionId, hours] of [['ordinary', 2], ['main', 12]] as const) {
    const options = { ...bypass, sessionId };
    await f.run(options);
    const pid = f.pids().at(-1);
    t.mock.timers.tick(hours * 3_600_000 - 1);
    await f.run(options);
    assert.equal(f.pids().at(-1), pid, 'reused just before expiry');
    t.mock.timers.tick(hours * 3_600_000);
    await f.run(options);
    assert.notEqual(f.pids().at(-1), pid, 'cold start at the refreshed deadline');
    t.mock.timers.tick(hours * 3_600_000);
  }
  t.mock.timers.reset();
  await waitFor(() => f.pids().every(exited));
});

test('a single-turn Roz main child exits without evicting any of the three warm chats', async t => {
  const fingerprint = t.mock.fn(async () => 'stable');
  const f = fixture(t, 'warm', null, {
    configFingerprint: fingerprint,
    bindTurn: (_, id) => id === 'main'
      ? { keepAlive: false, unattended: false, request: 'main', promptPrefix: [], mcpServers: [] }
      : undefined,
  });
  const chats = ['a', 'b', 'c'];
  for (const sessionId of chats) await f.run({ ...bypass, sessionId });
  await f.run({ ...bypass, sessionId: 'main' });
  assert.deepEqual(f.pids().map(exited), [false, false, false, true]);
  assert.equal(fingerprint.mock.callCount(), 3);
  for (const sessionId of chats) await f.run({ ...bypass, sessionId });
  assert.equal(f.pids().length, 4, 'all ordinary chats reused their children');
});

test('one pinned ACP child is independent of the three ordinary LRU slots', async t => {
  const f = fixture(t, 'warm', null, {
    bindTurn: (_, id) => id.startsWith('main') ? pinnedTurn : undefined,
  });
  for (const sessionId of ['main', 'a', 'b', 'c', 'a', 'd', 'e', 'main']) await f.run({ ...bypass, sessionId });
  const pids = f.pids();
  assert.equal(pids.length, 6);
  await waitFor(() => exited(pids[2]) && exited(pids[3]));
  assert.deepEqual(pids.map(exited), [false, false, true, true, false, false]);
  await f.run({ ...bypass, sessionId: 'main-replacement' });
  await waitFor(() => exited(pids[0]));
  assert.deepEqual(f.pids().map(exited), [true, false, true, true, false, false, false]);
  await f.runtime.closeAll();
  assert.ok(f.pids().every(exited));
});

test('pinned children close on session close, abort, model or effort changes and never park unattended', async t => {
  const f = fixture(t, 'warm', null, {
    maxIdle: 0,
    bindTurn: (_, id) => ({ ...pinnedTurn, unattended: id === 'task' }),
  });
  await f.run(bypass);
  await f.run({ ...bypass, model: 'model-high' });
  await f.run({ ...bypass, model: 'model-high', effort: 'high' });
  assert.deepEqual(f.pids().map(exited), [true, true, false]);
  await f.runtime.closeSession(f.sessionId);
  assert.ok(f.pids().every(exited));
  await f.run(bypass);
  await f.runtime.abort(f.sessionId);
  assert.ok(f.pids().every(exited));
  await f.run({ ...bypass, sessionId: 'task' });
  await f.run({ ...bypass, unattended: true });
  assert.ok(f.pids().every(exited));
});

test('warm ACP skips configure and retains the model actually returned by the agent', async t => {
  const configure = t.mock.method(AcpClient.prototype, 'configure');
  const f = fixture(t, 'warm');
  const options = { ...bypass, model: 'model-high', effort: 'high' };
  await f.run(options);
  configure.mock.resetCalls();
  f.transcript.clear();
  await f.run(options);
  assert.equal(configure.mock.callCount(), 0);
  assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/set_model', 'session/set_config_option',
    'session/set_mode', 'session/prompt', 'session/prompt']);
  assert.equal([...f.transcript.values()].find(row => row.role === 'assistant')?.model, 'fixture-default');
});

test('warm ACP reapplies a changed default effort once without restarting the child', async t => {
  let target = 'low';
  const f = fixture(t, 'load-effort', 'native-fixture-id', { resolveDefaultEffort: (model, label) => {
    assert.equal(model, 'model-high');
    assert.equal(label, 'Model (High)');
    return target;
  } });
  const options = { ...bypass, model: 'model-high', effort: 'default' };
  await f.run(options);
  await f.run(options);
  target = 'medium';
  await f.run(options);
  await f.run(options);
  assert.equal(f.pids().length, 1);
  const configure = ['session/set_model', 'session/set_config_option', 'session/set_mode'];
  assert.deepEqual(f.requests(), ['initialize', 'session/load', ...configure, 'session/prompt', 'session/prompt',
    ...configure, 'session/prompt', 'session/prompt']);
  assert.equal(readFileSync(path.join(f.cwd, 'config-updates'), 'utf8'), 'thought_level=low\nthought_level=medium\n');
});

test('disconnect while resolving an unchanged default reconfigures the replacement before dispatch', async t => {
  const configure = t.mock.method(AcpClient.prototype, 'configure');
  let disconnect = false;
  const f = fixture(t, 'warm', null, {
    resolveDefaultEffort: async () => {
      if (disconnect) {
        disconnect = false;
        const client = configure.mock.calls[0].this;
        assert.ok(client instanceof AcpClient);
        await client.close();
      }
      return 'low';
    },
  });
  const options = { ...bypass, effort: 'default' };
  await f.run(options);
  disconnect = true;
  await f.run(options);
  assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/set_mode', 'session/prompt',
    'initialize', 'session/load', 'session/set_mode', 'session/prompt']);
  assert.equal(configure.mock.callCount(), 2);
});

test('warm ACP is exclusive by session and expires by LRU, TTL and shutdown', async t => {
  const f = fixture(t, 'warm', null, { maxIdle: 2 });
  for (const sessionId of ['a', 'b', 'a', 'c']) await f.run({ ...bypass, sessionId });
  const pids = f.pids();
  assert.equal(pids.length, 3);
  await waitFor(() => exited(pids[1]));
  assert.deepEqual(pids.map(exited), [false, true, false]);
  await f.runtime.closeAll();
  assert.ok(pids.every(exited));
  const ttl = fixture(t, 'warm', null, { idleMs: 30 });
  await ttl.run(bypass);
  const [pid] = ttl.pids();
  assert.equal(exited(pid), false);
  await waitFor(() => exited(pid));
});

test('shutdown also drains a nested MCP process that ignores termination', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t, 'warm-tree');
  await f.run(bypass);
  const file = path.join(f.cwd, 'descendant');
  await waitFor(() => existsSync(file));
  const pid = Number(readFileSync(file, 'utf8'));
  assert.ok(pid > 0 && !exited(pid));
  await f.runtime.closeAll();
  await waitFor(() => exited(pid));
});

test('idle exit and disconnect during configure reload once; prompt errors are not replayed', async t => {
  const f = fixture(t, 'warm-exit', null, { bindTurn: () => pinnedTurn });
  const first = f.run();
  f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
  await first;
  await waitFor(() => exited(f.pids()[0]));
  const second = f.run();
  await waitFor(() => f.runtime.permissions.listPending(f.sessionId).length > 0);
  await f.runtime.abort(f.sessionId);
  await second;
  assert.ok(f.pids().every(exited));
  assert.ok(f.requests().includes('session/load'));

  let target = 'low';
  const g = fixture(t, 'warm-disconnect', null, { resolveDefaultEffort: () => target });
  await g.run({ ...bypass, effort: 'default' });
  target = 'medium';
  await g.run({ ...bypass, effort: 'default' });
  assert.deepEqual(g.requests(), ['initialize', 'session/new', 'session/set_mode', 'session/prompt',
    'session/set_mode', 'initialize', 'session/load', 'session/set_mode', 'session/prompt']);
  assert.equal([...g.transcript.values()].filter(row => row.role === 'user').length, 2);
  const h = fixture(t, 'warm-error');
  await h.run(bypass);
  await assert.rejects(h.run(bypass));
  assert.equal(h.pids().length, 1);
  assert.ok(h.pids().every(exited));
  await h.run(bypass);
  assert.equal(h.pids().length, 2);
});

test('a bound turn fails before opening a session if the peer cannot install HTTP MCP servers', async t => {
  const f = fixture(t, 'assistant-no-http');
  await assert.rejects(f.run(), /session-scoped HTTP tools/);
  assert.deepEqual(f.requests(), ['initialize']);
  assert.equal(f.frames.at(-1)?.success, false);
});

for (const method of ['new', 'resume', 'load']) {
  test(`Roz session/${method} receives only the trusted MCP binding`, async t => {
    const f = fixture(t, `assistant-${method}`, method === 'new' ? null : 'native-fixture-id');
    const done = f.run({ mcpServers: [{ command: 'unexpected' }] });
    f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
    await done;
    assert.deepEqual(f.requests(), ['initialize', `session/${method}`, 'session/prompt']);
    assert.equal([...f.transcript.values()].find(row => row.role === 'user')?.content, 'Original user request');
    assert.doesNotMatch(JSON.stringify(f.frames), /fixture-turn|fresh context/);
  });
}

test('chat options cannot attach Roz tools to an ordinary session', async t => {
  const f = fixture(t);
  const done = f.run({ mcpServers: [{ command: 'unexpected' }] });
  f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  assert.equal(f.frames.at(-1)?.success, true);
});

for (const allow of [true, false]) {
  test(`one owner-scoped ACP ${allow ? 'approval' : 'denial'} settles the original tool`, { timeout: 10_000 }, async t => {
    const f = fixture(t);
    const done = f.run();
    const id = await f.permission;
    assert.equal(f.frames.find(row => row.role === 'assistant')?.model, 'fixture-default');
    assert.deepEqual(f.visibleHistory, ['Hello', 'Hello world']);
    const decision = { userId: 1, sessionId: f.sessionId, allow };
    await assert.rejects(f.run(), /already has a turn/);
    await assert.rejects(f.runtime.fork(f.sessionId, 'native-fixture-id', f.cwd), /current operation/);
    f.runtime.permissions.resolve(id, { ...decision, userId: 2 });
    f.runtime.permissions.resolve(id, { ...decision, sessionId: 'other' });
    assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 1);
    f.runtime.permissions.resolve(id, decision);
    f.runtime.permissions.resolve(id, decision);
    await done;
    assert.deepEqual(f.requests(), ['initialize', 'session/new', 'session/prompt']);
    assert.deepEqual(f.usage, [[f.sessionId, 321, 2048]]);
    assert.deepEqual(f.frames.find(row => row.text === 'token_budget')?.tokenBudget, { used: 321, total: 2048 });
    const text = f.frames.filter(row => row.kind === 'text');
    assert.deepEqual(text.map(row => row.content), ['Hello', 'Hello world']);
    assert.equal(text[0].id, text[1].id);
    assert.equal(f.frames.at(-1)?.success, true);
    const tools = [...f.transcript.values()].filter(row => row.kind === 'tool_use');
    assert.equal(tools.length, 1);
    assert.equal(tools[0].toolResult?.isError, !allow);
    if (allow) assert.deepEqual(tools[0].toolInput, { file_path: 'note', old_string: '', new_string: 'hello' });
    assert.equal(existsSync(path.join(f.cwd, 'note')), allow);
    assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 0);
  });
}

test('unattended denial followed by end_turn fails without leaking tool input or accepting earlier text', async t => {
  const f = fixture(t, 'denied');
  await assert.rejects(f.run({ unattended: true }), /^Error: ACP unattended permission denied \(edit, end_turn\)$/);
  assert.equal(f.frames.at(-1)?.exitCode, 1);
  assert.equal(f.frames.at(-2)?.kind, 'error');
  assert.doesNotMatch(f.frames.at(-2)?.content ?? '', /note|secret/);
  assert.ok(!f.frames.some(row => row.kind === 'permission_request'));
});

test('an unattended denial can recover with a later answer or a confirmed tool-only delivery', async t => {
  const f = fixture(t, 'recovered');
  await f.run({ unattended: true });
  assert.equal(f.frames.at(-1)?.exitCode, 0);
  const delivered = fixture(t, 'denied', null, {
    bindTurn: () => ({ request: 'test', mcpServers: [], promptPrefix: [], readReport: () => ({ reported: true, progress: 0 }) }),
  });
  await delivered.run({ unattended: true });
  assert.equal(delivered.frames.at(-1)?.exitCode, 0);
});

test('only progress acknowledged after the last denial counts as recovery', async () => {
  let progress = 1;
  const approvals = new AcpPermissions('antigravity', 'session', { send() {} }, {
    unattended: true, readReport: () => ({ reported: false, progress }),
  });
  const deny = () => approvals.ask({
    sessionId: 'session', toolCall: { toolCallId: 'execute', kind: 'execute' }, options: [],
  }, new AbortController().signal);
  await deny();
  assert.equal(approvals.unresolvedDenial, 'execute');
  progress++;
  assert.equal(approvals.unresolvedDenial, undefined);
  await deny();
  assert.equal(approvals.unresolvedDenial, 'execute');
});

test('a resumed turn applies its selected model and native permission mode before prompting', async t => {
  const f = fixture(t, 'load', 'native-fixture-id');
  const done = f.run({ model: 'model-high', permissionMode: 'acceptEdits' });
  const id = await f.permission;
  f.runtime.permissions.resolve(id, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  assert.equal([...f.transcript.values()].find(row => row.role === 'assistant')?.model, 'model-high');
  assert.deepEqual(f.requests(), ['initialize', 'session/load', 'session/set_model', 'session/set_mode', 'session/prompt']);
});

test('Antigravity bypass applies to one process and the next default turn asks again', async t => {
  const f = fixture(t, 'load');
  await f.run({ permissionMode: 'bypassPermissions' });
  assert.equal(f.frames.filter(row => row.kind === 'permission_request').length, 0);
  assert.equal(f.frames.at(-1)?.success, true);
  const next = f.run({ permissionMode: 'default' });
  const requestId = await f.permission;
  f.runtime.permissions.resolve(requestId, { sessionId: f.sessionId, userId: 1, allow: false });
  await next;
  assert.equal(f.frames.at(-1)?.success, true);
});

test('ACP sends image bytes and file references and keeps both attachments in history', async t => {
  const f = fixture(t, 'attachments');
  const images = [{ path: path.join(f.cwd, 'sample.png'), mimeType: 'image/png' }];
  const files = [{ path: path.join(f.cwd, 'note.txt') }];
  writeFileSync(images[0].path, 'image fixture');
  const done = f.run({ images, files });
  const id = await f.permission;
  f.runtime.permissions.resolve(id, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  const user = [...f.transcript.values()].find(row => row.role === 'user');
  assert.deepEqual(user?.images, images);
  assert.deepEqual(user?.files, files);
});

test('cancel reaches the peer and invalidates outstanding approvals', { timeout: 10_000 }, async t => {
  const f = fixture(t);
  const done = f.run();
  const id = await f.permission;
  assert.equal(await f.runtime.abort(f.sessionId), true);
  await done;
  f.runtime.permissions.resolve(id, { sessionId: f.sessionId, userId: 1, allow: true });
  assert.ok(f.requests().includes('session/cancel'));
  assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 0);
  assert.equal(existsSync(path.join(f.cwd, 'note')), false);
  assert.ok(!f.frames.some(row => row.success));
});

test('peer exit fails the turn and releases pending requests', { timeout: 10_000 }, async t => {
  const f = fixture(t, 'exit');
  await assert.rejects(f.run());
  assert.equal(f.frames.at(-1)?.success, false);
  assert.equal(f.runtime.permissions.listPending(f.sessionId).length, 0);
  assert.equal(await f.runtime.abort(f.sessionId), false);
});

test('unsupported restore never sends new or prompt', async t => {
  const f = fixture(t, '', 'saved-native-id');
  await assert.rejects(f.run(), /cannot reopen/);
  assert.deepEqual(f.requests(), ['initialize']);
});

test('load-only peers receive the native id; replay is not new output', { timeout: 10_000 }, async t => {
  const f = fixture(t, 'load', 'native-fixture-id');
  const done = f.run();
  f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
  await done;
  assert.deepEqual(f.requests(), ['initialize', 'session/load', 'session/prompt']);
  assert.ok(!f.frames.some(row => row.content?.includes('old history')));
});

test('ACP reports a background handoff without completing the prompt or saving the status', async t => {
  const f = fixture(t, 'command-background');
  const done = f.run();
  await waitFor(() => f.frames.some(row => row.toolId === 'shell' && row.status === 'completed'));
  const status = f.frames.at(-1)!;
  assert.equal(status.kind, 'status');
  assert.equal(status.provider, 'antigravity');
  assert.equal(status.sessionId, f.sessionId);
  assert.equal(status.canInterrupt, true);
  assert.match(status.text!, /等待后台命令完成.*停止.*中止/);
  assert.ok(![...f.transcript.values()].some(row => row.kind === 'status'));
  assert.ok(f.runtime.isBusy(f.sessionId));
  await f.runtime.abort(f.sessionId);
  await done;
  assert.equal(f.frames.at(-1), status, 'abort must not send a reset or a second terminal frame');
});

test('ACP releases the command wait timer on prompt return, error and cancellation', async t => {
  const timers = t.mock.method(globalThis, 'setTimeout');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
  for (const mode of ['command-end', 'command-error', 'command-abort']) {
    const f = fixture(t, mode);
    timers.mock.resetCalls();
    const done = f.run();
    if (mode === 'command-abort') {
      await waitFor(() => f.frames.some(row => row.toolId === 'shell'));
      await f.runtime.abort(f.sessionId);
    }
    if (mode === 'command-error') await assert.rejects(done, /ACP turn stopped/);
    else await done;
    const waits = timers.mock.calls.filter(call => call.arguments[1] === 10_000);
    assert.equal(waits.length, 1, mode);
    assert.ok(cleared.mock.calls.some(call => call.arguments[0] === waits[0].result), mode);
    assert.equal(f.frames.filter(row => row.kind === 'complete').length, mode === 'command-abort' ? 0 : 1);
  }
});

test('AcpTranscript times the same executing tool once, not pending time or unrelated progress', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const transcript = new AcpTranscript('antigravity', 'session', () => {}, () => {});
  const statuses: string[] = [];
  transcript.onStatus = text => statuses.push(text);
  const update = { sessionUpdate: 'tool_call_update', toolCallId: 'shell' } as const;
  transcript.update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read', kind: 'read', status: 'in_progress' });
  t.mock.timers.tick(10_000);
  transcript.update({ sessionUpdate: 'tool_call', toolCallId: 'shell', title: 'sleep', kind: 'execute', status: 'pending' });
  t.mock.timers.tick(10_000);
  transcript.flush(); // The runtime flushes buffered text before a permission request.
  transcript.update({ ...update, status: 'in_progress' });
  t.mock.timers.tick(9_999);
  transcript.update({ ...update, status: 'in_progress' });
  assert.deepEqual(statuses, []);
  t.mock.timers.tick(1);
  assert.match(statuses[0], /等待命令完成.*停止.*中止/);
  transcript.update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' });
  transcript.update({ ...update, status: 'in_progress' });
  t.mock.timers.tick(10_000);
  assert.equal(statuses.length, 1);
  transcript.update({ ...update, status: 'failed' });
  assert.equal(statuses[1], '');
  transcript.close();
});

test('AcpTranscript clears command hints on fresh activity and ignores late updates from older calls', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const statuses: string[] = [];
  const transcript = new AcpTranscript('antigravity', 'session', () => {}, () => {});
  transcript.onStatus = text => statuses.push(text);
  const start = { sessionUpdate: 'tool_call', name: 'run_command', title: 'sleep', status: 'in_progress' } as const;
  transcript.update({ ...start, toolCallId: 'first' });
  transcript.update({ sessionUpdate: 'tool_call_update', toolCallId: 'first', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task' } }] });
  assert.match(statuses[0], /等待后台命令完成/);
  transcript.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Next' } });
  assert.equal(statuses[1], '');
  transcript.update({ ...start, toolCallId: 'second' });
  transcript.update({ sessionUpdate: 'tool_call', toolCallId: 'next', title: 'Read', kind: 'read', status: 'in_progress' });
  transcript.update({ sessionUpdate: 'tool_call_update', toolCallId: 'second', status: 'in_progress' });
  transcript.update({ sessionUpdate: 'tool_call', toolCallId: 'third', title: 'run_command', status: 'in_progress' });
  transcript.update({ sessionUpdate: 'tool_call_update', toolCallId: 'third', title: 'Done', status: 'completed' });
  t.mock.timers.tick(20_000);
  assert.equal(statuses.length, 2);
  transcript.close();
});

test('AcpTranscript coalesces rapid streaming chunks and persists synchronously before emitting on flush and boundaries', async () => {
  const saved: NormalizedMessage[] = [];
  const sent: NormalizedMessage[] = [];
  const savedContentAtSend: Array<string | undefined> = [];
  const store = new Map<string, NormalizedMessage>();

  const transcript = new AcpTranscript(
    'antigravity',
    'session-coalesce',
    (message) => {
      sent.push(message);
      savedContentAtSend.push(store.get(message.id)?.content);
    },
    (message) => {
      saved.push(message);
      store.set(message.id, message);
    },
    40,
  );

  for (const token of ['A', 'B', 'C', 'D', 'E']) {
    transcript.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: token } });
  }
  // Leading chunk persists & emits immediately; rapid follow-ups coalesce instead of writing every token.
  assert.equal(saved.length, 1);
  assert.equal(saved[0].content, 'A');
  assert.equal(sent.length, 1);

  // Timer flushes the coalesced text after the interval while keeping save-before-send.
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(saved.length, 2);
  assert.equal(saved[1].content, 'ABCDE');
  assert.equal(sent.length, 2);
  assert.deepEqual(savedContentAtSend, ['A', 'ABCDE']);

  // Further chunks flush synchronously on flush() without waiting for the timer.
  transcript.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'F' } });
  transcript.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'G' } });
  transcript.flush();
  assert.equal(saved.at(-1)?.content, 'ABCDEFG');
  assert.equal(sent.at(-1)?.content, 'ABCDEFG');
  assert.equal(savedContentAtSend.at(-1), 'ABCDEFG');

  // close() persists buffered chunks without emitting extra live frames.
  const sentBeforeClose = sent.length;
  transcript.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'p1' } });
  transcript.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'p2' } });
  const sentAfterFirstThought = sent.length;
  assert.equal(sentAfterFirstThought, sentBeforeClose + 1);
  transcript.close();
  assert.equal(sent.length, sentAfterFirstThought);
  assert.equal(saved.at(-1)?.content, 'p1p2');
});

test('unattended ACP and Codex permissions auto-decline immediately without emitting permission_request frames', async () => {
  const acpFrames: NormalizedMessage[] = [];
  const acpPermissions = new AcpPermissions(
    'antigravity',
    'acp-unattended-1',
    { userId: 1, send: (msg) => acpFrames.push(msg as NormalizedMessage) },
    { unattended: true },
  );
  const acpDecision = await acpPermissions.ask(
    {
      sessionId: 'native-1',
      toolCall: { toolCallId: 'tc-1', title: 'Run shell', kind: 'execute' },
      options: [
        { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
      ],
    },
    new AbortController().signal,
  );
  assert.deepEqual(acpDecision, { outcome: { outcome: 'selected', optionId: 'reject-1' } });
  assert.equal(acpFrames.length, 0);
  assert.equal(acpPermissions.list().length, 0);

  const codexReplies: Array<{ id: string | number; response: unknown }> = [];
  const codexFrames: NormalizedMessage[] = [];
  const codexPermissions = new CodexRunPermissions(
    {
      respond: (id: string | number, response: unknown) => codexReplies.push({ id, response }),
      rejectRequest: () => {},
    } as never,
    { userId: 1, send: (msg) => codexFrames.push(msg as NormalizedMessage) },
    () => 'codex-unattended-1',
    'bypassPermissions',
    true,
  );
  // Even in bypassPermissions, interactive user questions must auto-decline in unattended mode.
  codexPermissions.handle('req-q', 'item/tool/requestUserInput', {
    threadId: 'thr-1',
    questions: [{ id: 'q1', question: 'Confirm?' }],
  });
  assert.deepEqual(codexReplies, [{ id: 'req-q', response: { answers: { q1: { answers: [] } } } }]);
  assert.equal(codexFrames.length, 0);

  // In default mode, command execution auto-declines instead of hanging.
  codexPermissions.setPermissionMode('default');
  codexPermissions.handle('req-cmd', 'item/commandExecution/requestApproval', {
    threadId: 'thr-1',
    command: 'ls',
  });
  assert.deepEqual(codexReplies.at(-1), { id: 'req-cmd', response: { decision: 'decline' } });
  assert.equal(codexFrames.length, 0);
});

test('Antigravity main MCP bearer follows only the current live owner/submission, not a task report', async t => {
  const f = fixture(t, 'warm');
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  t.after(() => {
    registerRozProviderHooks(null);
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
  });
  registerRozRuntime();
  const owner = Number(userDb.createUser('main-owner', 'hash').id);
  const other = Number(userDb.createUser('another-owner', 'hash').id);
  const db = getConnection();
  const selection = { owner, model: 'acp-default', provider: 'antigravity', effort: '', permissionMode: 'default' };
  const start = async (session: string, n: number) => {
    const submission = 'turn-' + n;
    const capability = String(n).repeat(64);
    const now = new Date().toISOString();
    sessionControlDb.insert({ submissionId: submission, sessionId: session, userId: owner, content: submission,
      options: {}, state: 'running', result: [], error: null, createdAt: now, updatedAt: now });
    rozDb.insertActiveMainRun({ ...selection, id: submission, revision: n, session, rozSessionId: session, submission,
      input: JSON.stringify({ interactive: true, request: submission }), capability });
    const binding = await dispatchIdentity.run(submission, () => bindAntigravityRozTurn(f.cwd, session));
    assert.equal(binding?.request, submission);
    assert.equal(binding.unattended, false);
    assert.equal(binding.keepAlive, false);
    assert.equal(binding.pinned, undefined);
    assert.equal(db.prepare('SELECT report_token FROM roz_sessions WHERE session_id=?').pluck().get(session), null);
    const token = /Bearer ([a-f0-9]{64})/.exec(JSON.stringify(binding.mcpServers))?.[1];
    assert.ok(token);
    assert.notEqual(token, capability);
    assert.ok(!JSON.stringify(binding.promptPrefix).includes(token));
    assert.equal(rozDb.findReportingRunByToken(token, session), undefined);
    const result = await callRozMcp(token, 'tools/call', { name: 'list_followups', arguments: {} });
    assert.ok(!result.isError);
    return token;
  };
  const attach = (id: string) => {
    sessionsDb.createAppSession(id, 'antigravity', f.cwd);
    sessionsDb.assignOwner(id, owner);
    rozDb.insertRozSession({ ...selection, task: '', id, directory: path.join(f.cwd, id), cwd: f.cwd, reportToken: '' });
    rozDb.attachRuntimeSession(id, id);
  };
  attach(f.sessionId);
  let token = await start(f.sessionId, 1);
  const denied = () => assert.rejects(callRozMcp(token, 'tools/list'), /connect/i);
  db.prepare("UPDATE roz_runs SET state='succeeded', capability=NULL WHERE id='turn-1'").run();
  await denied();
  sessionControlDb.transition('turn-1', ['running'], 'succeeded');
  const second = await start(f.sessionId, 2);
  assert.notEqual(second, token);
  await denied();
  token = second;
  const changeOwner = db.prepare('UPDATE sessions SET user_id=? WHERE session_id=?');
  changeOwner.run(other, f.sessionId);
  await denied();
  changeOwner.run(owner, f.sessionId);
  db.prepare("UPDATE session_submissions SET user_id=? WHERE id='turn-2'").run(other);
  await denied();
  db.prepare("UPDATE session_submissions SET user_id=? WHERE id='turn-2'").run(owner);
  await callRozMcp(token, 'tools/list');
  attach('replacement');
  await denied();
  const replacement = await start('replacement', 3);
  assert.notEqual(replacement, token);
  await denied();

  providerRegistry.resolveProvider('antigravity').sessions.onContextCleared?.('replacement');
  await assert.rejects(callRozMcp(replacement, 'tools/list'), /connect/i);
});

test('archive, permanent deletion and warm cancellation terminate the actual process', async t => {
  const f = fixture(t, 'warm');
  const previous = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = ':memory:';
  await initializeDatabase();
  t.after(() => {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
  });
  sessionsDb.createAppSession(f.sessionId, 'antigravity', f.cwd);
  const active = f.run();
  f.runtime.permissions.resolve(await f.permission, { sessionId: f.sessionId, userId: 1, allow: false });
  await active;
  const next = f.run();
  await waitFor(() => f.runtime.permissions.listPending(f.sessionId).length === 1);
  await f.runtime.abort(f.sessionId);
  await next;
  assert.equal(f.pids().length, 1);
  assert.ok(f.pids().every(exited));
  const runtime = providerRegistry.resolveProvider('antigravity').runtime;
  assert.ok(runtime instanceof AcpRuntime);
  t.mock.method(runtime, 'closeSession', (id: string) => f.runtime.closeSession(id));
  await f.run(bypass);
  await sessionsService.deleteOrArchiveSessionById(f.sessionId);
  assert.ok(f.pids().every(exited));
  sessionsService.restoreSessionById(f.sessionId);
  await f.run(bypass);
  await sessionsService.deleteOrArchiveSessionById(f.sessionId, { force: true });
  assert.ok(f.pids().every(exited));
});

test('bindAntigravityRozTurn verifies required MCP tools and injects background report helper with persistent reportToken', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agy-assistant-preflight-'));
  const prevDb = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  closeConnection();
  await initializeDatabase();
  t.after(() => {
    registerRozProviderHooks(null);
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    rmSync(root, { recursive: true, force: true });
  });

  const db = getConnection();
  const ownerId = Number(userDb.createUser('agy-pa-owner', 'hash').id);
  const workspaceDir = path.join(root, 'roz-workspaces', 'owner');
  mkdirSync(workspaceDir, { recursive: true });
  const appSessionId = sessionsDb.createSession('agy-pa-session-1', 'antigravity', workspaceDir, 'AGY Task');
  rozDb.ensureWorkspace(ownerId, workspaceDir);
  sessionsDb.assignOwner(appSessionId, ownerId);
  const taskId = 'task-agy-1';
  const now = Date.now();
  db.prepare(
    `INSERT INTO roz_tasks (id, owner, title, requirement, criteria, approval, model, revision, status, summary, updated, cwd, provider, permission_mode, effort)
     VALUES (?, ?, 'T', 'Req', 'Crit', 0, 'acp-default', 1, 'running', '', ?, ?, 'antigravity', 'auto', '')`,
  ).run(taskId, ownerId, now, workspaceDir);
  const rozSessionId = 'agent-sess-agy-1';
  const reportToken = 'c'.repeat(64);
  const turnCapability = 'd'.repeat(64);
  db.prepare(
    `INSERT INTO roz_sessions (id, owner, task_id, generation, is_current, provider, model, permission_mode, effort, directory, cwd, session_id, report_token)
     VALUES (?, ?, ?, 1, 1, 'antigravity', 'acp-default', 'auto', '', ?, ?, ?, ?)`,
  ).run(rozSessionId, ownerId, taskId, workspaceDir, workspaceDir, appSessionId, reportToken);
  const submissionId = 'sub-agy-pa-1';
  sessionControlDb.insert({
    submissionId,
    sessionId: appSessionId,
    userId: ownerId,
    content: 'Run check',
    options: { provider: 'antigravity', unattended: true },
    state: 'running',
    result: [],
    error: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  });
  db.prepare(
    `INSERT INTO roz_runs (id, seq, owner, task_id, kind, priority, revision, roz_session_id, state, session_id, submission_id, provider, model, permission_mode, effort, input, capability, reporting_mode)
     VALUES ('run-agy-pa-1', 1, ?, ?, 'task', 50, 1, ?, 'active', ?, ?, 'antigravity', 'acp-default', 'auto', '', ?, ?, 'tools')`,
  ).run(
    ownerId,
    taskId,
    rozSessionId,
    appSessionId,
    submissionId,
    JSON.stringify({ instructions: 'Be helpful', request: 'Run check', task: { id: taskId } }),
    turnCapability,
  );

  // Missing required tool fails before spawning agy.
  registerRozRuntime();
  registerRozProviderHooks({
    handleMcp: async () => ({ status: 200, payload: { result: { tools: ['notify_user', 'ask_user', 'deliver_result'].map(name => ({ name })) } } }),
    instructions: () => 'AGY_ROLE',
    strings: undefined,
  }, { merge: true });
  await assert.rejects(
    () => dispatchIdentity.run(submissionId, () => bindAntigravityRozTurn(workspaceDir, appSessionId)),
    /could not connect this Roz turn/i,
  );

  // Complete tool list passes and injects background report instructions with persistent reportToken.
  registerRozRuntime();
  const reportCalls: Array<{ session: string; token: string }> = [];
  registerRozProviderHooks({
    instructions: () => 'AGY_ROLE',
    backgroundReportInstructions: async (session, token) => {
      reportCalls.push({ session, token });
      return `REPORT_SCRIPT(${token.slice(0, 6)})`;
    },
  }, { merge: true });

  const binding = await dispatchIdentity.run(submissionId, () =>
    bindAntigravityRozTurn(workspaceDir, appSessionId),
  );
  assert.ok(binding);
  assert.deepEqual(reportCalls, [{ session: appSessionId, token: reportToken }]);
  assert.equal(binding.request, 'Run check');
  assert.equal(binding.unattended, true);
  assert.equal(binding.pinned, undefined);
  assert.equal(binding.idleMs, undefined);
  const bearer = /Bearer ([a-f0-9]{64})/.exec(JSON.stringify(binding.mcpServers))?.[1];
  assert.ok(bearer && bearer !== turnCapability && bearer !== reportToken);
  assert.equal(rozDb.findLiveRunByCapability(turnCapability), undefined);
  assert.ok(binding.trustedTools?.includes('read_memory'));
  assert.ok(binding.trustedTools?.includes('read_session'));
  assert.ok(!binding.trustedTools?.includes('reply_to_task'));
  assert.deepEqual(binding.readReport?.(), { reported: false, progress: 0 });
  const event = rozDb.insertTaskEventMessage({ id: 'run-agy-pa-1', owner: ownerId, task: taskId, provider: 'antigravity', model: '' },
    'progress', 'Baseline', now);
  assert.deepEqual(binding.readReport?.(), { reported: false, progress: event });
  rozDb.markRunReported('run-agy-pa-1');
  assert.equal(binding.readReport?.().reported, true);
  assert.equal(binding.promptPrefix[0]?.type, 'text');
  assert.match((binding.promptPrefix[0] as { text: string }).text, /AGY_ROLE/);
  assert.match((binding.promptPrefix[0] as { text: string }).text, /REPORT_SCRIPT\(cccccc\)/);

  // Also verify createSubmissionResult replaces cumulative Antigravity text snapshots under the same id.
  const subRow: SessionSubmission = {
    submissionId: 'sub-agy-dedupe',
    sessionId: appSessionId,
    userId: ownerId,
    content: 'hi',
    options: { provider: 'antigravity' },
    state: 'running',
    result: [],
    error: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  sessionControlDb.insert(subRow);
  const tracker = createSubmissionResult(subRow, () => false);
  tracker.observe({
    id: 'agy-msg-1',
    provider: 'antigravity',
    sessionId: appSessionId,
    kind: 'text',
    role: 'assistant',
    content: 'Hello',
    timestamp: new Date(now).toISOString(),
  });
  tracker.observe({
    id: 'agy-msg-1',
    provider: 'antigravity',
    sessionId: appSessionId,
    kind: 'text',
    role: 'assistant',
    content: 'Hello world!',
    timestamp: new Date(now).toISOString(),
  });
  tracker.finish({ started: true, error: null }, {
    id: 'complete-1',
    provider: 'antigravity',
    sessionId: appSessionId,
    kind: 'complete',
    exitCode: 0,
    timestamp: new Date(now).toISOString(),
  } as never);
  const savedSub = sessionControlDb.get('sub-agy-dedupe', ownerId);
  assert.equal(savedSub?.result.length, 1);
  assert.equal(savedSub?.result[0]?.content, 'Hello world!');

  // Verify createSubmissionResult also deduplicates cumulative snapshots for OpenCode & Codex and ignores subagent child text.
  const subOcRow: SessionSubmission = {
    submissionId: 'sub-oc-dedupe',
    sessionId: appSessionId,
    userId: ownerId,
    content: 'hi',
    options: { provider: 'opencode' },
    state: 'running',
    result: [],
    error: null,
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };
  sessionControlDb.insert(subOcRow);
  const ocTracker = createSubmissionResult(subOcRow, () => false);
  ocTracker.observe({
    id: 'msg_1_text_0',
    provider: 'opencode',
    sessionId: appSessionId,
    kind: 'text',
    role: 'assistant',
    content: 'Part 1',
    timestamp: new Date(now).toISOString(),
  });
  ocTracker.observe({
    id: 'subagent-child-1',
    provider: 'opencode',
    sessionId: appSessionId,
    kind: 'text',
    role: 'assistant',
    parentToolUseId: 'tool-call-sub',
    content: 'Subagent noise',
    timestamp: new Date(now).toISOString(),
  });
  ocTracker.observe({
    id: 'msg_1_text_0',
    provider: 'opencode',
    sessionId: appSessionId,
    kind: 'text',
    role: 'assistant',
    content: 'Part 1 + Part 2',
    timestamp: new Date(now).toISOString(),
  });
  ocTracker.finish({ started: true, error: null }, {
    id: 'complete-oc',
    provider: 'opencode',
    sessionId: appSessionId,
    kind: 'complete',
    exitCode: 0,
    timestamp: new Date(now).toISOString(),
  } as never);
  const savedOcSub = sessionControlDb.get('sub-oc-dedupe', ownerId);
  assert.equal(savedOcSub?.result.length, 1);
  assert.equal(savedOcSub?.result[0]?.content, 'Part 1 + Part 2');

  // Verify parallel Roz MCP capability remains valid while submission is waiting-for-input.
  sessionControlDb.transition(submissionId, ['running'], 'waiting-for-input');
  assert.ok(rozDb.findLiveRunByCapability(bearer));
  sessionControlDb.transition(submissionId, ['waiting-for-input'], 'running');
});

test('AcpPermissions exempts trusted cloudcli_roz MCP tools while OpenCode unattended rejects immediately without notifying', async () => {
  const acpFrames: NormalizedMessage[] = [];
  const acpPermissions = new AcpPermissions(
    'antigravity',
    'acp-trusted-1',
    { userId: 1, send: (msg) => acpFrames.push(msg as NormalizedMessage) },
    { unattended: true, trustedRozTools: ['notify_user', 'deliver_result'] },
  );

  // Only canonical or unprefixed trusted tools auto-approve in unattended mode.
  for (const [title, optionId] of [
    ['cloudcli_roz:deliver_result', 'allow-1'], ['mcp__cloudcli_roz__deliver_result', 'allow-1'],
    ['roz_deliver_result', 'allow-1'], ['deliver_result', 'allow-1'],
    ['cloudcli_assistant:deliver_result', 'reject-1'], ['mcp__cloudcli_assistant__deliver_result', 'reject-1'],
    ['assistant_deliver_result', 'reject-1'],
  ]) {
    const decision = await acpPermissions.ask(
      {
        sessionId: 'native-1',
        toolCall: { toolCallId: 'tc-mcp', title, kind: 'other' },
        options: [
          { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
        ],
      },
      new AbortController().signal,
    );
    assert.deepEqual(decision, { outcome: { outcome: 'selected', optionId } }, title);
  }
  assert.equal(acpFrames.length, 0);

  // Shell execution tool with spoofing title is NOT exempted.
  const blockedShell = await acpPermissions.ask(
    {
      sessionId: 'native-1',
      toolCall: { toolCallId: 'tc-sh', title: 'deliver_result', kind: 'execute' },
      options: [
        { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
      ],
    },
    new AbortController().signal,
  );
  assert.deepEqual(blockedShell, { outcome: { outcome: 'selected', optionId: 'reject-1' } });
  assert.equal(acpFrames.length, 0);

  // AcpRuntime.abort() during async bindTurn() cancels cleanly and never spawns a child process.
  let launched = false;
  let releaseBind!: () => void;
  let notifyBindStarted!: () => void;
  const bindStarted = new Promise<void>((resolve) => { notifyBindStarted = resolve; });
  const runtime = new AcpRuntime({
    provider: 'antigravity',
    launch: () => {
      launched = true;
      return { executable: process.execPath, args: ['-e', ''] };
    },
    bindTurn: async () => {
      notifyBindStarted();
      await new Promise<void>((r) => { releaseBind = r; });
      return { mcpServers: [], promptPrefix: [], request: 'hi' };
    },
    save: () => {},
  });
  const runPromise = runtime.run(
    'hi',
    { sessionId: 'acp-abort-bind', projectPath: os.tmpdir(), permissionMode: 'default' },
    { userId: 1, send: () => {}, setSessionId: () => {} },
    { resolveProviderSessionId: () => null },
  );
  await bindStarted;
  assert.equal(runtime.isBusy('acp-abort-bind'), true);
  assert.equal(await runtime.abort('acp-abort-bind'), true);
  releaseBind();
  await runPromise;
  assert.equal(launched, false);

  // OpenCodePermissionGateway with unattended: true immediately rejects ordinary permissions,
  // auto-allows internal roz_* MCP tools, and cancels forms without prompting.
  const repliedPermissions: Array<{ id: string; reply: string }> = [];
  const rejectedForms: string[] = [];
  const ocSent: unknown[] = [];
  const ocNotified: unknown[] = [];
  const gateway = new OpenCodePermissionGateway(
    {
      client: {
        permission: {
          reply: async (params: { requestID: string; decision?: string; reply?: string }) => {
            repliedPermissions.push({ id: params.requestID, reply: params.decision ?? params.reply ?? '' });
          },
        },
        session: {
          form: {
            cancel: async (params: { formID: string }) => {
              rejectedForms.push(params.formID);
            },
          },
        },
      } as never,
      providerSessionId: 'oc-native-1',
      abortController: new AbortController(),
      aborted: false,
    },
    {
      appSessionId: 'oc-unattended-1',
      userId: 1,
      directory: os.tmpdir(),
      permissionMode: 'default',
      unattended: true,
      isRoz: () => true,
      sessionSummary: 'Task',
      sessionId: () => 'oc-unattended-1',
      projectId: () => undefined,
      stopped: () => false,
      send: (msg) => ocSent.push(msg),
      fail: () => {},
      notify: (ev) => ocNotified.push(ev),
    },
  );
  gateway.handlePermissionAsked({ id: 'perm-1', sessionID: 'oc-native-1', action: 'bash', resources: ['ls'] } as never);
  gateway.handlePermissionAsked({ id: 'perm-mcp', sessionID: 'oc-native-1', action: 'cloudcli_roz_deliver_result', resources: [] } as never);
  gateway.askQuestion({ id: 'form-1', sessionID: 'oc-native-1', questions: [] } as never, os.tmpdir());
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(repliedPermissions, [
    { id: 'perm-1', reply: 'reject' },
    { id: 'perm-mcp', reply: 'once' },
  ]);
  assert.deepEqual(rejectedForms, ['form-1']);
  assert.equal(ocSent.length, 0);
  assert.equal(ocNotified.length, 0);
});

test('ACP resets native reasoning effort when effort reverts to default without sending unsupported literal default', async (t) => {
  // 1. Resumed session at `high` with `[low, medium, high]` resets to `medium` when `effort: 'default'`.
  const f1 = fixture(t, 'load-effort', 'native-fixture-id');
  const done1 = f1.run({ effort: 'default' });
  f1.runtime.permissions.resolve(await f1.permission, { sessionId: f1.sessionId, userId: 1, allow: false });
  await done1;
  assert.deepEqual(f1.requests(), ['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  assert.equal(readFileSync(path.join(f1.cwd, 'config-updates'), 'utf8').trim(), 'thought_level=medium');

  // 2. Resumed session at `high` with `[low, high]` and model default `low` resets to `low`.
  const f2 = fixture(t, 'load-effort-binary', 'native-fixture-id', {
    resolveDefaultEffort: () => 'low',
  });
  const done2 = f2.run({ model: 'neon-low', effort: 'default' });
  f2.runtime.permissions.resolve(await f2.permission, { sessionId: f2.sessionId, userId: 1, allow: false });
  await done2;
  assert.deepEqual(f2.requests(), ['initialize', 'session/load', 'session/set_model', 'session/set_config_option', 'session/prompt']);
  assert.equal(readFileSync(path.join(f2.cwd, 'config-updates'), 'utf8').trim(), 'thought_level=low');

  // 3. Resumed session at `high` with `[low, high]` and NO known safe default does NOT send literal `'default'`.
  const f3 = fixture(t, 'load-effort-binary', 'native-fixture-id');
  const done3 = f3.run({ effort: 'default' });
  f3.runtime.permissions.resolve(await f3.permission, { sessionId: f3.sessionId, userId: 1, allow: false });
  await done3;
  assert.deepEqual(f3.requests(), ['initialize', 'session/load', 'session/prompt']);
  assert.equal(existsSync(path.join(f3.cwd, 'config-updates')), false);
});

test('ACP emits desktop notifications for interactive permissions, completion, abort, and failure, but suppresses unattended/trusted prompts', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-notifications-'));
  const prevDb = process.env.DATABASE_PATH;
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  closeConnection();
  await initializeDatabase();

  const payloads: Array<{ body: string; data: { code: string; provider: string; sessionId: string | null } }> = [];
  const fakeSocket = {
    OPEN: 1,
    readyState: 1,
    send: (msg: string) => {
      payloads.push(JSON.parse(msg).payload);
    },
    close: () => {},
  } as unknown as WebSocket;

  const ownerId = Number(userDb.createUser('acp-notify-user', 'hash').id);
  notificationPreferencesDb.updatePreferences(ownerId, {
    channels: { desktop: true },
    events: { actionRequired: true, stop: true, error: true },
  });
  registerDesktopNotificationClient({ userId: ownerId, deviceId: 'acp-test-device', ws: fakeSocket });

  t.after(() => {
    unregisterDesktopNotificationClient(fakeSocket);
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Trusted MCP tool and unattended auto-reject emit NO permission.required notification.
  const unattendedPermissions = new AcpPermissions(
    'antigravity',
    'acp-notify-unattended',
    { userId: ownerId, send: () => {} },
    { unattended: true, trustedRozTools: ['deliver_result'] },
  );
  await unattendedPermissions.ask(
    {
      sessionId: 'native-1',
      toolCall: { toolCallId: 'tc-1', title: 'cloudcli_roz:deliver_result', kind: 'other' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    },
    new AbortController().signal,
  );
  await unattendedPermissions.ask(
    {
      sessionId: 'native-1',
      toolCall: { toolCallId: 'tc-2', title: 'Run shell', kind: 'execute' },
      options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
    },
    new AbortController().signal,
  );
  assert.equal(payloads.length, 0);

  // 2. Interactive permission + normal completion emit permission.required and run.stopped (completed), and record USD cost.
  const f1 = fixture(t, 'usage-cost');
  let native1: string | null = null;
  const run1 = f1.runtime.run(
    'Test edit',
    { projectPath: f1.cwd, sessionId: 'acp-notify-complete' },
    {
      userId: ownerId,
      setSessionId: (id: string) => { native1 = id; },
      send: (frame: unknown) => {
        const row = frame as NormalizedMessage;
        if (row.kind === 'permission_request' && row.requestId) {
          f1.runtime.permissions.resolve(row.requestId, { sessionId: 'acp-notify-complete', userId: ownerId, allow: false });
        }
      },
    },
    { resolveProviderSessionId: () => native1 },
  );
  await run1;
  assert.equal(getAcpSessionCostUsd('acp-notify-complete'), 0.42);
  assert.deepEqual(payloads.map((p) => p.data.code), ['permission.required', 'run.stopped']);
  assert.match(payloads[1].body, /completed$/);

  // 3. Abort emits run.stopped (aborted) rather than run.failed.
  payloads.length = 0;
  const f2 = fixture(t);
  let native2: string | null = null;
  let abortReady!: () => void;
  const waitAbort = new Promise<void>((resolve) => { abortReady = resolve; });
  const run2 = f2.runtime.run(
    'Test abort',
    { projectPath: f2.cwd, sessionId: 'acp-notify-abort' },
    {
      userId: ownerId,
      setSessionId: (id: string) => { native2 = id; },
      send: (frame: unknown) => {
        if ((frame as NormalizedMessage).kind === 'permission_request') abortReady();
      },
    },
    { resolveProviderSessionId: () => native2 },
  );
  await waitAbort;
  assert.equal(await f2.runtime.abort('acp-notify-abort'), true);
  await run2;
  assert.deepEqual(payloads.map((p) => p.data.code), ['permission.required', 'run.stopped']);
  assert.match(payloads[1].body, /aborted$/);

  // 4. Unexpected peer exit emits run.failed and a racing abort during teardown does not emit run.stopped (aborted).
  payloads.length = 0;
  const f3 = fixture(t, 'exit');
  let native3: string | null = null;
  let racingAbort: Promise<boolean> | undefined;
  await assert.rejects(
    f3.runtime.run(
      'Test failure',
      { projectPath: f3.cwd, sessionId: 'acp-notify-fail' },
      {
        userId: ownerId,
        setSessionId: (id: string) => { native3 = id; },
        send: (frame: unknown) => {
          if ((frame as NormalizedMessage).kind === 'error') {
            racingAbort = f3.runtime.abort('acp-notify-fail');
          }
        },
      },
      { resolveProviderSessionId: () => native3 },
    ),
  );
  await racingAbort;
  assert.ok(payloads.some((p) => p.data.code === 'run.failed'));
  assert.equal(payloads.filter((p) => p.data.code === 'run.stopped').length, 0);
});

test('ACP session USD cost persists in session_extensions, survives restart, coexists with window meta, clears on context clear, and cascades on delete', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-cost-sqlite-'));
  const prevDb = process.env.DATABASE_PATH;
  const dbPath = path.join(root, 'auth.db');
  process.env.DATABASE_PATH = dbPath;
  closeConnection();
  await initializeDatabase();
  t.after(() => {
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    rmSync(root, { recursive: true, force: true });
  });

  const ownerId = Number(userDb.createUser('acp-cost-user', 'hash').id);
  const f = fixture(t, 'usage-cost');
  const sessionId = 'acp-cost-persisted';
  sessionsDb.createAppSession(sessionId, 'antigravity', f.cwd);
  sessionsDb.assignOwner(sessionId, ownerId);

  let nativeId: string | null = null;
  await f.runtime.run(
    'Measure cost',
    { projectPath: f.cwd, sessionId },
    {
      userId: ownerId,
      setSessionId: (id: string) => {
        nativeId = id;
        sessionsDb.assignProviderSessionId(sessionId, id);
      },
      send: (frame: unknown) => {
        const row = frame as NormalizedMessage;
        if (row.kind === 'permission_request' && row.requestId) {
          f.runtime.permissions.resolve(row.requestId, { sessionId, userId: ownerId, allow: false });
        }
      },
    },
    { resolveProviderSessionId: () => nativeId },
  );

  // Cost persisted synchronously into session_extensions without creating acp-session-costs.json.
  assert.equal(sessionExtensionsDb.readCostUsd(sessionId), 0.42);
  assert.equal(getAcpSessionCostUsd(sessionId), 0.42);
  assert.equal(existsSync(path.join(root, 'acp-session-costs.json')), false);

  // Reserved `__acp_cost_usd` key stays invisible to window maps and is preserved across setContextWindowMeta.
  assert.equal(sessionExtensionsDb.getContextWindowMeta(sessionId), undefined);
  assert.equal(sessionExtensionsDb.setContextWindowMeta(sessionId, { 'model-a': 128_000 }), true);
  assert.deepEqual(sessionExtensionsDb.getContextWindowMeta(sessionId), { 'model-a': 128_000 });
  assert.equal(sessionExtensionsDb.readCostUsd(sessionId), 0.42);

  // Simulate process restart: close and reopen SQLite connection on the same file.
  closeConnection();
  await initializeDatabase();
  assert.equal(getAcpSessionCostUsd(sessionId), 0.42);
  assert.deepEqual(sessionExtensionsDb.getContextWindowMeta(sessionId), { 'model-a': 128_000 });

  // Clearing context clears persisted cost as well as window metadata.
  assert.equal(sessionsDb.clearProviderSessionContext(sessionId), true);
  assert.equal(sessionExtensionsDb.readCostUsd(sessionId), undefined);
  assert.equal(getAcpSessionCostUsd(sessionId), undefined);

  // Deleting the session cascades deletion of its session_extensions row and cost.
  assert.equal(sessionExtensionsDb.saveCostUsd(sessionId, 1.37), true);
  assert.equal(getAcpSessionCostUsd(sessionId), 1.37);
  getConnection().prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
  assert.equal(sessionExtensionsDb.readCostUsd(sessionId), undefined);
  assert.equal(getAcpSessionCostUsd(sessionId), undefined);
  clearAcpSessionCostUsd(sessionId);
});
