import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import type { OpenCodeClient } from '@opencode/client';

import { closeConnection, initializeDatabase, sessionExtensionsDb, sessionsDb } from '@/modules/database/index.js';
import type { ProviderPermissionDecision, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * Drives the OpenCode runtime and the real `@opencode/client` against a fake
 * `opencode serve` (tests/fixtures/fake-opencode-serve.ts) found on PATH, so
 * every turn goes through the SDK's own server start, client calls and event
 * stream without a real OpenCode or model.
 */

// Read when the runtime module loads, so set before importing it — the
// sessions provider imports the runtime too, so it is loaded dynamically as well.
process.env.OPENCODE_TOOL_APPROVAL_TIMEOUT_MS = '1500';
const { opencodeRuntime, isOpenCodeSessionActive, reapOrphanedOpenCodeServers } = await import('@/modules/providers/list/opencode/opencode-runtime.provider.js');
const { isCoveredByApprovals, clearOpenCodeRememberedApprovals, readQuestionAnswers, resolveAutomaticPermissionReply, toOpenCodePermissionReply } = await import('@/modules/providers/list/opencode/opencode-permissions.provider.js');
const { OpenCodeSessionsProvider } = await import('@/modules/providers/list/opencode/opencode-sessions.provider.js');
const { prepareOpenCodeSession } = await import('@/modules/providers/list/opencode/opencode-agent.provider.js');
const { startOpenCodeServer } = await import('@/modules/providers/list/opencode/opencode-server.provider.js');

type Frame = Record<string, any>;
type LogEntry = Record<string, any>;

const TURN_DEADLINE_MS = 30_000;

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-opencode-serve.ts', import.meta.url));
const TSX_LOADER = import.meta.resolve('tsx/esm');
const sessionsProvider = new OpenCodeSessionsProvider();

let tempRoot = '';
let binDir = '';
let projectDir = '';
let logCounter = 0;
const savedEnv: Record<string, string | undefined> = {};

const findEnvKey = (name: string) =>
  Object.keys(process.env).find((key) => key.toLowerCase() === name.toLowerCase()) || name;

const setEnv = (name: string, value: string | undefined) => {
  if (!(name in savedEnv)) {
    savedEnv[name] = process.env[name];
  }
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
};

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'opencode-sdk-runtime-'));
  binDir = path.join(tempRoot, 'bin');
  projectDir = path.join(tempRoot, 'project');
  await Promise.all([mkdir(binDir), mkdir(projectDir)]);

  // `opencode` on PATH runs the fixture through tsx, as the real CLI would run.
  if (process.platform === 'win32') {
    await writeFile(
      path.join(binDir, 'opencode.cmd'),
      `@echo off\r\n"${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" %*\r\n`,
    );
    const pathExtKey = findEnvKey('PATHEXT');
    const pathExt = process.env[pathExtKey];
    setEnv(pathExtKey, pathExt?.toUpperCase().includes('.CMD') ? pathExt : `.COM;.EXE;.BAT;.CMD${pathExt ? `;${pathExt}` : ''}`);
  } else {
    const wrapper = path.join(binDir, 'opencode');
    await writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" --import "${TSX_LOADER}" "${FIXTURE_PATH}" "$@"\n`);
    await chmod(wrapper, 0o755);
  }

  const pathKey = findEnvKey('PATH');
  setEnv(pathKey, `${binDir}${path.delimiter}${process.env[pathKey] || ''}`);
  // Token usage is read from ~/.local/share/opencode; keep the real one out of it.
  setEnv('TSX_TSCONFIG_PATH', path.resolve('server/tsconfig.json'));
  setEnv('HOME', tempRoot);
  setEnv('CLOUDCLI_OPENCODE_SHARED_IDLE_MS', '200');
  setEnv('USERPROFILE', tempRoot);
  setEnv('OPENCODE_SERVER_PASSWORD', undefined);
  setEnv('DATABASE_PATH', path.join(tempRoot, 'cloudcli.db'));
  closeConnection();
  await initializeDatabase();
});

after(async () => {
  closeConnection();
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  await rm(tempRoot, { recursive: true, force: true });
});

const isProcessAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitForExit(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

type TurnOptions = {
  promptTiming?: ProviderRuntimeContext['promptTiming'];
  logPath?: string;
  projectPath?: string;
  scenario: Record<string, unknown>;
  appSessionId?: string;
  resumeSessionId?: string | null;
  preserveExtensions?: boolean;
  command?: string;
  permissionMode?: string;
  unattended?: boolean;
  permissionModeExplicit?: boolean;
  effort?: string;
  files?: unknown[];
  installed?: boolean;
  normalizeMessage?: ProviderRuntimeContext['normalizeMessage'];
  /** Called for every frame the chat receives; return a decision to answer a permission_request. */
  onFrame?: (frame: Frame) => ProviderPermissionDecision | void;
};

async function runTurn(options: TurnOptions) {
  const logPath = options.logPath ?? path.join(tempRoot, `requests-${++logCounter}.jsonl`);
  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify(options.scenario));
  setEnv('FAKE_OPENCODE_LOG', logPath);

  const appSessionId = options.appSessionId ?? 'app-session';
  if (!sessionsDb.getSessionById(appSessionId)) {
    sessionsDb.createAppSession(appSessionId, 'opencode', projectDir);
  }
  if (!options.preserveExtensions) {
    sessionExtensionsDb.clearContextState(appSessionId);
  }
  if (options.resumeSessionId) {
    sessionsDb.assignProviderSessionId(appSessionId, options.resumeSessionId);
  }

  const frames: Frame[] = [];
  const writer = {
    userId: null,
    sessionId: null as string | null,
    send(message: unknown) {
      const frame = message as Frame;
      frames.push(frame);
      const decision = options.onFrame?.(frame);
      if (decision && frame.kind === 'permission_request') {
        setImmediate(() => opencodeRuntime.permissions.resolve(frame.requestId, decision));
      }
    },
    setSessionId(sessionId: string) {
      this.sessionId = sessionId;
      sessionsDb.assignProviderSessionId(appSessionId, sessionId);
    },
  };
  const context: ProviderRuntimeContext = {
    promptTiming: options.promptTiming,
    resolveProviderSessionId: () => options.resumeSessionId ?? null,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel || undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
    normalizeMessage: options.normalizeMessage ?? ((raw, sessionId) => sessionsProvider.normalizeMessage(raw, sessionId)),
    isProviderInstalled: async () => options.installed ?? true,
  };

  const running = opencodeRuntime.run(options.command ?? 'Hi', {
    sessionId: appSessionId,
    cwd: projectDir,
    projectPath: options.projectPath ?? projectDir,
    model: 'github-copilot/gpt-5.6-terra',
    permissionMode: options.permissionMode,
    unattended: options.unattended,
    permissionModeExplicit: options.permissionModeExplicit,
    effort: options.effort,
    files: options.files,
  }, writer, context).then(() => null, (caught: unknown) => caught as Error);
  // A turn that never ends fails its test instead of hanging the whole file.
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    running,
    new Promise<'timeout'>((resolve) => {
      deadline = setTimeout(() => resolve('timeout'), TURN_DEADLINE_MS);
    }),
  ]);
  clearTimeout(deadline);
  if (outcome === 'timeout') {
    await Promise.race([opencodeRuntime.abort(appSessionId), new Promise((resolve) => setTimeout(resolve, 5000))]);
    throw new Error(`The turn did not finish within ${TURN_DEADLINE_MS / 1000} s.`);
  }
  const error = outcome;

  let requests: LogEntry[] = [];
  try {
    requests = (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    // No server ever started.
  }
  const started = requests.find((entry) => entry.started);
  return {
    frames,
    error,
    writer,
    starts: requests.filter(entry => entry.started).length,
    requests: requests.filter((entry) => !entry.started),
    serverPid: started?.pid as number | undefined,
    started,
  };
}

const kinds = (frames: Frame[]) => frames.map((frame) => frame.kind);

test('native variant IDs reach the selected model without a static effort whitelist', async () => {
  const turn = await runTurn({ effort: 'deep', scenario: { steps: [], models: [{
    id: 'gpt-5.6-terra', providerID: 'github-copilot', name: 'Fixture', enabled: true,
    variants: [{ id: 'deep' }], limit: { context: 64000 },
  }] } });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /^\/api\/session$/)?.body.model.variant, 'deep');
});

test('cold catalog retries preserve the selected variant and send one prompt', async () => {
  const turn = await runTurn({ effort: 'high', scenario: {
    steps: [], emptyModelReads: 1,
    models: [{ id: 'gpt-5.6-terra', providerID: 'github-copilot', enabled: true, variants: [{ id: 'high' }] }],
  } });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /^\/api\/session$/)?.body.model.variant, 'high');
  assert.equal(turn.requests.filter((entry) => entry.path.endsWith('/prompt')).length, 1);
});

test('a turn records project model limits even when the nonempty catalog still reports built-in defaults', async () => {
  const turn = await runTurn({ scenario: {
    steps: [permissionStep(['test'], [])],
    startupModels: [{ providerID: 'openai', id: 'astra', limit: { input: 922_000, context: 1_050_000 } }],
    models: [
      { providerID: 'zhipu', id: 'glm', limit: { context: 1_000_000 } },
      { providerID: 'other', id: 'glm', limit: { context: 400_000 } },
      { providerID: 'openai', id: 'astra', limit: { input: 272_000, context: 400_000 } },
    ],
    configEntries: [500_000, 300_000].map((context) => ({
      type: 'document', info: { providers: { zhipu: { models: { glm: { limit: { context } } } } } },
    })),
  }, onFrame(frame) {
    if (frame.kind !== 'permission_request') return;
    // Keep the turn alive while the cold plugin snapshot finishes after dispatch.
    const approve = () => {
      if (sessionExtensionsDb.getContextWindowMeta('app-session')) {
        opencodeRuntime.permissions.resolve(frame.requestId, { allow: true });
      } else if (opencodeRuntime.permissions.listPending('app-session').length) setTimeout(approve, 20);
    };
    setImmediate(approve);
  } });
  assert.equal(turn.error, null);
  assert.ok(turn.requests.findIndex(r => r.path.endsWith('/prompt')) < turn.requests.findIndex(r => r.path === '/api/model'));
  assert.ok(!turn.requests.some((entry) => entry.method === 'PATCH' && entry.body?.metadata?.cloudcliModelInputWindows));
  assert.deepEqual(sessionExtensionsDb.getContextWindowMeta('app-session'), {
    'zhipu/glm': 300_000, 'other/glm': 400_000, 'openai/astra': 272_000,
  });
});

test('an unconfirmed plugin catalog does not overwrite session windows or block the prompt', async () => {
  const start = performance.now();
  const turn = await runTurn({ scenario: { steps: [], plugins: [],
    models: [{ providerID: 'openai', id: 'astra', limit: { input: 922_000, context: 1_050_000 } }],
  } });
  assert.equal(turn.error, null);
  assert.ok(!turn.requests.some((entry) => entry.body?.metadata?.cloudcliModelInputWindows));
  assert.ok(performance.now() - start < 2500, 'prompt must not wait for plugin discovery');
  assert.equal(sessionExtensionsDb.getContextWindowMeta('app-session'), undefined);
  assert.equal(turn.requests.filter((entry) => entry.path.endsWith('/prompt')).length, 1);
});

test('failed catalog validation reports the reason before dispatch', async () => {
  const native = { id: 'gpt-5.6-terra', providerID: 'github-copilot', variants: [{ id: 'low' }] };
  for (const { models, expected } of [
    { models: [], expected: /catalog is empty/ },
    { models: [{ ...native, enabled: false }], expected: /unavailable in this project/ },
    { models: [{ ...native, enabled: true }], expected: /does not support variant high.*Available: low/ },
  ]) {
    const turn = await runTurn({ effort: 'high', scenario: { steps: [], models } });
    assert.match(turn.error?.message ?? '', expected);
    assert.ok(!turn.requests.some((entry) => entry.path.endsWith('/prompt')));
  }
});

test('native model discovery reads project location and variants through the V2 client', async () => {
  const { OpenCodeProviderModels } = await import('@/modules/providers/list/opencode/opencode-models.provider.js');
  const logPath = path.join(tempRoot, 'native-models.jsonl');
  setEnv('FAKE_OPENCODE_LOG', logPath);
  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify({ steps: [], models: [
    { id: 'reasoner', providerID: 'project-only', name: 'Project model', enabled: true,
      variants: [{ id: 'deep' }], limit: { context: 64000 } },
  ] }));
  const catalog = await new OpenCodeProviderModels().getSupportedModels(projectDir);
  assert.equal(catalog.DEFAULT, 'project-only/reasoner');
  assert.deepEqual(catalog.OPTIONS[0].effort?.values, [{ value: 'deep' }]);
  const requests = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(requests.find((entry) => entry.path === '/api/model').directory, projectDir);
  assert.ok(await waitForExit(requests.find((entry) => entry.started).pid));
});

