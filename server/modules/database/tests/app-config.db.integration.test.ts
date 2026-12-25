import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  appConfigDb,
  rozHistoryRequest,
  closeConnection,
  getConnection,
  idempotencyReceiptsDb,
  initializeDatabase,
  rozDb,
  projectsDb,
  scheduledMessagesDb,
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
    assert.ok(names.has('idx_session_digests_owner_activity'));
    assert.ok(names.has('session_messages'));
    assert.ok(names.has('idempotency_receipts'));
    assert.ok(names.has('idx_session_messages_session_seq'));
    assert.ok(names.has('idx_session_messages_search'));
    assert.ok(names.has('idx_idempotency_receipts_session'));
    assert.ok(names.has('idx_idempotency_receipts_created'));
    assert.ok(names.has('idempotency_receipts_delete_session'));
    for (const retired of ['schedules', 'schedule_runs', 'schedules_archive']) assert.ok(!names.has(retired));
    assert.ok(names.has('roz_profiles'));
    assert.ok(names.has('roz_sessions'));
    assert.ok(names.has('roz_triggers'));
    assert.ok(names.has('roz_interactions'));
    assert.ok(names.has('roz_timeline_entries'));
    assert.ok(names.has('idx_roz_triggers_due'));
    assert.ok(names.has('idx_roz_triggers_task'));
    assert.ok(names.has('idx_roz_triggers_owner'));
    assert.ok(names.has('idx_roz_interactions_task_status'));
    assert.ok(names.has('idx_roz_interactions_owner_pending'));
    assert.ok(names.has('idx_roz_interactions_run'));
    assert.ok(names.has('idx_roz_interactions_entry'));
    assert.ok(names.has('idx_roz_sessions_current_main'));
    assert.ok(names.has('idx_roz_sessions_current_task'));
    assert.ok(names.has('idx_roz_runs_roz_session'));
    assert.ok(names.has('idx_roz_runs_trigger'));
    assert.ok(names.has('idx_roz_runs_task'));
    assert.ok(names.has('idx_roz_runs_session'));
    assert.ok(names.has('idx_roz_runs_submission'));
    assert.ok(names.has('idx_roz_timeline_stream'));
    assert.ok(names.has('idx_roz_timeline_events'));
    assert.ok(names.has('idx_roz_timeline_subject'));
    assert.ok(names.has('idx_roz_timeline_run'));
    assert.ok(names.has('idx_roz_timeline_interaction'));
    assert.ok(names.has('idx_roz_artifacts_run'));
    assert.ok(names.has('idx_roz_artifacts_entry'));
    assert.ok(names.has('idx_roz_output_files_task'));
    assert.ok(names.has('idx_roz_output_files_run'));
    assert.ok(names.has('idx_roz_output_files_entry'));
    assert.ok(names.has('roz_session_directory'));
    assert.ok(names.has('roz_stop_tracking'));
    assert.ok(!names.has('agent_workspaces'));
    assert.ok(!names.has('agent_settings'));
    assert.ok(!names.has('agent_bindings'));
    assert.ok(!names.has('agent_messages'));
    assert.ok(!names.has('agent_conversation'));
    assert.ok(!names.has('agent_task_events'));
    assert.ok(!names.has('agent_due_checks'));
    assert.ok(!names.has('idx_agent_runs_binding'));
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
    assert.deepEqual(db.pragma('foreign_key_check'), []);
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
    sessionExtensionsDb.setDigestExcluded('native-codex',false);
    sessionsDb.createAppSession('app-codex', 'codex', '/workspace/life');
    sessionsDb.assignProviderSessionId('app-codex', 'native-codex');
    assert.equal(sessionExtensionsDb.getDigestExcluded('app-codex'),false);
    assert.equal(sessionExtensionsDb.getContextWindow('app-codex'), 272000);
    assert.deepEqual(sessionExtensionsDb.getContextWindowMeta('app-codex'), {
      [JSON.stringify(['gpt-5.4', 258400])]: 272000,
    });

    // 2. Fork copies context usage/window/previous_agent but never terminal checkpoints.
    sessionsDb.createAppSession('agy-src', 'antigravity', '/workspace/life');
    sessionsDb.assignOwner('agy-src', owner);
    sessionsDb.assignProviderSessionId('agy-src', 'agy-native-src');
    sessionExtensionsDb.saveUsage('agy-src', 500, 1000000);
    sessionExtensionsDb.setDigestExcluded('agy-src',true);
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
    assert.equal(sessionExtensionsDb.getDigestExcluded('agy-fork'),null);
    sessionExtensionsDb.setDigestExcluded('agy-fork',true);
    assert.deepEqual(sessionExtensionsDb.readUsage('agy-fork'), { used: 500, total: 1000000 });
    assert.equal(sessionExtensionsDb.getTerminalCheckpoint('agy-fork'), undefined);

    // 3. Clearing context clears context fields and prunes empty rows.
    assert.equal(sessionsDb.clearProviderSessionContext('app-codex'), true);
    assert.equal(sessionExtensionsDb.getContextWindow('app-codex'), undefined);
    assert.equal(sessionExtensionsDb.getDigestExcluded('app-codex'),false);

    // 4. Deleting a session cascades to session_extensions.
    db.prepare('DELETE FROM sessions WHERE session_id = ?').run('agy-fork');
    assert.equal(
      db.prepare('SELECT 1 FROM session_extensions WHERE session_id = ?').get('agy-fork'),
      undefined,
    );
  });
});

