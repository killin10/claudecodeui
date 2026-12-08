import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  appConfigDb,
  closeConnection,
  getConnection,
  idempotencyReceiptsDb,
  initializeDatabase,
  personalAgentDb,
  projectsDb,
  scheduledMessagesDb,
  schedulesDb,
  sessionControlDb,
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
    assert.ok(names.has('idempotency_receipts'));
    assert.ok(names.has('idx_session_messages_session_seq'));
    assert.ok(names.has('idx_session_messages_search'));
    assert.ok(names.has('idx_idempotency_receipts_session'));
    assert.ok(names.has('idx_idempotency_receipts_created'));
    assert.ok(names.has('idempotency_receipts_delete_session'));
    assert.ok(names.has('idx_schedule_runs_session'));
    assert.ok(names.has('idx_agent_runs_binding'));
    assert.ok(names.has('idx_agent_runs_session'));
    assert.ok(names.has('idx_agent_artifacts_run'));
    assert.ok(names.has('idx_agent_output_files_run'));
    assert.ok(names.has('agent_session_directory'));
    assert.ok(!names.has('session_control_receipts'));
    assert.ok(!names.has('session_control_delete_receipts'));
    assert.ok(!names.has('agent_commands'));
    assert.ok(!names.has('sessions_control_listing'));
    assert.ok(!names.has('session_control_receipt_session'));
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