test('native notices reach the active chat while foreign session notices are ignored', async () => {
  const turn = await runTurn({ scenario: {
    newSessionId: 'ses_notice',
    events: [
      { type: 'session.skill.activated', data: { sessionID: 'ses_notice', id: 'review', name: 'Review', text: 'Review instructions' } },
      { type: 'session.agent.selected', data: { sessionID: 'ses_notice', agent: 'plan' } },
      { type: 'session.model.selected', data: { sessionID: 'ses_notice', model: { providerID: 'test', id: 'model' } } },
      { type: 'session.moved', data: { sessionID: 'ses_notice', location: { directory: '/repo' } } },
      { type: 'session.skill.activated', data: { sessionID: 'ses_foreign', id: 'private', name: 'Private', text: 'not this chat' } },
    ],
    sessions: { ses_foreign: {} },
    steps: [{ type: 'text', text: 'Done' }],
  } });
  assert.equal(turn.error, null);
  assert.equal(turn.frames.filter((frame) => frame.content === 'Skill: Review\nReview instructions').length, 1);
  assert.ok(turn.frames.some((frame) => frame.kind === 'text' && frame.content === 'Agent: plan'));
  assert.ok(turn.frames.some((frame) => frame.kind === 'text' && frame.content === 'Model: test/model'));
  assert.ok(turn.frames.some((frame) => frame.kind === 'text' && frame.content === 'Directory: /repo'));
  assert.ok(!JSON.stringify(turn.frames).includes('not this chat'));
});

const findRequest = (requests: LogEntry[], method: string, pathPattern: RegExp) =>
  requests.find((entry) => entry.method === method && pathPattern.test(entry.path));

const permissionStep = (patterns: string[], always: string[], permission = 'shell', id = 'per_1') => ({
  type: 'permission',
  id,
  permission,
  patterns,
  always,
  metadata: { command: patterns[0] },
});

const questionStep = {
  type: 'question',
  id: 'que_1',
  questions: [
    { question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] },
    {
      question: 'Which sizes?',
      header: 'Sizes',
      multiple: true,
      options: [{ label: 'Small', description: '' }, { label: 'Large, wide', description: '' }],
    },
  ],
};

test('macOS requires exact managed argv, owner, port and instance before signalling', async () => {
  const { darwinOrphanOwner } = await import('../list/opencode/opencode-process.provider.js');
  const command = '/opt/homebrew/bin/opencode serve --hostname=127.0.0.1 --port=12345';
  const marker = 'CLOUDCLI_OPENCODE_OWNER_PID=123';
  const env = marker + ' CLOUDCLI_OPENCODE_INSTANCE=abc';
  const record = { owner: 123, port: 12345, instance: 'abc' };
  const check = (cmd: string, vars = env, alive = false) =>
    darwinOrphanOwner(cmd, cmd + ' ' + vars, record, () => alive);
  assert.equal(check(command), 123);
  assert.equal(check(command, env, true), null);
  assert.equal(check(command + ' --service'), null);
  assert.equal(check('opencode'), null);
  assert.equal(check(command.replace('12345', '22222')), null);
  assert.equal(check(command, env.replace('123', '456')), null);
  assert.equal(check(command, marker), null);
  assert.equal(check(command, env + 'd'), null);
  assert.equal(darwinOrphanOwner(command, command + ' ' + marker, undefined, () => false), null);
  const password = 'x'.repeat(32);
  const legacy = `${command} HOME=${os.homedir()} OPENCODE_PASSWORD=${password} OPENCODE_SERVER_PASSWORD=${password} ${marker}`;
  assert.equal(darwinOrphanOwner(command, legacy, undefined, () => false), 123);
  assert.equal(darwinOrphanOwner(command, legacy, undefined, () => true), null);
  assert.equal(darwinOrphanOwner(command, legacy + ' CLOUDCLI_OPENCODE_INSTANCE=abc', undefined, () => false), null);
});

test('local OpenCode startup timeout is distinguished from an interrupted connection', async () => {
  const { withOpenCodeStage } = await import('@/shared/utils.js');
  for (const [message, expected] of [
    ['Transport: The operation was aborted due to timeout', /local OpenCode.*startup.*timed out/i],
    ['Transport: fetch failed', /local OpenCode.*startup.*interrupted/i],
  ] as const) {
    await assert.rejects(withOpenCodeStage('startup', async () => { throw new Error(message); }), expected);
  }
});

test('OpenCode prompt timing accepts only live root output, not child or empty deltas', async t => {
  const url = 'http://127.0.0.1:1234/roz';
  const { registerRozProviderHooks } = await import('../services/roz-mcp-bridge.service.js');
  t.after(() => registerRozProviderHooks(null));
  registerRozProviderHooks({
    getMcpEndpointUrl: () => url,
    resolveActiveContext: () => ({ owner: 1, task: '', capability: 'test', reportToken: 'test', context: null }),
    handleMcp: async () => ({ status: 200, payload: { result: { tools: [] } } }),
  });
  for (const output of [true, false]) {
    const marks: string[] = [];
    const data = { sessionID: 'ses_fake_new', assistantMessageID: 'msg_stream', ordinal: 0 };
    const turn = await runTurn({ appSessionId: 'app-timing-' + output, promptTiming: {
      sent: () => marks.push('sent'), output: () => marks.push('first'), incomplete() {},
    }, scenario: { steps: [], configEntries: [{ type: 'document', info: {
      mcp: { servers: { cloudcli_roz: { type: 'remote', url } } },
    } }], events: [
      { type: 'session.text.delta', data: { ...data, sessionID: 'child', delta: 'child' } },
      { type: 'session.reasoning.delta', data: { ...data, delta: ' ' } },
      { type: 'session.step.streamed', data },
      ...(output ? [{ type: 'session.tool.input.started', data: { ...data, id: 't', name: 'read' } },
        { type: 'session.text.delta', data: { ...data, delta: 'later' } }] : []),
    ] } });
    assert.equal(turn.error, null);
    assert.deepEqual(marks, output ? ['sent', 'first'] : ['sent']);
  }
});

test('ordinary turns reuse one warm process; Roz config and custom working directories stay private', async t => {
  const logPath = path.join(tempRoot, 'warm.jsonl');
  const url = 'http://127.0.0.1:1234/roz';
  const scenario = { steps: [], configEntries: [{ type: 'document', info: {
    mcp: { servers: { cloudcli_roz: { type: 'remote', url } } },
  } }] };
  const first = await runTurn({ logPath, scenario });
  assert.equal(first.error, null);
  const second = await runTurn({ logPath, scenario, resumeSessionId: 'ses_fake_new' });
  assert.equal(second.error, null);
  assert.equal(second.requests.filter(r => r.path.endsWith('/prompt')).length, 2);
  const { registerRozProviderHooks } = await import('../services/roz-mcp-bridge.service.js');
  t.after(() => registerRozProviderHooks(null));
  registerRozProviderHooks({
    getMcpEndpointUrl: () => url,
    resolveActiveContext: (_, session) => session === 'app-roz'
      ? { owner: 1, task: '', capability: 'test', reportToken: 'test', context: null } : null,
    handleMcp: async () => ({ status: 200, payload: { result: { tools: [] } } }),
  });
  const roz = await runTurn({ logPath, scenario, appSessionId: 'app-roz', resumeSessionId: undefined });
  assert.equal(roz.error, null);
  const custom = await runTurn({ logPath, scenario, projectPath: tempRoot });
  assert.equal(custom.error, null);
  const starts = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(r => r.started);
  assert.deepEqual(starts.map(r => r.roz), [false, true, false]);
  assert.ok(await waitForExit(starts[1].pid));
  assert.ok(await waitForExit(starts[2].pid));
});

test('parallel chats isolate child permissions, questions and messages; interrupt A leaves B running', async () => {
  const logPath = path.join(tempRoot, 'parallel.jsonl');
  const scenario = { steps: [], sessions: { ses_A: {}, ses_B: {}, ses_childB: { parentID: 'ses_B' } },
    sessionSteps: {
      ses_A: [{ type: 'text', text: 'only A' }, permissionStep(['a'], [], 'shell', 'per_A')],
      ses_B: [{ ...permissionStep(['b'], [], 'shell', 'per_B'), sessionID: 'ses_childB' },
        questionStep, { type: 'text', text: 'only B' }],
    } };
  const pending = new Set<string>();
  const onFrame = (frame: Frame) => {
    if (frame.kind !== 'permission_request') return;
    if (frame.requestId === questionStep.id) return { allow: true, updatedInput: { answers: [['Red'], ['Small']] } };
    pending.add(frame.requestId);
    if (pending.size === 2) {
      void opencodeRuntime.abort('app-A').then(() => {
        opencodeRuntime.permissions.resolve('per_B', { allow: true, sessionId: 'app-B' });
      });
    }
  };
  const [a, b] = await Promise.all(['A', 'B'].map(id =>
    runTurn({ logPath, scenario, appSessionId: 'app-' + id, resumeSessionId: 'ses_' + id, onFrame })));
  assert.equal(a.error, null);
  assert.equal(b.error, null);
  const prompts = (frames: Frame[]) => frames.filter(f => f.kind === 'permission_request').map(f => f.requestId);
  assert.deepEqual(prompts(a.frames), ['per_A']);
  assert.deepEqual(prompts(b.frames), ['per_B', questionStep.id]);
  assert.ok(!JSON.stringify(b.frames).includes('only A'));
  assert.ok(b.frames.some(f => f.content === 'only B'));
  assert.deepEqual(b.requests.filter(r => r.path.endsWith('/interrupt')).map(r => r.path), ['/api/session/ses_A/interrupt']);
  assert.ok(findRequest(b.requests, 'POST', /ses_childB\/permission\/per_B\/reply$/));
  assert.equal(b.requests.filter(r => r.path === '/api/info').length, 1);
});

test('identical native request IDs on different turns cannot replace or settle one another', async () => {
  const ready = new Set<string>();
  const turns = await Promise.all(['left', 'right'].map(id => runTurn({
    appSessionId: id,
    resumeSessionId: 'ses_' + id,
    logPath: path.join(tempRoot, 'same-request.jsonl'),
    scenario: { sessions: { ses_left: {}, ses_right: {} }, steps: [permissionStep(['both'], [], 'shell', 'per_same')] },
    onFrame(frame) {
      if (frame.kind !== 'permission_request') return;
      ready.add(id);
      if (ready.size !== 2) return;
      opencodeRuntime.permissions.resolve('per_same', { allow: false });
      for (const sessionId of ready) opencodeRuntime.permissions.resolve('per_same', { allow: true, sessionId });
    },
  })));
  for (const turn of turns) {
    assert.equal(turn.error, null);
    assert.equal(findRequest(turn.requests, 'POST', /permission\/per_same\/reply$/)?.body.decision, 'once');
  }
});

test('warm catalog skips model and plugin RPCs; a new variant gets authoritative validation', async t => {
  const { openCodeModels } = await import('../list/opencode/opencode-models.provider.js');
  t.after(() => openCodeModels.invalidateCatalogs());
  const model = { id: 'gpt-5.6-terra', providerID: 'github-copilot', name: 'Fixture', enabled: true,
    variants: [{ id: 'deep' }], limit: { context: 64000 } };
  setEnv('FAKE_OPENCODE_LOG', path.join(tempRoot, 'picker.jsonl'));
  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify({ steps: [], models: [model] }));
  await openCodeModels.getSupportedModels(projectDir);
  const hit = await runTurn({ effort: 'deep', scenario: { steps: [] } });
  assert.equal(hit.error, null);
  assert.equal(hit.requests.filter(r => ['/api/model', '/api/plugin'].includes(r.path)).length, 0);
  assert.equal(sessionExtensionsDb.getContextWindowMeta('app-session')?.['github-copilot/gpt-5.6-terra'], 64000);
  const miss = await runTurn({ effort: 'new', scenario: { steps: [], models: [{ ...model, variants: [{ id: 'new' }] }] } });
  assert.equal(miss.error, null);
  assert.ok(findRequest(miss.requests, 'GET', /\/model$/));
});

for (const [timeoutPath, stage] of [
  ['/model', 'model catalog'], ['/session', 'session preparation'], ['/session/ses_fake_new/prompt', 'prompt'],
]) {
  test('reports local OpenCode ' + stage + ' timeouts', async t => {
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
      if (new URL(String(url)).pathname === '/api' + timeoutPath) {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }
      return fetch(url, init);
    });
    const turn = await runTurn({ scenario: { steps: [] }, effort: timeoutPath === '/model' ? 'deep' : undefined });
    assert.match(turn.error?.message ?? '', new RegExp('local OpenCode.*' + stage + '.*timed out', 'i'));
    assert.doesNotMatch(JSON.stringify(turn.frames), /Transport:/);
  });
}