test('initializeDatabase drops retired schedules and resets session digest choices only on that upgrade', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('migration-user', 'hash').id);
    for (const id of ['inherited', 'included', 'excluded']) {
      sessionsDb.createAppSession(id, 'claude', '/workspace/ddl');
    }
    sessionExtensionsDb.setDigestExcluded('included', false);
    sessionExtensionsDb.setDigestExcluded('excluded', true);
    db.exec("UPDATE session_extensions SET context_window=12345 WHERE session_id='excluded'");
    const pending = scheduledMessagesDb.create({
      userId: owner, sessionId: 'included', content: 'later', options: {}, scheduledFor: new Date('2030-01-01T00:00:00Z'),
    });
    const settings = { digest: { enabled: true, excludedProjects: ['/other'] }, name: 'fixture' };
    db.prepare('INSERT INTO roz_profiles(owner,identity,settings) VALUES (?, ?, ?)').run(owner, 'fixture',
      JSON.stringify({ ...settings, digest: { ...settings.digest, excludeScheduledSessions: true } }));
    db.exec(`
      CREATE TABLE schedules (
        id TEXT PRIMARY KEY, user_id INTEGER, session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
        enabled INTEGER DEFAULT 1, deleted INTEGER DEFAULT 0
      );
      CREATE INDEX schedules_session ON schedules(session_id);
      CREATE TABLE schedule_runs (
        id TEXT PRIMARY KEY, schedule_id TEXT REFERENCES schedules(id) ON DELETE CASCADE,
        session_id TEXT REFERENCES sessions(session_id) ON DELETE CASCADE,
        submission_id TEXT REFERENCES session_submissions(id) ON DELETE SET NULL
      );
      CREATE INDEX schedule_runs_submission ON schedule_runs(submission_id);
      CREATE TRIGGER schedules_archive AFTER UPDATE OF isArchived ON sessions
      WHEN NEW.isArchived=1 BEGIN
        UPDATE schedules SET enabled=0 WHERE session_id=NEW.session_id;
      END;
      INSERT INTO schedules(id,user_id,session_id) SELECT session_id,user_id,session_id FROM sessions WHERE session_id='inherited';
      INSERT INTO session_submissions(id,session_id,user_id,content,options,state,created_at,updated_at)
        VALUES ('old-job','inherited',1,'run','{"recordResult":false}','queued','now','now'),
               ('ordinary','inherited',1,'chat','{}','queued','now','now'),
               ('shared','inherited',1,'other','{}','succeeded','now','now');
      INSERT INTO schedule_runs VALUES ('run','inherited','inherited','old-job'),('other','inherited','inherited','shared');
      INSERT INTO roz_sessions(id,owner,model,directory) VALUES ('binding',1,'model','/workspace/ddl');
      INSERT INTO roz_runs(id,owner,kind,revision,roz_session_id,submission_id,model,input)
        VALUES ('kept',1,'main',1,'binding','shared','model','{}');
      CREATE TABLE activity_digest_exclusions(scope TEXT, target TEXT);
      INSERT INTO activity_digest_exclusions VALUES ('schedule','inherited'),('session','excluded'),('project','/other');
    `);
    for (const scope of ['schedule', 'schedule.create', 'schedule.rotate-session', 'schedule.run', 'send']) {
      idempotencyReceiptsDb.save(owner, scope, 'token', 'fp', { sessionId: 'inherited' });
    }

    for (let boot = 0; boot < 2; boot++) {
      closeConnection();
      await initializeDatabase();
      const reopened = getConnection();
      assert.equal(reopened.pragma('foreign_keys', { simple: true }), 1);
      assert.deepEqual(reopened.pragma('foreign_key_check'), []);
      assert.deepEqual(reopened.prepare(`SELECT name FROM sqlite_master
        WHERE tbl_name IN ('schedules','schedule_runs') OR name='schedules_archive'`).all(), []);
      assert.deepEqual(reopened.prepare('SELECT scope FROM idempotency_receipts').pluck().all(), ['send']);
      assert.deepEqual(reopened.prepare('SELECT id FROM session_submissions ORDER BY id').pluck().all(), ['ordinary', 'shared']);
      assert.equal(reopened.prepare("SELECT submission_id FROM roz_runs WHERE id='kept'").pluck().get(), 'shared');
      assert.deepEqual(scheduledMessagesDb.listForSession(owner, 'included').map(row => row.id), [pending.id]);
      assert.deepEqual(reopened.prepare('SELECT scope FROM activity_digest_exclusions ORDER BY scope').pluck().all(),
        boot === 0 ? ['project'] : ['project', 'session']);
      assert.deepEqual(JSON.parse(rozDb.getSettingsJson(owner)!), settings);
      assert.equal(sessionExtensionsDb.getDigestExcluded('inherited'), null);
      assert.equal(sessionExtensionsDb.getDigestExcluded('included'), boot === 0 ? null : false);
      assert.equal(sessionExtensionsDb.getDigestExcluded('excluded'), boot === 0 ? null : true);
      assert.equal(reopened.prepare("SELECT context_window FROM session_extensions WHERE session_id='excluded'").pluck().get(), 12345);
      if (boot === 0) {
        sessionsDb.updateSessionIsArchived('inherited', true);
        sessionExtensionsDb.setDigestExcluded('included', false);
        sessionExtensionsDb.setDigestExcluded('excluded', true);
        reopened.exec("INSERT INTO activity_digest_exclusions VALUES ('session','excluded')");
      }
      assert.equal(sessionsDb.getSessionById('inherited')?.isArchived, 1);
    }
  });
});

