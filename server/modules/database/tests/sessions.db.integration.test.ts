import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { hasRozSessionsTable } from '@/modules/database/repositories/roz-session.db.js';
import {
  canAccessIndexedSession,
  ownerVisibilityFilter,
  projectRozExclusionClause,
} from '@/modules/database/repositories/session-visibility.js';
import { projectsDb } from '@/modules/database/repositories/projects.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';
import {
  idempotencyReceiptsDb,
  scheduledMessagesDb,
  schedulesDb,
  sessionControlDb,
  sessionExtensionsDb,
  sessionMessagesDb,
  sessionPinsDb,
  userDb,
} from '@/modules/database/index.js';
import { createNormalizedMessage } from '@/shared/index.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-db-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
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

test('session archive queries hide archived rows from active project views', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-active', 'claude', '/workspace/demo-project', 'Active Session');
    sessionsDb.createSession('session-archived', 'claude', '/workspace/demo-project', 'Archived Session');
    sessionsDb.updateSessionIsArchived('session-archived', true);

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const activeProjectSessions = sessionsDb.getSessionsByProjectPath('/workspace/demo-project');
    const allProjectSessions = sessionsDb.getSessionsByProjectPathIncludingArchived('/workspace/demo-project');

    assert.deepEqual(activeSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(archivedSessions.map((session) => session.session_id), ['session-archived']);
    assert.deepEqual(activeProjectSessions.map((session) => session.session_id), ['session-active']);
    assert.deepEqual(
      allProjectSessions.map((session) => session.session_id).sort(),
      ['session-active', 'session-archived'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath('/workspace/demo-project'), 1);
  });
});

test('createSession reactivates archived rows when the session becomes active again', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'First Name');
    sessionsDb.updateSessionIsArchived('session-reused', true);

    sessionsDb.createSession('session-reused', 'claude', '/workspace/demo-project', 'Updated Name');

    const activeSessions = sessionsDb.getAllSessions();
    const archivedSessions = sessionsDb.getArchivedSessions();
    const restoredSession = sessionsDb.getSessionById('session-reused');

    assert.equal(activeSessions.length, 1);
    assert.equal(activeSessions[0]?.session_id, 'session-reused');
    assert.equal(activeSessions[0]?.custom_name, 'Updated Name');
    assert.equal(archivedSessions.length, 0);
    assert.equal(restoredSession?.isArchived, 0);
  });
});

test("createSession leaves an archived row archived when the transcript has not changed", async () => {
  await withIsolatedDatabase(() => {
    const createdAt = "2026-07-18T09:00:00.000Z";
    const updatedAt = "2026-07-18T10:00:00.000Z";
    const jsonlPath = "/transcripts/session-untouched.jsonl";

    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);
    sessionsDb.updateSessionIsArchived("session-untouched", true);

    // A full rescan re-indexes every transcript created since the last scan,
    // changed or not, and hands over the timestamps the file still carries.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, updatedAt, jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 1);
    assert.equal(sessionsDb.getArchivedSessions().length, 1);
    assert.equal(sessionsDb.getAllSessions().length, 0);

    // Actually writing to the session again still brings it back.
    sessionsDb.createSession("session-untouched", "claude", "/workspace/demo-project", "A Name", createdAt, "2026-07-18T11:00:00.000Z", jsonlPath);

    assert.equal(sessionsDb.getSessionById("session-untouched")?.isArchived, 0);
  });
});

test("the upsert path counts an omitted timestamp as activity", async () => {
  await withIsolatedDatabase(() => {
    // An app-created row carries no provider id, so indexing it takes the
    // INSERT ... ON CONFLICT branch rather than the UPDATE above. Its
    // updated_at is CURRENT_TIMESTAMP, which resolves to whole seconds, so a
    // call in the same second is not *newer* -- the omitted timestamp itself
    // has to be what reactivates the row.
    sessionsDb.createAppSession("session-legacy", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-legacy", true);

    sessionsDb.createSession("session-legacy", "claude", "/workspace/demo-project", "Indexed Name");

    assert.equal(sessionsDb.getSessionById("session-legacy")?.isArchived, 0);
  });
});

test("the upsert path leaves an archived row alone for a transcript older than it", async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession("session-stale", "claude", "/workspace/demo-project");
    sessionsDb.updateSessionIsArchived("session-stale", true);

    sessionsDb.createSession("session-stale", "claude", "/workspace/demo-project", "Indexed Name", "2026-07-18T09:00:00.000Z", "2026-07-18T10:00:00.000Z", "/transcripts/session-stale.jsonl");

    assert.equal(sessionsDb.getSessionById("session-stale")?.isArchived, 1);
  });
});