test('requests from an existing nested child are routed without a session.created event', async () => {
  const turn = await runTurn({
    resumeSessionId: 'ses_parent',
    scenario: {
      sessions: { ses_parent: {}, ses_child: { parentID: 'ses_parent' }, ses_grandchild: { parentID: 'ses_child' } },
      steps: [
        { ...permissionStep(['pwd'], []), sessionID: 'ses_grandchild' },
        { ...questionStep, sessionID: 'ses_child' },
      ],
    },
    onFrame: (frame) => frame.kind === 'permission_request'
      ? { allow: true, updatedInput: { answers: [['Red'], ['Small']] } }
      : undefined,
  });
  assert.equal(turn.error, null);
  assert.equal(turn.frames.filter((frame) => frame.kind === 'permission_request').length, 2);
  assert.ok(findRequest(turn.requests, 'POST', /\/session\/ses_grandchild\/permission\/per_1\/reply$/));
  assert.ok(findRequest(turn.requests, 'POST', /\/session\/ses_child\/form\/que_1\/reply$/));
});

test('foreign sessions and global forms from another directory are not offered to this chat', async () => {
  const turn = await runTurn({
    resumeSessionId: 'ses_parent',
    scenario: {
      sessions: { ses_parent: {}, ses_foreign: {} },
      events: [
        { type: 'permission.asked', data: { ...permissionStep(['pwd'], []), sessionID: 'ses_foreign' } },
        { type: 'form.created', location: { directory: '/unrelated' }, data: {
          form: { id: 'frm_foreign', sessionID: 'global', title: 'Foreign', metadata: { kind: 'mcp-elicitation' }, fields: [] },
        } },
      ],
      steps: [],
    },
  });
  assert.equal(turn.error, null);
  assert.equal(turn.frames.some((frame) => frame.kind === 'permission_request'), false);
});

test('MCP global forms retain their location, question text and external acknowledgement', async () => {
  const turn = await runTurn({
    scenario: { steps: [{ type: 'form', directory: projectDir, form: {
      id: 'frm_mcp', sessionID: 'global', title: 'MCP input', metadata: { kind: 'mcp-elicitation' },
      fields: [
        { key: 'scope', type: 'string', title: 'Scope', description: 'Review staged changes or the whole repository?',
          options: [{ label: 'Staged', value: 'staged' }] },
        { key: 'auth', type: 'external', title: 'Sign in', url: 'https://example.com/auth' },
      ],
    } }] },
    onFrame: (frame) => frame.kind === 'permission_request'
      ? { allow: true, updatedInput: { answers: [['Staged'], ['Continue']] } }
      : undefined,
  });
  assert.equal(turn.error, null);
  const request = turn.frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(request?.input.questions[0].question, 'Review staged changes or the whole repository?');
  assert.equal(request?.input.questions[0].header, 'Scope');
  assert.equal(request?.input.questions[1].externalUrl, 'https://example.com/auth');
  const reply = findRequest(turn.requests, 'POST', /\/session\/global\/form\/frm_mcp\/reply$/);
  assert.deepEqual(reply?.body.answer, { scope: 'staged', auth: true });
  assert.equal(reply?.directory, projectDir);
  assert.equal(opencodeRuntime.permissions.listPending('app-session').length, 0);
});

test('headless runs cancel global MCP forms in their owning directory', async () => {
  const turn = await runTurn({
    permissionMode: 'bypassPermissions',
    unattended: true,
    scenario: { steps: [{ type: 'form', directory: projectDir, form: {
      id: 'frm_headless', sessionID: 'global', title: 'Input', metadata: { kind: 'mcp-elicitation' },
      fields: [{ key: 'value', type: 'string' }],
    } }] },
  });
  assert.equal(turn.error, null);
  assert.ok(findRequest(turn.requests, 'DELETE', /\/session\/global\/form\/frm_headless$/));
  assert.equal(turn.frames.some((frame) => frame.kind === 'permission_request'), false);
});

test('an external V2 interruption terminates the run instead of waiting for session.idle', async () => {
  const turn = await runTurn({ scenario: { steps: [{ type: 'interrupt' }] } });
  assert.match(String(turn.error), /execution interrupted/);
  assert.equal(turn.frames.at(-1)?.kind, 'complete');
  assert.equal(turn.frames.at(-1)?.exitCode, 1);
});

test('a new session runs on an authenticated server that stops after idling', async () => {
  const turn = await runTurn({
    scenario: { newSessionId: 'ses_new', steps: [{ type: 'reasoning', text: 'thinking it over' }, { type: 'text', text: 'assistant response' }] },
  });

  assert.equal(turn.error, null);
  assert.deepEqual(kinds(turn.frames), ['session_created', 'thinking', 'text', 'stream_end', 'complete']);
  assert.equal(turn.frames[0].newSessionId, 'ses_new');
  assert.equal(turn.writer.sessionId, 'ses_new');
  assert.equal(turn.frames[2].content, 'assistant response');
  assert.equal(turn.frames.at(-1)?.exitCode, 0);

  // Every call carried the turn's password and the chat's project directory.
  assert.ok(turn.requests.length > 0);
  for (const entry of turn.requests) {
    assert.match(String(entry.authorization), /^Basic /);
  }
  const prompt = findRequest(turn.requests, 'POST', /^\/api\/session\/ses_new\/prompt$/);
  const created = findRequest(turn.requests, 'POST', /^\/api\/session$/);
  assert.deepEqual(created?.body.model, { providerID: 'github-copilot', id: 'gpt-5.6-terra' });
  assert.deepEqual(created?.body.location, { directory: projectDir });
  assert.ok(created?.body.metadata.cloudcliSessionId);
  assert.equal(prompt?.body.text, 'Hi');

  // Loopback only, with a password of its own that never stays in CloudCLI's environment.
  assert.ok(turn.started?.args.includes('--hostname=127.0.0.1'));
  assert.equal(turn.started?.passwordSet, true);
  assert.equal(process.env.OPENCODE_SERVER_PASSWORD, undefined);
  assert.equal(process.env.CLOUDCLI_OPENCODE_OWNER_PID, undefined);

  assert.ok(turn.serverPid, 'the fake server reported its pid');
  assert.ok(await waitForExit(turn.serverPid!), 'the turn\'s server process is gone');
});

test('an attachment-only message uses V2 native files', async () => {
  const turn = await runTurn({
    command: '',
    files: [{ path: path.join(projectDir, 'brief.pdf'), name: 'brief.pdf', mimeType: 'application/pdf' }],
    scenario: { steps: [{ type: 'text', text: 'read it' }] },
  });

  assert.equal(turn.error, null);
  const prompt = findRequest(turn.requests, 'POST', /\/prompt$/);
  assert.equal(prompt?.body.text, '');
  assert.deepEqual(prompt?.body.files, [{ uri: new URL(`file://${projectDir}/brief.pdf`).href, name: 'brief.pdf' }]);
});

test('a permission request reaches the chat and is answered once', async () => {
  let pendingWhileAsked: unknown[] = [];
  const turn = await runTurn({
    appSessionId: 'app-once',
    scenario: { steps: [permissionStep(['git status'], ['git status *']), { type: 'text', text: 'done' }] },
    onFrame: (frame) => {
      if (frame.kind === 'permission_request') {
        pendingWhileAsked = opencodeRuntime.permissions.listPending('app-once');
        return { allow: true };
      }
    },
  });

  assert.equal(turn.error, null);
  const request = turn.frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(request?.toolName, 'shell');
  assert.deepEqual(request?.context, { patterns: ['git status'], always: ['git status *'] });
  assert.deepEqual(request?.input, { command: 'git status', patterns: ['git status'] });
  // A client that subscribes while the prompt is open gets it replayed.
  assert.equal((pendingWhileAsked[0] as Frame | undefined)?.requestId, 'per_1');

  assert.deepEqual(findRequest(turn.requests, 'POST', /\/permission\/per_1\/reply$/)?.body, { decision: 'once' });
  assert.ok(kinds(turn.frames).includes('permission_resolved'));
  const tool = turn.frames.find((frame) => frame.kind === 'tool_use');
  assert.equal(tool?.toolResult?.isError, false);
  assert.equal(turn.frames.at(-1)?.exitCode, 0);
  assert.deepEqual(opencodeRuntime.permissions.listPending('app-once'), []);
});

test('Always allow is remembered for the same chat, not for others', async () => {
  const first = await runTurn({
    appSessionId: 'app-always',
    scenario: { newSessionId: 'ses_always', steps: [permissionStep(['git status'], ['git status *'])] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: true, rememberEntry: 'always' } : undefined),
  });
  assert.deepEqual(findRequest(first.requests, 'POST', /\/permission\/per_1\/reply$/)?.body, { decision: 'always' });

  // The next turn's server knows nothing of it, so CloudCLI answers for the chat.
  const second = await runTurn({
    appSessionId: 'app-always',
    resumeSessionId: 'ses_always',
    scenario: { sessions: { ses_always: {} }, steps: [permissionStep(['git status --short'], ['git status *'], 'shell', 'per_2')] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: false } : undefined),
  });
  assert.equal(second.frames.some((frame) => frame.kind === 'permission_request'), false);
  assert.deepEqual(findRequest(second.requests, 'POST', /\/permission\/per_2\/reply$/)?.body, { decision: 'once' });

  // A command the approval does not cover is still asked.
  const uncovered = await runTurn({
    appSessionId: 'app-always',
    resumeSessionId: 'ses_always',
    scenario: { sessions: { ses_always: {} }, steps: [permissionStep(['git push'], ['git push *'], 'shell', 'per_3')] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: true } : undefined),
  });
  assert.equal(uncovered.frames.filter((frame) => frame.kind === 'permission_request').length, 1);

  const otherChat = await runTurn({
    appSessionId: 'app-other',
    scenario: { steps: [permissionStep(['git status'], ['git status *'], 'shell', 'per_4')] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: true } : undefined),
  });
  assert.equal(otherChat.frames.filter((frame) => frame.kind === 'permission_request').length, 1);
});

test('Deny rejects the request, which ends the turn like OpenCode\'s own Reject', async () => {
  const turn = await runTurn({
    scenario: { steps: [permissionStep(['rm -rf build'], ['rm *']), { type: 'text', text: 'never reached' }] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: false, message: 'User denied tool use' } : undefined),
  });

  assert.equal(turn.error, null);
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/permission\/per_1\/reply$/)?.body, { decision: 'reject' });
  assert.equal(turn.frames.find((frame) => frame.kind === 'tool_use')?.toolResult?.isError, true);
  assert.equal(turn.frames.some((frame) => frame.kind === 'text'), false);
  assert.equal(turn.frames.at(-1)?.kind, 'complete');
});

test('a reply OpenCode has already settled is not a failure', async () => {
  // The chat's answer and OpenCode's own cascade raced: the reply gets the 404
  // OpenCode sends for a request it no longer knows.
  const turn = await runTurn({
    scenario: { replyNotFound: ['per_1'], steps: [permissionStep(['git push'], ['git push *']), { type: 'text', text: 'never reached' }] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: true } : undefined),
  });

  assert.equal(turn.error, null);
  assert.ok(findRequest(turn.requests, 'POST', /\/permission\/per_1\/reply$/));
  assert.equal(turn.frames.some((frame) => frame.kind === 'error'), false);
  assert.equal(turn.frames.at(-1)?.exitCode, 0);
});

test('an unanswered permission is rejected once its timeout runs out', async () => {
  const turn = await runTurn({ scenario: { steps: [permissionStep(['make deploy'], ['make *'])] } });

  const cancelled = turn.frames.find((frame) => frame.kind === 'permission_cancelled');
  assert.equal(cancelled?.reason, 'timeout');
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/permission\/per_1\/reply$/)?.body, { decision: 'reject' });
});

test('interactive bypassPermissions approves tools but waits for a question answer', async () => {
  const turn = await runTurn({
    permissionMode: 'bypassPermissions',
    scenario: { steps: [permissionStep(['npm test'], ['npm *']), questionStep, { type: 'text', text: 'carried on' }] },
    onFrame: (frame) => (frame.kind === 'permission_request'
      ? { allow: true, updatedInput: { answers: [['Blue'], ['Small']] } }
      : undefined),
  });

  assert.equal(turn.error, null);
  const asked = turn.frames.filter((frame) => frame.kind === 'permission_request').map((frame) => frame.toolName);
  assert.deepEqual(asked, ['AskUserQuestion']);
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/permission\/per_1\/reply$/)?.body, { decision: 'once' });
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/form\/que_1\/reply$/)?.body, { answer: { q0: 'Blue', q1: ['Small'] } });
  assert.equal(findRequest(turn.requests, 'DELETE', /\/form\/que_1$/), undefined);
  assert.ok(turn.frames.some((frame) => frame.kind === 'text' && frame.content === 'carried on'));
  assert.equal(turn.frames.at(-1)?.kind, 'complete');
  // A bypassed turn does not touch the session's question rule.
  assert.ok(turn.requests.filter((request) => request.method === 'PATCH').every((request) => !request.body?.permission));
});

