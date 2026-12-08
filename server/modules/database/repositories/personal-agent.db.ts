import type { Database } from 'better-sqlite3';

import { ensureTrigger } from '@/modules/database/connection.js';

import { personalAgentRunsDb } from './personal-agent-runs.db.js';
import { personalAgentTasksDb } from './personal-agent-tasks.db.js';
import { personalAgentWorkspaceDb } from './personal-agent-workspace.db.js';

/**
 * Current canonical schema for Personal Agent tables. Fresh installs create the
 * complete schema directly without replaying historical ALTER TABLE migrations.
 */
const PERSONAL_AGENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_workspaces (
 owner INTEGER PRIMARY KEY REFERENCES users(id), directory TEXT NOT NULL DEFAULT '',
 target TEXT NOT NULL DEFAULT '', renames TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
 saved INTEGER NOT NULL DEFAULT 0, identity TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_settings (
 owner INTEGER PRIMARY KEY REFERENCES users(id), settings TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_tasks (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL,
 requirement TEXT NOT NULL, criteria TEXT NOT NULL, approval INTEGER NOT NULL,
 model TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'queued',
 summary TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL,
 deletion INTEGER NOT NULL DEFAULT 0, questionId TEXT NOT NULL DEFAULT '',
 cwd TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'opencode',
 permissionMode TEXT NOT NULL DEFAULT 'default', effort TEXT NOT NULL DEFAULT '',
 trackingCron TEXT NOT NULL DEFAULT '', trackingZone TEXT NOT NULL DEFAULT '',
 nextCheck INTEGER NOT NULL DEFAULT 0, created_by_run_id TEXT
);
CREATE INDEX IF NOT EXISTS agent_task_list ON agent_tasks(owner,updated DESC);
CREATE TABLE IF NOT EXISTS agent_messages (
 id INTEGER PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), task TEXT NOT NULL,
 role TEXT NOT NULL, body TEXT NOT NULL, card TEXT NOT NULL DEFAULT '',
 eventProvider TEXT, eventModel TEXT, filesReported INTEGER,
 eventRun TEXT NOT NULL DEFAULT '', eventTime INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agent_conversation ON agent_messages(owner,task,id);
CREATE TABLE IF NOT EXISTS agent_bindings (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL, task TEXT NOT NULL, model TEXT NOT NULL,
 directory TEXT NOT NULL UNIQUE, session TEXT NOT NULL DEFAULT '',
 cwd TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'opencode',
 permissionMode TEXT NOT NULL DEFAULT 'default', effort TEXT NOT NULL DEFAULT '',
 reportToken TEXT NOT NULL DEFAULT '', legacyTools INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS agent_runs (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL,
 model TEXT NOT NULL, input TEXT NOT NULL, binding TEXT NOT NULL REFERENCES agent_bindings(id),
 state TEXT NOT NULL DEFAULT 'queued', session TEXT NOT NULL DEFAULT '', submission TEXT NOT NULL DEFAULT '',
 error TEXT NOT NULL DEFAULT '', capability TEXT NOT NULL DEFAULT '',
 provider TEXT NOT NULL DEFAULT 'opencode', permissionMode TEXT NOT NULL DEFAULT 'default',
 effort TEXT NOT NULL DEFAULT '', reported INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS agent_work ON agent_runs(state);
CREATE TABLE IF NOT EXISTS agent_artifacts (
 id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES agent_tasks(id), run TEXT NOT NULL,
 version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(task,version)
);
CREATE TABLE IF NOT EXISTS agent_output_files (
 task TEXT NOT NULL REFERENCES agent_tasks(id), run TEXT NOT NULL, path TEXT NOT NULL,
 change TEXT NOT NULL, PRIMARY KEY(task,run,path)
);
`;

/** Initialize Personal Agent schema and apply idempotent upgrades for pre-existing databases. */
export function initializePersonalAgent(db: Database) {
  db.transaction(() => {
    db.exec(PERSONAL_AGENT_SCHEMA);
    const taskColumns = db.pragma('table_info(agent_tasks)') as { name: string }[];
    if (!taskColumns.some(column => column.name === 'deletion')) {
      db.exec('ALTER TABLE agent_tasks ADD COLUMN deletion INTEGER NOT NULL DEFAULT 0');
      const existing = db.pragma('table_info(agent_bindings)') as { name: string }[];
      if (existing.some(column => column.name === 'legacyTools'))
        db.exec("UPDATE agent_bindings SET legacyTools=1 WHERE provider='codex' AND session<>''");
    }
    const messageColumns = db.pragma('table_info(agent_messages)') as { name: string }[];
    if (!messageColumns.some(column => column.name === 'eventProvider')) {
      db.exec('ALTER TABLE agent_messages ADD COLUMN eventProvider TEXT; ALTER TABLE agent_messages ADD COLUMN eventModel TEXT; ALTER TABLE agent_messages ADD COLUMN filesReported INTEGER;');
    }
    if (!messageColumns.some(column => column.name === 'eventRun')) {
      db.exec(`ALTER TABLE agent_messages ADD COLUMN eventRun TEXT NOT NULL DEFAULT '';
        ALTER TABLE agent_messages ADD COLUMN eventTime INTEGER NOT NULL DEFAULT 0;`);
    }
    if (!taskColumns.some(column => column.name === 'questionId')) {
      db.exec(`ALTER TABLE agent_tasks ADD COLUMN questionId TEXT NOT NULL DEFAULT '';
        UPDATE agent_tasks SET questionId=lower(hex(randomblob(16))) WHERE question<>'';
        INSERT INTO agent_messages(owner,task,role,body,card,eventRun,eventTime)
        SELECT owner,'','question',question,id,questionId,updated FROM agent_tasks WHERE question<>'';`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS agent_task_events ON agent_messages(owner,id) WHERE eventTime>0');
    for (const table of ['agent_tasks', 'agent_bindings']) {
      const columns = db.pragma(`table_info(${table})`) as { name: string }[];
      if (!columns.some(column => column.name === 'cwd'))
        db.exec(`ALTER TABLE ${table} ADD COLUMN cwd TEXT NOT NULL DEFAULT ''`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS agent_bound_session ON agent_bindings(session)');
    // Native transcripts can retain the directory recorded at thread creation. Indexing one must
    // preserve the live, verified cwd of the bound app session after a workspace move, while
    // guarding against FK violations when the target cwd is not present in projects.
    ensureTrigger(
      db,
      'agent_session_directory',
      `CREATE TRIGGER agent_session_directory AFTER UPDATE OF project_path ON sessions
      WHEN EXISTS(
        SELECT 1 FROM agent_bindings b
        JOIN projects p ON p.project_path = b.cwd
        WHERE b.session = NEW.session_id AND b.cwd <> '' AND b.cwd <> NEW.project_path
      )
      BEGIN UPDATE sessions SET project_path = (
        SELECT b.cwd FROM agent_bindings b
        JOIN projects p ON p.project_path = b.cwd
        WHERE b.session = NEW.session_id AND b.cwd <> ''
        ORDER BY b.rowid DESC LIMIT 1
      ) WHERE session_id = NEW.session_id; END`,
    );
    // Remove legacy per-row snapshot triggers from earlier installs.
    for (const table of ['settings', 'messages', 'resources', 'tasks', 'artifacts', 'task_resources', 'runs']) {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`DROP TRIGGER IF EXISTS agent_sync_${table}_${event}`);
      }
    }
    for (const table of ['agent_tasks', 'agent_runs', 'agent_bindings']) {
      const columns = db.pragma(`table_info(${table})`) as { name: string }[];
      if (!columns.some(({ name }) => name === 'provider'))
        db.exec(`ALTER TABLE ${table} ADD COLUMN provider TEXT NOT NULL DEFAULT 'opencode'`);
      if (!columns.some(({ name }) => name === 'permissionMode'))
        db.exec(`ALTER TABLE ${table} ADD COLUMN permissionMode TEXT NOT NULL DEFAULT 'default'`);
      if (!columns.some(({ name }) => name === 'effort'))
        db.exec(`ALTER TABLE ${table} ADD COLUMN effort TEXT NOT NULL DEFAULT ''`);
    }
    const bindings = db.pragma('table_info(agent_bindings)') as { name: string }[];
    const runs = db.pragma('table_info(agent_runs)') as { name: string }[];
    if (!runs.some(column => column.name === 'reported')) {
      db.exec('ALTER TABLE agent_runs ADD COLUMN reported INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('CREATE INDEX IF NOT EXISTS agent_runs_by_task ON agent_runs(task)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_binding ON agent_runs(binding)');
    db.exec("CREATE INDEX IF NOT EXISTS idx_agent_runs_session ON agent_runs(session) WHERE session <> ''");
    db.exec('CREATE INDEX IF NOT EXISTS idx_agent_artifacts_run ON agent_artifacts(run)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_agent_output_files_run ON agent_output_files(run)');
    const hadReportToken = bindings.some(column => column.name === 'reportToken');
    if (!hadReportToken) {
      db.exec("ALTER TABLE agent_bindings ADD COLUMN reportToken TEXT NOT NULL DEFAULT ''");
    }
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS agent_reporting_binding ON agent_bindings(reportToken) WHERE reportToken<>''");
    if (!bindings.some(column => column.name === 'legacyTools')) {
      db.exec(`ALTER TABLE agent_bindings ADD COLUMN legacyTools INTEGER NOT NULL DEFAULT 0;
        UPDATE agent_bindings SET legacyTools=1 WHERE provider='codex' AND session IN
          (SELECT session_id FROM sessions WHERE provider_session_id <> '');`);
    }
    if (!hadReportToken) {
      db.exec("UPDATE agent_bindings SET legacyTools=1 WHERE provider='codex' AND task<>'' AND session<>''");
    }
    if (!taskColumns.some(column => column.name === 'trackingCron')) {
      db.exec(`ALTER TABLE agent_tasks ADD COLUMN trackingCron TEXT NOT NULL DEFAULT '';
        ALTER TABLE agent_tasks ADD COLUMN trackingZone TEXT NOT NULL DEFAULT '';
        ALTER TABLE agent_tasks ADD COLUMN nextCheck INTEGER NOT NULL DEFAULT 0;
        UPDATE agent_bindings SET legacyTools=1 WHERE task='' AND provider='codex' AND session<>'';`);
    }
    if (!taskColumns.some(column => column.name === 'created_by_run_id')) {
      db.exec('ALTER TABLE agent_tasks ADD COLUMN created_by_run_id TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS agent_due_checks ON agent_tasks(nextCheck) WHERE nextCheck>0');
    db.exec('DROP TABLE IF EXISTS agent_task_resources; DROP TABLE IF EXISTS agent_resources;');
    db.exec(`CREATE TRIGGER IF NOT EXISTS agent_stop_tracking AFTER UPDATE OF status ON agent_tasks
      WHEN NEW.trackingCron<>'' AND NEW.status IN ('stopping','stopped','completed')
      BEGIN UPDATE agent_tasks SET trackingCron='',trackingZone='',nextCheck=0 WHERE id=NEW.id; END`);
  })();
}

/**
 * Composed Personal Agent persistence facade backed by aggregate repositories:
 * `personalAgentWorkspaceDb`, `personalAgentTasksDb`, and `personalAgentRunsDb`.
 * Used exclusively by `server/modules/personal-agent/`.
 */
export const personalAgentDb = {
  ...personalAgentWorkspaceDb,
  ...personalAgentTasksDb,
  ...personalAgentRunsDb,
};