test('repository reads normalize SQLite UTC timestamps to ISO strings', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('session-timezone', 'claude', '/workspace/demo-project');

    const row = sessionsDb.getSessionById('session-timezone');
    assert.ok(row?.created_at.endsWith('Z'));
    assert.ok(row?.updated_at.endsWith('Z'));
    assert.match(row?.created_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.match(row?.updated_at ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });
});

test('project pagination preserves millisecond activity order and stable ties', async () => {
  await withIsolatedDatabase(() => {
    const projectPath = '/workspace/pagination';
    for (const [id, timestamp] of [
      ['z-older', '2026-11-05T00:00:00.100Z'],
      ['a-newer', '2026-11-05T00:00:00.900Z'],
      ['b-newer', '2026-11-05T00:00:00.900Z'],
    ]) {
      sessionsDb.createSession(id, 'claude', projectPath, id, timestamp, timestamp);
    }
    assert.deepEqual(sessionsDb.getSessionsByProjectPathPage(projectPath, 2, 0)
      .map(row => row.session_id), ['b-newer', 'a-newer']);
    assert.deepEqual(sessionsDb.getSessionsByProjectPathPage(projectPath, 2, 2)
      .map(row => row.session_id), ['z-older']);
  });
});

test('recent sessions are globally ordered, paginated, and limited to visible conversations', async () => {
  await withIsolatedDatabase(() => {
    const fixtures: Array<Parameters<typeof sessionsDb.createSession>> = [
      ['session-oldest', 'claude', '/workspace/project-a', 'Oldest', '2026-07-18T09:00:00.000Z', '2026-07-18T10:00:00.000Z'],
      ['session-newest', 'codex', '/workspace/project-b', 'Newest', '2026-07-18T11:00:00.000Z', '2026-07-18T12:00:00.900Z'],
      ['session-same-second', 'claude', '/workspace/project-a', 'Same second, slightly older', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.100Z'],
      ['session-middle', 'claude', '/workspace/project-a', 'Middle', '2026-07-18T10:00:00.000Z', '2026-07-18T11:00:00.000Z'],
      ['session-archived', 'claude', '/workspace/project-a', 'Archived session', '2026-07-18T13:00:00.000Z', '2026-07-18T13:00:00.000Z'],
      ['session-hidden-project', 'claude', '/workspace/project-hidden', 'Archived project session', '2026-07-18T14:00:00.000Z', '2026-07-18T14:00:00.000Z'],
    ];
    fixtures.forEach((fixture) => sessionsDb.createSession(...fixture));

    sessionsDb.updateSessionIsArchived('session-archived', true);
    projectsDb.updateProjectIsArchived('/workspace/project-hidden', true);

    const firstPage = sessionsDb.getRecentSessionsPage(2, 0);
    const secondPage = sessionsDb.getRecentSessionsPage(2, 2);

    assert.equal(firstPage.total, 4);
    assert.deepEqual(
      firstPage.sessions.map((session) => session.session_id),
      ['session-newest', 'session-same-second'],
    );
    assert.equal(secondPage.total, 4);
    assert.deepEqual(
      secondPage.sessions.map((session) => session.session_id),
      ['session-middle', 'session-oldest'],
    );
  });
});


test('runtime permissions migrate atomically into sessions and survive reinitialization', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    for (const id of ['explicit-default', 'bypass', 'inherit']) {
      sessionsDb.createAppSession(id, 'codex', '/workspace/migration');
    }
    // Reproduce the previous schema, including a row with no explicit setting.
    db.exec(`
      ALTER TABLE sessions DROP COLUMN permission_mode;
      CREATE TABLE session_runtime_settings (
        session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
        permission_mode TEXT NOT NULL
      );
      INSERT INTO session_runtime_settings VALUES ('explicit-default', 'default'), ('bypass', 'bypassPermissions');
    `);
    await initializeDatabase();
    assert.equal(sessionsDb.getPermissionMode('explicit-default'), 'default');
    assert.equal(sessionsDb.getPermissionMode('bypass'), 'bypassPermissions');
    assert.equal(sessionsDb.getSessionById('inherit')?.permission_mode, null);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='session_runtime_settings'").get(), undefined);
    sessionsDb.setSessionPermissionMode('bypass', 'plan');
    await initializeDatabase();
    assert.equal(sessionsDb.getPermissionMode('bypass'), 'plan');
    assert.equal(sessionsDb.getPermissionMode('explicit-default'), 'default');
    assert.equal(sessionsDb.getPermissionMode('inherit'), null);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='session_runtime_settings'").get(), undefined);
  });
});