for (const permissionMode of ['default', 'bypassPermissions']) {
  test(`unattended ${permissionMode} cancels questions without waiting for chat`, async () => {
    const turn = await runTurn({ permissionMode, unattended: true, scenario: { steps: [questionStep] } });

    assert.equal(turn.error, null);
    assert.equal(turn.frames.some((frame) => frame.kind === 'permission_request'), false);
    assert.ok(findRequest(turn.requests, 'DELETE', /\/form\/que_1$/));
    assert.equal(turn.frames.at(-1)?.kind, 'complete');
  });
}

test('acceptEdits approves file edits and still asks for everything else', async () => {
  const turn = await runTurn({
    permissionMode: 'acceptEdits',
    scenario: { steps: [
      permissionStep(['src/app.ts'], ['*'], 'edit', 'per_edit'),
      permissionStep(['npm install'], ['npm *'], 'shell', 'per_bash'),
    ] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: true } : undefined),
  });

  const asked = turn.frames.filter((frame) => frame.kind === 'permission_request').map((frame) => frame.toolName);
  assert.deepEqual(asked, ['shell']);
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/permission\/per_edit\/reply$/)?.body, { decision: 'once' });
});

test('plan mode prompts the plan agent', async () => {
  const turn = await runTurn({ permissionMode: 'plan', scenario: { defaultAgent: 'review', steps: [{ type: 'text', text: 'a plan' }] } });

  assert.equal(findRequest(turn.requests, 'POST', /^\/api\/session$/)?.body.agent, 'plan');
  assert.equal(findRequest(turn.requests, 'POST', /^\/api\/session$/)?.body.metadata?.cloudcliPreviousAgent, undefined);
  assert.equal(sessionExtensionsDb.getPreviousAgent('app-session'), 'review');
});

test('normal mode uses the configured V2 default agent', async () => {
  const turn = await runTurn({ scenario: { defaultAgent: 'review', steps: [{ type: 'text', text: 'ok' }] } });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /^\/api\/session$/)?.body.agent, 'review');
});

test('a question is answered with one label list per question and shown as a question card', async () => {
  const turn = await runTurn({
    scenario: { steps: [questionStep] },
    onFrame: (frame) => (frame.kind === 'permission_request'
      ? { allow: true, updatedInput: { answers: [['Red'], ['Small', 'Large, wide']] } }
      : undefined),
  });

  const request = turn.frames.find((frame) => frame.kind === 'permission_request');
  assert.equal(request?.toolName, 'AskUserQuestion');
  assert.deepEqual(request?.context, { answerFormat: 'label-lists', waitForResolution: true });
  assert.equal(request?.input.questions[1].multiSelect, true);
  assert.equal(request?.input.questions[0].question, 'Which color?');
  assert.equal(request?.input.questions[0].header, 'Color');
  assert.deepEqual(
    findRequest(turn.requests, 'POST', /\/form\/que_1\/reply$/)?.body,
    { answer: { q0: 'Red', q1: ['Small', 'Large, wide'] } },
  );

  const card = turn.frames.find((frame) => frame.kind === 'tool_use');
  assert.equal(card?.toolName, 'AskUserQuestion');
  assert.deepEqual(card?.toolInput.answers, { 'Which color?': 'Red', 'Which sizes?': 'Small, Large, wide' });
});

test('dismissing a question rejects it', async () => {
  const turn = await runTurn({
    scenario: { steps: [questionStep, { type: 'text', text: 'never reached' }] },
    onFrame: (frame) => (frame.kind === 'permission_request' ? { allow: false } : undefined),
  });

  assert.ok(findRequest(turn.requests, 'DELETE', /\/form\/que_1$/));
  assert.equal(turn.frames.some((frame) => frame.kind === 'text'), false);
});

test('stopping a turn withdraws its prompt, aborts the session and settles after the stop', async () => {
  let abortReturnedAt = 0;
  let abortResult: boolean | null = null;
  const turnPromise = runTurn({
    appSessionId: 'app-abort',
    scenario: { steps: [permissionStep(['sleep 100'], ['sleep *'])] },
    onFrame: (frame) => {
      if (frame.kind === 'permission_request') {
        void opencodeRuntime.abort('app-abort').then((result: boolean) => {
          abortResult = result;
          abortReturnedAt = performance.now();
        });
      }
    },
  });
  const turn = await turnPromise;
  const settledAt = performance.now();

  assert.equal(turn.error, null);
  assert.equal(abortResult, true);
  assert.ok(abortReturnedAt > 0 && abortReturnedAt <= settledAt, 'the turn settles only after its abort returned');
  assert.equal(turn.frames.find((frame) => frame.kind === 'permission_cancelled')?.reason, 'cancelled');
  assert.ok(findRequest(turn.requests, 'POST', /^\/api\/session\/[^/]+\/interrupt$/));
  assert.ok(findRequest(turn.requests, 'POST', /^\/api\/experimental\/session\/[^/]+\/wait$/));
  // The chat's abort handler sends the terminal complete, not the runtime.
  assert.equal(turn.frames.some((frame) => frame.kind === 'complete' || frame.kind === 'error'), false);
  assert.ok(await waitForExit(turn.serverPid!), 'the stopped turn\'s server process is gone');
  assert.equal(await opencodeRuntime.abort('app-abort'), false);
});

test('stopping a fenced retry cancels the outstanding idle wait after a failed interrupt', async t => {
  const appSessionId = 'app-fenced-retry';
  const logPath = path.join(tempRoot, 'fenced-retry.jsonl');
  const scenario = { rejectInterrupt: true, steps: [permissionStep(['sleep 100'], ['sleep *'])] };
  let stopping: Promise<void> | undefined;
  const first = await runTurn({ appSessionId, logPath, scenario, onFrame(frame) {
    if (frame.kind === 'permission_request') {
      stopping = assert.rejects(opencodeRuntime.abort(appSessionId), /failed.*idle/i);
    }
  } });
  assert.ok(stopping);
  await stopping;
  // Another chat keeps this host alive; its idle reaper must not cancel /wait for us.
  const { acquireSharedOpenCodeServer } = await import('../list/opencode/opencode-server.provider.js');
  const { server } = await acquireSharedOpenCodeServer(AbortSignal.timeout(5000));
  t.after(async () => {
    server.close();
    assert.ok(await waitForExit(first.serverPid!));
  });
  const retry = runTurn({ appSessionId, logPath, scenario, resumeSessionId: 'ses_fake_new' });
  const deadline = Date.now() + 3000;
  while (!(await readFile(logPath, 'utf8')).includes('/ses_fake_new/wait')) {
    assert.ok(Date.now() < deadline, 'retry never reached the idle fence');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const start = Date.now();
  await assert.rejects(opencodeRuntime.abort(appSessionId), /failed.*idle/i);
  const stopped = await retry;
  assert.ok(Date.now() - start < 2000, 'cancellation must not wait for the five-second fence timeout');
  assert.equal(isOpenCodeSessionActive(appSessionId), false);
  assert.deepEqual(stopped.requests.filter(row => /\/(event|prompt)$/.test(row.path)).map(row => row.path),
    ['/api/event', '/api/session/ses_fake_new/prompt']);
});

test('a second stop waits for the first and reports the turn stopped only once it is', async () => {
  const results: boolean[] = [];
  let abortsSettledAt = 0;
  const turn = await runTurn({
    appSessionId: 'app-double-stop',
    // OpenCode takes a while to confirm the first stop.
    scenario: { abortDelayMs: 600, steps: [permissionStep(['sleep 100'], ['sleep *'])] },
    onFrame: (frame) => {
      if (frame.kind === 'permission_request') {
        void Promise.all([
          opencodeRuntime.abort('app-double-stop'),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(opencodeRuntime.abort('app-double-stop')), 50)),
        ]).then((values) => {
          results.push(...values);
          abortsSettledAt = performance.now();
        });
      }
    },
  });
  const settledAt = performance.now();

  assert.equal(turn.error, null);
  assert.deepEqual(results, [true, true]);
  assert.ok(abortsSettledAt > 0 && abortsSettledAt <= settledAt);
  assert.equal(turn.frames.filter((frame) => frame.kind === 'complete').length, 0);
});

test('a request raised while the turn is stopping never reaches the chat', async () => {
  const turn = await runTurn({
    appSessionId: 'app-late-ask',
    scenario: {
      // The abort takes a moment, so the late question arrives while it is pending.
      abortDelayMs: 300,
      askOnAbort: { id: 'que_late', questions: questionStep.questions },
      steps: [permissionStep(['sleep 100'], ['sleep *'])],
    },
    onFrame: (frame) => {
      if (frame.kind === 'permission_request' && frame.requestId === 'per_1') {
        void opencodeRuntime.abort('app-late-ask');
      }
    },
  });

  assert.equal(turn.frames.some((frame) => frame.requestId === 'que_late'), false);
  assert.deepEqual(opencodeRuntime.permissions.listPending('app-late-ask'), []);
});

test('requests OpenCode settles itself are withdrawn from the chat', async () => {
  const turn = await runTurn({
    appSessionId: 'app-cascade',
    scenario: { steps: [{
      type: 'parallel-permissions',
      requests: [
        { id: 'per_a', permission: 'shell', patterns: ['npm test'], always: ['npm *'] },
        { id: 'per_b', permission: 'shell', patterns: ['npm run lint'], always: ['npm *'] },
      ],
    }] },
    // Only the first is answered; OpenCode's reject cascade settles the second.
    onFrame: (frame) => (frame.kind === 'permission_request' && frame.requestId === 'per_a' ? { allow: false } : undefined),
  });

  const settledB = turn.frames.find((frame) => frame.requestId === 'per_b' && frame.kind !== 'permission_request');
  assert.equal(settledB?.kind, 'permission_resolved');
  assert.equal(findRequest(turn.requests, 'POST', /\/permission\/per_b\/reply$/), undefined);
  assert.deepEqual(opencodeRuntime.permissions.listPending('app-cascade'), []);
});

test('a message that cannot be normalized fails explicitly', async () => {
  const turn = await runTurn({
    scenario: { steps: [{ type: 'reasoning', text: 'thinking' }, { type: 'text', text: 'still answered' }] },
    normalizeMessage: (raw, sessionId) => {
      if ((raw as any).message?.content?.[0]?.type === 'reasoning') {
        throw new Error('cannot normalize this one');
      }
      return sessionsProvider.normalizeMessage(raw, sessionId);
    },
  });

  assert.match(String(turn.error?.message), /cannot normalize/);
  assert.equal(turn.frames.at(-1)?.exitCode, 1);
});

test('turn servers a killed CloudCLI left running are stopped, and nothing else', { skip: process.platform !== 'linux' }, async () => {
  const deadOwner = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => deadOwner.once('exit', resolve));
  const keepAlive = 'setInterval(() => {}, 1000)';
  const start = (args: string[], ownerPid: number) => spawn(process.execPath, ['-e', keepAlive, ...args], {
    env: { ...process.env, CLOUDCLI_OPENCODE_OWNER_PID: String(ownerPid) },
    stdio: 'ignore',
  });
  const orphan = start(['serve', '--hostname=127.0.0.1', '--port=1'], deadOwner.pid!);
  const ownedByLiveCloudCli = start(['serve', '--hostname=127.0.0.1', '--port=2'], process.pid);
  const leftoverCommand = start(['npm', 'run', 'dev'], deadOwner.pid!);
  await new Promise((resolve) => setTimeout(resolve, 300));

  try {
    assert.ok(await reapOrphanedOpenCodeServers() >= 1);
    assert.ok(await waitForExit(orphan.pid!), 'the orphaned turn server is stopped');
    assert.equal(isProcessAlive(ownedByLiveCloudCli.pid!), true, 'a live CloudCLI\'s server is left alone');
    assert.equal(isProcessAlive(leftoverCommand.pid!), true, 'a command the agent left running is left alone');
  } finally {
    for (const child of [orphan, ownedByLiveCloudCli, leftoverCommand]) {
      child.kill('SIGKILL');
    }
  }
});

