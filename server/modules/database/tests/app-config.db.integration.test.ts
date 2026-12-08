import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  initializeDatabase,
  scheduledMessagesDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'app-config-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await writeFile(databasePath, '');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('appConfigDb.prunePrefix escapes LIKE wildcards and retains recently updated keys', async () => {
  await withIsolatedDatabase(() => {
    // Keys with LIKE metacharacters (%, _, \) must only match literal prefixes.
    appConfigDb.set('cache_100%_\\a', '1');
    appConfigDb.set('cache_100%_\\b', '2');
    appConfigDb.set('cache_100%_\\c', '3');
    appConfigDb.set('cacheX100abc\\keep', 'untouched');

    // Refresh the oldest key so it becomes the newest entry and survives eviction.
    appConfigDb.set('cache_100%_\\a', '1-hot');
    appConfigDb.prunePrefix('cache_100%_\\', 2);

    assert.equal(appConfigDb.get('cache_100%_\\a'), '1-hot');
    assert.equal(appConfigDb.get('cache_100%_\\c'), '3');
    assert.equal(appConfigDb.get('cache_100%_\\b'), null);
    assert.equal(appConfigDb.get('cacheX100abc\\keep'), 'untouched');
  });
});

test('scheduledMessagesDb.restoreUnstarted advances updated_at when reverting sent rows', async () => {
  await withIsolatedDatabase(() => {
    const userId = Number(userDb.createUser('sched-user', 'hash').id);
    sessionsDb.createSession('sched-sess', 'claude', '/workspace/sched', 'Sched');
    const created = scheduledMessagesDb.create({
      userId,
      sessionId: 'sched-sess',
      content: 'hello',
      options: {},
      scheduledFor: new Date('2026-01-01T00:00:00.000Z'),
    });

    const db = getConnection();
    db.prepare("UPDATE scheduled_messages SET status = 'sent', updated_at = '2020-01-01 00:00:00' WHERE id = ?")
      .run(created.id);

    scheduledMessagesDb.restoreUnstarted(created.id);

    const restored = db
      .prepare('SELECT status, updated_at FROM scheduled_messages WHERE id = ?')
      .get(created.id) as { status: string; updated_at: string };
    assert.equal(restored.status, 'pending');
    assert.notEqual(restored.updated_at, '2020-01-01 00:00:00');
  });
});

test('connection enables foreign_keys and initializeDatabase is idempotent on sqlite_master including ACP tables', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

    const snapshot = () =>
      db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;

    const before = snapshot();
    const names = new Set(before.map((row) => row.name));
    assert.ok(names.has('acp_terminal_checkpoints'));
    assert.ok(names.has('acp_context_usage'));
    assert.ok(names.has('acp_chat_messages'));
    assert.ok(names.has('idx_acp_chat_session'));
    assert.ok(names.has('agent_session_directory'));

    await initializeDatabase();
    assert.deepEqual(snapshot(), before);
  });
});
