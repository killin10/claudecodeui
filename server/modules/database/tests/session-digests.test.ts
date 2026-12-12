import test from 'node:test';
import assert from 'node:assert/strict';

import { initializeDatabase, getConnection, closeConnection, sessionDigestsDb, sessionsDb, digestQueueDb } from '../index.js';

test('live task search matches literal terms across fields and follows transactions and ownership', async () => {
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'a','x'),(2,'b','x');
      INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated) VALUES('t',1,'中文长词 周报 Pi ÉCOLE','r','c',0,'m',1000)`);
    const hits = (query: string, owner = 1) =>
      sessionDigestsDb.search(owner, { query }).map((row) => row.ref_id);
    for (const q of ['中', '中文长词', '周报', 'pI', '中文长词 Pi', 'école', 'É']) assert.deepEqual(hits(q), ['t']);
    db.exec(`INSERT INTO roz_timeline_entries(owner,entry_kind,role,body,subject_task_id)
      VALUES(1,'task_event','delivery','text deliverable','t')`);
    assert.deepEqual(hits('deliverable'), ['t']);
    db.exec(`INSERT INTO roz_profiles(owner,identity,settings) VALUES(1,'a','{"digest":{"includeTaskSessions":false}}')`);
    assert.deepEqual(hits('deliverable'), []);
    db.exec(`UPDATE roz_profiles SET settings='{"digest":{"includeTaskSessions":true}}' WHERE owner=1`);
    assert.deepEqual(hits('deliverable'), ['t']);
    assert.deepEqual(hits('%'), []);
    assert.deepEqual(hits('Pi', 2), []);
    db.exec(`BEGIN; UPDATE roz_tasks SET title='部署' WHERE id='t';`);
    assert.deepEqual(hits('部署'), ['t']);
    assert.deepEqual(hits('中文长词'), []);
    db.exec('ROLLBACK');
    assert.deepEqual(hits('部署'), []);
    db.exec(`INSERT INTO roz_triggers(id,owner,task_id,kind) VALUES('r',1,'t','once')`);
    assert.deepEqual(hits('Pi'), []);
    db.exec(`UPDATE roz_triggers SET spec_json='{"reminderOnly":false}' WHERE id='r'`);
    assert.deepEqual(hits('Pi'), ['t']); // A deferred text report is not a pure reminder.
    db.exec(`UPDATE roz_triggers SET spec_json='{"reminderOnly":true}' WHERE id='r'`);
    assert.deepEqual(hits('Pi'), []);
    db.exec(`INSERT INTO roz_artifacts(id,task_id,version,title,body) VALUES('a','t',1,'report','result')`);
    assert.deepEqual(hits('Pi'), ['t']);
    db.exec("UPDATE roz_tasks SET summary='Audit trail',digest='Business outcome' WHERE id='t'");
    db.exec("INSERT INTO roz_output_files(task_id,path,change) VALUES('t','/src/RozTaskEventCard.tsx','created')");
    db.exec("UPDATE roz_timeline_entries SET body='later delivery' WHERE role='delivery'");
    for (const q of ['RozTaskEventCard', 'report', 'Audit trail', 'later delivery'])
      assert.deepEqual(hits(q), ['t']);
    const task = sessionDigestsDb.search(1, { query: 'outCOME  周 RozTask', kind: 'task' })[0];
    assert.equal(task.summary, 'Business outcome');
    assert.deepEqual(JSON.parse(task.artifacts_json), ['report', 'RozTaskEventCard.tsx']);
    for (let n = 0; n < 15; n++) db.prepare("INSERT INTO roz_output_files(task_id,path,change) VALUES('t',?,'created')").run('/tmp/0-' + n + '.log');
    assert.deepEqual(JSON.parse(sessionDigestsDb.search(1, {kind:'task'})[0].artifacts_json).slice(0,2), ['report','RozTaskEventCard.tsx']);
    assert.deepEqual(hits('missing 周'), []);
    assert.deepEqual(sessionDigestsDb.search(1, { kind: 'task', onlyOpenItems: true }), []);
    db.prepare("UPDATE roz_tasks SET title=? WHERE id='t'").run(String.raw`Pi 25%_x\foo`);
    assert.deepEqual(hits(String.raw`%_x\foo`), ['t']);
    assert.deepEqual(hits('%_z'), []);
    assert.deepEqual(hits('5__x'), []);
    db.exec("DELETE FROM roz_output_files WHERE task_id='t'");
    assert.deepEqual(hits('RozTaskEventCard'), []);
    db.exec(`DELETE FROM roz_tasks WHERE id='t'`);
    assert.deepEqual(hits('Pi'), []);
    sessionsDb.createSession('native', 'codex', '/fixture', 'Reparent');
    sessionsDb.createAppSession('app', 'codex', '/fixture');
    db.exec(
      `INSERT INTO session_digests(session_id,owner,status,summary,title,digest_version,last_cursor_value) VALUES('native',1,'ready','canonicalization','迁移',1,'5')`,
    );
    sessionsDb.assignProviderSessionId('app', 'native');
    assert.deepEqual(hits('canonicalization'), ['app']);
    assert.deepEqual(db.prepare('SELECT session_id,last_cursor_value FROM session_digests').get(), {
      session_id: 'app',
      last_cursor_value: '5',
    });
    db.exec("DELETE FROM sessions WHERE session_id='app'");
    assert.deepEqual(hits('canonicalization'), []);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('upgrade removes the five-table projection without rewriting ready digests or checkpoints', async () => {
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`CREATE TABLE IF NOT EXISTS digest_sweeps(owner INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS digest_attempts(owner INTEGER, attempted_at INTEGER);
      CREATE INDEX IF NOT EXISTS digest_hourly ON digest_attempts(owner, attempted_at);
      CREATE TABLE IF NOT EXISTS activity_index(id TEXT,owner INTEGER,last_activity_at TEXT);
      CREATE INDEX IF NOT EXISTS activity_recent ON activity_index(owner,last_activity_at DESC);
      CREATE VIRTUAL TABLE IF NOT EXISTS activity_index_fts USING fts5(title,tokenize='trigram');`);
    for (const [table, prefix, events] of [
      ['activity_index', 'activity', ['insert', 'update', 'delete']],
      ['session_digests', 'digest', ['delete']],
      ['session_digests', 'digest_v2', ['INSERT', 'UPDATE']],
      ...['tasks', 'runs', 'triggers', 'artifacts', 'output_files'].map(name =>
        ['roz_' + name, 'digest_agent_' + name, ['INSERT', 'UPDATE', 'DELETE']] as const),
      ['roz_profiles', 'digest_agent_opt', ['INSERT', 'UPDATE']],
      ['roz_timeline_entries', 'digest_agent_delivery', ['INSERT', 'UPDATE', 'DELETE']],
    ] as const) {
      for (const event of events) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${prefix}_${event} AFTER ${event} ON ${table} BEGIN SELECT 1; END`);
      }
    }
    const triggers = db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'
      AND (name GLOB 'digest_*' OR name GLOB 'activity_*')`);
    assert.equal(triggers.all().length, 26);
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
      INSERT INTO sessions(session_id,provider) VALUES('done','pi'),('partial','pi');
      INSERT INTO session_digests(session_id,owner,digest_version,status,summary,last_cursor_kind,last_cursor_value,topics_json)
        VALUES('done',1,2,'ready','Kept','byte_offset','4096','["迁移"]'),
              ('partial',1,2,'pending','Checkpoint','message_index','22','[]');`);
    const snapshot = db.prepare('SELECT * FROM session_digests ORDER BY session_id');
    const before = snapshot.all();
    db.exec(`ALTER TABLE session_extensions DROP COLUMN digest_excluded;
      ALTER TABLE session_digests ADD COLUMN excluded INTEGER NOT NULL DEFAULT 0;
      DROP INDEX idx_session_digests_owner_activity;
      CREATE INDEX idx_session_digests_owner_activity ON session_digests(owner,last_activity_at DESC)
        WHERE status='ready' AND digest_version>0 AND excluded=0;
      UPDATE session_digests SET excluded=1 WHERE session_id='partial';
      INSERT INTO sessions(session_id,provider) VALUES('placeholder','pi');
      INSERT INTO session_digests(session_id,owner,excluded) VALUES('placeholder',1,1)`);
    await initializeDatabase();
    await initializeDatabase();
    assert.deepEqual(triggers.all(), []);
    assert.deepEqual(db.prepare(`SELECT name FROM sqlite_master WHERE name GLOB 'activity_*' OR name GLOB 'digest_*'
      OR name='session_digests'`).pluck().all(), ['session_digests']);
    assert.deepEqual(snapshot.all(), before);
    assert.deepEqual(db.prepare('SELECT session_id FROM session_extensions WHERE digest_excluded=1 ORDER BY session_id').pluck().all(), ['partial','placeholder']);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.deepEqual(sessionDigestsDb.search(1, { query: '迁 kept' }).map(row => row.ref_id), ['done']);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});