test('the leftover-server sweep only trusts owner pids from its own PID namespace', { skip: process.platform !== 'linux' }, async () => {
  // A CloudCLI on the host also sees a container's processes in /proc; their
  // owner pid is the container's and would look dead from the host.
  const deadOwner = spawn(process.execPath, ['-e', '']);
  await new Promise((resolve) => deadOwner.once('exit', resolve));
  const keepAlive = 'setInterval(() => {}, 1000)';
  const sameNamespace = spawn(process.execPath, ['-e', keepAlive], { stdio: 'ignore' });
  const otherNamespace = spawn(process.execPath, ['-e', keepAlive], { stdio: 'ignore' });

  const procRoot = path.join(tempRoot, 'fake-proc');
  const addProcess = async (pid: number, namespace: string) => {
    const dir = path.join(procRoot, String(pid));
    await mkdir(path.join(dir, 'ns'), { recursive: true });
    await writeFile(path.join(dir, 'environ'), `PATH=/usr/bin\0CLOUDCLI_OPENCODE_OWNER_PID=${deadOwner.pid}\0`);
    await writeFile(path.join(dir, 'cmdline'), 'opencode\0serve\0--hostname=127.0.0.1\0--port=4242\0');
    await symlink(namespace, path.join(dir, 'ns', 'pid'));
  };
  await mkdir(path.join(procRoot, 'self', 'ns'), { recursive: true });
  await symlink('pid:[4026531836]', path.join(procRoot, 'self', 'ns', 'pid'));
  await addProcess(sameNamespace.pid!, 'pid:[4026531836]');
  await addProcess(otherNamespace.pid!, 'pid:[4026532999]');

  try {
    // Without its own namespace to compare against, it stops nothing.
    await mkdir(path.join(tempRoot, 'proc-without-self'), { recursive: true });
    assert.equal(await reapOrphanedOpenCodeServers(path.join(tempRoot, 'proc-without-self')), 0);

    assert.equal(await reapOrphanedOpenCodeServers(procRoot), 1);
    assert.ok(await waitForExit(sameNamespace.pid!), 'the leftover server of this namespace is stopped');
    assert.equal(isProcessAlive(otherNamespace.pid!), true, 'a process of another PID namespace is left alone');
  } finally {
    sameNamespace.kill('SIGKILL');
    otherNamespace.kill('SIGKILL');
  }
});

test('resuming a V2 session selects its requested model and agent before prompting', async () => {
  const resumed = await runTurn({
    resumeSessionId: 'ses_existing',
    scenario: { sessions: { ses_existing: {} }, steps: [{ type: 'text', text: 'hi' }] },
  });
  assert.equal(resumed.error, null);
  assert.equal(resumed.frames.some((frame) => frame.kind === 'session_created'), false);
  assert.deepEqual(findRequest(resumed.requests, 'POST', /\/ses_existing\/model$/)?.body,
    { model: { providerID: 'github-copilot', id: 'gpt-5.6-terra' } });
});

test('a failed first turn backfilled with its app UUID still creates a native V2 session', async () => {
  const id = '85d76f23-cac4-48b9-9b8d-f67606c0a5da';
  const turn = await runTurn({ appSessionId: id, resumeSessionId: id,
    scenario: { newSessionId: 'ses_retry', steps: [{ type: 'text', text: 'ok' }] } });
  assert.equal(turn.error, null);
  assert.equal(turn.writer.sessionId, 'ses_retry');
  assert.ok(findRequest(turn.requests, 'POST', /^\/api\/session$/));
});

test('a prompt OpenCode refuses fails the turn', async () => {
  const turn = await runTurn({ scenario: { promptStatus: 400, steps: [] } });

  assert.match(String(turn.error?.message), /The prompt was refused/);
  assert.deepEqual(kinds(turn.frames), ['session_created', 'error', 'complete']);
  assert.equal(turn.frames.at(-1)?.exitCode, 1);
});

test('an error reported before the turn runs ends it with that error, once', async () => {
  const turn = await runTurn({ scenario: { steps: [{ type: 'error', name: 'ProviderModelNotFoundError', message: 'Model not found: x/y' }] } });

  assert.match(String(turn.error?.message), /Model not found/);
  assert.equal(turn.frames.filter((frame) => frame.kind === 'error').length, 1);
  assert.equal(turn.frames.at(-1)?.exitCode, 1);
});

test('shared host idle delay defaults to 30 minutes, with short tests and explicit overrides', async t => {
  const { acquireSharedOpenCodeServer, shutdownOpenCodeServers } = await import('../list/opencode/opencode-server.provider.js');
  setEnv('FAKE_OPENCODE_LOG', path.join(tempRoot, 'idle-delay.jsonl'));
  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify({ steps: [] }));
  const originalContext = process.env.NODE_TEST_CONTEXT;
  const originalIdle = process.env.CLOUDCLI_OPENCODE_SHARED_IDLE_MS;
  try {
    for (const [context, override, expected] of [
      [undefined, undefined, 1_800_000],
      ['child-v8', undefined, 200],
      ['child-v8', '45000', 45_000],
    ] as const) {
      const { server } = await acquireSharedOpenCodeServer(AbortSignal.timeout(10_000));
      setEnv('NODE_TEST_CONTEXT', context);
      setEnv('CLOUDCLI_OPENCODE_SHARED_IDLE_MS', override);
      // Observe the last lease's timer directly rather than waiting for real time to pass.
      const timer = t.mock.method(globalThis, 'setTimeout');
      server.close();
      timer.mock.restore();
      assert.equal(timer.mock.calls[0]?.arguments[1], expected);
    }
  } finally {
    setEnv('NODE_TEST_CONTEXT', originalContext);
    setEnv('CLOUDCLI_OPENCODE_SHARED_IDLE_MS', originalIdle);
    await shutdownOpenCodeServers();
  }
});

test('shutdown drains active private servers and shared leases without waiting for idle', async () => {
  const { shutdownOpenCodeServers, acquireSharedOpenCodeServer } = await import('../list/opencode/opencode-server.provider.js');
  setEnv('FAKE_OPENCODE_LOG', path.join(tempRoot, 'stop-hosts.jsonl'));
  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify({ steps: [] }));
  const signal = AbortSignal.timeout(10_000);
  const [privateHost, shared] = await Promise.all([startOpenCodeServer(signal), acquireSharedOpenCodeServer(signal)]);
  await shutdownOpenCodeServers();
  await Promise.all([privateHost.server.closed, shared.server.closed]);
  shared.server.close();
  shared.server.close();
});

test('a crashed shared host is evicted before the next turn', async () => {
  const logPath = path.join(tempRoot, 'restart.jsonl');
  const scenario = { steps: [], sessions: { ses_crash: {}, ses_ok: {} }, sessionSteps: { ses_crash: [{ type: 'crash' }] } };
  const first = await runTurn({ logPath, scenario, resumeSessionId: 'ses_crash' });
  assert.ok(first.error);
  const next = await runTurn({ logPath, scenario, resumeSessionId: 'ses_ok' });
  assert.equal(next.error, null);
  const starts = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(r => r.started);
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].pid, starts[1].pid);
});

test('a server that dies mid-turn fails the turn', async () => {
  const turn = await runTurn({ scenario: { steps: [{ type: 'text', text: 'partial' }, { type: 'crash' }] } });

  assert.ok(turn.error);
  assert.match(String(turn.frames.find((frame) => frame.kind === 'error')?.content), /OpenCode server/);
  assert.equal(turn.frames.at(-1)?.exitCode, 1);
});

test('V1 and unsupported major versions are refused before prompting', async () => {
  for (const version of ['1.19.5', '2.1.3', '3.0.0']) {
    const turn = await runTurn({ scenario: { version, steps: [] } });
    assert.match(String(turn.error?.message), /requires OpenCode V2/);
    assert.equal(turn.frames.at(-1)?.exitCode, 1);
    assert.equal(findRequest(turn.requests, 'POST', /\/prompt$/), undefined);
  }
});

test('a missing CLI is reported as not installed', async () => {
  const pathKey = findEnvKey('PATH');
  const previousPath = process.env[pathKey];
  process.env[pathKey] = path.join(tempRoot, 'empty-bin');
  try {
    const turn = await runTurn({ installed: false, scenario: { steps: [] } });
    assert.match(String(turn.frames.find((frame) => frame.kind === 'error')?.content), /OpenCode CLI is not installed/);
    assert.equal(turn.frames.at(-1)?.exitCode, 1);
  } finally {
    process.env[pathKey] = previousPath;
  }
});

test('permission modes map onto automatic replies', () => {
  assert.equal(resolveAutomaticPermissionReply('bypassPermissions', 'shell'), 'once');
  assert.equal(resolveAutomaticPermissionReply('acceptEdits', 'edit'), 'once');
  assert.equal(resolveAutomaticPermissionReply('acceptEdits', 'shell'), null);
  assert.equal(resolveAutomaticPermissionReply('plan', 'shell'), null);
  assert.equal(resolveAutomaticPermissionReply('default', 'external_directory'), null);
  assert.equal(resolveAutomaticPermissionReply(undefined, 'shell'), null);

  assert.equal(toOpenCodePermissionReply({ allow: true }), 'once');
  assert.equal(toOpenCodePermissionReply({ allow: true, rememberEntry: 'always' }), 'always');
  assert.equal(toOpenCodePermissionReply({ allow: false, rememberEntry: 'always' }), 'reject');
});

test('remembered approvals cover a request only when every pattern matches', () => {
  const approvals = [{ permission: 'shell', pattern: 'git status *' }, { permission: 'external_directory', pattern: '/home/u/.cloudcli/assets/*' }];

  assert.equal(isCoveredByApprovals(approvals, 'shell', ['git status']), true);
  assert.equal(isCoveredByApprovals(approvals, 'shell', ['git status --short']), true);
  assert.equal(isCoveredByApprovals(approvals, 'shell', ['git statusx']), false);
  assert.equal(isCoveredByApprovals(approvals, 'shell', ['git status', 'git push']), false);
  assert.equal(isCoveredByApprovals(approvals, 'edit', ['git status']), false);
  assert.equal(isCoveredByApprovals(approvals, 'external_directory', ['/home/u/.cloudcli/assets/*']), true);
  assert.equal(isCoveredByApprovals(undefined, 'shell', ['git status']), false);
  assert.equal(isCoveredByApprovals(approvals, 'shell', []), false);
});

test('question answers are read as one label list per question', () => {
  const questions = [{ question: 'Which color?' }, { question: 'Which sizes?' }];

  assert.deepEqual(readQuestionAnswers({ answers: [['Red'], ['Small', 'Large, wide']] }, questions), [['Red'], ['Small', 'Large, wide']]);
  assert.deepEqual(readQuestionAnswers({ answers: [['Red']] }, questions), [['Red'], []]);
  assert.deepEqual(readQuestionAnswers({ answers: { 'Which color?': 'Blue', 'Which sizes?': '' } }, questions), [['Blue'], []]);
  assert.deepEqual(readQuestionAnswers(undefined, questions), [[], []]);
});


test('ordinary resume preserves a native custom agent', async () => {
  const turn = await runTurn({
    resumeSessionId: 'ses_custom',
    scenario: { sessions: { ses_custom: { agent: 'reviewer' } }, steps: [] },
  });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/agent$/), undefined);
});

test('text deltas and tool start events reach the chat before completion', async () => {
  const turn = await runTurn({
    scenario: {
      messages: { msg_running: { id: 'msg_running', type: 'assistant', time: { created: 1 }, content: [
        { type: 'tool', id: 'tool_1', name: 'shell', state: { status: 'running', input: { command: 'sleep 5' } } },
      ] } },
      events: [
        { type: 'session.text.delta', data: { sessionID: 'ses_fake_new', assistantMessageID: 'msg_stream', ordinal: 0, delta: 'Hello' } },
        { type: 'session.text.delta', data: { sessionID: 'ses_fake_new', assistantMessageID: 'msg_stream', ordinal: 0, delta: ' world' } },
        { type: 'session.tool.called', data: { sessionID: 'ses_fake_new', assistantMessageID: 'msg_running', id: 'tool_1' } },
        { type: 'session.tool.progress', data: { sessionID: 'ses_fake_new', assistantMessageID: 'msg_running', id: 'tool_1', metadata: { output: 'working' } } },
      ], steps: [],
    },
  });
  assert.equal(turn.error, null);
  assert.deepEqual(turn.frames.filter((f) => f.id === 'msg_stream_text_0').map((f) => f.content), ['Hello', 'Hello world']);
  assert.ok(turn.frames.some((f) => f.kind === 'tool_use' && f.toolId === 'tool_1' && !f.toolResult));
  assert.ok(turn.frames.some((f) => f.toolProgress === 'working'));
});