test('new databases store permission settings on sessions without changing activity', async () => {
  await withIsolatedDatabase(() => {
    const db = getConnection();
    sessionsDb.createAppSession('new', 'claude', '/workspace/fresh');
    const before = sessionsDb.getSessionById('new')!;
    assert.equal(before.permission_mode, null);
    sessionsDb.setSessionPermissionMode('new', 'default');
    assert.equal(sessionsDb.getSessionById('new')?.permission_mode, 'default');
    assert.equal(sessionsDb.getSessionById('new')?.updated_at, before.updated_at);
    sessionsDb.setSessionPermissionMode('new', null);
    assert.equal(sessionsDb.getPermissionMode('new'), null);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='session_runtime_settings'").get(), undefined);
  });
});


test('failed permission migration retains the legacy table and rolls back the new column', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    sessionsDb.createAppSession('rollback', 'codex', '/workspace/migration');
    db.exec(`
      ALTER TABLE sessions DROP COLUMN permission_mode;
      CREATE TABLE session_runtime_settings (session_id TEXT PRIMARY KEY, permission_mode TEXT NOT NULL);
      INSERT INTO session_runtime_settings VALUES ('rollback', 'plan');
      CREATE TRIGGER reject_permission_copy BEFORE UPDATE OF permission_mode ON sessions
      BEGIN SELECT RAISE(ABORT, 'injected copy failure'); END;
    `);
    await assert.rejects(initializeDatabase(), /injected copy failure/);
    assert.equal(db.prepare('SELECT permission_mode FROM session_runtime_settings').pluck().get(), 'plan');
    const columns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    assert.equal(columns.some(column => column.name === 'permission_mode'), false);
    db.exec('DROP TRIGGER reject_permission_copy');
    await initializeDatabase();
    assert.equal(sessionsDb.getPermissionMode('rollback'), 'plan');
  });
});

test('getLatestProjectSelection reads the newest session of that provider in the project', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/demo-project';
    sessionsDb.createSession('session-old', 'claude', project, 'Old', '2026-07-18T09:00:00.000Z', '2026-07-18T09:00:00.000Z');
    sessionsDb.createSession('session-new', 'claude', project, 'New', '2026-07-18T10:00:00.000Z', '2026-07-18T10:00:00.000Z');
    sessionsDb.createSession('session-codex', 'codex', project, 'Codex', '2026-07-18T11:00:00.000Z', '2026-07-18T11:00:00.000Z');
    sessionsDb.createSession('session-other', 'claude', '/workspace/other', 'Other', '2026-07-18T12:00:00.000Z', '2026-07-18T12:00:00.000Z');
    sessionsDb.setSessionModel('session-old', 'sonnet');
    sessionsDb.setSessionModel('session-new', 'opus');
    sessionsDb.setSessionEffort('session-new', 'high');
    sessionsDb.setSessionPermissionMode('session-new', 'acceptEdits');
    sessionsDb.setSessionModel('session-codex', 'gpt-5.4');
    sessionsDb.setSessionModel('session-other', 'haiku');

    assert.deepEqual({ ...sessionsDb.getLatestProjectSelection(project, 'claude') }, {
      model: 'opus',
      effort: 'high',
      permission_mode: 'acceptEdits',
    });
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'cursor'), null);

    sessionsDb.updateSessionIsArchived('session-new', true);
    assert.equal(sessionsDb.getLatestProjectSelection(project, 'claude')?.model, 'sonnet');
  });
});

test('a fork keeps the permission mode of the session it was branched from', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createForkedSession({
      sessionId: 'fork', provider: 'claude', projectPath: '/workspace/demo-project', customName: 'Fork',
      providerSessionId: 'native-fork', jsonlPath: '/transcripts/fork.jsonl', forkedFromSessionId: 'source',
      model: 'opus', effort: 'high', permissionMode: 'plan',
    });
    assert.equal(sessionsDb.getSessionById('fork')?.permission_mode, 'plan');
  });
});