test('schedule cleanup does not reimport exclusions from older digest rows when the archive trigger is gone', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('old-digest', 'hash').id);
    sessionsDb.createAppSession('old-choice', 'claude', '/workspace/ddl');
    db.exec(`
      CREATE TABLE schedules(id TEXT PRIMARY KEY);
      ALTER TABLE session_extensions DROP COLUMN digest_excluded;
      ALTER TABLE session_digests ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0;
    `);
    db.prepare("INSERT INTO session_digests(session_id,owner,excluded,summary) VALUES ('old-choice',?,1,'kept')").run(owner);
    await initializeDatabase();
    assert.equal(sessionExtensionsDb.getDigestExcluded('old-choice'), null);
    assert.equal(db.prepare("SELECT summary FROM session_digests WHERE session_id='old-choice'").pluck().get(), 'kept');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
});

test('initializeDatabase migrates legacy receipts and preserves Roz bindings', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('ddl-user', 'hash').id);
    sessionsDb.createAppSession('sched-mig', 'claude', '/workspace/ddl');
    sessionsDb.assignOwner('sched-mig', owner);
    db.exec(`
      DROP TRIGGER idempotency_receipts_delete_session;
      DROP TABLE idempotency_receipts;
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
    db.prepare(`INSERT INTO session_control_receipts VALUES (?, 'create', 'legacy-tok', 'fp', ?)`)
      .run(owner, JSON.stringify({ sessionId: 'sched-mig', title: 'Legacy' }));
    db.prepare(`INSERT INTO session_control_receipts VALUES (?, 'schedule.create', 'obsolete', 'fp', '{}')`).run(owner);
    db.prepare(`INSERT INTO agent_commands VALUES (?, 'report:abc', 'fp-cmd', ?)`)
      .run(owner, JSON.stringify({ eventId: 42 }));
    await initializeDatabase();
    assert.equal(idempotencyReceiptsDb.get(owner, 'schedule.create', 'obsolete'), undefined);

    // Both legacy receipt tables migrated into idempotency_receipts and dropped.
    const receiptRow = db
      .prepare("SELECT scope, session_id, created_at FROM idempotency_receipts WHERE token = 'legacy-tok'")
      .get() as { scope: string; session_id: string | null; created_at: string };
    assert.equal(receiptRow.scope, 'create');
    assert.equal(receiptRow.session_id, 'sched-mig');
    assert.ok(receiptRow.created_at.length > 0);
    assert.deepEqual(idempotencyReceiptsDb.get(owner, 'roz.command', 'report:abc'), {
      fingerprint: 'fp-cmd',
      response: JSON.stringify({ eventId: 42 }),
    });
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('session_control_receipts', 'agent_commands', 'sessions_control_listing', 'session_control_receipt_session')").get(),
      undefined,
    );

    // roz_tasks.created_by_run_id tracks originating run independently of receipt pruning.
    db.prepare(
      `INSERT INTO roz_sessions(id, owner, task_id, model, directory, session_id, cwd)
       VALUES ('b-origin', ?, NULL, 'm', '/tmp/b-origin', NULL, '')`,
    ).run(owner);
    db.prepare(
      `INSERT INTO roz_runs(id, seq, owner, kind, task_id, revision, roz_session_id, state, model, input)
       VALUES ('run-origin-1', 1, ?, 'main', NULL, 1, 'b-origin', 'active', 'm', '{}')`,
    ).run(owner);
    rozDb.insertTask({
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
    assert.equal(rozDb.isTaskCreatedByRun(owner, 'task-origin', 'run-origin-1'), true);
    assert.equal(rozDb.isTaskCreatedByRun(owner, 'task-origin', 'run-other'), false);

    // roz_session_directory does not crash when roz_sessions.cwd is absent from projects,
    // and enforces the bound cwd once that project exists.
    projectsDb.createProjectPath('/workspace/other');
    db.prepare('UPDATE roz_sessions SET is_current = 0 WHERE id = ?').run('b-origin');
    db.prepare(
      `INSERT INTO roz_sessions(id, owner, task_id, generation, is_current, model, directory, session_id, cwd)
       VALUES ('b-missing', ?, NULL, 2, 1, 'm', '/tmp/b-missing', 'sched-mig', '/workspace/not-in-projects')`,
    ).run(owner);
    assert.doesNotThrow(() => {
      db.prepare("UPDATE sessions SET project_path = '/workspace/other' WHERE session_id = 'sched-mig'").run();
    });
    assert.equal(sessionsDb.getSessionById('sched-mig')?.project_path, '/workspace/other');

    projectsDb.createProjectPath('/workspace/real-cwd');
    db.prepare("UPDATE roz_sessions SET cwd = '/workspace/real-cwd' WHERE id = 'b-missing'").run();
    db.prepare("UPDATE sessions SET project_path = '/workspace/ddl' WHERE session_id = 'sched-mig'").run();
    assert.equal(sessionsDb.getSessionById('sched-mig')?.project_path, '/workspace/real-cwd');

    // Deleting the session marks the explicit-session_id receipt as deleted.
    db.prepare("DELETE FROM sessions WHERE session_id = 'sched-mig'").run();
    const deletedReceipt = sessionControlDb.receipt(owner, 'create', 'legacy-tok');
    assert.deepEqual(JSON.parse(deletedReceipt!.response), { sessionId: 'sched-mig', deleted: true });
  });
});

test('initializeDatabase migrates legacy agent_workspaces, agent_settings, agent_bindings, and agent_runs into roz_profiles, roz_sessions, and normalized roz_runs', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('legacy-pa-user', 'hash').id);
    sessionsDb.createAppSession('pa-main-sess', 'opencode', '/workspace/pa');
    sessionsDb.createAppSession('pa-task-sess', 'opencode', '/workspace/pa');
    db.prepare(
      `INSERT INTO session_submissions(id, user_id, session_id, state, content, options, created_at, updated_at)
       VALUES ('pa-sub-1', ?, 'pa-task-sess', 'succeeded', 'hi', '{}', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')`,
    ).run(owner);
    rozDb.insertTask({
      id: 'pa-task-1',
      owner,
      title: 'Legacy task',
      requirement: 'req',
      criteria: 'done',
      approval: 0,
      model: 'm1',
      updated: 1700000000000,
      provider: 'opencode',
      effort: '',
      permissionMode: 'default',
      cwd: '/workspace/pa',
    });

    // Simulate pre-Iteration-1 Roz tables.
    db.pragma('foreign_keys = OFF');
    db.exec(`
      DROP TRIGGER IF EXISTS roz_session_directory;
      DROP TABLE IF EXISTS roz_runs;
      DROP TABLE IF EXISTS roz_sessions;
      DROP TABLE IF EXISTS roz_profiles;

      CREATE TABLE agent_workspaces (
        owner INTEGER PRIMARY KEY,
        directory TEXT NOT NULL DEFAULT '',
        target TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        revision INTEGER NOT NULL DEFAULT 0,
        saved INTEGER NOT NULL DEFAULT 0,
        renames TEXT NOT NULL DEFAULT '{}',
        identity TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE agent_settings (
        owner INTEGER PRIMARY KEY,
        settings TEXT NOT NULL
      );
      CREATE TABLE agent_bindings (
        id TEXT PRIMARY KEY,
        owner INTEGER NOT NULL,
        task TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'opencode',
        model TEXT NOT NULL,
        directory TEXT NOT NULL,
        session TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        reportToken TEXT NOT NULL DEFAULT '',
        legacyTools INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE agent_runs (
        id TEXT PRIMARY KEY,
        owner INTEGER NOT NULL,
        task TEXT NOT NULL,
        revision INTEGER NOT NULL,
        provider TEXT NOT NULL DEFAULT 'opencode',
        model TEXT NOT NULL,
        effort TEXT NOT NULL DEFAULT '',
        permissionMode TEXT NOT NULL DEFAULT 'default',
        input TEXT NOT NULL,
        binding TEXT NOT NULL,
        state TEXT NOT NULL,
        session TEXT NOT NULL DEFAULT '',
        submission TEXT NOT NULL DEFAULT '',
        capability TEXT NOT NULL DEFAULT '',
        reported INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT ''
      );
    `);

    db.prepare(
      `INSERT INTO agent_workspaces(owner, directory, target, error, revision, saved, renames, identity)
       VALUES (?, '/workspace/pa', '', '', 3, 3, '{}', 'ident-1')`,
    ).run(owner);
    db.prepare(
      `INSERT INTO agent_settings(owner, settings)
       VALUES (?, ?)`,
    ).run(
      owner,
      JSON.stringify({
        profile: 'My profile',
        memory: 'Remember this',
        provider: 'codex',
        model: 'gpt-5',
        effort: 'high',
        permissionMode: 'plan',
      }),
    );
    db.prepare(
      `INSERT INTO agent_bindings(id, owner, task, provider, model, directory, session, cwd, reportToken, legacyTools)
       VALUES
         ('b-main-1', ?, '', 'opencode', 'm0', '/workspace/pa', 'pa-main-sess', '/workspace/pa', '', 0),
         ('b-task-1', ?, 'pa-task-1', 'opencode', 'm0', '/workspace/pa/t1', '', '/workspace/pa', '', 1),
         ('b-task-2', ?, 'pa-task-1', 'codex', 'm1', '/workspace/pa/t2', 'pa-task-sess', '/workspace/pa', 'tok-1', 0)`,
    ).run(owner, owner, owner);
    db.prepare(
      `INSERT INTO agent_runs(id, owner, task, revision, provider, model, effort, permissionMode, input, binding, state, session, submission, capability, reported, error)
       VALUES
         ('r-main-1', ?, '', 0, 'opencode', 'm0', '', 'default', '{"request":"hi"}', 'b-main-1', 'succeeded', 'pa-main-sess', '', '', 0, ''),
         ('r-task-1', ?, 'pa-task-1', 1, 'codex', 'm1', 'high', 'plan', '{"kind":"task","reporting":"tools","scheduledFor":"2026-06-01T00:00:00.000Z"}', 'b-task-2', 'active', 'pa-task-sess', 'pa-sub-1', 'cap-1', 1, 'end_requested')`,
    ).run(owner, owner);
    db.pragma('foreign_keys = ON');

    await initializeDatabase();
    await initializeDatabase();

    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('agent_workspaces','agent_settings','agent_bindings')").get(), undefined);

    const assistant = db.prepare('SELECT directory, identity, settings FROM roz_profiles WHERE owner = ?').get(owner) as {
      directory: string;
      identity: string;
      settings: string;
    };
    assert.equal(assistant.directory, '/workspace/pa');
    assert.equal(assistant.identity, 'ident-1');
    assert.deepEqual(JSON.parse(assistant.settings), {
      profile: 'My profile',
      memory: 'Remember this',
      provider: 'codex',
      model: 'gpt-5',
      effort: 'high',
      permissionMode: 'plan',
    });

    const sessions = db
      .prepare('SELECT id, task_id, session_id, generation, is_current, legacy_tools FROM roz_sessions WHERE owner = ? ORDER BY id')
      .all(owner) as Array<{ id: string; task_id: string | null; session_id: string | null; generation: number; is_current: number; legacy_tools: number }>;
    assert.deepEqual(sessions, [
      { id: 'b-main-1', task_id: null, session_id: 'pa-main-sess', generation: 1, is_current: 1, legacy_tools: 0 },
      { id: 'b-task-1', task_id: 'pa-task-1', session_id: null, generation: 1, is_current: 0, legacy_tools: 1 },
      { id: 'b-task-2', task_id: 'pa-task-1', session_id: 'pa-task-sess', generation: 2, is_current: 1, legacy_tools: 0 },
    ]);

    const runs = db
      .prepare('SELECT id, seq, kind, task_id, roz_session_id, session_id, submission_id, capability, error, end_requested, reporting_mode, scheduled_for, started_at, finished_at FROM roz_runs WHERE owner = ? ORDER BY seq')
      .all(owner) as Array<{
        id: string;
        seq: number;
        kind: string;
        task_id: string | null;
        roz_session_id: string;
        session_id: string | null;
        submission_id: string | null;
        capability: string | null;
        error: string;
        end_requested: number;
        reporting_mode: string | null;
        scheduled_for: string | null;
        started_at: string | null;
        finished_at: string | null;
      }>;
    assert.equal(runs.length, 2);
    assert.equal(runs[0].id, 'r-main-1');
    assert.equal(runs[0].seq, 1);
    assert.equal(runs[0].kind, 'main');
    assert.equal(runs[0].task_id, null);
    assert.equal(runs[0].roz_session_id, 'b-main-1');
    assert.equal(runs[0].session_id, 'pa-main-sess');
    assert.equal(runs[0].submission_id, null);
    assert.equal(runs[0].capability, null);
    assert.equal(runs[0].end_requested, 0);
    assert.equal(runs[0].reporting_mode, null);
    assert.equal(runs[0].scheduled_for, null);
    assert.ok(runs[0].started_at && runs[0].finished_at);

    assert.equal(runs[1].id, 'r-task-1');
    assert.equal(runs[1].seq, 2);
    assert.equal(runs[1].kind, 'task');
    assert.equal(runs[1].task_id, 'pa-task-1');
    assert.equal(runs[1].roz_session_id, 'b-task-2');
    assert.equal(runs[1].session_id, 'pa-task-sess');
    assert.equal(runs[1].submission_id, 'pa-sub-1');
    assert.equal(runs[1].capability, 'cap-1');
    assert.equal(runs[1].error, '');
    assert.equal(runs[1].end_requested, 1);
    assert.equal(runs[1].reporting_mode, 'tools');
    assert.equal(runs[1].scheduled_for, '2026-06-01T00:00:00.000Z');
    assert.ok(runs[1].started_at);

    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
});