test('background children survive the foreground complete and can be stopped individually', async () => {
  let tasks: unknown[] = [];
  let stopping: Promise<boolean> | undefined;
  const turn = await runTurn({
    appSessionId: 'app-background',
    scenario: { steps: [{ type: 'background', childID: 'ses_background' }] },
    onFrame(frame) {
      if (frame.kind === 'complete') {
        tasks = opencodeRuntime.listBackgroundWork();
        stopping = opencodeRuntime.stopBackgroundTask('app-background', 'ses_background');
      }
    },
  });
  assert.equal(turn.error, null);
  assert.equal(await stopping, true);
  assert.equal(tasks.length, 1);
  assert.equal(turn.frames.filter((f) => f.kind === 'complete').length, 1);
  assert.ok(findRequest(turn.requests, 'POST', /\/ses_background\/interrupt$/));
  assert.deepEqual(opencodeRuntime.listBackgroundWork(), []);
  assert.ok(await waitForExit(turn.serverPid!));
});

for (const timeout of [false, true]) {
  test(`replacement waits for native followup interruption before subscribing (timeout=${timeout})`, async () => {
    const appSessionId = `app-drain-${timeout}`;
    const logPath = path.join(tempRoot, `drain-${timeout}.jsonl`);
    const scenario = {
      drainMs: timeout ? 6500 : 300, holdFollowup: true,
      turns: [[{ type: 'background-shell', shellID: 'sh_drain' }], [{ type: 'text', text: 'replacement answer' }]],
    };
    let ready!: () => void;
    const active = new Promise<void>(resolve => { ready = resolve; });
    const first = runTurn({ appSessionId, logPath, scenario, onFrame(frame) {
      if (frame.content === 'followup running') ready();
    } });
    await Promise.race([active, first]);
    const next = await runTurn({ appSessionId, logPath, scenario, resumeSessionId: 'ses_fake_new', command: 'continue' });
    const previous = await first;
    assert.equal(previous.frames.filter(frame => frame.kind === 'complete').length, 1);
    assert.equal(next.starts, 1);
    assert.equal(next.frames.filter(frame => frame.kind === 'complete').length, 1);
    const routes = next.requests.filter(row => /\/(event|interrupt|prompt|wait)$/.test(row.path) || row.idle)
      .map(row => row.idle ? 'idle' : row.path.split('/').pop());
    if (timeout) {
      assert.match(next.error?.message ?? '', /timed out.*idle/i);
      assert.ok(next.frames.some(frame => frame.kind === 'error' && /idle/i.test(frame.content)));
      assert.equal(next.frames.at(-1)?.exitCode, 1);
      assert.deepEqual(routes, ['event', 'prompt', 'interrupt', 'wait']);
      // Even after the old runtime is gone, an explicit retry on the warm host
      // still has to cross the fence. No automatic resubmission is allowed.
      const retry = await runTurn({ appSessionId, logPath, scenario, resumeSessionId: 'ses_fake_new', command: 'retry' });
      assert.equal(retry.error, null);
      assert.equal(retry.starts, 1);
      assert.deepEqual(retry.requests.filter(row => /\/(event|prompt|wait)$/.test(row.path) || row.idle)
        .map(row => row.idle ? 'idle' : row.path.split('/').pop()),
      ['event', 'prompt', 'wait', 'wait', 'idle', 'event', 'prompt']);
    } else {
      assert.equal(next.error, null);
      assert.ok(next.frames.some(frame => frame.content === 'replacement answer'));
      assert.deepEqual(routes, ['event', 'prompt', 'interrupt', 'wait', 'idle', 'event', 'prompt']);
    }
    assert.equal(isOpenCodeSessionActive(appSessionId), false);
    assert.ok(await waitForExit(previous.serverPid!));
  });
}

test('continueRun retains both tasks, the stream and child prompts while steering the next turn', async () => {
  const appSessionId = 'app-continue';
  const childID = 'ses_child_live';
  const logPath = path.join(tempRoot, 'continue.jsonl');
  const shell = { id: 'shl_live', command: 'pwd', status: 'running', metadata: { background: true } };
  const event = (name: string, data: Frame) => ({ type: 'event', name, data });
  const permission = { permission: 'shell', patterns: ['pwd'], always: [] };
  const scenario = {
    steps: [],
    sessions: { [childID]: { parentID: 'ses_fake_new' } },
    followupOnModelSwitch: true,
    models: [{ id: 'gpt-5.6-terra', providerID: 'github-copilot', enabled: true, variants: [{ id: 'high' }] }],
    turns: [
      [
        event('session.shell.started', { shell }),
        event('session.created', { sessionID: childID, parentID: 'ses_fake_new' }),
        event('session.execution.started', { sessionID: childID }),
        event('permission.asked', { id: 'per_parent', ...permission }),
        event('permission.asked', { id: 'per_child', sessionID: childID, ...permission }),
        event('question.asked', { id: 'frm_child', sessionID: childID, questions: [] }),
        { type: 'text', text: 'first answer' },
      ],
      [
        { type: 'wait-for-steer' },
        { type: 'permission', id: 'per_next', ...permission },
        event('session.shell.ended', { shell: { ...shell, status: 'exited', exit: 0 }, output: { output: 'done' } }),
        event('session.execution.succeeded', { sessionID: childID }),
        event('session.synthetic', { text: 'child done', metadata: { source: 'subagent', childID, state: 'completed' } }),
        { type: 'text', text: 'second answer' },
        { type: 'background-shell', shellID: 'shl_after' },
      ],
    ],
  };
  let ready!: () => void;
  const complete = new Promise<void>(resolve => { ready = resolve; });
  const first = runTurn({ appSessionId, logPath, scenario, onFrame(frame) {
    if (frame.kind === 'complete') ready();
  } });
  await Promise.race([complete, first]);
  assert.equal(opencodeRuntime.listBackgroundWork()[0]?.tasks.length, 2);
  let steered: Promise<boolean> | undefined;
  let pending: string[] = [];
  let tasks: string[] = [];
  const second = await runTurn({
    appSessionId, logPath, scenario, resumeSessionId: 'ses_fake_new', command: 'continue', effort: 'high', permissionMode: 'bypassPermissions',
    onFrame(frame) {
      if (frame.content !== 'ready to steer') return;
      tasks = opencodeRuntime.listBackgroundWork().flatMap(entry => entry.tasks.map(task => task.taskId));
      pending = opencodeRuntime.permissions.listPending(appSessionId).map(prompt => prompt.requestId);
      opencodeRuntime.permissions.resolve('per_child', { allow: true });
      opencodeRuntime.permissions.resolve('frm_child', { allow: false });
      steered = opencodeRuntime.steer(appSessionId, 'more', { messageId: 'steer-2' });
    },
  });
  const previous = await first;
  assert.equal(previous.error, null);
  assert.equal(second.error, null);
  assert.equal(previous.serverPid, second.serverPid);
  assert.equal(second.starts, 1);
  assert.equal(findRequest(second.requests, 'POST', /\/model$/)?.body.model.variant, 'high');
  assert.equal(second.requests.filter(row => row.path?.endsWith('/event')).length, 1);
  assert.ok(!second.requests.some(row => row.path?.endsWith('/interrupt') || row.path?.endsWith('/wait') || row.path?.includes('/shell/')));
  assert.deepEqual(tasks, ['shl_live', childID]);
  assert.deepEqual(pending, ['per_child', 'frm_child']);
  assert.ok(second.requests.some(row => row.path?.includes('/ses_child_live/permission/per_child') && row.body.decision === 'once'));
  assert.ok(second.requests.some(row => row.path?.includes('/ses_child_live/form/frm_child')));
  assert.ok(second.requests.some(row => row.path?.includes('/permission/per_next') && row.body.decision === 'once'));
  assert.equal(await steered, true);
  assert.ok(second.frames.some(frame => frame.steerMessageId === 'steer-2'));
  assert.equal(previous.frames.filter(frame => frame.kind === 'complete').length, 1);
  assert.equal(second.frames.filter(frame => frame.kind === 'complete').length, 1);
  assert.ok(second.frames.some(frame => frame.content === 'second answer'));
  assert.ok(second.frames.some(frame => frame.toolResult?.content === 'done'));
  assert.ok(second.frames.some(frame => frame.content === 'Background result received'));
  assert.deepEqual(second.frames.filter(frame => frame.kind === 'task_notification').map(frame => frame.taskId),
    [childID, 'shl_after']);
  assert.ok(!second.frames.some(frame => frame.content === 'child done' || frame.content === 'background finished'));
  assert.ok(second.frames.some(frame => frame.taskId === 'shl_after' && frame.event === 'notification'));
  assert.deepEqual(opencodeRuntime.listBackgroundWork(), []);
  assert.equal(isOpenCodeSessionActive(appSessionId), false);
  assert.ok(await waitForExit(second.serverPid!));
});

test('continueRun rejects only the new caller if preparing the prompt fails', async () => {
  const appSessionId = 'app-continue-error';
  const logPath = path.join(tempRoot, 'continue-error.jsonl');
  const scenario = { steps: [{ type: 'background', childID: 'ses_continue_error_child' }] };
  let ready!: () => void;
  const complete = new Promise<void>(resolve => { ready = resolve; });
  const first = runTurn({ appSessionId, logPath, scenario, onFrame(frame) { if (frame.kind === 'complete') ready(); } });
  await Promise.race([complete, first]);
  const second = await runTurn({ appSessionId, logPath, scenario, resumeSessionId: 'ses_fake_new', command: ' ' });
  const previous = await first;
  assert.equal(previous.error, null);
  assert.equal(previous.frames.some(frame => frame.kind === 'error'), false);
  assert.match(second.error?.message ?? '', /needs a message/);
  assert.equal(second.frames.filter(frame => frame.kind === 'complete' && frame.exitCode === 1).length, 1);
  assert.equal(isOpenCodeSessionActive(appSessionId), false);
  assert.ok(await waitForExit(previous.serverPid!));
});

test('a missing native session id retires the previous background host before starting fresh', async () => {
  let foregroundDone!: () => void;
  const foreground = new Promise<void>((resolve) => { foregroundDone = resolve; });
  const older = runTurn({
    appSessionId: 'app-overlap',
    scenario: { steps: [{ type: 'background', childID: 'ses_previous_child' }] },
    onFrame(frame) { if (frame.kind === 'complete') foregroundDone(); },
  });
  await foreground;
  assert.equal(opencodeRuntime.listBackgroundWork().length, 1);
  const newer = await runTurn({ appSessionId: 'app-overlap', scenario: { steps: [{ type: 'text', text: 'Next turn' }] } });
  const previous = await older;
  assert.equal(newer.error, null);
  assert.equal(previous.error, null);
  assert.ok(findRequest(previous.requests, 'POST', /\/ses_previous_child\/interrupt$/));
  assert.equal(previous.frames.filter((frame) => frame.kind === 'complete').length, 1);
  assert.equal(newer.frames.filter((frame) => frame.kind === 'complete').length, 1);
  assert.deepEqual(opencodeRuntime.listBackgroundWork(), []);
  assert.ok(await waitForExit(previous.serverPid!));
  assert.ok(await waitForExit(newer.serverPid!));
});

test('choice forms forward native values without translating custom text that matches a label', async () => {
  const answer = { color: 'b', sizes: ['l', 'Large, wide'] };
  const turn = await runTurn({
    scenario: { steps: [{ type: 'form', directory: projectDir, form: {
      id: 'frm_choices', sessionID: 'ses_fake_new', title: 'Questions',
      fields: [
        { key: 'color', type: 'string', custom: false, options: [{ label: 'Blue', value: 'b' }] },
        { key: 'sizes', type: 'multiselect', custom: true, options: [{ label: 'Large, wide', value: 'l' }] },
      ],
    } }] },
    onFrame: (frame) => frame.kind === 'permission_request' ? { allow: true, updatedInput: { answer } } : undefined,
  });
  assert.equal(turn.error, null);
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/form\/frm_choices\/reply$/)?.body, { answer });
});

test('invalid numeric answers retain the form and accept a corrected native answer', async () => {
  let attempts = 0;
  const turn = await runTurn({
    scenario: { steps: [{ type: 'form', directory: projectDir, form: {
      id: 'frm_count', sessionID: 'ses_fake_new', title: 'Count',
      fields: [{ key: 'count', type: 'integer', required: true, minimum: 1, maximum: 5 }],
    } }] },
    onFrame(frame) {
      if (frame.kind !== 'permission_request') return;
      attempts += 1;
      if (attempts === 1) return { allow: true, updatedInput: { answers: [['abc']] } };
      assert.ok(frame.context.validationError);
      assert.equal(opencodeRuntime.permissions.listPending('app-session').length, 1);
      return { allow: true, updatedInput: { answer: { count: 3 } } };
    },
  });
  assert.equal(turn.error, null);
  assert.equal(attempts, 2);
  assert.equal(turn.frames.filter((frame) => frame.kind === 'permission_resolved').length, 1);
  assert.equal(turn.frames.some((frame) => frame.kind === 'error'), false);
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/form\/frm_count\/reply$/)?.body, { answer: { count: 3 } });
});

