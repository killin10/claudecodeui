import test from 'node:test';
import assert from 'node:assert/strict';

import { initializeDatabase, getConnection, closeConnection, sessionDigestsDb, sessionsDb, digestQueueDb } from '../index.js';

test('task projection, trigram and literal short words follow transactions and ownership', async () => {
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    db.exec(`INSERT INTO users(id,username,password_hash) VALUES(1,'a','x'),(2,'b','x');
      INSERT INTO agent_tasks(id,owner,title,requirement,criteria,approval,model,updated) VALUES('t',1,'中文长词 周报 Pi','r','c',0,'m',1000)`);
    const hits = (query: string, owner = 1) =>
      sessionDigestsDb.search(owner, { query }).map((row) => row.ref_id);
    for (const q of ['中文长词', '周报', 'Pi', '中文长词 Pi']) assert.deepEqual(hits(q), ['t']);
    db.exec(`INSERT INTO agent_timeline_entries(owner,entry_kind,role,body,subject_task_id)
      VALUES(1,'task_event','delivery','text deliverable','t')`);
    assert.deepEqual(hits('deliverable'), ['t']);
    db.exec(`INSERT INTO agent_assistants(owner,identity,settings) VALUES(1,'a','{"digest":{"includeTaskSessions":false}}')`);
    assert.deepEqual(hits('deliverable'), []);
    db.exec(`UPDATE agent_assistants SET settings='{"digest":{"includeTaskSessions":true}}' WHERE owner=1`);
    assert.deepEqual(hits('deliverable'), ['t']);
    assert.deepEqual(hits('%'), []);
    assert.deepEqual(hits('Pi', 2), []);
    db.exec(`BEGIN; UPDATE agent_tasks SET title='部署' WHERE id='t';`);
    assert.deepEqual(hits('部署'), ['t']);
    assert.deepEqual(hits('中文长词'), []);
    db.exec('ROLLBACK');
    assert.deepEqual(hits('部署'), []);
    db.exec(`INSERT INTO agent_triggers(id,owner,task_id,kind) VALUES('r',1,'t','once')`);
    assert.deepEqual(hits('Pi'), []);
    db.exec(`UPDATE agent_triggers SET spec_json='{"reminderOnly":false}' WHERE id='r'`);
    assert.deepEqual(hits('Pi'), ['t']); // A deferred text report is not a pure reminder.
    db.exec(`UPDATE agent_triggers SET spec_json='{"reminderOnly":true}' WHERE id='r'`);
    assert.deepEqual(hits('Pi'), []);
    db.exec(`INSERT INTO agent_artifacts(id,task_id,version,title,body) VALUES('a','t',1,'report','result')`);
    assert.deepEqual(hits('Pi'), ['t']);
    db.exec("UPDATE agent_tasks SET summary='Audit trail',digest='Business outcome' WHERE id='t'");
    db.exec("INSERT INTO agent_output_files(task_id,path,change) VALUES('t','/src/AssistantTaskEventCard.tsx','created')");
    db.exec("UPDATE agent_timeline_entries SET body='later delivery' WHERE role='delivery'");
    for (const q of ['AssistantTaskEventCard', 'report', 'Audit trail', 'later delivery'])
      assert.deepEqual(hits(q), ['t']);
    assert.equal(sessionDigestsDb.search(1, { query: 'AssistantTaskEventCard' })[0].summary, 'Business outcome');
    db.exec("DELETE FROM agent_output_files WHERE task_id='t'");
    assert.deepEqual(hits('AssistantTaskEventCard'), []);
    db.exec(`DELETE FROM agent_tasks WHERE id='t'`);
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

test('upgrade installs task digest and refreshes old search documents without running the model', async () => {
  process.env.DATABASE_PATH = ':memory:';
  try {
    await initializeDatabase();
    const db = getConnection();
    // Recreate the pre-upgrade column set and an installed (stale) projection.
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'digest_agent_*'").all() as { name: string }[];
    for (const { name } of triggers) db.exec(`DROP TRIGGER "${name}"`);
    db.exec(`ALTER TABLE agent_tasks DROP COLUMN digest;
      CREATE TRIGGER digest_agent_tasks_INSERT AFTER INSERT ON agent_tasks BEGIN SELECT 1; END;
      INSERT INTO users(id,username,password_hash) VALUES(1,'one','x');
      INSERT INTO agent_tasks(id,owner,title,requirement,criteria,approval,model,updated,summary)
        VALUES('t',1,'task','r','c',0,'m',1,'Full legacy summary');
      INSERT INTO agent_output_files(task_id,path,change) VALUES('t','/fixture/BeforeUpgrade.ts','created');
      DROP TRIGGER digest_v2_INSERT;
      CREATE TRIGGER digest_INSERT AFTER INSERT ON session_digests BEGIN SELECT 1; END;
      INSERT INTO sessions(session_id,provider,updated_at) VALUES
        ('recent','pi',datetime('now','-1 hour')),('old','pi',datetime('now','-30 days')),('partial','pi',datetime('now','-1 hour'));
      INSERT INTO session_digests(session_id,owner,status,source_updated_at,digest_version,last_cursor_value,summary)
        SELECT session_id,1,'ready',CASE WHEN session_id<>'partial' THEN updated_at END,7,'9','old format' FROM sessions;`);
    await initializeDatabase();
    const task = sessionDigestsDb.search(1, { query: 'BeforeUpgrade' });
    assert.equal(task[0].summary, 'Full legacy summary');
    assert.equal(db.prepare('SELECT digest FROM agent_tasks').pluck().get(), '');
    assert.deepEqual(sessionDigestsDb.search(1, { kind: 'chat' }).map(row => row.ref_id).sort(), ['old','recent']);
    assert.deepEqual(digestQueueDb.candidates(1, 7, 30).map(c => [c.id, c.cursor, c.version]), [
      ['partial', 0, 1], ['recent', 0, 1],
    ]);
    db.exec("UPDATE agent_tasks SET digest='Business result'; UPDATE session_digests SET digest_version=2 WHERE session_id='recent'");
    await initializeDatabase();
    assert.deepEqual(digestQueueDb.candidates(1, 7, 30).map(c => c.id), ['partial']);
    assert.equal(sessionDigestsDb.search(1, { query: 'BeforeUpgrade' })[0].summary, 'Business result');
    assert.equal(digestQueueDb.hourly(1), 0);
  } finally {
    closeConnection();
    delete process.env.DATABASE_PATH;
  }
});