test('initializeDatabase migrates legacy schedules.definition, session_control_receipts, and agent_commands into unified schema', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('ddl-user', 'hash').id);
    sessionsDb.createAppSession('sched-mig', 'claude', '/workspace/ddl');
    sessionsDb.assignOwner('sched-mig', owner);

    // Simulate pre-migration schedules (with definition JSON), linked schedule_runs, and both legacy receipt tables.
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec(`
        DROP TABLE schedule_runs;
        DROP TABLE schedules;
        DROP TABLE idempotency_receipts;
        DROP TRIGGER IF EXISTS idempotency_receipts_delete_session;
        CREATE TABLE schedules (
          id TEXT PRIMARY KEY, user_id INTEGER NOT NULL,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          definition TEXT NOT NULL, enabled INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL, next_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE schedule_runs (
          id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
          occurrence_key TEXT NOT NULL, scheduled_for TEXT NOT NULL, source TEXT NOT NULL,
          state TEXT NOT NULL, reason TEXT, submission_id TEXT REFERENCES session_submissions(id) ON DELETE SET NULL,
          snapshot TEXT NOT NULL, created_at TEXT NOT NULL,
          UNIQUE(schedule_id, occurrence_key)
        );
        CREATE TABLE session_control_receipts (
          user_id INTEGER NOT NULL, operation TEXT NOT NULL, token TEXT NOT NULL,
          fingerprint TEXT NOT NULL, response TEXT NOT NULL,
          PRIMARY KEY(user_id, operation, token)
        );
        CREATE TABLE agent_commands (
          owner INTEGER NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL,
          PRIMARY KEY(owner, id)
        );
        CREATE INDEX sessions_control_listing ON sessions(isArchived, updated_at DESC, session_id DESC);
        CREATE INDEX session_control_receipt_session ON session_control_receipts(json_extract(response, '$.sessionId'));
      `);
      db.prepare(
        `INSERT INTO schedules VALUES (?, ?, ?, ?, 1, 0, 2, '2026-07-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z')`,
      ).run(
        'sch-legacy',
        owner,
        'sched-mig',
        JSON.stringify({
          name: 'Morning Check',
          message: 'Check status',
          cron: '0 9 * * *',
          runAt: null,
          timezone: 'Asia/Shanghai',
          misfirePolicy: 'latest',
          model: 'claude-sonnet-4',
          permissionMode: 'plan',
        }),
      );
      db.prepare(
        `INSERT INTO schedule_runs VALUES ('srun-1', 'sch-legacy', 'sched-mig', 'k1', '2026-06-01T09:00:00.000Z', 'scheduled', 'succeeded', NULL, NULL, '{}', '2026-06-01T09:00:00.000Z')`,
      ).run();
      db.prepare(
        `INSERT INTO session_control_receipts VALUES (?, 'create', 'legacy-tok', 'fp', ?)`,
      ).run(owner, JSON.stringify({ sessionId: 'sched-mig', title: 'Legacy' }));
      db.prepare(
        `INSERT INTO agent_commands VALUES (?, 'report:abc', 'fp-cmd', ?)`,
      ).run(owner, JSON.stringify({ eventId: 42 }));
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }

    await initializeDatabase();

    // Flattened schedules preserved all fields and kept schedule_runs intact.
    const schedule = schedulesDb.get('sch-legacy');
    assert.ok(schedule);
    assert.equal(schedule.name, 'Morning Check');
    assert.equal(schedule.message, 'Check status');
    assert.equal(schedule.cron, '0 9 * * *');
    assert.equal(schedule.runAt, null);
    assert.equal(schedule.timezone, 'Asia/Shanghai');
    assert.equal(schedule.misfirePolicy, 'latest');
    assert.equal(schedule.model, 'claude-sonnet-4');
    assert.equal(schedule.permissionMode, 'plan');
    assert.ok(schedulesDb.run('srun-1'));
    assert.equal(
      (db.pragma('table_info(schedules)') as Array<{ name: string }>).some((c) => c.name === 'definition'),
      false,
    );

    // Both legacy receipt tables migrated into idempotency_receipts and dropped.
    const receiptRow = db
      .prepare("SELECT scope, session_id, created_at FROM idempotency_receipts WHERE token = 'legacy-tok'")
      .get() as { scope: string; session_id: string | null; created_at: string };
    assert.equal(receiptRow.scope, 'create');
    assert.equal(receiptRow.session_id, 'sched-mig');
    assert.ok(receiptRow.created_at.length > 0);
    assert.deepEqual(idempotencyReceiptsDb.get(owner, 'agent.command', 'report:abc'), {
      fingerprint: 'fp-cmd',
      response: JSON.stringify({ eventId: 42 }),
    });
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('session_control_receipts', 'agent_commands', 'sessions_control_listing', 'session_control_receipt_session')").get(),
      undefined,
    );

    // agent_tasks.created_by_run_id tracks originating run independently of receipt pruning.
    personalAgentDb.insertTask({
      id: 'task-origin',
      owner,
      title: 'Origin',
      requirement: 'req',
      criteria: 'crit',
      approval: 0,
      model: 'm',
      updated: Date.now(),
      provider: 'opencode',
      effort: '',
      permissionMode: 'default',
      cwd: '',
      createdByRunId: 'run-origin-1',
    });
    assert.equal(personalAgentDb.isTaskCreatedByRun(owner, 'task-origin', 'run-origin-1'), true);
    assert.equal(personalAgentDb.isTaskCreatedByRun(owner, 'task-origin', 'run-other'), false);

    // agent_session_directory does not crash when agent_bindings.cwd is absent from projects,
    // and enforces the bound cwd once that project exists.
    projectsDb.createProjectPath('/workspace/other');
    db.prepare(
      `INSERT INTO agent_bindings(id, owner, task, model, directory, session, cwd)
       VALUES ('b-missing', ?, '', 'm', '/tmp/b-missing', 'sched-mig', '/workspace/not-in-projects')`,
    ).run(owner);
    assert.doesNotThrow(() => {
      db.prepare("UPDATE sessions SET project_path = '/workspace/other' WHERE session_id = 'sched-mig'").run();
    });
    assert.equal(sessionsDb.getSessionById('sched-mig')?.project_path, '/workspace/other');

    projectsDb.createProjectPath('/workspace/real-cwd');
    db.prepare("UPDATE agent_bindings SET cwd = '/workspace/real-cwd' WHERE id = 'b-missing'").run();
    db.prepare("UPDATE sessions SET project_path = '/workspace/ddl' WHERE session_id = 'sched-mig'").run();
    assert.equal(sessionsDb.getSessionById('sched-mig')?.project_path, '/workspace/real-cwd');

    // Deleting the session marks the explicit-session_id receipt as deleted.
    db.prepare("DELETE FROM sessions WHERE session_id = 'sched-mig'").run();
    const deletedReceipt = sessionControlDb.receipt(owner, 'create', 'legacy-tok');
    assert.deepEqual(JSON.parse(deletedReceipt!.response), { sessionId: 'sched-mig', deleted: true });
  });
});