test('a native form rejection is retryable without completing the turn or withdrawing the prompt', async () => {
  let attempts = 0;
  const turn = await runTurn({
    scenario: { formReplyFailures: 1, steps: [questionStep] },
    onFrame(frame) {
      if (frame.kind !== 'permission_request') return;
      attempts += 1;
      return { allow: true, updatedInput: { answers: [['Red'], ['Small']] } };
    },
  });
  assert.equal(turn.error, null);
  assert.equal(attempts, 2);
  assert.equal(turn.frames.filter((frame) => frame.kind === 'permission_resolved').length, 1);
  assert.equal(turn.frames.filter((frame) => frame.kind === 'complete').length, 1);
});


async function withNativeClient(scenario: Record<string, unknown>, run: (client: OpenCodeClient) => Promise<void>) {
  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify({ steps: [], ...scenario }));
  setEnv('FAKE_OPENCODE_LOG', path.join(tempRoot, `requests-${++logCounter}.jsonl`));
  const { client, server } = await startOpenCodeServer(AbortSignal.timeout(20_000));
  try {
    await run(client);
  } finally {
    server.close();
  }
}

test('new sessions distinguish explicit normal mode from the configured plan default', async () => {
  await withNativeClient({ defaultAgent: 'plan' }, async (client) => {
    for (const [permissionMode, explicit, expected] of [
      ['default', true, 'build'], ['acceptEdits', true, 'build'], ['bypassPermissions', true, 'build'],
      ['default', false, 'plan'], ['plan', true, 'plan'],
    ] as const) {
      const created = await prepareOpenCodeSession(client, { sessionID: null, appSessionId: null,
        directory: projectDir, permissionMode, permissionModeExplicit: explicit,
      }, AbortSignal.timeout(5000));
      assert.equal((await client.session.get({ sessionID: created.id })).agent, expected);
    }
  });
});

test('leaving plan preserves recovery state across agentSwitchFailures and retry without mutating OpenCode metadata', async () => {
  const appId = 'app-plan-retry';
  sessionsDb.createAppSession(appId, 'opencode', projectDir);
  sessionsDb.assignProviderSessionId(appId, 'ses_plan');
  sessionExtensionsDb.setPreviousAgent(appId, 'reviewer', { provider: 'opencode', appSessionId: appId });
  await withNativeClient({ agentSwitchFailures: 1, sessions: {
    ses_plan: { agent: 'plan', metadata: { unrelated: 'keep' } },
  } }, async (client) => {
    const input = { sessionID: 'ses_plan', appSessionId: appId, directory: projectDir,
      permissionMode: 'default', permissionModeExplicit: true };
    await assert.rejects(prepareOpenCodeSession(client, input, AbortSignal.timeout(5000)));
    const failed = await client.session.get({ sessionID: 'ses_plan' });
    assert.equal(failed.agent, 'plan');
    assert.equal(sessionExtensionsDb.getPreviousAgent(appId), 'reviewer');
    await prepareOpenCodeSession(client, input, AbortSignal.timeout(5000));
    const resumed = await client.session.get({ sessionID: 'ses_plan' });
    assert.equal(resumed.agent, 'reviewer');
    assert.equal(sessionExtensionsDb.getPreviousAgent(appId), null);
    assert.equal(resumed.metadata?.unrelated, 'keep');
  });
});

test('resume preserves the stored native agent name, including after a plan turn', async () => {
  const appId = 'app-legacy-assistant';
  sessionsDb.createAppSession(appId, 'opencode', projectDir);
  sessionsDb.assignProviderSessionId(appId, 'ses_legacy');
  await withNativeClient({ defaultAgent: 'reviewer', sessions: {
    ses_legacy: { agent: 'cloudcli-assistant' },
  } }, async (client) => {
    const input = { sessionID: 'ses_legacy', appSessionId: appId, directory: projectDir,
      permissionMode: 'default', permissionModeExplicit: true };
    for (const [mode, agent] of [['default', 'cloudcli-assistant'], ['plan', 'plan'], ['default', 'cloudcli-assistant']]) {
      await prepareOpenCodeSession(client, { ...input, permissionMode: mode }, AbortSignal.timeout(5000));
      assert.equal((await client.session.get({ sessionID: input.sessionID })).agent, agent);
    }
  });
});

test('Roz appends its task MCP to the native OpenCode configuration', async t => {
  const { rozHostConfig } = await import('@/modules/providers/list/opencode/roz-host.provider.js');
  const native = {
    default_agent: 'reviewer', agents: { reviewer: { mode: 'primary' } },
    permissions: [{ action: 'edit', resource: '*', effect: 'ask' }],
    mcp: { servers: { local: { type: 'local', command: ['test'] } } },
  };
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  });
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify(native);
  const config = JSON.parse(rozHostConfig({ task: '', capability: 'test-only' })!);
  assert.equal(config.mcp.servers.cloudcli_roz.headers.Authorization, 'Bearer test-only');
  delete config.mcp.servers.cloudcli_roz;
  assert.deepEqual(config, native);
  assert.equal(rozHostConfig({ task: 'task-id', capability: '' }), undefined);
});

test('native model variants survive passive resume and an explicit default can reset them', async () => {
  await withNativeClient({ modelSwitchFailures: 1, sessions: {
    ses_model: { agent: 'reviewer', model: { providerID: 'custom', id: 'reasoner', variant: 'deep' } },
  } }, async (client) => {
    const input = { sessionID: 'ses_model', appSessionId: 'app', directory: projectDir,
      permissionMode: 'default', permissionModeExplicit: false, model: { providerID: 'custom', id: 'reasoner' } };
    await assert.rejects(prepareOpenCodeSession(client, input, AbortSignal.timeout(5000)));
    assert.equal((await client.session.get({ sessionID: 'ses_model' })).model?.variant, 'deep');
    await prepareOpenCodeSession(client, input, AbortSignal.timeout(5000));
    assert.equal((await client.session.get({ sessionID: 'ses_model' })).model?.variant, 'deep');
    await prepareOpenCodeSession(client, { ...input, model: { ...input.model, variant: 'default' } }, AbortSignal.timeout(5000));
    assert.equal((await client.session.get({ sessionID: 'ses_model' })).model?.variant, 'default');
    await prepareOpenCodeSession(client, { ...input, model: { providerID: 'custom', id: 'other' } }, AbortSignal.timeout(5000));
    assert.equal((await client.session.get({ sessionID: 'ses_model' })).model?.variant, undefined);
  });
});

test('an explicit default effort reaches the native model switch', async () => {
  const turn = await runTurn({ resumeSessionId: 'ses_effort', effort: 'default', scenario: {
    sessions: { ses_effort: { agent: 'build', model: { providerID: 'github-copilot', id: 'gpt-5.6-terra', variant: 'deep' } } }, steps: [],
  } });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/model$/)?.body.model.variant, 'default');
});

test('a native plan session is preserved on passive resume', async () => {
  const turn = await runTurn({
    resumeSessionId: 'ses_plan', permissionMode: 'default',
    scenario: { sessions: { ses_plan: { agent: 'plan' } }, steps: [] },
  });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/agent$/), undefined);
});

test('leaving a CloudCLI plan restores the saved agent instead of the current default', async () => {
  const appId = 'app-leave-plan';
  sessionsDb.createAppSession(appId, 'opencode', projectDir);
  sessionsDb.assignProviderSessionId(appId, 'ses_plan');
  sessionExtensionsDb.setPreviousAgent(appId, 'reviewer', { provider: 'opencode', appSessionId: appId });
  const turn = await runTurn({
    appSessionId: appId,
    preserveExtensions: true,
    resumeSessionId: 'ses_plan', permissionMode: 'default', permissionModeExplicit: true,
    scenario: {
      defaultAgent: 'build',
      sessions: { ses_plan: { agent: 'plan' } },
      steps: [],
    },
  });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/agent$/)?.body.agent, 'reviewer');
  assert.equal(findRequest(turn.requests, 'PATCH', /\/ses_plan$/), undefined);
  assert.equal(sessionExtensionsDb.getPreviousAgent(appId), null);
});

test('leaving a legacy OpenCode plan still reads metadata.cloudcliPreviousAgent read-only without patching OpenCode', async () => {
  const turn = await runTurn({
    appSessionId: 'app-legacy-plan',
    resumeSessionId: 'ses_legacy_plan', permissionMode: 'default', permissionModeExplicit: true,
    scenario: {
      defaultAgent: 'build',
      sessions: { ses_legacy_plan: { agent: 'plan', metadata: { cloudcliPreviousAgent: 'reviewer' } } },
      steps: [],
    },
  });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/agent$/)?.body.agent, 'reviewer');
  assert.equal(findRequest(turn.requests, 'PATCH', /\/ses_legacy_plan$/), undefined);
});

test('passive resume preserves plan metadata and ignores stale local plan selections', async () => {
  for (const agent of ['plan', 'reviewer']) {
    const appId = `app-passive-${agent}`;
    sessionsDb.createAppSession(appId, 'opencode', projectDir);
    sessionsDb.assignProviderSessionId(appId, `ses_passive_${agent}`);
    sessionExtensionsDb.setPreviousAgent(appId, 'reviewer', { provider: 'opencode', appSessionId: appId });
    const turn = await runTurn({
      appSessionId: appId,
      preserveExtensions: true,
      resumeSessionId: `ses_passive_${agent}`, permissionMode: agent === 'plan' ? 'default' : 'plan',
      scenario: { sessions: { [`ses_passive_${agent}`]: { agent } }, steps: [] },
    });
    assert.equal(turn.error, null);
    assert.equal(findRequest(turn.requests, 'POST', /\/agent$/), undefined);
    assert.equal(sessionExtensionsDb.getPreviousAgent(appId), 'reviewer');
  }
});

test('explicitly entering plan remembers the native custom agent', async () => {
  const turn = await runTurn({
    appSessionId: 'app-enter-plan',
    resumeSessionId: 'ses_review', permissionMode: 'plan', permissionModeExplicit: true,
    scenario: { sessions: { ses_review: { agent: 'reviewer' } }, steps: [] },
  });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/agent$/)?.body.agent, 'plan');
  assert.equal(findRequest(turn.requests, 'PATCH', /\/ses_review$/), undefined);
  assert.equal(sessionExtensionsDb.getPreviousAgent('app-enter-plan'), 'reviewer');
});

for (const configured of ['reviewer', 'plan']) {
  test(`explicitly leaving a native plan uses a non-plan agent (default=${configured})`, async () => {
    const turn = await runTurn({
      resumeSessionId: 'ses_plan', permissionMode: 'default', permissionModeExplicit: true,
      scenario: { defaultAgent: configured, sessions: { ses_plan: { agent: 'plan' } }, steps: [] },
    });
    assert.equal(turn.error, null);
    assert.equal(findRequest(turn.requests, 'POST', /\/agent$/)?.body.agent, configured === 'plan' ? 'build' : configured);
  });
}

test('explicit normal permission mode preserves a custom native agent', async () => {
  const turn = await runTurn({
    resumeSessionId: 'ses_custom', permissionMode: 'acceptEdits', permissionModeExplicit: true,
    scenario: { sessions: { ses_custom: { agent: 'reviewer' } }, steps: [] },
  });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/agent$/), undefined);
});

test('detached child notifications survive a delay and finish their parent followup', async () => {
  const turn = await runTurn({ scenario: { steps: [{ type: 'detached-child', childID: 'ses_delayed' }] } });
  assert.equal(turn.error, null);
  assert.ok(turn.frames.some((frame) => frame.content === 'Background result received'));
  assert.equal(turn.frames.filter((frame) => frame.kind === 'complete').length, 1);
  assert.deepEqual(opencodeRuntime.listBackgroundWork(), []);
  assert.ok(await waitForExit(turn.serverPid!));
});

for (const stop of [false, true]) {
  test(`background shell stays alive through notification and followup (stop=${stop})`, async () => {
    let stopping: Promise<boolean> | undefined;
    let listed: ReturnType<typeof opencodeRuntime.listBackgroundWork> = [];
    const turn = await runTurn({
      scenario: { steps: [{ type: 'background-shell', shellID: 'shl_owned', stop }] },
      onFrame(frame) {
        if (frame.kind !== 'complete') return;
        listed = opencodeRuntime.listBackgroundWork();
        if (stop) stopping = opencodeRuntime.stopBackgroundTask('app-session', 'shl_owned');
      },
    });
    assert.equal(turn.error, null);
    assert.equal(listed[0]?.tasks[0]?.taskType, 'shell');
    assert.ok(turn.frames.some((frame) => frame.content === 'Background result received'));
    assert.equal(turn.frames.filter((frame) => frame.kind === 'complete').length, 1);
    if (stop) {
      assert.equal(await stopping, true);
      assert.ok(findRequest(turn.requests, 'DELETE', /\/shell\/shl_owned$/));
      assert.equal(findRequest(turn.requests, 'POST', /shl_owned\/interrupt$/), undefined);
    }
    assert.deepEqual(opencodeRuntime.listBackgroundWork(), []);
    assert.equal(await opencodeRuntime.stopBackgroundTask('app-session', 'shl_foreign'), false);
    assert.ok(await waitForExit(turn.serverPid!));
  });
}