test('owner-scoped queries hide other users Antigravity sessions across recent, project, and archived feeds', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/shared-project';
    const alice = Number(userDb.createUser('alice', 'hash').id);
    const bob = Number(userDb.createUser('bob', 'hash').id);
    sessionsDb.createAppSession('shared-claude', 'claude', project);
    sessionsDb.createAppSession('alice-agy', 'antigravity', project);
    sessionsDb.assignOwner('alice-agy', alice);
    sessionsDb.createAppSession('bob-agy', 'antigravity', project);
    sessionsDb.assignOwner('bob-agy', bob);
    sessionsDb.createAppSession('bob-agy-archived', 'antigravity', project);
    sessionsDb.assignOwner('bob-agy-archived', bob);
    sessionsDb.updateSessionIsArchived('bob-agy-archived', true);

    assert.deepEqual(
      sessionsDb.getRecentSessionsPage(10, 0, alice).sessions.map(row => row.session_id).sort(),
      ['alice-agy', 'shared-claude'],
    );
    assert.equal(sessionsDb.getRecentSessionsPage(10, 0, alice).total, 2);
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPathPage(project, 10, 0, alice).map(row => row.session_id).sort(),
      ['alice-agy', 'shared-claude'],
    );
    assert.equal(sessionsDb.countSessionsByProjectPath(project, alice), 2);
    assert.deepEqual(sessionsDb.getArchivedSessions(alice).map(row => row.session_id), []);
    assert.deepEqual(sessionsDb.getArchivedSessions(bob).map(row => row.session_id), ['bob-agy-archived']);
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPathIncludingArchived(project, alice).map(row => row.session_id).sort(),
      ['alice-agy', 'shared-claude'],
    );
  });
});

test('sessionMessagesDb.save and touchSession advance Antigravity updated_at ahead of newer sessions', async () => {
  await withIsolatedDatabase(() => {
    const project = '/workspace/agy-ordering';
    const alice = Number(userDb.createUser('alice', 'hash').id);
    sessionsDb.createAppSession('agy-old', 'antigravity', project, 'Old agy');
    sessionsDb.assignOwner('agy-old', alice);
    sessionsDb.createSession('claude-mid', 'claude', project, 'Mid claude', '2026-07-18T10:00:00.000Z', '2026-07-18T10:00:00.000Z');
    getConnection().prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?')
      .run('2026-07-18T09:00:00.000Z', 'agy-old');

    assert.deepEqual(
      sessionsDb.getRecentSessionsPage(10, 0, alice).sessions.map(row => row.session_id),
      ['claude-mid', 'agy-old'],
    );

    sessionMessagesDb.save(createNormalizedMessage({
      id: 'msg-1', sessionId: 'agy-old', provider: 'antigravity', kind: 'text', role: 'user', content: 'follow up',
    }));

    assert.deepEqual(
      sessionsDb.getRecentSessionsPage(10, 0, alice).sessions.map(row => row.session_id),
      ['agy-old', 'claude-mid'],
    );
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPathPage(project, 10, 0, alice).map(row => row.session_id),
      ['agy-old', 'claude-mid'],
    );

    getConnection().prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?')
      .run('2026-07-18T08:00:00.000Z', 'agy-old');
    sessionsDb.touchSession('agy-old');
    assert.equal(sessionsDb.getRecentSessionsPage(10, 0, alice).sessions[0]?.session_id, 'agy-old');
  });
});

test('hasRozSessionsTable caches positive detection per connection without caching false before table creation', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'agent-sessions-cache-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  try {
    assert.equal(hasRozSessionsTable(), false);
    getConnection().exec('CREATE TABLE roz_sessions (id TEXT PRIMARY KEY, session_id TEXT)');
    assert.equal(hasRozSessionsTable(), true);
    assert.equal(hasRozSessionsTable(), true);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('session lookups use julianday sorting, hide assistant bindings, and parameterize ACP clear provider', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    const project = '/workspace/symmetry';
    projectsDb.createProjectPath(project);
    sessionsDb.createSession('older-iso', 'claude', project, 'Older ISO');
    sessionsDb.createSession('newer-space', 'claude', project, 'Newer Space');
    db.prepare('UPDATE sessions SET provider_session_id = ?, updated_at = ? WHERE session_id = ?')
      .run('shared-native', '2026-07-18T10:00:00.000Z', 'older-iso');
    // Space separator sorts before 'T' lexicographically, but is a later instant.
    db.prepare('UPDATE sessions SET provider_session_id = ?, updated_at = ? WHERE session_id = ?')
      .run('shared-native', '2026-07-18 11:00:00', 'newer-space');
    assert.equal(sessionsDb.getSessionByProviderSessionId('shared-native')?.session_id, 'newer-space');

    // Archived sessions preserve sub-second ordering via julianday.
    sessionsDb.updateSessionIsArchived('older-iso', true);
    sessionsDb.updateSessionIsArchived('newer-space', true);
    db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?')
      .run('2026-07-18T12:00:00.100Z', 'older-iso');
    db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?')
      .run('2026-07-18T12:00:00.900Z', 'newer-space');
    assert.deepEqual(
      sessionsDb.getArchivedSessions().map((row) => row.session_id),
      ['newer-space', 'older-iso'],
    );

    // getSessionsByProjectPath excludes Roz-bound sessions.
    const owner = Number(userDb.createUser('asst-vis-owner', 'hash').id);
    sessionsDb.createSession('visible-session', 'claude', project, 'Visible');
    sessionsDb.createSession('roz-session', 'claude', project, 'Assistant');
    db.prepare(
      "INSERT INTO roz_sessions(id, owner, task_id, model, directory, session_id) VALUES ('b1', ?, NULL, 'm1', '/tmp/asst', 'roz-session')",
    ).run(owner);
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPath(project, owner).map((row) => row.session_id),
      ['visible-session'],
    );

    // sessionMessagesDb.recordContextCleared defaults to antigravity and honors explicit provider.
    sessionMessagesDb.recordContextCleared('visible-session', 'native-1');
    sessionMessagesDb.recordContextCleared('visible-session', 'native-2', 'opencode');
    const history = await sessionMessagesDb.fetchHistory('visible-session');
    assert.equal(history.messages[0]?.provider, 'antigravity');
    assert.equal(history.messages[1]?.provider, 'opencode');
  });
});

