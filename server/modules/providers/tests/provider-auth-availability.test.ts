import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { antigravityProvider } from '@/modules/providers/list/antigravity/antigravity.provider.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import { createProviderRuntimeService } from '@/modules/providers/services/provider-runtime.service.js';

test('OpenCode availability uses native project models independently of credential heuristics', async (t) => {
  const provider = providerRegistry.resolveProvider('opencode');
  t.mock.method(provider.auth, 'getStatus', async () => ({ provider: 'opencode', installed: true, authenticated: false }));
  const paths: string[] = [];
  t.mock.method(provider.models, 'getSupportedModels', async (directory: string) => {
    paths.push(directory);
    if (directory === '/failed') throw new Error('native unavailable');
    return { OPTIONS: directory === '/empty' ? [] : [{ value: 'custom/model', label: 'Custom' }], DEFAULT: '' };
  });
  assert.equal((await providerAuthService.getProviderAuthStatus('opencode')).projectAvailability, undefined);
  assert.deepEqual(paths, [], 'ordinary installation checks must not spawn native discovery');
  const usable = await providerAuthService.getProviderAuthStatus('opencode', '/project');
  assert.equal(usable.authenticated, false);
  assert.deepEqual(usable.projectAvailability, { directory: '/project', modelCount: 1 });
  assert.equal((await providerAuthService.getProviderAuthStatus('opencode', '/empty')).projectAvailability?.modelCount, 0);
  const failed = await providerAuthService.getProviderAuthStatus('opencode', '/failed');
  assert.equal(failed.projectAvailability?.modelCount, null);
  assert.ok(failed.projectAvailability?.error);
  assert.deepEqual(paths, ['/project', '/empty', '/failed']);
});

test('a missing CLI reports unknown availability without spawning a host', async (t) => {
  const provider = providerRegistry.resolveProvider('opencode');
  t.mock.method(provider.auth, 'getStatus', async () => ({ installed: false, authenticated: false }));
  const read = t.mock.method(provider.models, 'getSupportedModels', async () => { throw new Error('must not run'); });
  assert.equal((await providerAuthService.getProviderAuthStatus('opencode', '/project')).projectAvailability?.modelCount, null);
  assert.equal(read.mock.callCount(), 0);
});

test('isProviderInstalled uses checkInstalled directly without triggering auth.getStatus', async (t) => {
  const provider = providerRegistry.resolveProvider('antigravity');
  const getStatusSpy = t.mock.method(provider.auth, 'getStatus', async () => {
    throw new Error('getStatus must not be called by isProviderInstalled');
  });
  const checkInstalledSpy = t.mock.method(provider.auth, 'checkInstalled', () => ({
    installed: false,
    version: null,
    exitCode: null,
  }));

  assert.equal(await providerAuthService.isProviderInstalled('antigravity'), false);
  assert.equal(checkInstalledSpy.mock.callCount(), 1);
  assert.equal(getStatusSpy.mock.callCount(), 0);

  // ProviderRuntimeContext.isProviderInstalled also uses checkInstalled directly.
  let runtimeInstalled: boolean | undefined;
  const runtimeService = createProviderRuntimeService({
    resolveProvider: () => ({
      ...provider,
      runtime: {
        ...provider.runtime,
        async run(_command, _options, _writer, context) {
          runtimeInstalled = await context.isProviderInstalled();
        },
      },
    }),
  });
  await runtimeService.run('antigravity', 'hello', {}, { send: () => {} });
  assert.equal(runtimeInstalled, false);
  assert.equal(checkInstalledSpy.mock.callCount(), 2);
  assert.equal(getStatusSpy.mock.callCount(), 0);
});

test('Antigravity auth.getStatus deduplicates concurrent probes and refreshes after completion', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-auth-dedupe-'));
  const previousPath = process.env.PATH;
  const usageCallsFile = path.join(root, 'usage-calls.log');
  const stateFile = path.join(root, 'state.txt');
  const fakeAgy = path.join(root, 'agy');

  await writeFile(stateFile, 'signed-out', 'utf8');
  await writeFile(
    fakeAgy,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "agy 1.2.3"
  exit 0
fi
if [ "$1" = "usage" ]; then
  echo "usage" >> "${usageCallsFile}"
  sleep 0.08
  STATE=$(cat "${stateFile}")
  if [ "$STATE" = "signed-out" ]; then
    echo "Please sign in to view account usage." >&2
    exit 1
  fi
  echo '{"status":"SUCCESS","command":{"data":{"groups":[]}}}'
  exit 0
fi
exit 0
`,
    'utf8',
  );
  await chmod(fakeAgy, 0o755);

  process.env.PATH = `${root}${path.delimiter}${previousPath ?? ''}`;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });

  // Two concurrent calls share one `agy usage` probe.
  const [a, b] = await Promise.all([
    antigravityProvider.auth.getStatus(),
    antigravityProvider.auth.getStatus(),
  ]);
  assert.equal(a.installed, true);
  assert.equal(a.authenticated, false);
  assert.deepEqual(b, a);
  const countUsageCalls = async () =>
    (await readFile(usageCallsFile, 'utf8')).trim().split('\n').filter(Boolean).length;
  assert.equal(await countUsageCalls(), 1);

  // Subsequent post-login call performs a fresh probe and reports authenticated: true.
  await writeFile(stateFile, 'signed-in', 'utf8');
  const afterLogin = await antigravityProvider.auth.getStatus();
  assert.equal(afterLogin.authenticated, true);
  assert.equal(await countUsageCalls(), 2);
});