test('native skill invocation attaches its id and retains arguments and files', async () => {
  const turn = await runTurn({ command: '/review check changes', files: [{ path: '/tmp/review.txt', name: 'review.txt' }],
    scenario: { skills: [{ id: 'review', name: 'Review', path: '/tmp/skill', description: 'Review code' }], steps: [] } });
  assert.equal(turn.error, null);
  const prompt = findRequest(turn.requests, 'POST', /\/prompt$/)?.body;
  assert.deepEqual(prompt.skills, [{ id: 'review', mention: { start: 0, end: 7, text: '/review' } }]);
  assert.equal(prompt.text, '/review check changes');
  assert.equal(prompt.files[0].name, 'review.txt');
});

test('native commands and compact use their own APIs', async () => {
  const command = await runTurn({ command: '/review check changes', scenario: { commands: [{ name: 'review' }], steps: [] } });
  assert.equal(command.error, null);
  assert.equal(findRequest(command.requests, 'POST', /\/prompt$/), undefined);
  assert.deepEqual(findRequest(command.requests, 'POST', /\/command$/)?.body, { name: 'review', text: 'check changes' });
  const compact = await runTurn({ command: '/compact', scenario: { steps: [] } });
  assert.equal(compact.error, null);
  assert.ok(findRequest(compact.requests, 'POST', /\/compact$/));
  assert.equal(findRequest(compact.requests, 'POST', /\/prompt$/), undefined);
});


test('explicit skill mentions remain unambiguous beside a native command and inside text', async () => {
  const turn = await runTurn({ command: 'Please /skill:review check changes', scenario: {
    commands: [{ name: 'review' }], skills: [{ id: 'review', name: 'Review', path: '/skill.md' }], steps: [],
  } });
  assert.equal(turn.error, null);
  assert.equal(findRequest(turn.requests, 'POST', /\/command$/), undefined);
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/prompt$/)?.body.skills,
    [{ id: 'review', mention: { start: 7, end: 20, text: '/skill:review' } }]);
});

test('an unavailable explicit skill fails visibly instead of becoming ordinary prompt text', async () => {
  const turn = await runTurn({ command: '/skill:removed do work', scenario: { steps: [] } });
  assert.match(turn.error?.message ?? '', /skill not found: removed/);
  assert.equal(findRequest(turn.requests, 'POST', /\/prompt$/), undefined);
});


test('native menu waits for plugin activation and distinguishes command and skill collisions', async () => {
  setEnv('FAKE_OPENCODE_SCENARIO', JSON.stringify({ skills: [{ id: 'review', name: 'Review', path: '/skill.md' }],
    commands: [{ name: 'review' }], steps: [] }));
  setEnv('FAKE_OPENCODE_LOG', path.join(tempRoot, 'menu-requests.jsonl'));
  const { listOpenCodeInvocations } = await import('@/modules/providers/list/opencode/opencode-inputs.provider.js');
  const invocations = await listOpenCodeInvocations(projectDir);
  assert.deepEqual(invocations.map((entry) => [entry.name, entry.kind]),
    [['/compact', 'command'], ['/review', 'command'], ['/skill:review', 'skill']]);
});


test('a native command can carry a skill mention in its arguments', async () => {
  const turn = await runTurn({ command: '/review use /skill:checks', scenario: {
    commands: [{ name: 'review' }], skills: [{ id: 'checks', name: 'Checks', path: '/skill.md' }], steps: [],
  } });
  assert.equal(turn.error, null);
  assert.deepEqual(findRequest(turn.requests, 'POST', /\/command$/)?.body, {
    name: 'review', text: 'use /skill:checks',
    skills: [{ id: 'checks', mention: { start: 4, end: 17, text: '/skill:checks' } }],
  });
});


test('native Shell events forward the authoritative result under one history identity', async () => {
  const shell = { id: 'shl_native', command: 'pwd', cwd: '/repo', shell: 'sh', file: '/tmp/output', status: 'running', metadata: {}, time: { started: 1 } };
  const turn = await runTurn({ scenario: {
    newSessionId: 'ses_native_shell', steps: [], events: [
      { type: 'session.shell.started', data: { sessionID: 'ses_native_shell', shell } },
      { type: 'session.shell.ended', data: { sessionID: 'ses_native_shell', shell: { ...shell, status: 'exited', exit: 0 }, output: { output: '/repo', size: 5, cursor: 5, truncated: false } } },
    ],
  } });
  assert.equal(turn.error, null);
  const rows = turn.frames.filter((frame) => frame.toolId === shell.id);
  assert.ok(rows.length > 0);
  assert.equal(new Set(rows.map((row) => row.id)).size, 1);
  assert.equal(rows.at(-1)?.toolResult.content, '/repo');
});

test('revoking project approvals invalidates remembered chat approvals', async () => {
  const scenario = { newSessionId: 'ses_revoke', steps: [permissionStep(['pwd'], ['pwd'], 'shell', 'per_revoke')] };
  await runTurn({ scenario, appSessionId: 'app-revoke', onFrame: (frame) => frame.kind === 'permission_request' ? { allow: true, rememberEntry: 'always' } : undefined });
  clearOpenCodeRememberedApprovals('another_project');
  const remembered = await runTurn({ scenario, appSessionId: 'app-revoke' });
  assert.equal(remembered.frames.some((frame) => frame.kind === 'permission_request'), false);
  clearOpenCodeRememberedApprovals('prj_test');
  const revoked = await runTurn({ scenario, appSessionId: 'app-revoke', onFrame: (frame) => frame.kind === 'permission_request' ? { allow: false } : undefined });
  assert.equal(revoked.frames.some((frame) => frame.kind === 'permission_request'), true);
});


test('missed background completion and delivery events reconcile cards, release the registry and close the host', async () => {
  const dataDir = path.join(tempRoot, '.local', 'share', 'opencode');
  await mkdir(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'opencode.db');
  let initialTasks = 0;
  try {
    const turn = await runTurn({
      scenario: { newSessionId: 'ses_recovered_parent', steps: [
        { type: 'detached-child', childID: 'ses_recovered_child', missCompletionEvents: true },
      ] },
      onFrame(frame) {
        if (frame.kind !== 'complete') return;
        initialTasks = opencodeRuntime.listBackgroundWork()[0]?.tasks.length ?? 0;
        const db = new Database(dbPath);
        try {
          db.exec(`
            CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, time_busy INTEGER, time_idle INTEGER, idle_outcome TEXT);
            CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
          `);
          const now = Date.now();
          const insert = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)');
          insert.run('ses_recovered_parent', null, now, now, 'succeeded');
          insert.run('ses_recovered_child', 'ses_recovered_parent', now, now, 'succeeded');
          db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?)').run('msg_delivery', 'ses_recovered_parent', 'synthetic', 10,
            JSON.stringify({ time: { created: now }, metadata: { source: 'subagent', childID: 'ses_recovered_child', state: 'completed' } }));
        } finally {
          db.close();
        }
        // The registry is deliberately still stale here. Both live and history
        // normalization must prefer the persisted terminal execution anyway.
        const [card] = sessionsProvider.normalizeMessage({ type: 'session.message', message: {
          id: 'msg_card', type: 'assistant', time: { created: 1 }, content: [{
            type: 'tool', name: 'subagent', id: 'tool_background', time: { created: 1 }, state: {
              status: 'completed', input: { background: true }, content: [],
              metadata: { sessionID: 'ses_recovered_child', status: 'running' },
            },
          }],
        } }, 'app-session');
        assert.equal(card.subagent?.status, 'completed');
      },
    });
    assert.equal(initialTasks, 1);
    assert.equal(turn.error, null);
    assert.ok(turn.frames.some((frame) => frame.subagent?.status === 'completed'));
    assert.deepEqual(opencodeRuntime.listBackgroundWork(), []);
    assert.equal(turn.frames.filter((frame) => frame.kind === 'complete').length, 1);
    assert.equal(findRequest(turn.requests, 'POST', /interrupt$/), undefined);
    assert.ok(await waitForExit(turn.serverPid!));
  } finally {
    await rm(dbPath, { force: true });
  }
});

test('OpenCode limits Roz inbox steering to controlled replies', async t => {
  const { registerRozProviderHooks } = await import('../services/roz-mcp-bridge.service.js');
  t.after(() => registerRozProviderHooks(null));
  registerRozProviderHooks({
    resolveActiveContext: () => ({ owner: 1, task: 'task', role: 'executor', capability: '', reportToken: '', context: null }),
  });
  let direct: Promise<boolean> | undefined;
  let reply: Promise<boolean> | undefined;
  const result = await runTurn({
    scenario: { steps: [], steering: 'normal' },
    onFrame(frame) {
      if (frame.content !== 'ready to steer' || reply) return;
      direct = opencodeRuntime.steer('app-session', 'direct', { messageId: 'direct' });
      reply = opencodeRuntime.steer('app-session', 'new scope', { messageId: 'correction', rozReply: true });
    },
  });
  assert.equal(result.error, null);
  assert.equal(await direct, false);
  assert.equal(await reply, true);
  assert.ok(result.frames.some(frame => frame.steerMessageId === 'correction' && frame.content === 'new scope'));
});

for (const steering of ['normal', 'stranded'] as const) {
  test(`V2 steering ${steering}: native inbox reaches the transcript before completion`, async () => {
    let sent: Promise<boolean> | undefined;
    const messageId = 'eac02933-7e87-4ad7-8d38-c1a8f7fe1dc4';
    const result = await runTurn({
      scenario: { steps: [], steering },
      onFrame(frame) {
        if (frame.kind === 'text' && frame.content === 'ready to steer' && !sent) {
          sent = opencodeRuntime.steer('app-session', 'change course', { messageId });
        }
      },
    });
    assert.ok(sent);
    assert.equal(await sent, true);
    assert.equal(result.error, null);
    assert.equal(result.frames.filter(frame => frame.kind === 'error').length, 0);
    const echo = result.frames.findIndex(frame => frame.steerMessageId === messageId && frame.role === 'user');
    const completed = result.frames.findIndex(frame => frame.kind === 'complete');
    assert.ok(echo >= 0 && completed > echo, JSON.stringify(result.frames));
    assert.equal(result.frames[echo].content, 'change course');
    assert.equal(result.requests.filter(request => request.body?.delivery === 'steer' && request.method === 'POST').length, 1);
    const wakes = result.requests.filter(request => request.method === 'PATCH' && request.path.includes('/inbox/'));
    assert.equal(wakes.length, steering === 'stranded' ? 1 : 0);
    assert.equal(await opencodeRuntime.steer('app-session', 'late', { messageId: 'late' }), false);
  });
}

test('V2 steering skips an aborted draining turn and targets the replacement turn', async () => {
  const sessionId = 'steer-after-abort';
  let markTurn1Live!: () => void;
  const turn1Live = new Promise<void>((resolve) => { markTurn1Live = resolve; });

  const turn1Promise = runTurn({
    appSessionId: sessionId,
    scenario: { steps: [{ type: 'text', text: 'turn-1-live' }, { type: 'hang' }], abortDelayMs: 600 },
    onFrame(frame) {
      if (frame.kind === 'text' && frame.content === 'turn-1-live') {
        markTurn1Live();
      }
    },
  });

  await turn1Live;
  const abortPromise = opencodeRuntime.abort(sessionId);
  // Turn 1 is marked aborted synchronously but still draining in liveTurns for abortDelayMs.
  assert.equal(await opencodeRuntime.steer(sessionId, 'should-not-hit-aborted', { messageId: 'ignored' }), false);

  let sent: Promise<boolean> | undefined;
  const messageId = '5a0c3a44-1f12-4c1b-9a21-8f2a90ef3301';
  const turn2Result = await runTurn({
    appSessionId: sessionId,
    scenario: { steps: [], steering: 'normal' },
    onFrame(frame) {
      if (frame.kind === 'text' && frame.content === 'ready to steer' && !sent) {
        sent = opencodeRuntime.steer(sessionId, 'steer replacement', { messageId });
      }
    },
  });

  assert.equal(await abortPromise, true);
  await turn1Promise;
  assert.ok(sent);
  assert.equal(await sent, true);
  assert.equal(turn2Result.error, null);
  assert.equal(turn2Result.requests.filter(request => request.body?.delivery === 'steer' && request.method === 'POST').length, 1);
  assert.ok(turn2Result.frames.some(frame => frame.steerMessageId === messageId && frame.content === 'steer replacement'));
});
