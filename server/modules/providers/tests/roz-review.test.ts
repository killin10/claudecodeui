import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sessionExtensionsDb } from '@/modules/database/index.js';

import { buildPiRpcArgs } from '../list/pi/pi-runtime.js';
import { prepareOpenCodeSession } from '../list/opencode/opencode-agent.provider.js';
import { launch, mapAntigravityPermissionMode } from '../list/antigravity/antigravity-cli.js';
import { buildRozRoleInstructions } from '../services/roz-turn-preflight.js';
import { registerRozProviderHooks } from '../services/roz-mcp-bridge.service.js';

test('Pi review cannot exit plan, load user MCP tools, edit or run arbitrary shell even with custom MCP', () => {
  const args = buildPiRpcArgs({
    agentDir: '/fixture', sessionArgs: [], extensionPath: 'extension', modelArgs: [], effortArgs: [],
    systemPromptArgs: [], isRoz: true, reviewer: true, hasRozEndpoint: true, hasUserMcpConfig: true,
    unattended: true, permissionMode: 'plan', bindingTools: ['mcp__cloudcli_roz__approve_review'],
  });
  assert.equal(args[args.indexOf('--tools') + 1], 'read,grep,find,ls,mcp__cloudcli_roz__approve_review');
  assert.ok(args.includes('--no-approve'));
  assert.ok(!args.includes('builtin:codemode'));
});

test('OpenCode pins a read-only session ruleset on create and resume, independent of saved user permissions', async t => {
  t.mock.method(sessionExtensionsDb, 'setPreviousAgent', () => {});
  t.mock.method(sessionExtensionsDb, 'getPreviousAgent', () => null);
  const entries: { action: string; effect: string }[][] = [];
  const session = { id: 's', agent: 'build' };
  const client = {
    config: { get: async () => [] },
    session: {
      get: async () => session,
      create: async ({permissions, agent}: {permissions: typeof entries[number]; agent: string}) => {
        assert.equal(agent, 'build'); // No interactive plan_exit loop.
        entries.push(permissions);
        return session;
      },
      update: async ({permissions}: {permissions: typeof entries[number]}) => { entries.push(permissions); },
    },
  };
  for (const sessionID of [null, 's']) {
    await prepareOpenCodeSession(client as never, {
      sessionID, directory: '/fixture', appSessionId: 'test', reviewer: true, permissionMode: 'plan', permissionModeExplicit: true,
    }, new AbortController().signal);
  }
  assert.equal(entries.length, 2);
  for (const rules of entries) {
    assert.equal(rules[0].action, '*');
    assert.equal(rules[0].effect, 'deny');
    assert.deepEqual(rules.filter(rule => rule.effect === 'allow').map(rule => rule.action),
      ['read','glob','grep','list','cloudcli_roz_*','mcp__cloudcli_roz__*']);
  }
});

test('Antigravity enforces workspace sandbox alongside unattended ACP plan; unsupported hosts fail closed', async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), 'review-sandbox-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(path.join(cwd, 'agy'), '', { mode: 0o700 });
  const original = process.env.PATH;
  process.env.PATH = cwd;
  t.after(() => { process.env.PATH = original; });
  assert.equal(mapAntigravityPermissionMode('plan'), 'plan');
  assert.throws(() => launch('bypassPermissions', true, cwd));
  if (process.platform !== 'darwin') return assert.throws(() => launch('plan', true, cwd));
  const { executable, args } = launch('plan', true, cwd);
  assert.ok(args.includes('--sandbox'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  const prefix = args.slice(0, args.indexOf(path.join(cwd,'agy')));
  execFileSync(executable, [...prefix, '/usr/bin/stat', path.join(cwd, 'agy')]);
  assert.throws(() => execFileSync(executable, [...prefix, '/usr/bin/touch', path.join(cwd, 'write')], { stdio: 'pipe' }));
});

test('review instructions never provision a detached reporting client', async () => {
  registerRozProviderHooks({
    instructions: (_, reviewer) => reviewer ? 'review' : 'execute',
    backgroundReportInstructions: async () => assert.fail('detached report client'),
  });
  assert.equal(await buildRozRoleInstructions({ task: 't', sessionId: 's', reviewer: true, reportToken: 'turn' }), 'review');
});