test('initializeDatabase migrates legacy agent_messages and colon-encoded artifacts/output files into 1NF timeline and output tables', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('legacy-timeline-user', 'hash').id);
    rozDb.insertTask({
      id: 'tl-live',
      owner,
      title: 'Live task',
      requirement: 'req',
      criteria: 'done',
      approval: 0,
      model: 'm1',
      updated: 1700000000000,
      provider: 'opencode',
      effort: '',
      permissionMode: 'default',
      cwd: '/workspace/tl',
    });
    rozDb.insertTask({
      id: 'tl-deleted',
      owner,
      title: 'Deleted task',
      requirement: '',
      criteria: '',
      approval: 0,
      model: 'm1',
      updated: 1700000000000,
      provider: 'opencode',
      effort: '',
      permissionMode: 'default',
      cwd: '/workspace/tl',
    });
    db.prepare("UPDATE roz_tasks SET deletion = 2, status = 'stopped' WHERE id = 'tl-deleted'").run();
    db.prepare(
      `INSERT INTO roz_sessions(id, owner, task_id, model, directory, cwd)
       VALUES ('tl-sess-1', ?, 'tl-live', 'm1', '/workspace/tl/s1', '/workspace/tl')`,
    ).run(owner);
    db.prepare(
      `INSERT INTO roz_runs(id, seq, owner, kind, task_id, revision, roz_session_id, state, model, input)
       VALUES ('tl-run-1', 1, ?, 'task', 'tl-live', 1, 'tl-sess-1', 'succeeded', 'm1', '{}')`,
    ).run(owner);

    db.pragma('foreign_keys = OFF');
    db.exec(`
      DROP TABLE IF EXISTS roz_output_files;
      DROP TABLE IF EXISTS roz_artifacts;
      DROP TABLE IF EXISTS roz_timeline_entries;

      CREATE TABLE agent_messages (
        id INTEGER PRIMARY KEY,
        owner INTEGER NOT NULL,
        task TEXT NOT NULL,
        role TEXT NOT NULL,
        body TEXT NOT NULL,
        card TEXT NOT NULL DEFAULT '',
        eventProvider TEXT,
        eventModel TEXT,
        filesReported INTEGER,
        eventRun TEXT NOT NULL DEFAULT '',
        eventTime INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE agent_artifacts (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        run TEXT NOT NULL,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        UNIQUE(task, version)
      );
      CREATE TABLE agent_output_files (
        task TEXT NOT NULL,
        run TEXT NOT NULL,
        path TEXT NOT NULL,
        change TEXT NOT NULL,
        PRIMARY KEY(task, run, path)
      );
    `);

    db.prepare(
      `INSERT INTO agent_messages(id, owner, task, role, body, card, eventProvider, eventModel, filesReported, eventRun, eventTime)
       VALUES
         (10, ?, '', 'user', 'hello main', '', NULL, NULL, NULL, '', 0),
         (11, ?, 'tl-live', 'user', 'do task', '', NULL, NULL, NULL, '', 0),
         (12, ?, '', 'delivery', 'Live report', 'tl-live', 'opencode', 'm1', 1, 'tl-run-1:rep-live', 1700000100000),
         (13, ?, '', 'delivery', 'Deleted report', 'tl-deleted', 'opencode', 'm1', 1, 'gone-run:rep-del', 1700000200000),
         (14, ?, '', 'question', 'Need input?', 'tl-live', 'opencode', 'm1', 0, 'legacy-qid-no-colon', 1700000300000)`,
    ).run(owner, owner, owner, owner, owner);
    db.prepare(
      `INSERT INTO agent_artifacts(id, task, run, version, title, body)
       VALUES
         ('art-live', 'tl-live', 'tl-run-1:rep-live', 1, 'Live Report', 'body 1'),
         ('art-del', 'tl-deleted', 'gone-run:rep-del', 1, 'Deleted Report', 'body 2')`,
    ).run();
    db.prepare(
      `INSERT INTO agent_output_files(task, run, path, change)
       VALUES
         ('tl-live', 'tl-run-1:rep-live', '/tmp/a.md', 'created'),
         ('tl-deleted', 'gone-run:rep-del', '/tmp/b.md', 'modified')`,
    ).run();
    db.pragma('foreign_keys = ON');

    await initializeDatabase();
    await initializeDatabase();

    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_messages'").get(), undefined);

    const entries = db
      .prepare('SELECT id, stream_task_id, entry_kind, role, subject_task_id, run_id, report_key, files_reported FROM roz_timeline_entries WHERE owner = ? ORDER BY id')
      .all(owner);
    assert.deepEqual(entries, [
      { id: 10, stream_task_id: null, entry_kind: 'message', role: 'user', subject_task_id: null, run_id: null, report_key: null, files_reported: 0 },
      { id: 11, stream_task_id: 'tl-live', entry_kind: 'message', role: 'user', subject_task_id: null, run_id: null, report_key: null, files_reported: 0 },
      { id: 12, stream_task_id: null, entry_kind: 'task_event', role: 'delivery', subject_task_id: 'tl-live', run_id: 'tl-run-1', report_key: 'rep-live', files_reported: 1 },
      { id: 13, stream_task_id: null, entry_kind: 'task_event', role: 'delivery', subject_task_id: 'tl-deleted', run_id: null, report_key: 'rep-del', files_reported: 1 },
      { id: 14, stream_task_id: null, entry_kind: 'task_event', role: 'question', subject_task_id: 'tl-live', run_id: null, report_key: 'legacy-qid-no-colon', files_reported: 0 },
    ]);

    const artifacts = db
      .prepare('SELECT id, task_id, run_id, report_key, timeline_entry_id FROM roz_artifacts ORDER BY id')
      .all();
    assert.deepEqual(artifacts, [
      { id: 'art-del', task_id: 'tl-deleted', run_id: null, report_key: 'rep-del', timeline_entry_id: 13 },
      { id: 'art-live', task_id: 'tl-live', run_id: 'tl-run-1', report_key: 'rep-live', timeline_entry_id: 12 },
    ]);

    const files = db
      .prepare('SELECT task_id, run_id, report_key, timeline_entry_id, path, change FROM roz_output_files ORDER BY path')
      .all();
    assert.deepEqual(files, [
      { task_id: 'tl-live', run_id: 'tl-run-1', report_key: 'rep-live', timeline_entry_id: 12, path: '/tmp/a.md', change: 'created' },
      { task_id: 'tl-deleted', run_id: null, report_key: 'rep-del', timeline_entry_id: 13, path: '/tmp/b.md', change: 'modified' },
    ]);

    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
});

