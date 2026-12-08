import type { Database } from 'better-sqlite3';

import { ensureTrigger } from '@/modules/database/connection.js';

import { personalAgentRunsDb } from './personal-agent-runs.db.js';
import { personalAgentTasksDb } from './personal-agent-tasks.db.js';
import { personalAgentWorkspaceDb } from './personal-agent-workspace.db.js';

const AGENT_SESSIONS_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  owner INTEGER NOT NULL REFERENCES users(id),
  task_id TEXT REFERENCES agent_tasks(id),
  generation INTEGER NOT NULL DEFAULT 1,
  is_current INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL DEFAULT 'opencode',
  model TEXT NOT NULL,
  permission_mode TEXT NOT NULL DEFAULT 'default',
  effort TEXT NOT NULL DEFAULT '',
  directory TEXT NOT NULL UNIQUE,
  cwd TEXT NOT NULL DEFAULT '',
  session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
  report_token TEXT,
  legacy_tools INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
`;

const AGENT_RUNS_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL DEFAULT 0,
  owner INTEGER NOT NULL REFERENCES users(id),
  task_id TEXT REFERENCES agent_tasks(id),
  kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('main', 'task', 'heartbeat')),
  revision INTEGER NOT NULL,
  agent_session_id TEXT NOT NULL REFERENCES agent_sessions(id),
  state TEXT NOT NULL DEFAULT 'queued',
  session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
  submission_id TEXT REFERENCES session_submissions(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'opencode',
  model TEXT NOT NULL,
  permission_mode TEXT NOT NULL DEFAULT 'default',
  effort TEXT NOT NULL DEFAULT '',
  input TEXT NOT NULL,
  error TEXT NOT NULL DEFAULT '',
  capability TEXT,
  reported INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER,
  cost_usd REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT
`;

/**
 * Current canonical schema for Personal Agent tables. Fresh installs create the
 * complete schema directly without replaying historical ALTER TABLE migrations.
 */
