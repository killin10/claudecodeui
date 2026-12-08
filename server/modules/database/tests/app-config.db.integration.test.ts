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
  sessionExtensionsDb,
  sessionMessagesDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'session-extensions-db-'));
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

test('connection enables foreign_keys and initializeDatabase is idempotent on sqlite_master with session_extensions', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

    const snapshot = () =>
      db
        .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
        .all() as Array<{ type: string; name: string; tbl_name: string; sql: string | null }>;

    const before = snapshot();
    const names = new Set(before.map((row) => row.name));
    assert.ok(names.has('session_extensions'));
    assert.ok(names.has('session_messages'));
    assert.ok(names.has('idx_session_messages_session_seq'));
    assert.ok(names.has('idx_session_messages_search'));
    assert.ok(names.has('agent_session_directory'));
    assert.ok(!names.has('acp_chat_messages'));
    assert.ok(!names.has('idx_acp_chat_session'));
    assert.ok(!names.has('acp_terminal_checkpoints'));
    assert.ok(!names.has('acp_context_usage'));

    await initializeDatabase();
    assert.deepEqual(snapshot(), before);
  });
});

test('initializeDatabase migrates legacy acp_* tables and app_config window caches into session_messages and session_extensions', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('mig-user', 'hash').id);
    sessionsDb.createAppSession('agy-1', 'antigravity', '/workspace/mig');
    sessionsDb.assignOwner('agy-1', owner);
    sessionsDb.createAppSession('claude-app', 'claude', '/workspace/mig');
    sessionsDb.assignProviderSessionId('claude-app', 'claude-native-1');
    sessionsDb.createAppSession('codex-app', 'codex', '/workspace/mig');
    sessionsDb.assignProviderSessionId('codex-app', 'codex-thread-1');

    // Simulate a pre-migration database state.
    db.exec(`
      DROP TABLE session_extensions;
      DROP TABLE session_messages;
      CREATE TABLE acp_chat_messages (
        session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
        message_id TEXT NOT NULL,
        message TEXT NOT NULL,
        UNIQUE(session_id, message_id)
      );
      CREATE INDEX idx_acp_chat_session ON acp_chat_messages(session_id);
      CREATE TABLE acp_context_usage (
        session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
        used INTEGER NOT NULL,
        total INTEGER NOT NULL
      );
      CREATE TABLE acp_terminal_checkpoints (
        session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
        native_id TEXT NOT NULL,
        event_count INTEGER NOT NULL,
        digest TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO acp_chat_messages VALUES (?, ?, ?)').run(
      'agy-1',
      'm-1',
      JSON.stringify({ id: 'm-1', sessionId: 'agy-1', provider: 'antigravity', kind: 'text', role: 'user', content: 'first', timestamp: '2026-01-01T00:00:01.000Z' }),
    );
    db.prepare('INSERT INTO acp_chat_messages VALUES (?, ?, ?)').run(
      'agy-1',
      'm-tool',
      JSON.stringify({ id: 'm-tool', sessionId: 'agy-1', provider: 'antigravity', kind: 'tool_use', content: 'big diff', timestamp: '2026-01-01T00:00:02.000Z' }),
    );
    db.prepare('INSERT INTO acp_chat_messages VALUES (?, ?, ?)').run(
      'agy-1',
      'm-2',
      JSON.stringify({ id: 'm-2', sessionId: 'agy-1', provider: 'antigravity', kind: 'text', role: 'assistant', content: 'second', timestamp: '2026-01-01T00:00:03.000Z' }),
    );
    db.prepare('INSERT INTO acp_context_usage VALUES (?, ?, ?)').run('agy-1', 1200, 1000000);
    db.prepare('INSERT INTO acp_terminal_checkpoints VALUES (?, ?, ?, ?)').run('agy-1', 'native-agy', 4, 'deadbeef');
    appConfigDb.set('claude-window:claude-native-1', '1000000');
    appConfigDb.set('claude-window:orphaned-session', '200000');
    appConfigDb.set(JSON.stringify(['codex-window', 'codex-thread-1', 'gpt-5.4', 258400]), '272000');
    appConfigDb.set(JSON.stringify(['codex-window', 'codex-thread-1', 'gpt-5.3', 190000]), '200000');
    appConfigDb.set('unrelated_setting', 'keep-me');

    await initializeDatabase();

    // Legacy tables dropped and legacy app_config cache keys removed.
    const tableNames = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
        .map((row) => row.name),
    );
    assert.ok(tableNames.has('session_extensions'));
    assert.ok(tableNames.has('session_messages'));
    assert.ok(!tableNames.has('acp_chat_messages'));
    assert.ok(!tableNames.has('acp_context_usage'));
    assert.ok(!tableNames.has('acp_terminal_checkpoints'));
    assert.equal(appConfigDb.get('claude-window:claude-native-1'), null);
    assert.equal(appConfigDb.get('claude-window:orphaned-session'), null);
    assert.equal(appConfigDb.get(JSON.stringify(['codex-window', 'codex-thread-1', 'gpt-5.4', 258400])), null);
    assert.equal(appConfigDb.get('unrelated_setting'), 'keep-me');

    // Migrated messages preserve exact insertion order, extracted columns, and search filtering.
    const history = await sessionMessagesDb.fetchHistory('agy-1');
    assert.deepEqual(history.messages.map((m) => m.id), ['m-1', 'm-tool', 'm-2']);
    assert.deepEqual(history.tokenUsage, { used: 1200, total: 1000000 });
    const rawCols = db
      .prepare('SELECT message_id, kind, role, created_at FROM session_messages WHERE session_id = ? ORDER BY id ASC')
      .all('agy-1') as Array<{ message_id: string; kind: string; role: string | null; created_at: string }>;
    assert.deepEqual(rawCols, [
      { message_id: 'm-1', kind: 'text', role: 'user', created_at: '2026-01-01T00:00:01.000Z' },
      { message_id: 'm-tool', kind: 'tool_use', role: null, created_at: '2026-01-01T00:00:02.000Z' },
      { message_id: 'm-2', kind: 'text', role: 'assistant', created_at: '2026-01-01T00:00:03.000Z' },
    ]);
    const searchable: string[] = [];
    for await (const row of sessionMessagesDb.searchMessages('agy-1', owner, () => false)) {
      searchable.push(`${row.id}:${row.text}`);
    }
    assert.deepEqual(searchable, ['m-1:first', 'm-2:second']);

    // Migrated extension values are readable via sessionExtensionsDb.
    assert.deepEqual(sessionExtensionsDb.readUsage('agy-1'), { used: 1200, total: 1000000 });
    assert.deepEqual(sessionExtensionsDb.getTerminalCheckpoint('agy-1'), {
      native_id: 'native-agy',
      event_count: 4,
      digest: 'deadbeef',
    });
    assert.equal(sessionExtensionsDb.getContextWindow('claude-native-1', { provider: 'claude' }), 1_000_000);
    assert.equal(sessionExtensionsDb.getContextWindow('claude-app'), 1_000_000);
    assert.deepEqual(sessionExtensionsDb.getContextWindowMeta('codex-thread-1', { provider: 'codex' }), {
      [JSON.stringify(['gpt-5.4', 258400])]: 272000,
      [JSON.stringify(['gpt-5.3', 190000])]: 200000,
    });
  });
});

test('session_extensions follows session lifecycle across fork, dedup replacement, clear, and cascade delete', async () => {
  await withIsolatedDatabase(() => {
    const db = getConnection();
    const owner = Number(userDb.createUser('life-user', 'hash').id);

    // 1. Watcher duplicate merged into app session preserves extension metadata.
    sessionsDb.createSession('native-codex', 'codex', '/workspace/life', 'Codex');
    sessionExtensionsDb.setContextWindowMeta(
      'native-codex',
      { [JSON.stringify(['gpt-5.4', 258400])]: 272000 },
      { provider: 'codex', merge: true, latestWindow: 272000 },
    );
    sessionsDb.createAppSession('app-codex', 'codex', '/workspace/life');
    sessionsDb.assignProviderSessionId('app-codex', 'native-codex');
    assert.equal(sessionExtensionsDb.getContextWindow('app-codex'), 272000);
    assert.deepEqual(sessionExtensionsDb.getContextWindowMeta('app-codex'), {
      [JSON.stringify(['gpt-5.4', 258400])]: 272000,
    });

    // 2. Fork copies context usage/window/previous_agent but never terminal checkpoints.
    sessionsDb.createAppSession('agy-src', 'antigravity', '/workspace/life');
    sessionsDb.assignOwner('agy-src', owner);
    sessionsDb.assignProviderSessionId('agy-src', 'agy-native-src');
    sessionExtensionsDb.saveUsage('agy-src', 500, 1000000);
    sessionExtensionsDb.startTerminalCheckpoint('agy-src', 'agy-native-src', 2, 'abc123');
    sessionMessagesDb.save({
      provider: 'antigravity',
      id: 'm1',
      sessionId: 'agy-src',
      kind: 'text',
      role: 'user',
      content: 'hi',
      timestamp: new Date().toISOString(),
    });
    sessionsDb.createForkedSession({
      sessionId: 'agy-fork',
      provider: 'antigravity',
      projectPath: '/workspace/life',
      customName: 'Fork',
      providerSessionId: 'agy-native-fork',
      jsonlPath: null,
      forkedFromSessionId: 'agy-src',
      model: null,
      effort: null,
    });
    assert.deepEqual(sessionExtensionsDb.readUsage('agy-fork'), { used: 500, total: 1000000 });
    assert.equal(sessionExtensionsDb.getTerminalCheckpoint('agy-fork'), undefined);

    // 3. Clearing context clears context fields and prunes empty rows.
    assert.equal(sessionsDb.clearProviderSessionContext('app-codex'), true);
    assert.equal(sessionExtensionsDb.getContextWindow('app-codex'), undefined);
    assert.equal(
      db.prepare('SELECT 1 FROM session_extensions WHERE session_id = ?').get('app-codex'),
      undefined,
    );

    // 4. Deleting a session cascades to session_extensions.
    db.prepare('DELETE FROM sessions WHERE session_id = ?').run('agy-fork');
    assert.equal(
      db.prepare('SELECT 1 FROM session_extensions WHERE session_id = ?').get('agy-fork'),
      undefined,
    );
  });
});