test('initializeDatabase migrates embedded agent_tasks tracking and question columns into roz_triggers and roz_interactions', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const owner = Number(userDb.createUser('legacy-ti-user', 'hash').id);

    db.pragma('foreign_keys = OFF');
    db.exec(`
      DROP TRIGGER IF EXISTS roz_stop_tracking;
      DROP TABLE IF EXISTS roz_interactions;
      DROP TABLE IF EXISTS roz_triggers;
      DROP TABLE IF EXISTS roz_tasks;

      CREATE TABLE agent_tasks (
        id TEXT PRIMARY KEY,
        owner INTEGER NOT NULL,
        title TEXT NOT NULL,
        requirement TEXT NOT NULL,
        criteria TEXT NOT NULL,
        approval INTEGER NOT NULL,
        model TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'queued',
        summary TEXT NOT NULL DEFAULT '',
        question TEXT NOT NULL DEFAULT '',
        updated INTEGER NOT NULL,
        deletion INTEGER NOT NULL DEFAULT 0,
        questionId TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT 'opencode',
        permissionMode TEXT NOT NULL DEFAULT 'default',
        effort TEXT NOT NULL DEFAULT '',
        trackingCron TEXT NOT NULL DEFAULT '',
        trackingZone TEXT NOT NULL DEFAULT '',
        nextCheck INTEGER NOT NULL DEFAULT 0,
        created_by_run_id TEXT
      );
    `);
    db.prepare(
      `INSERT INTO agent_tasks(id, owner, title, requirement, criteria, approval, model, status, question, questionId, updated, trackingCron, trackingZone, nextCheck)
       VALUES
         ('t-cron', ?, 'Cron Task', 'r', 'c', 0, 'm1', 'running', '', '', 1700000000000, '0 9 * * *', 'Asia/Shanghai', 1800000000000),
         ('t-ask', ?, 'Ask Task', 'r', 'c', 1, 'm1', 'waiting', 'Approve draft?', 'legacy-q-1', 1700000000000, '', '', 0)`,
    ).run(owner, owner);
    db.prepare(
      `INSERT INTO roz_timeline_entries(id, owner, stream_task_id, entry_kind, role, body, subject_task_id, report_key, event_time)
       VALUES (501, ?, NULL, 'task_event', 'question', 'Approve draft?', 't-ask', 'legacy-q-1', 1700000000000)`,
    ).run(owner);
    db.pragma('foreign_keys = ON');

    await initializeDatabase();
    await initializeDatabase();

    const taskCols = (db.pragma('table_info(roz_tasks)') as Array<{ name: string }>).map((c) => c.name);
    assert.ok(!taskCols.includes('trackingCron'));
    assert.ok(!taskCols.includes('trackingZone'));
    assert.ok(!taskCols.includes('nextCheck'));
    assert.ok(!taskCols.includes('question'));
    assert.ok(!taskCols.includes('questionId'));
    assert.ok(!taskCols.includes('permissionMode'));
    assert.ok(taskCols.includes('permission_mode'));

    // Populated pre-review databases retain each executor and gain no tables or triggers.
    const schemaObjects = () => db.prepare("SELECT type,name FROM sqlite_master WHERE type IN ('table','trigger') ORDER BY name").all();
    db.prepare("INSERT INTO roz_sessions(id, owner, model, directory) VALUES ('legacy-main', ?, 'm1', '/legacy-main')").run(owner);
    const beforeReview = schemaObjects();
    db.exec(`DROP INDEX idx_roz_sessions_current_task; DROP INDEX idx_roz_sessions_owner_task_gen;
      ALTER TABLE roz_tasks DROP COLUMN review_policy; ALTER TABLE roz_sessions DROP COLUMN role;
      ALTER TABLE roz_sessions DROP COLUMN last_task_event_id;
      CREATE UNIQUE INDEX idx_roz_sessions_current_task ON roz_sessions(owner,task_id) WHERE task_id IS NOT NULL AND is_current=1`);
    await initializeDatabase();
    await initializeDatabase();
    assert.deepEqual(schemaObjects(), beforeReview);
    assert.deepEqual(db.prepare('SELECT DISTINCT last_task_event_id FROM roz_sessions').all(), [{ last_task_event_id: 0 }]);
    assert.deepEqual(db.prepare("SELECT DISTINCT review_policy FROM roz_tasks").all(), [{ review_policy: '' }]);
    assert.equal(db.prepare("SELECT COUNT(*) FROM roz_sessions WHERE role <> 'executor'").pluck().get(), 0);
    assert.ok(db.prepare("SELECT 1 FROM pragma_index_info('idx_roz_sessions_current_task') WHERE name='role'").get());

    // Replay the in-place upgrade on a populated database without dependency metadata.
    db.exec('DROP INDEX idx_roz_tasks_pending_deps; ALTER TABLE roz_tasks DROP COLUMN depends_on');
    const objects = () => db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table','trigger') ORDER BY name").all();
    const original = objects();
    await initializeDatabase();
    await initializeDatabase();
    assert.deepEqual(objects(), original);
    assert.deepEqual(db.prepare('SELECT DISTINCT depends_on FROM roz_tasks').all(), [{ depends_on: '[]' }]);
    assert.ok(db.prepare("SELECT 1 FROM pragma_index_list('roz_tasks') WHERE name='idx_roz_tasks_pending_deps' AND partial=1").get());

    // Also verify in-place column rename path when embedded columns are already gone.
    db.exec('ALTER TABLE roz_tasks RENAME COLUMN permission_mode TO permissionMode');
    await initializeDatabase();
    const renamedCols = (db.pragma('table_info(roz_tasks)') as Array<{ name: string }>).map((c) => c.name);
    assert.ok(!renamedCols.includes('permissionMode'));
    assert.ok(renamedCols.includes('permission_mode'));

    const triggers = db
      .prepare('SELECT task_id, kind, cron, timezone, enabled, next_fire_at FROM roz_triggers WHERE owner = ?')
      .all(owner);
    assert.deepEqual(triggers, [
      { task_id: 't-cron', kind: 'cron', cron: '0 9 * * *', timezone: 'Asia/Shanghai', enabled: 1, next_fire_at: 1800000000000 },
    ]);

    const interactions = db
      .prepare('SELECT id, task_id, timeline_entry_id, kind, status, prompt FROM roz_interactions WHERE owner = ?')
      .all(owner);
    assert.deepEqual(interactions, [
      { id: 'legacy-q-1', task_id: 't-ask', timeline_entry_id: 501, kind: 'question', status: 'pending', prompt: 'Approve draft?' },
    ]);

    const linkedEntry = db
      .prepare('SELECT interaction_id FROM roz_timeline_entries WHERE id = 501')
      .get() as { interaction_id: string | null };
    assert.equal(linkedEntry.interaction_id, 'legacy-q-1');

    // DTO projection keeps full compatibility.
    const cronTask = rozDb.getTask(owner, 't-cron');
    assert.equal(cronTask?.trackingCron, '0 9 * * *');
    assert.equal(cronTask?.trackingZone, 'Asia/Shanghai');
    assert.equal(cronTask?.nextCheck, 1800000000000);
    const askTask = rozDb.getTask(owner, 't-ask');
    assert.equal(askTask?.question, 'Approve draft?');
    assert.equal(askTask?.questionId, 'legacy-q-1');

    // Stopping a task disables its trigger via roz_stop_tracking trigger.
    db.prepare("UPDATE roz_tasks SET status = 'stopped' WHERE id = 't-cron'").run();
    const disabledTrigger = db
      .prepare("SELECT enabled, next_fire_at FROM roz_triggers WHERE task_id = 't-cron'")
      .get() as { enabled: number; next_fire_at: number };
    assert.deepEqual(disabledTrigger, { enabled: 0, next_fire_at: 0 });

    // Governance columns on roz_profiles and priority column + index on roz_runs exist.
    const rozCols = (db.pragma('table_info(roz_profiles)') as Array<{ name: string }>).map((c) => c.name);
    assert.ok(rozCols.includes('paused'));
    assert.ok(rozCols.includes('daily_run_limit'));
    assert.ok(rozCols.includes('max_concurrent_runs'));
    const runCols = (db.pragma('table_info(roz_runs)') as Array<{ name: string }>).map((c) => c.name);
    assert.ok(runCols.includes('priority'));
    const workIdx = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_roz_work'")
      .get() as { sql: string };
    assert.match(workIdx.sql, /priority DESC/);

    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
});

