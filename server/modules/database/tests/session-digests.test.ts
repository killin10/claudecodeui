import test from 'node:test';
import assert from 'node:assert/strict';

import { initializeDatabase, getConnection, closeConnection, sessionDigestsDb, sessionsDb } from '../index.js';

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
