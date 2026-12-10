import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  antigravityProvider,
  parseAntigravityModels,
} from '@/modules/providers/list/antigravity/antigravity.provider.js';

test('model families advertise only native levels and keep the IDs of saved presets', () => {
  const rows = parseAntigravityModels([
    'neon-high\tNeon (High)', 'carbon-low\tCarbon (Low)', 'neon-low\tNeon (Low)',
    'orchestrator\tOrchestrator (Neon)', 'a-low\tA Low Latency',
  ].join('\n'));
  const byId = new Map(rows.map(row => [row.value, row]));
  assert.equal(byId.get('acp-default')?.isCliDefault, true);
  assert.equal(byId.get('neon')?.isCliDefault, undefined);
  assert.deepEqual(byId.get('neon')?.effort?.values, [{ value: 'low' }, { value: 'high' }]);
  assert.deepEqual(byId.get('carbon')?.effort?.values, [{ value: 'low' }]);
  assert.equal(byId.get('neon-low')?.presetFor, 'neon');
  assert.equal(byId.get('neon-low')?.effort?.default, 'low');
  assert.equal(byId.get('orchestrator')?.effort, undefined);
  assert.equal(byId.get('a-low')?.presetFor, undefined);
});

test('getSupportedModels deduplicates concurrent probes, caches for 60s, and falls back to stale good catalog on transient errors', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agy-models-cache-'));
  const previousPath = process.env.PATH;
  const callsFile = path.join(root, 'calls.log');
  const modeFile = path.join(root, 'mode.txt');
  const fakeAgy = path.join(root, 'agy');

  await writeFile(modeFile, 'ok-v1', 'utf8');
  await writeFile(
    fakeAgy,
    `#!/bin/sh
echo "call" >> "${callsFile}"
sleep 0.08
MODE=$(cat "${modeFile}")
if [ "$MODE" = "fail" ]; then
  exit 1
fi
if [ "$MODE" = "ok-v2" ]; then
  printf 'nova-high\\tNova (High)\\n'
  exit 0
fi
printf 'neon-high\\tNeon (High)\\nneon-low\\tNeon (Low)\\n'
`,
    'utf8',
  );
  await chmod(fakeAgy, 0o755);

  let fakeNow = 10_000_000;
  t.mock.method(Date, 'now', () => fakeNow);
  process.env.PATH = `${root}${path.delimiter}${previousPath ?? ''}`;
  t.after(async () => {
    process.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  });

  // 1. Concurrent callers share one in-flight `agy models` process.
  const [first, second] = await Promise.all([
    antigravityProvider.models.getSupportedModels(),
    antigravityProvider.models.getSupportedModels(),
  ]);
  assert.equal(first.OPTIONS.some((option) => option.value === 'neon'), true);
  assert.deepEqual(second.OPTIONS, first.OPTIONS);
  const countCalls = async () =>
    (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).length;
  assert.equal(await countCalls(), 1);

  // 2. Subsequent call inside the 60s TTL hits cache without spawning `agy`.
  fakeNow += 30_000;
  const cached = await antigravityProvider.models.getSupportedModels();
  assert.deepEqual(cached.OPTIONS, first.OPTIONS);
  assert.equal(await countCalls(), 1);

  // 3. After TTL expires, a transient failure falls back to the last good catalog instead of [defaultModel].
  fakeNow += 31_000;
  await writeFile(modeFile, 'fail', 'utf8');
  const fallback = await antigravityProvider.models.getSupportedModels();
  assert.equal(fallback.OPTIONS.some((option) => option.value === 'neon'), true);
  assert.equal(await countCalls(), 2);

  // 4. Next call after recovery refreshes the cached catalog.
  await writeFile(modeFile, 'ok-v2', 'utf8');
  const refreshed = await antigravityProvider.models.getSupportedModels();
  assert.equal(refreshed.OPTIONS.some((option) => option.value === 'nova'), true);
  assert.equal(await countCalls(), 3);
});