test('rozHistoryRequest unwraps legacy and interactive wrapped runs without colliding on user-pasted JSON', async () => {
  await withIsolatedDatabase(() => {
    const owner = Number(userDb.createUser('history-user', 'hash').id);
    const workspaceDir = '/tmp/assistant-history-test';
    rozDb.ensureWorkspace(owner, 'identity-history-test');
    const sessionId = 'main-session-1';
    sessionsDb.createAppSession(sessionId, 'opencode', workspaceDir);
    sessionsDb.assignOwner(sessionId, owner);
    const rozSessionId = 'agent-session-1';
    rozDb.insertRozSession({
      id: rozSessionId,
      owner,
      task: '',
      provider: 'opencode',
      model: 'openai/gpt-6.2',
      permissionMode: 'default',
      effort: '',
      directory: workspaceDir,
      cwd: workspaceDir,
      reportToken: '',
    });
    rozDb.attachRuntimeSession(rozSessionId, sessionId);

    const legacyWrapped = JSON.stringify({
      instructions: '',
      profile: '',
      memory: '',
      request: '旧格式问题',
    });
    const interactiveWrapped = JSON.stringify({
      interactive: true,
      instructions: '',
      profile: '',
      memory: '',
      taskUpdates: { recent: [{ taskId: 't1', body: 'done' }] },
      request: '我有哪些未读的私聊消息？',
    });
    // Next turn: user pasted the leaked interactiveWrapped JSON back into the chat.
    const pastedTurnWrapped = JSON.stringify({
      interactive: true,
      instructions: '',
      profile: '',
      memory: '',
      taskUpdates: { recent: [{ taskId: 't1', body: 'done' }] },
      request: interactiveWrapped,
    });

    const now = new Date().toISOString();
    const insertTurn = (id: string, subId: string, subContent: string, runInput: string, revision: number) => {
      sessionControlDb.insert({
        submissionId: subId,
        sessionId,
        userId: owner,
        content: subContent,
        options: { model: 'openai/gpt-6.2', effort: '', permissionMode: 'default' },
        state: 'succeeded',
        result: [],
        error: null,
        createdAt: now,
        updatedAt: now,
      });
      rozDb.insertActiveMainRun({
        id,
        owner,
        revision,
        model: 'openai/gpt-6.2',
        input: runInput,
        rozSessionId,
        session: sessionId,
        submission: subId,
        capability: 'cap-' + id,
        provider: 'opencode',
        effort: '',
        permissionMode: 'default',
      });
    };

    insertTurn('run-1', 'sub-1', '旧格式问题', legacyWrapped, 1);
    insertTurn('run-2', 'sub-2', '我有哪些未读的私聊消息？', interactiveWrapped, 2);
    insertTurn('run-3', 'sub-3', interactiveWrapped, pastedTurnWrapped, 3);

    assert.equal(rozHistoryRequest(sessionId, legacyWrapped), '旧格式问题');
    assert.equal(rozHistoryRequest(sessionId, interactiveWrapped), '我有哪些未读的私聊消息？');
    // The turn where the user pasted the JSON must unwrap once to the pasted JSON, not lose it.
    assert.equal(rozHistoryRequest(sessionId, pastedTurnWrapped), interactiveWrapped);
    // Arbitrary user-pasted JSON with a `request` field that was never an roz_runs.input stays intact.
    const arbitraryJson = JSON.stringify({ interactive: true, request: 'should stay verbatim' });
    assert.equal(rozHistoryRequest(sessionId, arbitraryJson), arbitraryJson);
    // Plain text bypasses lookup untouched.
    assert.equal(rozHistoryRequest(sessionId, '普通消息'), '普通消息');
  });
});
