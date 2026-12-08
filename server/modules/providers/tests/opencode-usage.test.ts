import assert from 'node:assert/strict';
import { test } from 'node:test';

import Database from 'better-sqlite3';

import { sessionExtensionsDb } from '@/modules/database/index.js';
import { openCodeModels } from '@/modules/providers/list/opencode/opencode-models.provider.js';
import { readOpenCodeHistoryUsage, readOpenCodeUsage } from '@/modules/providers/list/opencode/opencode-usage.provider.js';

test('OpenCode current context is the last request, with compaction invalidation and independent cumulative usage', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE session_v2 (id TEXT, model TEXT, metadata TEXT, tokens_input INTEGER, tokens_output INTEGER,
      tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, cost REAL);
      CREATE TABLE session_message (session_id TEXT, type TEXT, seq INTEGER, data TEXT);`);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, 1000, 200, 30, 400, 50, 0.25)').run('ses_test',
      JSON.stringify({ providerID: 'test', id: 'large' }),
      JSON.stringify({ cloudcliModelContextWindows: { 'test/small': 400000 }, cloudcliModelInputWindows: { 'test/large': 256000, 'test/small': 32000 } }));
    assert.equal(readOpenCodeUsage(db, 'ses_missing'), undefined);
    const insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)');
    insert.run('ses_test', 'assistant', 1, JSON.stringify({ tokens: { input: 500, output: 50 } }));
    insert.run('ses_test', 'assistant', 2, JSON.stringify({ model: { providerID: 'test', id: 'small' },
      tokens: { input: 10, output: 5, reasoning: 3, cache: { read: 20, write: 2 } } }));
    insert.run('ses_foreign', 'assistant', 100, JSON.stringify({ tokens: { input: 99999 } }));
    const usage = readOpenCodeUsage(db, 'ses_test')!;
    assert.equal(usage.used, 40);
    assert.equal(usage.inputTokens, 32);
    assert.equal(usage.outputTokens, 8);
    assert.equal(usage.total, 32000);
    assert.equal(usage.cumulative.used, 1680);
    assert.equal(usage.cumulative.cost, 0.25);
    insert.run('ses_test', 'compaction', 3, JSON.stringify({ status: 'failed' }));
    assert.equal(readOpenCodeUsage(db, 'ses_test')!.used, 40);
    insert.run('ses_test', 'compaction', 4, JSON.stringify({ status: 'completed', tokens: { input: 5000 } }));
    const compacted = readOpenCodeUsage(db, 'ses_test')!;
    assert.equal(compacted.contextUnavailable, true);
    assert.equal(compacted.used, 0);
    assert.equal(compacted.cumulative.used, 1680);
    insert.run('ses_test', 'assistant', 5, JSON.stringify({ tokens: { input: 7, output: 1 } }));
    assert.equal(readOpenCodeUsage(db, 'ses_test')!.used, 8);
    assert.equal(readOpenCodeUsage(db, 'ses_test')!.contextUnavailable, false);
  } finally {
    db.close();
  }
});

test('historical usage resolves a stale saved window by project and uses the saved value when offline', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE session_v2 (id TEXT, directory TEXT, model TEXT, metadata TEXT);
    CREATE TABLE session_message (session_id TEXT, type TEXT, seq INTEGER, data TEXT);`);
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)').run('session', '/project', null,
    JSON.stringify({ cloudcliModelInputWindows: { 'zhipu/glm': 1_000_000 } }));
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run('session', 'assistant', 1,
    JSON.stringify({ model: { providerID: 'zhipu', id: 'glm' }, tokens: { input: 12, output: 3 } }));

  let current: number | undefined;
  t.mock.method(openCodeModels, 'getCachedContextWindow', (directory: string, model: string) => {
    assert.equal(directory, '/project');
    assert.equal(model, 'zhipu/glm');
    return current;
  });
  const discovery = t.mock.method(openCodeModels, 'getSupportedModels', async () => { current = 300_000; });
  assert.equal(readOpenCodeUsage(db, 'session', true), undefined);
  const usage = await readOpenCodeHistoryUsage(db, 'session');
  assert.equal(usage?.total, 300_000);
  assert.equal(usage.used, 15);
  assert.deepEqual(readOpenCodeUsage(db, 'session', true), usage);

  current = undefined;
  discovery.mock.mockImplementation(async () => { throw new Error('offline'); });
  assert.equal((await readOpenCodeHistoryUsage(db, 'session'))?.total, 1_000_000);

  // CloudCLI's session_extensions window map takes precedence over legacy opencode.db metadata.
  t.mock.method(sessionExtensionsDb, 'getContextWindowMeta', () => ({ 'zhipu/glm': 512_000 }));
  assert.equal((await readOpenCodeHistoryUsage(db, 'session'))?.total, 512_000);
});