const PERSONAL_AGENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_assistants (
  owner INTEGER PRIMARY KEY REFERENCES users(id),
  directory TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  renames TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  saved INTEGER NOT NULL DEFAULT 0,
  identity TEXT NOT NULL,
  settings TEXT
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
CREATE TABLE IF NOT EXISTS agent_sessions (${AGENT_SESSIONS_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_runs (${AGENT_RUNS_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_artifacts (
  id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES agent_tasks(id), run TEXT NOT NULL,
  version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(task,version)
);
CREATE TABLE IF NOT EXISTS agent_output_files (
  task TEXT NOT NULL REFERENCES agent_tasks(id), run TEXT NOT NULL, path TEXT NOT NULL,
  change TEXT NOT NULL, PRIMARY KEY(task,run,path)
);
`;

const AGENT_SESSION_DIRECTORY_TRIGGER_SQL = `CREATE TRIGGER agent_session_directory AFTER UPDATE OF project_path ON sessions
WHEN EXISTS(
  SELECT 1 FROM agent_sessions b
  JOIN projects p ON p.project_path = b.cwd
  WHERE b.session_id = NEW.session_id AND b.cwd <> '' AND b.cwd <> NEW.project_path
)
BEGIN UPDATE sessions SET project_path = (
  SELECT b.cwd FROM agent_sessions b
  JOIN projects p ON p.project_path = b.cwd
  WHERE b.session_id = NEW.session_id AND b.cwd <> ''
  ORDER BY b.is_current DESC, b.generation DESC LIMIT 1
) WHERE session_id = NEW.session_id; END`;

const AGENT_STOP_TRACKING_TRIGGER_SQL = `CREATE TRIGGER agent_stop_tracking AFTER UPDATE OF status ON agent_tasks
WHEN NEW.trackingCron<>'' AND NEW.status IN ('stopping','stopped','completed')
BEGIN UPDATE agent_tasks SET trackingCron='',trackingZone='',nextCheck=0 WHERE id=NEW.id; END`;

const SQLITE_UUID_SQL = `
lower(hex(randomblob(4))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(2))) || '-' ||
lower(hex(randomblob(6)))
`;

function tableExists(db: Database, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function getColumnNames(db: Database, tableName: string): string[] {
  return (db.pragma(`table_info(${tableName})`) as Array<{ name: string }>).map((column) => column.name);
}

function migrateLegacyAssistantProfiles(db: Database): void {
  const hasWorkspaces = tableExists(db, 'agent_workspaces');
  const hasSettings = tableExists(db, 'agent_settings');
  if (!hasWorkspaces && !hasSettings) return;

  if (hasWorkspaces) {
    const settingsJoin = hasSettings ? 'LEFT JOIN agent_settings s ON s.owner = w.owner' : '';
    const settingsExpr = hasSettings ? 's.settings' : 'NULL';
    db.exec(`
      INSERT INTO agent_assistants (owner, directory, target, renames, error, revision, saved, identity, settings)
      SELECT w.owner, w.directory, w.target, w.renames, w.error, w.revision, w.saved, w.identity, ${settingsExpr}
      FROM agent_workspaces w ${settingsJoin}
      WHERE true
      ON CONFLICT(owner) DO UPDATE SET
        directory = excluded.directory,
        target = excluded.target,
        renames = excluded.renames,
        error = excluded.error,
        revision = excluded.revision,
        saved = excluded.saved,
        identity = excluded.identity,
        settings = COALESCE(excluded.settings, agent_assistants.settings);
    `);
  }

  if (hasSettings) {
    db.exec(`
      INSERT INTO agent_assistants (owner, identity, settings)
      SELECT s.owner, ${SQLITE_UUID_SQL}, s.settings
      FROM agent_settings s
      WHERE true
      ON CONFLICT(owner) DO UPDATE SET
        settings = COALESCE(agent_assistants.settings, excluded.settings);
    `);
  }

  db.exec('DROP TABLE IF EXISTS agent_workspaces; DROP TABLE IF EXISTS agent_settings;');
}

function migrateLegacyBindingsAndRuns(db: Database): void {
  const hasLegacyBindings = tableExists(db, 'agent_bindings');
  const runColumns = getColumnNames(db, 'agent_runs');
  const hasLegacyRuns = runColumns.includes('binding') || !runColumns.includes('agent_session_id');
  if (!hasLegacyBindings && !hasLegacyRuns) return;

  db.exec('DROP TRIGGER IF EXISTS agent_session_directory');

  if (hasLegacyBindings) {
    const bCols = getColumnNames(db, 'agent_bindings');
    const cwdExpr = bCols.includes('cwd') ? 'cwd' : "''";
    const providerExpr = bCols.includes('provider') ? 'provider' : "'opencode'";
    const permExpr = bCols.includes('permissionMode') ? 'permissionMode' : "'default'";
    const effortExpr = bCols.includes('effort') ? 'effort' : "''";
    const reportTokenExpr = bCols.includes('reportToken') ? "NULLIF(reportToken, '')" : 'NULL';
    const legacyToolsExpr = bCols.includes('legacyTools') ? 'legacyTools' : '0';

    db.exec(`
      INSERT OR IGNORE INTO agent_sessions (
        id, owner, task_id, generation, is_current, provider, model, permission_mode,
        effort, directory, cwd, session_id, report_token, legacy_tools, created_at
      )
      SELECT
        b.id,
        b.owner,
        CASE WHEN b.task <> '' AND EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = b.task) THEN b.task ELSE NULL END,
        ROW_NUMBER() OVER (PARTITION BY b.owner, b.task ORDER BY b.rowid ASC),
        CASE WHEN ROW_NUMBER() OVER (PARTITION BY b.owner, b.task ORDER BY b.rowid DESC) = 1 THEN 1 ELSE 0 END,
        ${providerExpr},
        b.model,
        ${permExpr},
        ${effortExpr},
        b.directory,
        ${cwdExpr},
        CASE WHEN b.session <> '' AND EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = b.session) THEN b.session ELSE NULL END,
        ${reportTokenExpr},
        ${legacyToolsExpr},
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM agent_bindings b
      ORDER BY b.rowid ASC;
    `);
  }

  if (hasLegacyRuns) {
    const providerExpr = runColumns.includes('provider') ? 'r.provider' : "'opencode'";
    const permExpr = runColumns.includes('permissionMode') ? 'r.permissionMode' : "'default'";
    const effortExpr = runColumns.includes('effort') ? 'r.effort' : "''";
    const reportedExpr = runColumns.includes('reported') ? 'r.reported' : '0';

    db.exec('DROP TABLE IF EXISTS agent_runs__new');
    db.exec(`CREATE TABLE agent_runs__new (${AGENT_RUNS_TABLE_COLUMNS_SQL})`);
    db.exec(`
      INSERT INTO agent_runs__new (
        id, seq, owner, task_id, kind, revision, agent_session_id, state, session_id, submission_id,
        provider, model, permission_mode, effort, input, error, capability, reported,
        tokens_used, cost_usd, created_at, started_at, finished_at
      )
      SELECT
        r.id,
        ROW_NUMBER() OVER (ORDER BY r.rowid ASC),
        r.owner,
        CASE WHEN r.task <> '' AND EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = r.task) THEN r.task ELSE NULL END,
        CASE WHEN r.task = '' THEN 'main' ELSE 'task' END,
        r.revision,
        r.binding,
        r.state,
        CASE WHEN r.session <> '' AND EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = r.session) THEN r.session ELSE NULL END,
        CASE WHEN r.submission <> '' AND EXISTS (SELECT 1 FROM session_submissions sub WHERE sub.id = r.submission) THEN r.submission ELSE NULL END,
        ${providerExpr},
        r.model,
        ${permExpr},
        ${effortExpr},
        r.input,
        r.error,
        NULLIF(r.capability, ''),
        ${reportedExpr},
        NULL,
        NULL,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        CASE WHEN r.state <> 'queued' THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END,
        CASE WHEN r.state IN ('succeeded', 'failed', 'cancelled', 'interrupted') THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END
      FROM agent_runs r
      JOIN agent_sessions s ON s.id = r.binding
      ORDER BY r.rowid ASC;
    `);
    db.exec('DROP TABLE agent_runs');
    db.exec('ALTER TABLE agent_runs__new RENAME TO agent_runs');
  }

  if (hasLegacyBindings) {
    db.exec('DROP TABLE agent_bindings');
  }
}

/** Initialize Personal Agent schema and apply idempotent upgrades for pre-existing databases. */
export function initializePersonalAgent(db: Database) {
  const needsTableRebuild =
    tableExists(db, 'agent_bindings')
    || tableExists(db, 'agent_workspaces')
    || tableExists(db, 'agent_settings')
    || (tableExists(db, 'agent_runs') && getColumnNames(db, 'agent_runs').includes('binding'));

  if (needsTableRebuild) {
    db.exec('PRAGMA foreign_keys = OFF');
  }
  try {
    db.transaction(() => {
      db.exec(PERSONAL_AGENT_SCHEMA);

      const taskColumns = getColumnNames(db, 'agent_tasks');
      if (!taskColumns.includes('deletion')) {
        db.exec('ALTER TABLE agent_tasks ADD COLUMN deletion INTEGER NOT NULL DEFAULT 0');
      }
      const messageColumns = getColumnNames(db, 'agent_messages');
      if (!messageColumns.includes('eventProvider')) {
        db.exec('ALTER TABLE agent_messages ADD COLUMN eventProvider TEXT; ALTER TABLE agent_messages ADD COLUMN eventModel TEXT; ALTER TABLE agent_messages ADD COLUMN filesReported INTEGER;');
      }
      if (!messageColumns.includes('eventRun')) {
        db.exec(`ALTER TABLE agent_messages ADD COLUMN eventRun TEXT NOT NULL DEFAULT '';
          ALTER TABLE agent_messages ADD COLUMN eventTime INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!taskColumns.includes('questionId')) {
        db.exec(`ALTER TABLE agent_tasks ADD COLUMN questionId TEXT NOT NULL DEFAULT '';
          UPDATE agent_tasks SET questionId=lower(hex(randomblob(16))) WHERE question<>'';
          INSERT INTO agent_messages(owner,task,role,body,card,eventRun,eventTime)
          SELECT owner,'','question',question,id,questionId,updated FROM agent_tasks WHERE question<>'';`);
      }
      if (!taskColumns.includes('cwd')) {
        db.exec("ALTER TABLE agent_tasks ADD COLUMN cwd TEXT NOT NULL DEFAULT ''");
      }
      if (!taskColumns.includes('provider')) {
        db.exec("ALTER TABLE agent_tasks ADD COLUMN provider TEXT NOT NULL DEFAULT 'opencode'");
      }
      if (!taskColumns.includes('permissionMode')) {
        db.exec("ALTER TABLE agent_tasks ADD COLUMN permissionMode TEXT NOT NULL DEFAULT 'default'");
      }
      if (!taskColumns.includes('effort')) {
        db.exec("ALTER TABLE agent_tasks ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
      }
      if (!taskColumns.includes('trackingCron')) {
        db.exec(`ALTER TABLE agent_tasks ADD COLUMN trackingCron TEXT NOT NULL DEFAULT '';
          ALTER TABLE agent_tasks ADD COLUMN trackingZone TEXT NOT NULL DEFAULT '';
          ALTER TABLE agent_tasks ADD COLUMN nextCheck INTEGER NOT NULL DEFAULT 0;`);
      }
      if (!taskColumns.includes('created_by_run_id')) {
        db.exec('ALTER TABLE agent_tasks ADD COLUMN created_by_run_id TEXT');
      }

      migrateLegacyAssistantProfiles(db);
      migrateLegacyBindingsAndRuns(db);

      // Remove legacy per-row snapshot triggers from earlier installs.
      for (const table of ['settings', 'messages', 'resources', 'tasks', 'artifacts', 'task_resources', 'runs']) {
        for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
          db.exec(`DROP TRIGGER IF EXISTS agent_sync_${table}_${event}`);
        }
      }
      db.exec('DROP TABLE IF EXISTS agent_task_resources; DROP TABLE IF EXISTS agent_resources;');

      // Indexes for agent_sessions, agent_runs, agent_messages, agent_tasks, artifacts, and output files.
      db.exec('DROP INDEX IF EXISTS agent_runs_by_task');
      db.exec('DROP INDEX IF EXISTS idx_agent_runs_binding');
      db.exec('CREATE INDEX IF NOT EXISTS agent_task_events ON agent_messages(owner,id) WHERE eventTime>0');
      db.exec('CREATE INDEX IF NOT EXISTS agent_due_checks ON agent_tasks(nextCheck) WHERE nextCheck>0');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_sessions_session ON agent_sessions(session_id) WHERE session_id IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_report_token ON agent_sessions(report_token) WHERE report_token IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_current_main ON agent_sessions(owner) WHERE task_id IS NULL AND is_current = 1');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_current_task ON agent_sessions(owner, task_id) WHERE task_id IS NOT NULL AND is_current = 1');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_sessions_owner_task_gen ON agent_sessions(owner, task_id, generation DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS agent_work ON agent_runs(state, seq)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id, seq DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_session ON agent_runs(agent_session_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_session ON agent_runs(session_id) WHERE session_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_submission ON agent_runs(submission_id) WHERE submission_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_artifacts_run ON agent_artifacts(run)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_output_files_run ON agent_output_files(run)');

      ensureTrigger(db, 'agent_session_directory', AGENT_SESSION_DIRECTORY_TRIGGER_SQL);
      ensureTrigger(db, 'agent_stop_tracking', AGENT_STOP_TRACKING_TRIGGER_SQL);
    })();
  } finally {
    if (needsTableRebuild) {
      db.exec('PRAGMA foreign_keys = ON');
    }
  }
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
