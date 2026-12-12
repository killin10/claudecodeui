import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, rozDb, sessionControlDb, sessionDigestsDb } from '../index.js';
import { INIT_SCHEMA_SQL } from '../schema.js';

const fixture = new URL('../../../../tests/fixtures/roz-storage-eed4f0ac.sql', import.meta.url);

async function withLegacyStore(run: (root: string) => Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'roz-store-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  try {
    const db = getConnection();
    db.exec(INIT_SCHEMA_SQL);
    db.exec(await readFile(fixture, 'utf8'));
    const directory = path.join(root, 'assistant-workspaces', 'main');
    db.exec(`
      INSERT INTO users(id,username,password_hash) VALUES(1,'owner','hash');
      INSERT INTO agent_tasks(id,owner,title,requirement,criteria,approval,model,updated,digest)
        VALUES('task',1,'Historical task','','',0,'m',100,'original digest');
      INSERT INTO agent_artifacts(id,task_id,version,title,body) VALUES('artifact','task',1,'Draft','original');
      INSERT INTO idempotency_receipts(user_id,scope,token,fingerprint,response,session_id) VALUES
        (1,'agent.command','cmd','fp','{}',NULL),
        (1,'create','assistant.main','fp-create','{"sessionId":"runtime","title":"Initial title"}','runtime'),
        (1,'agent.command','duplicate','obsolete','{}',NULL),
        (1,'roz.command','duplicate','canonical','{}',NULL);
    `);
    db.prepare("INSERT INTO projects(project_id,project_path) VALUES('project',?)").run(directory);
    db.prepare("INSERT INTO sessions(session_id,provider,custom_name,project_path,user_id) VALUES('runtime','claude','Initial title',?,1)").run(directory);
    db.prepare("INSERT INTO agent_assistants(owner,identity,directory,settings) VALUES(1,'identity',?,?)").run(directory, JSON.stringify({ name: 'Current name' }));
    db.prepare("INSERT INTO agent_sessions(id,owner,model,directory,session_id,provider) VALUES('main',1,'m',?,'runtime','claude')").run(directory);
    db.exec(`INSERT INTO agent_runs(id,owner,task_id,revision,agent_session_id,model,input,session_id)
      VALUES('run',1,'task',1,'main','m','{}','runtime');
      UPDATE agent_artifacts SET run_id='run'`);
    await run(root);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

test('upgrades the eed4f0ac store without breaking references, search or command replay', async () => {
  await withLegacyStore(async () => {
    const db = getConnection();
    const objects = (glob: string) => db.prepare('SELECT name FROM sqlite_master WHERE name GLOB ? ORDER BY name').pluck().all(glob) as string[];
    const indexes = [...objects('idx_agent_*').map(name => name.replace('idx_agent_', 'idx_roz_').replace('runs_agent_session','runs_roz_session')), 'idx_roz_work', 'idx_roz_task_list'].sort();
    for (let attempt = 0; attempt < 2; attempt++) {
      await initializeDatabase();
      assert.deepEqual(objects('agent_*'), []);
      assert.deepEqual(objects('idx_agent_*'), []);
      assert.deepEqual(objects('idx_roz_*'), indexes);
      assert.deepEqual(objects('roz_*'), ['roz_artifacts','roz_interactions','roz_output_files','roz_profiles','roz_runs','roz_session_directory','roz_sessions','roz_stop_tracking','roz_tasks','roz_timeline_entries','roz_triggers']);
      assert.deepEqual(db.pragma('foreign_key_check'), []);
      assert.equal(db.prepare('SELECT roz_session_id FROM roz_runs JOIN roz_artifacts ON run_id=roz_runs.id').pluck().get(), 'main');
      assert.equal(rozDb.getCommand(1, 'cmd')?.fingerprint, 'fp');
      assert.equal(rozDb.getCommand(1, 'duplicate')?.fingerprint, 'canonical');
      assert.equal(sessionControlDb.receipt(1, 'create','roz.main')?.fingerprint, 'fp-create');
      assert.equal(db.prepare("SELECT count(*) FROM idempotency_receipts WHERE scope='agent.command' OR token='assistant.main'").pluck().get(), 0);
      assert.ok(sessionDigestsDb.search(1, { query: 'Historical task' }).some(row => row.ref_id === 'task'));
    }
  });
});

test('an invalid foreign key rolls back schema and receipts and restores FK enforcement', async () => {
  await withLegacyStore(async () => {
    const db = getConnection();
    db.pragma('foreign_keys = OFF');
    db.exec("UPDATE agent_runs SET agent_session_id='orphan'");
    db.pragma('foreign_keys = ON');
    await assert.rejects(initializeDatabase(), /foreign key/i);
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(db.prepare('SELECT agent_session_id FROM agent_runs').pluck().get(), 'orphan');
    assert.ok(sessionControlDb.receipt(1, 'create', 'assistant.main'));
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='roz_profiles'").get(), undefined);
  });
});