test('very old digests normalize once and task search survives the digest column upgrade', async () => {
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    // Pre-format-version installs used a write counter and marked partial slices ready.
    db.exec(`ALTER TABLE roz_tasks DROP COLUMN digest;
      INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
      INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,updated,summary)
        VALUES('t',1,'task','r','c',0,'m',1,'Full legacy summary');
      INSERT INTO roz_output_files(task_id,path,change) VALUES('t','/fixture/BeforeUpgrade.ts','created');
      CREATE TRIGGER digest_INSERT AFTER INSERT ON session_digests BEGIN SELECT 1; END;
      INSERT INTO sessions(session_id,provider,updated_at) VALUES
        ('recent','pi',datetime('now','-1 hour')),('old','pi',datetime('now','-30 days')),('partial','pi',datetime('now','-1 hour'));
      INSERT INTO session_digests(session_id,owner,status,source_updated_at,digest_version,last_cursor_value,summary)
        SELECT session_id,1,'ready',CASE WHEN session_id<>'partial' THEN updated_at END,7,'9','old format' FROM sessions;`);
    db.exec('UPDATE sessions SET provider_session_id=session_id');
    await initializeDatabase();
    const task = sessionDigestsDb.search(1, { query: 'BeforeUpgrade' });
    assert.equal(task[0].summary, 'Full legacy summary');
    assert.equal(db.prepare('SELECT digest FROM roz_tasks').pluck().get(), '');
    assert.deepEqual(sessionDigestsDb.search(1, { kind: 'chat' }).map(row => row.ref_id).sort(), ['old','recent']);
    assert.deepEqual(digestQueueDb.candidates(1, 7, 30).map(c => [c.id, c.cursor, c.version]), [
      ['partial', 0, 1], ['recent', 0, 1],
    ]);
    db.exec("UPDATE roz_tasks SET digest='Business result'; UPDATE session_digests SET digest_version=2 WHERE session_id='recent'");
    await initializeDatabase();
    assert.deepEqual(digestQueueDb.candidates(1, 7, 30).map(c => c.id), ['partial']);
    assert.equal(sessionDigestsDb.search(1, { query: 'BeforeUpgrade' })[0].summary, 'Business result');
    assert.equal(db.prepare("SELECT last_cursor_value FROM session_digests WHERE session_id='partial'").pluck().get(), '9');
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});