test('replacing a duplicate watcher session preserves dependent rows under PRAGMA foreign_keys = ON', async () => {
  await withIsolatedDatabase(async () => {
    const db = getConnection();
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

    const project = '/workspace/replacement-safety';
    const owner = Number(userDb.createUser('replace-owner', 'hash').id);
    const nowIso = '2026-12-10T10:00:00.000Z';

    // 1. Replacement via assignProviderSessionId (target already exists).
    const appId = sessionsDb.createAppSession('app-canonical', 'opencode', project, 'Canonical');
    const watcherId = sessionsDb.createSession('native-dup', 'opencode', project, 'Watcher Dup', nowIso, nowIso, '/tmp/dup.jsonl');

    sessionPinsDb.setPinned(owner, watcherId, true);
    sessionExtensionsDb.saveUsage(watcherId, 123, 4096);
    sessionExtensionsDb.saveCostUsd(watcherId, 0.77);
    sessionMessagesDb.save(createNormalizedMessage({
      id: 'dup-msg-1',
      sessionId: watcherId,
      provider: 'opencode',
      kind: 'text',
      role: 'user',
      content: 'hello from watcher row',
    }));
    sessionControlDb.insert({
      submissionId: 'sub-dup-1',
      sessionId: watcherId,
      userId: owner,
      content: 'queued prompt',
      options: { provider: 'opencode' },
      state: 'queued',
      result: [],
      error: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    schedulesDb.save({
      scheduleId: 'sched-dup-1',
      sessionId: watcherId,
      userId: owner,
      name: 'Hourly check',
      message: 'check status',
      cron: '0 * * * *',
      runAt: null,
      timezone: 'UTC',
      misfirePolicy: 'skip',
      model: null,
      permissionMode: null,
      enabled: true,
      deleted: false,
      revision: 1,
      nextRunAt: '2026-12-10T11:00:00.000Z',
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    schedulesDb.addRun({
      runId: 'srun-dup-1',
      scheduleId: 'sched-dup-1',
      sessionId: watcherId,
      scheduledFor: nowIso,
      source: 'scheduled',
      state: 'queued',
      reason: null,
      submissionId: 'sub-dup-1',
      snapshot: {
        sessionId: watcherId,
        name: 'Hourly check',
        message: 'check status',
        cron: '0 * * * *',
        runAt: null,
        timezone: 'UTC',
        misfirePolicy: 'skip',
        model: null,
        permissionMode: null,
      },
      createdAt: nowIso,
    }, 'occ-1');
    const scheduledMsg = scheduledMessagesDb.create({
      userId: owner,
      sessionId: watcherId,
      content: 'later msg',
      options: {},
      scheduledFor: new Date('2026-12-11T00:00:00.000Z'),
    });
    db.prepare(
      `INSERT INTO roz_tasks (id, owner, title, requirement, criteria, approval, model, revision, status, summary, updated, cwd, provider, permission_mode, effort)
       VALUES ('task-rep-1', ?, 'T', 'R', 'C', 0, 'm1', 1, 'running', '', 100, ?, 'opencode', 'default', '')`,
    ).run(owner, project);
    db.prepare(
      `INSERT INTO roz_sessions (id, owner, task_id, generation, is_current, provider, model, permission_mode, effort, directory, cwd, session_id)
       VALUES ('asess-rep-1', ?, 'task-rep-1', 1, 1, 'opencode', 'm1', 'default', '', '/tmp/asess-rep-1', ?, ?)`,
    ).run(owner, project, watcherId);
    db.prepare(
      `INSERT INTO roz_runs (id, seq, owner, task_id, kind, priority, revision, roz_session_id, state, session_id, submission_id, provider, model, permission_mode, effort, input)
       VALUES ('arun-rep-1', 1, ?, 'task-rep-1', 'task', 50, 1, 'asess-rep-1', 'active', ?, 'sub-dup-1', 'opencode', 'm1', 'default', '', '{}')`,
    ).run(owner, watcherId);
    idempotencyReceiptsDb.save(owner, 'create', 'tok-rep-1', 'fp-1', { sessionId: watcherId, ok: true }, watcherId);

    sessionsDb.assignProviderSessionId(appId, watcherId);

    assert.equal(sessionsDb.getSessionById(watcherId), null);
    assert.equal(sessionsDb.getSessionById(appId)?.provider_session_id, watcherId);

    // Messages, submissions, schedules, schedule_runs, scheduled_messages, roz_sessions, roz_runs, extensions, pins, receipts all survived and moved to appId.
    const movedHistory = await sessionMessagesDb.fetchHistory(appId);
    assert.equal(movedHistory.total, 1);
    assert.equal(movedHistory.messages[0]?.sessionId, appId);
    assert.equal(movedHistory.messages[0]?.content, 'hello from watcher row');

    assert.equal(sessionControlDb.get('sub-dup-1', owner)?.sessionId, appId);
    assert.equal(schedulesDb.get('sched-dup-1')?.sessionId, appId);
    const movedScheduleRun = schedulesDb.run('srun-dup-1');
    assert.equal(movedScheduleRun?.sessionId, appId);
    assert.equal(movedScheduleRun?.submissionId, 'sub-dup-1');
    assert.deepEqual(
      scheduledMessagesDb.listForSession(owner, appId).map((row) => row.id),
      [scheduledMsg.id],
    );
    assert.equal(
      (db.prepare('SELECT session_id FROM roz_sessions WHERE id = ?').get('asess-rep-1') as { session_id: string | null }).session_id,
      appId,
    );
    const movedAgentRun = db.prepare('SELECT session_id, submission_id FROM roz_runs WHERE id = ?').get('arun-rep-1') as {
      session_id: string | null;
      submission_id: string | null;
    };
    assert.equal(movedAgentRun.session_id, appId);
    assert.equal(movedAgentRun.submission_id, 'sub-dup-1');
    assert.deepEqual(sessionExtensionsDb.readUsage(appId), { used: 123, total: 4096 });
    assert.equal(sessionExtensionsDb.readCostUsd(appId), 0.77);
    assert.equal(sessionPinsDb.list(owner).some((pin) => pin.session_id === appId), true);

    const movedReceipt = idempotencyReceiptsDb.get(owner, 'create', 'tok-rep-1');
    assert.ok(movedReceipt);
    assert.deepEqual(JSON.parse(movedReceipt.response), { sessionId: appId, ok: true });

    // 2. Replacement via createForkedSession (target did not exist prior to call).
    const forkSource = sessionsDb.createSession('fork-parent', 'codex', project, 'Parent');
    const watcherFork = sessionsDb.createSession('native-fork-dup', 'codex', project, 'Watcher Fork');
    sessionPinsDb.setPinned(owner, watcherFork, true);
    sessionMessagesDb.save(createNormalizedMessage({
      id: 'fork-dup-msg',
      sessionId: watcherFork,
      provider: 'codex',
      kind: 'text',
      role: 'assistant',
      content: 'preserved on fork replacement',
    }));
    sessionControlDb.insert({
      submissionId: 'sub-fork-dup',
      sessionId: watcherFork,
      userId: owner,
      content: 'fork submission',
      options: { provider: 'codex' },
      state: 'queued',
      result: [],
      error: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    });

    sessionsDb.createForkedSession({
      sessionId: 'app-fork-canonical',
      provider: 'codex',
      projectPath: project,
      customName: 'Forked',
      providerSessionId: watcherFork,
      jsonlPath: '/tmp/fork.jsonl',
      forkedFromSessionId: forkSource,
      model: 'gpt-5.4',
      effort: 'high',
    });

    assert.equal(sessionsDb.getSessionById(watcherFork), null);
    assert.equal((await sessionMessagesDb.fetchHistory('app-fork-canonical')).total, 1);
    assert.equal(sessionControlDb.get('sub-fork-dup', owner)?.sessionId, 'app-fork-canonical');
    assert.equal(sessionPinsDb.list(owner).some((pin) => pin.session_id === 'app-fork-canonical'), true);

    // 3. Fresh DB Roz DDL cascades cleanly on task and user deletion under PRAGMA foreign_keys = ON.
    db.prepare('DELETE FROM roz_tasks WHERE id = ?').run('task-rep-1');
    assert.equal(db.prepare('SELECT count(*) AS n FROM roz_sessions WHERE task_id = ?').pluck().get('task-rep-1'), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM roz_runs WHERE task_id = ?').pluck().get('task-rep-1'), 0);
    db.prepare('DELETE FROM users WHERE id = ?').run(owner);
    assert.equal(db.prepare('SELECT count(*) AS n FROM users WHERE id = ?').pluck().get(owner), 0);
  });
});

test('session-visibility helpers preserve owner-scoped and assistant-hidden filtering across sessions and projects', async () => {
  await withIsolatedDatabase(() => {
    const db = getConnection();
    const alice = Number(userDb.createUser('vis-alice', 'hash').id);
    const bob = Number(userDb.createUser('vis-bob', 'hash').id);
    const sharedProject = '/workspace/vis-shared';
    const rozDirActive = '/workspace/vis-assistant-active';
    const rozDirArchived = '/workspace/vis-assistant-archived';

    projectsDb.createProjectPath(sharedProject);
    projectsDb.createProjectPath(rozDirActive);
    projectsDb.createProjectPath(rozDirArchived);
    projectsDb.updateProjectIsArchived(rozDirArchived, true);

    sessionsDb.createSession('vis-shared-claude', 'claude', sharedProject, 'Shared Claude');
    sessionsDb.createAppSession('vis-alice-agy', 'antigravity', sharedProject, 'Alice AGY');
    sessionsDb.assignOwner('vis-alice-agy', alice);
    sessionsDb.createAppSession('vis-alice-assistant', 'codex', sharedProject, 'Alice Assistant');
    db.prepare(
      `INSERT INTO roz_sessions(id, owner, task_id, model, directory, session_id)
       VALUES ('as-vis-1', ?, NULL, 'm1', ?, 'vis-alice-assistant')`,
    ).run(alice, rozDirActive);
    db.prepare(
      `INSERT INTO roz_sessions(id, owner, task_id, generation, is_current, model, directory, session_id)
       VALUES ('as-vis-2', ?, NULL, 2, 0, 'm1', ?, NULL)`,
    ).run(alice, rozDirArchived);

    // Owner-scoped and Roz visibility filters fail closed for null/omitted userId.
    assert.deepEqual(
      sessionsDb.getAllSessions().map((r) => r.session_id),
      ['vis-shared-claude'],
    );
    assert.deepEqual(
      sessionsDb.getAllSessions(null).map((r) => r.session_id),
      ['vis-shared-claude'],
    );
    assert.deepEqual(
      sessionsDb.getAllSessions(bob).map((r) => r.session_id),
      ['vis-shared-claude'],
    );
    assert.deepEqual(
      sessionsDb.getAllSessions(alice).map((r) => r.session_id).sort(),
      ['vis-alice-agy', 'vis-alice-assistant', 'vis-shared-claude'],
    );
    // Sidebar / project queries exclude Roz-bound sessions even for their owner.
    assert.deepEqual(
      sessionsDb.getSessionsByProjectPath(sharedProject, alice).map((r) => r.session_id).sort(),
      ['vis-alice-agy', 'vis-shared-claude'],
    );
    assert.deepEqual(
      ownerVisibilityFilter(undefined, { allowUnscoped: true }),
      { clause: '', params: [] },
    );

    // Per-session authorization helper enforces owner-scoped and Roz ownership.
    assert.equal(canAccessIndexedSession('vis-shared-claude', null), true);
    assert.equal(canAccessIndexedSession('vis-alice-agy', alice), true);
    assert.equal(canAccessIndexedSession('vis-alice-agy', bob), false);
    assert.equal(canAccessIndexedSession('vis-alice-agy', null), false);
    assert.equal(canAccessIndexedSession('vis-alice-assistant', alice), true);
    assert.equal(canAccessIndexedSession('vis-alice-assistant', bob), false);
    assert.equal(canAccessIndexedSession('vis-alice-assistant', 'not-a-number'), false);

    // Project queries hide both active and archived Roz workspace directories.
    assert.match(projectRozExclusionClause().clause, /NOT EXISTS \(SELECT 1 FROM roz_sessions/);
    assert.deepEqual(
      projectsDb.getProjectPaths().map((p) => p.project_path),
      [sharedProject],
    );
    assert.deepEqual(
      projectsDb.getArchivedProjectPaths().map((p) => p.project_path),
      [],
    );
  });
});

test('upgrading existing titles preserves the owner, restart flag and permissions across repeated startup', async () => {
  await withIsolatedDatabase(async () => {
    const owner = Number(userDb.createUser('legacy-owner', 'hash').id);
    sessionsDb.createAppSession('legacy', 'claude', '/workspace/demo', 'Chosen title');
    sessionsDb.assignOwner('legacy', owner);
    sessionsDb.assignProviderSessionId('legacy', 'native-legacy');
    sessionsDb.setResumeAfterRestart('legacy', true);
    sessionsDb.setSessionPermissionMode('legacy', 'plan');
    getConnection().exec('ALTER TABLE sessions DROP COLUMN name_is_provisional');

    await initializeDatabase();
    await initializeDatabase();
    const row = sessionsDb.getSessionById('legacy')!;
    assert.equal(row.user_id, owner);
    assert.equal(row.resume_after_restart, 1);
    assert.equal(row.permission_mode, 'plan');
    assert.equal(row.name_is_provisional, 0);
    assert.equal(sessionsDb.adoptProviderSessionTitle('legacy', 'native-legacy', 'Replacement'), false);
    assert.equal(sessionsDb.getSessionById('legacy')?.custom_name, 'Chosen title');
  });
});

test('a title read from a transcript the chat has since left is not adopted', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-cleared', 'claude', '/workspace/demo-project', 'Look into the most', true);
    sessionsDb.assignProviderSessionId('app-cleared', 'claude-before-clear');
    // The chat is cleared while its old transcript is being read.
    sessionsDb.detachProviderSession('app-cleared');

    assert.equal(sessionsDb.adoptProviderSessionTitle('app-cleared', 'claude-before-clear', 'The old topic'), false);

    // The next run's own title still gets its chance.
    sessionsDb.assignProviderSessionId('app-cleared', 'claude-after-clear');
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-cleared', 'claude-after-clear', 'The new topic'), true);
    assert.equal(sessionsDb.getSessionById('app-cleared')?.custom_name, 'The new topic');
  });
});

test('a placeholder name gives way to the provider title once, a chosen name never does', async () => {
  await withIsolatedDatabase(() => {
    // Named after the first words of the first message, as the sessions service does.
    sessionsDb.createAppSession('app-placeholder', 'claude', '/workspace/demo-project', 'Look into the most', true);
    sessionsDb.createAppSession('app-named', 'claude', '/workspace/demo-project', 'Release checklist');
    sessionsDb.createAppSession('app-renamed', 'claude', '/workspace/demo-project', 'Can we make it', true);
    sessionsDb.updateSessionCustomName('app-renamed', 'Billing page redesign');
    for (const id of ['app-placeholder', 'app-named', 'app-renamed']) {
      sessionsDb.assignProviderSessionId(id, `claude-${id}`);
    }

    assert.equal(sessionsDb.getSessionById('app-placeholder')?.name_is_provisional, 1);
    assert.equal(sessionsDb.getSessionById('app-named')?.name_is_provisional, 0);
    // A name somebody typed is final.
    assert.equal(sessionsDb.getSessionById('app-renamed')?.name_is_provisional, 0);

    assert.equal(sessionsDb.adoptProviderSessionTitle('app-placeholder', 'claude-app-placeholder', 'Triage open GitHub issues'), true);
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-named', 'claude-app-named', 'Some AI title'), false);
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-renamed', 'claude-app-renamed', 'Some AI title'), false);

    assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, 'Triage open GitHub issues');
    assert.equal(sessionsDb.getSessionById('app-named')?.custom_name, 'Release checklist');
    assert.equal(sessionsDb.getSessionById('app-renamed')?.custom_name, 'Billing page redesign');

    // Adopted once: a later title does not move the name again.
    assert.equal(sessionsDb.adoptProviderSessionTitle('app-placeholder', 'claude-app-placeholder', 'A different title'), false);
    assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, 'Triage open GitHub issues');
  });
});
