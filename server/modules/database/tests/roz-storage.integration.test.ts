import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { fingerprint } from '@/shared/index.js';

import {
  closeConnection, getConnection, initializeDatabase, projectsDb, rozDb, rozSession, rozWorkspace,
  sessionControlDb, sessionDigestsDb,
} from '../index.js';
import { INIT_SCHEMA_SQL } from '../schema.js';

const fixture = new URL('../../../../tests/fixtures/roz-storage-eed4f0ac.sql', import.meta.url);

async function withLegacyStore(run: (root: string) => Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'roz-store-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  try {
    // Keep the fixture isolated even when the checkout has a legacy database.
    await writeFile(process.env.DATABASE_PATH, '');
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
        (1,'roz.command','duplicate','canonical','{}',NULL),
        (1,'create','assistant.duplicate','obsolete','{}',NULL),
        (1,'create','roz.duplicate','canonical','{}',NULL),
        (1,'unrelated','assistant.other','unrelated','{}',NULL);
    `);
    db.prepare("INSERT INTO projects(project_id,project_path) VALUES('project',?)").run(directory);
    db.prepare("INSERT INTO sessions(session_id,provider,custom_name,project_path,user_id) VALUES('runtime','claude','Initial title',?,1)").run(directory);
    db.prepare("INSERT INTO agent_assistants(owner,identity,directory,settings) VALUES(1,'identity',?,?)").run(directory, JSON.stringify({ name: 'Current name' }));
    db.prepare("INSERT INTO agent_sessions(id,owner,model,directory,session_id,provider) VALUES('main',1,'m',?,'runtime','claude')").run(directory);
    db.exec(`INSERT INTO agent_runs(id,owner,task_id,revision,agent_session_id,model,input,session_id)
      VALUES('run',1,'task',1,'main','m','{}','runtime');
      UPDATE agent_artifacts SET run_id='run'`);
    const meta = path.join(directory, '.cloudcli-assistant');
    await mkdir(path.join(meta, 'artifacts', 'task'), { recursive: true });
    await writeFile(path.join(meta, 'artifacts', 'task', '1.md'), 'original');
    for (const file of ['identity', 'instructions.md', 'memory.md', 'profile.md']) {
      await writeFile(path.join(meta, file), file);
    }
    await run(root);
  } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = previous;
    await rm(root, { recursive: true, force: true });
  }
}

test('next steps migrate once and leave historical entries unchanged', async () => {
  await withLegacyStore(async () => {
    await initializeDatabase();
    const db = getConnection();
    db.exec('ALTER TABLE roz_timeline_entries DROP COLUMN next_steps_json');
    await initializeDatabase();
    await initializeDatabase();
    assert.deepEqual(db.prepare("SELECT type, dflt_value FROM pragma_table_info('roz_timeline_entries') WHERE name='next_steps_json'").all(),
      [{ type: 'TEXT', dflt_value: null }]);
    assert.equal(db.prepare('SELECT count(next_steps_json) FROM roz_timeline_entries').pluck().get(), 0);
  });
});

test('run summary column migrates once without filling historical rows', async () => {
  await withLegacyStore(async () => {
    await initializeDatabase();
    const db = getConnection();
    db.exec('ALTER TABLE roz_runs DROP COLUMN run_stats_json');
    await initializeDatabase();
    await initializeDatabase();
    assert.equal(db.prepare("SELECT run_stats_json FROM roz_runs WHERE id='run'").pluck().get(), null);
    assert.deepEqual(db.prepare("SELECT type, dflt_value FROM pragma_table_info('roz_runs') WHERE name='run_stats_json'").all(),
      [{ type: 'TEXT', dflt_value: null }]);
  });
});

test('upgrades the eed4f0ac store without breaking references, search or command replay', async () => {
  await withLegacyStore(async root => {
    const db = getConnection();
    const original = path.join(root, 'assistant-workspaces', 'main');
    const directory = path.join(root, 'roz-workspaces', 'main');
    const request = { provider: 'claude', projectPath: original, title: 'Initial title', model: 'm', permissionMode: 'default' };
    db.prepare("UPDATE idempotency_receipts SET fingerprint=?, response=? WHERE token='assistant.main'")
      .run(fingerprint(request), JSON.stringify({ ...request, sessionId: 'runtime' }));
    const objects = (glob: string) => db.prepare('SELECT name FROM sqlite_master WHERE name GLOB ? ORDER BY name').pluck().all(glob) as string[];
    const definitions = (where: string) => (db.prepare(`SELECT sql FROM sqlite_master WHERE ${where}`).pluck().all() as string[])
      .map(sql => sql.replace(/\s+/g, ''));
    const expectedDDL = definitions("type IN ('index','trigger') AND (name GLOB 'idx_agent_*' OR name GLOB 'agent_*')")
      .map(sql => sql.replaceAll('agent_task_list', 'idx_roz_task_list').replaceAll('agent_work', 'idx_roz_work')
        .replaceAll('agent_', 'roz_')
        .replace('roz_sessions(owner)WHEREtask_idISNULLAND', 'roz_sessions(owner)WHEREtask_idISNULLANDthread_idISNULLAND')
        .replace('roz_sessions(owner,task_id,generationDESC)', 'roz_sessions(owner,task_id,role,generationDESC)')
        .replace('roz_sessions(owner,task_id)WHERE', 'roz_sessions(owner,task_id,role)WHERE'))
      .concat('CREATEUNIQUEINDEXidx_roz_sessions_current_sideONroz_sessions(owner,thread_id)WHEREtask_idISNULLANDthread_idISNOTNULLANDis_current=1',
        'CREATEINDEXidx_roz_thread_feedONroz_timeline_entries(owner,thread_id,id)WHEREstream_task_idISNULL',
        'CREATEINDEXidx_roz_thread_tasksONroz_tasks(owner,origin_thread_id,status)',
        'CREATEINDEXidx_roz_thread_listONroz_threads(owner,archived_at,updated_atDESC)')
      .concat('CREATEINDEXidx_roz_sensor_events_runONroz_sensor_events(run_id)')
      .concat('CREATEINDEXidx_roz_followups_liveONroz_followups(owner,updated_atDESC,idDESC)WHEREclosed_atISNULL')
      .concat("CREATEINDEXidx_roz_tasks_pending_depsONroz_tasks(owner,status)WHEREdeletion=0ANDstatus='queued'ANDdepends_on<>'[]'")
      .sort();
    for (let attempt = 0; attempt < 2; attempt++) {
      await initializeDatabase();
      assert.deepEqual(objects('agent_*'), []);
      assert.deepEqual(objects('idx_agent_*'), []);
      assert.deepEqual(definitions("type IN ('index','trigger') AND (name GLOB 'idx_roz_*' OR name GLOB 'roz_*')").sort(), expectedDDL);
      assert.deepEqual(objects('roz_*'), ['roz_artifacts','roz_followups','roz_interactions','roz_output_files','roz_profiles','roz_runs','roz_sensor_events','roz_session_directory','roz_sessions','roz_stop_tracking','roz_tasks','roz_threads','roz_timeline_entries','roz_triggers']);
      assert.deepEqual(db.pragma('foreign_key_check'), []);
      assert.equal(db.prepare('SELECT roz_session_id FROM roz_runs JOIN roz_artifacts ON run_id=roz_runs.id').pluck().get(), 'main');
      assert.deepEqual(rozDb.getTask(1, 'task')?.dependsOn, []);
      assert.equal(rozDb.getCommand(1, 'cmd')?.fingerprint, 'fp');
      assert.equal(rozDb.getCommand(1, 'duplicate')?.fingerprint, 'canonical');
      assert.equal(sessionControlDb.receipt(1, 'create', 'roz.duplicate')?.fingerprint, 'canonical');
      assert.equal(sessionControlDb.receipt(1, 'create', 'assistant.duplicate'), undefined);
      assert.ok(sessionControlDb.receipt(1, 'unrelated', 'assistant.other'));
      assert.equal(rozDb.getWorkspacePath(1), directory);
      assert.equal(db.prepare("SELECT project_path FROM projects WHERE project_id='project'").pluck().get(), directory);
      assert.equal(db.prepare("SELECT project_path FROM sessions WHERE session_id='runtime'").pluck().get(), directory);
      assert.equal(db.prepare("SELECT directory FROM roz_sessions WHERE id='main'").pluck().get(), directory);
      assert.equal(rozWorkspace(directory), true);
      assert.equal(rozSession('runtime'), true);
      assert.ok(!projectsDb.getProjectPaths().some(row => row.project_path === directory));
      await assert.rejects(access(original), { code: 'ENOENT' });
      const meta = path.join(directory, '.cloudcli-roz');
      assert.equal(await readFile(path.join(meta, 'artifacts', 'task', '1.md'), 'utf8'), 'original');
      for (const file of ['identity', 'instructions.md', 'memory.md', 'profile.md']) {
        assert.equal(await readFile(path.join(meta, file), 'utf8'), file);
      }
      const { registerRozRuntime } = await import('@/modules/roz/index.js');
      const { buildNotificationPayload } = await import('@/modules/notifications/index.js');
      registerRozRuntime();
      assert.equal(buildNotificationPayload({ provider: 'claude', sessionId: 'runtime', code: 'run.stopped' }, 1).title, 'Current name');
      const { sessionControlService } = await import('@/modules/session-control/index.js');
      const replay = await sessionControlService.create(1, { ...request, projectPath: directory, clientToken: 'roz.main' });
      assert.equal(replay.sessionId, 'runtime');
      assert.equal(db.prepare("SELECT count(*) FROM idempotency_receipts WHERE scope='agent.command' OR token='assistant.main'").pluck().get(), 0);
      assert.ok(sessionDigestsDb.search(1, { query: 'Historical task' }).some(row => row.ref_id === 'task'));
    }
  });
});

test('v1 Follow-ups upgrade preserves rows and indexes, admits new anchors and refreshes frozen tools once', async () => {
  await withLegacyStore(async () => {
    const db = getConnection();
    await initializeDatabase();
    db.exec(`
      DROP TABLE roz_followups;
      CREATE TABLE IF NOT EXISTS roz_followups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        anchor_kind TEXT NOT NULL CHECK (length(anchor_kind) BETWEEN 1 AND 32),
        anchor_ref TEXT NOT NULL CHECK (length(anchor_ref) BETWEEN 1 AND 128),
        title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 48),
        point TEXT NOT NULL CHECK (length(trim(point)) BETWEEN 1 AND 160),
        snoozed_until INTEGER CHECK (snoozed_until IS NULL OR snoozed_until > 0),
        closed_at INTEGER CHECK (closed_at IS NULL OR closed_at > 0),
        updated_at INTEGER NOT NULL CHECK (updated_at > 0),
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        CHECK (closed_at IS NULL OR snoozed_until IS NULL),
        UNIQUE(owner,anchor_kind,anchor_ref)
      );
      CREATE INDEX IF NOT EXISTS idx_roz_followups_live
        ON roz_followups(owner,updated_at DESC,id DESC) WHERE closed_at IS NULL;
      INSERT INTO roz_followups(owner,anchor_kind,anchor_ref,title,point,updated_at,version,snoozed_until)
        VALUES (1,'main_message','11','Existing','Keep',101,4,222);
      UPDATE roz_sessions SET provider='codex',legacy_tools=0 WHERE id='main';
      UPDATE sessions SET provider_session_id='thread' WHERE session_id='runtime';
      UPDATE app_config SET value='1' WHERE key='roz.followups-tools';
    `);
    const indexes = () => db.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='roz_followups' ORDER BY name").all();
    const original = indexes();
    const old = db.prepare('SELECT * FROM roz_followups').get();
    await initializeDatabase();
    assert.equal(rozDb.findLatestRozSession(1, '')?.legacyTools, 1);
    db.exec("UPDATE roz_sessions SET legacy_tools=0 WHERE id='main'");
    for (const kind of ['manual', 'task', 'session'] as const)
      rozDb.insertFollowup(1, { kind, ref: '11' }, kind, 'Point', 200);
    await initializeDatabase();
    assert.equal(rozDb.findLatestRozSession(1, '')?.legacyTools, 0);
    assert.deepEqual(indexes(), original);
    assert.deepEqual(db.prepare('SELECT * FROM roz_followups WHERE id=1').get(), { ...old as object, source_excerpt: null });
    assert.equal(rozDb.followupRows(1).length, 4);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='roz_followups'").all(), []);
  });
});

test('only the upgrade retires existing Codex main threads with a frozen tool schema', async () => {
  await withLegacyStore(async () => {
    const db = getConnection();
    db.exec("UPDATE agent_sessions SET provider = 'codex' WHERE id = 'main'");
    db.exec("UPDATE sessions SET provider_session_id = 'thread' WHERE session_id = 'runtime'");
    await initializeDatabase();
    assert.equal(rozDb.findLatestRozSession(1, '')?.legacyTools, 1);
    db.exec("UPDATE roz_sessions SET legacy_tools = 0 WHERE id = 'main'");
    await initializeDatabase();
    assert.equal(rozDb.findLatestRozSession(1, '')?.legacyTools, 0);
  });
});

test('merges disjoint children, preserves conflicts and never renames an outer custom workspace', async () => {
  await withLegacyStore(async root => {
    const db = getConnection();
    const old = path.join(root, 'assistant-workspaces');
    const current = path.join(root, 'roz-workspaces');
    const custom = path.join(root, 'assistant-workspace');
    const untouched = path.join(root, 'assistant-workspaces-other');
    const legacyMeta = '.cloudcli-assistant';
    const meta = '.cloudcli-roz';
    for (const file of [
      path.join(custom, legacyMeta, 'identity'), path.join(untouched, legacyMeta, 'identity'),
      path.join(current, 'main', meta, 'identity'), path.join(old, 'disjoint', legacyMeta, 'identity'),
      path.join(current, 'unrecorded', meta, 'identity'), path.join(current, 'unrecorded', legacyMeta, 'identity'),
    ]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, file);
    }
    db.prepare('UPDATE agent_assistants SET directory=?, target=?').run(custom, path.join(old, 'disjoint'));
    db.prepare("INSERT INTO projects(project_id,project_path) VALUES('unrelated',?)").run(untouched);
    for (let i = 0; i < 2; i++) {
      await initializeDatabase();
      assert.equal(rozDb.getWorkspacePath(1), custom);
      assert.equal(db.prepare('SELECT target FROM roz_profiles').pluck().get(), path.join(current, 'disjoint'));
      assert.equal(db.prepare('SELECT directory FROM roz_sessions').pluck().get(), path.join(old, 'main'));
      assert.equal(rozWorkspace(path.join(old, 'main')), true);
      assert.equal(await readFile(path.join(old, 'main', meta, 'identity'), 'utf8'), 'identity');
      for (const [file, original] of [
        [path.join(custom, meta, 'identity'), path.join(custom, legacyMeta, 'identity')],
        [path.join(current, 'disjoint', meta, 'identity'), path.join(old, 'disjoint', legacyMeta, 'identity')],
        ...[path.join(current, 'main', meta, 'identity'), path.join(untouched, legacyMeta, 'identity'),
          path.join(current, 'unrecorded', meta, 'identity'), path.join(current, 'unrecorded', legacyMeta, 'identity')].map(file => [file, file]),
      ]) assert.equal(await readFile(file, 'utf8'), original);
      assert.equal(db.prepare("SELECT project_path FROM projects WHERE project_id='unrelated'").pluck().get(), untouched);
    }
  });
});

test('a reserved session directory is a conflict even before its first filesystem write', async () => {
  await withLegacyStore(async root => {
    const db = getConnection();
    const old = path.join(root, 'assistant-workspaces', 'main');
    const next = path.join(root, 'roz-workspaces', 'main');
    db.prepare(`INSERT INTO agent_sessions(id, owner, model, directory, is_current)
      VALUES('reserved', 1, 'm', ?, 0)`).run(next);
    await initializeDatabase();
    assert.equal(rozDb.getWorkspacePath(1), old);
    assert.equal(rozWorkspace(old), true);
    await assert.rejects(access(next), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(old, '.cloudcli-roz', 'identity'), 'utf8'), 'identity');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  });
});

test('resumes after the filesystem rename and coalesces colliding project paths without detaching sessions', async () => {
  await withLegacyStore(async root => {
    const db = getConnection();
    const current = path.join(root, 'roz-workspaces');
    const pathAfter = path.join(current, 'main');
    await rename(path.join(root, 'assistant-workspaces'), current);
    db.exec("UPDATE projects SET custom_project_name='Historical', isStarred=1");
    db.prepare("INSERT INTO projects(project_id, project_path) VALUES('destination', ?)").run(pathAfter);
    db.prepare('UPDATE agent_sessions SET cwd=directory').run();
    await initializeDatabase();
    assert.deepEqual(db.prepare('SELECT project_id,project_path,custom_project_name,isStarred FROM projects').all(),
      [{ project_id: 'destination', project_path: pathAfter, custom_project_name: 'Historical', isStarred: 1 }]);
    assert.equal(db.prepare("SELECT project_path FROM sessions WHERE session_id='runtime'").pluck().get(), pathAfter);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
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
