import type { Database } from 'better-sqlite3';

import { ensureTrigger } from '@/modules/database/connection.js';

import { personalAgentRunsDb } from './personal-agent-runs.db.js';
import { personalAgentTasksDb } from './personal-agent-tasks.db.js';
import { personalAgentWorkspaceDb } from './personal-agent-workspace.db.js';

const AGENT_TASKS_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  requirement TEXT NOT NULL,
  criteria TEXT NOT NULL,
  approval INTEGER NOT NULL,
  model TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'queued',
  summary TEXT NOT NULL DEFAULT '',
  digest TEXT NOT NULL DEFAULT '',
  updated INTEGER NOT NULL,
  deletion INTEGER NOT NULL DEFAULT 0,
  cwd TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL DEFAULT 'opencode',
  permission_mode TEXT NOT NULL DEFAULT 'default',
  effort TEXT NOT NULL DEFAULT '',
  created_by_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL
`;

const AGENT_TRIGGERS_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'cron' CHECK (kind IN ('cron', 'once', 'deadline', 'file_watch', 'heartbeat')),
  cron TEXT,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  spec_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  next_fire_at INTEGER NOT NULL DEFAULT 0,
  last_fired_at INTEGER,
  last_succeeded_at INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
`;

const AGENT_INTERACTIONS_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  timeline_entry_id INTEGER REFERENCES agent_timeline_entries(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'question' CHECK (kind IN ('question', 'action_approval', 'verify_action')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'answered', 'approved', 'rejected', 'expired', 'verified', 'cancelled')),
  prompt TEXT NOT NULL,
  target_account TEXT,
  target_object TEXT,
  payload_version INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL DEFAULT '{}',
  resolution_json TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
`;

const AGENT_SESSIONS_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE,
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
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'task' CHECK (kind IN ('main', 'task', 'heartbeat')),
  priority INTEGER NOT NULL DEFAULT 50,
  revision INTEGER NOT NULL,
  agent_session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  trigger_id TEXT REFERENCES agent_triggers(id) ON DELETE SET NULL,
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
  end_requested INTEGER NOT NULL DEFAULT 0,
  reporting_mode TEXT,
  scheduled_for TEXT,
  tokens_used INTEGER,
  cost_usd REAL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  started_at TEXT,
  finished_at TEXT
`;

const AGENT_TIMELINE_ENTRIES_TABLE_COLUMNS_SQL = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stream_task_id TEXT REFERENCES agent_tasks(id) ON DELETE CASCADE,
  entry_kind TEXT NOT NULL DEFAULT 'message' CHECK (entry_kind IN ('message', 'task_event')),
  role TEXT NOT NULL,
  body TEXT NOT NULL,
  subject_task_id TEXT REFERENCES agent_tasks(id) ON DELETE SET NULL,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  report_key TEXT,
  interaction_id TEXT REFERENCES agent_interactions(id) ON DELETE SET NULL,
  event_provider TEXT,
  event_model TEXT,
  files_reported INTEGER NOT NULL DEFAULT 0,
  event_time INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
`;

const AGENT_ARTIFACTS_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  report_key TEXT,
  timeline_entry_id INTEGER REFERENCES agent_timeline_entries(id) ON DELETE SET NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(task_id, version)
`;

const AGENT_OUTPUT_FILES_TABLE_COLUMNS_SQL = `
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  report_key TEXT,
  timeline_entry_id INTEGER REFERENCES agent_timeline_entries(id) ON DELETE SET NULL,
  path TEXT NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('created', 'modified')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(task_id, timeline_entry_id, path)
`;

/**
 * Current canonical schema for Personal Agent tables. Fresh installs create the
 * complete schema directly without replaying historical ALTER TABLE migrations.
 */
const PERSONAL_AGENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_assistants (
  owner INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  directory TEXT NOT NULL DEFAULT '',
  target TEXT NOT NULL DEFAULT '',
  renames TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  saved INTEGER NOT NULL DEFAULT 0,
  identity TEXT NOT NULL,
  settings TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  daily_run_limit INTEGER NOT NULL DEFAULT 0,
  max_concurrent_runs INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS agent_tasks (${AGENT_TASKS_TABLE_COLUMNS_SQL});
CREATE INDEX IF NOT EXISTS agent_task_list ON agent_tasks(owner,updated DESC);
CREATE TABLE IF NOT EXISTS agent_triggers (${AGENT_TRIGGERS_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_sessions (${AGENT_SESSIONS_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_runs (${AGENT_RUNS_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_timeline_entries (${AGENT_TIMELINE_ENTRIES_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_interactions (${AGENT_INTERACTIONS_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_artifacts (${AGENT_ARTIFACTS_TABLE_COLUMNS_SQL});
CREATE TABLE IF NOT EXISTS agent_output_files (${AGENT_OUTPUT_FILES_TABLE_COLUMNS_SQL});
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
WHEN NEW.status IN ('stopping', 'stopped', 'completed')
BEGIN
  UPDATE agent_triggers
  SET enabled = 0, next_fire_at = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task_id = NEW.id AND (enabled = 1 OR next_fire_at > 0);
END`;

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
        id, seq, owner, task_id, kind, priority, revision, agent_session_id, trigger_id, state, session_id, submission_id,
        provider, model, permission_mode, effort, input, error, capability, reported,
        end_requested, reporting_mode, scheduled_for,
        tokens_used, cost_usd, created_at, started_at, finished_at
      )
      SELECT
        r.id,
        ROW_NUMBER() OVER (ORDER BY r.rowid ASC),
        r.owner,
        CASE WHEN r.task <> '' AND EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = r.task) THEN r.task ELSE NULL END,
        CASE WHEN r.task = '' THEN 'main' ELSE 'task' END,
        CASE WHEN r.task = '' THEN 100 ELSE 50 END,
        r.revision,
        r.binding,
        NULL,
        r.state,
        CASE WHEN r.session <> '' AND EXISTS (SELECT 1 FROM sessions s WHERE s.session_id = r.session) THEN r.session ELSE NULL END,
        CASE WHEN r.submission <> '' AND EXISTS (SELECT 1 FROM session_submissions sub WHERE sub.id = r.submission) THEN r.submission ELSE NULL END,
        ${providerExpr},
        r.model,
        ${permExpr},
        ${effortExpr},
        r.input,
        CASE WHEN r.error = 'end_requested' THEN '' ELSE r.error END,
        NULLIF(r.capability, ''),
        ${reportedExpr},
        CASE WHEN r.error = 'end_requested' THEN 1 ELSE 0 END,
        CASE WHEN json_valid(r.input) THEN NULLIF(json_extract(r.input, '$.reporting'), '') ELSE NULL END,
        CASE WHEN json_valid(r.input) THEN NULLIF(json_extract(r.input, '$.scheduledFor'), '') ELSE NULL END,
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

function migrateLegacyTimelineAndOutputs(db: Database): void {
  const hasLegacyMessages = tableExists(db, 'agent_messages');
  const artCols = getColumnNames(db, 'agent_artifacts');
  const hasLegacyArtifacts = artCols.includes('task') || !artCols.includes('timeline_entry_id');
  const fileCols = getColumnNames(db, 'agent_output_files');
  const hasLegacyFiles = fileCols.includes('task') || !fileCols.includes('timeline_entry_id');

  if (!hasLegacyMessages && !hasLegacyArtifacts && !hasLegacyFiles) return;

  const msgCols = hasLegacyMessages ? getColumnNames(db, 'agent_messages') : [];
  const msgEventRun = msgCols.includes('eventRun') ? 'm.eventRun' : "''";
  const msgEventTime = msgCols.includes('eventTime') ? 'm.eventTime' : '0';
  const msgEventProvider = msgCols.includes('eventProvider') ? 'm.eventProvider' : 'NULL';
  const msgEventModel = msgCols.includes('eventModel') ? 'm.eventModel' : 'NULL';
  const msgFilesReported = msgCols.includes('filesReported') ? 'COALESCE(m.filesReported, 0)' : '0';

  if (hasLegacyMessages) {
    db.exec(`
      INSERT OR IGNORE INTO agent_timeline_entries (
        id, owner, stream_task_id, entry_kind, role, body, subject_task_id,
        run_id, report_key, event_provider, event_model, files_reported, event_time, created_at
      )
      SELECT
        src.id,
        src.owner,
        CASE WHEN src.task <> '' AND EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = src.task) THEN src.task ELSE NULL END,
        CASE WHEN src.ev_time > 0 THEN 'task_event' ELSE 'message' END,
        src.role,
        src.body,
        CASE WHEN src.card <> '' AND EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = src.card) THEN src.card ELSE NULL END,
        CASE WHEN src.raw_run <> '' AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = src.raw_run) THEN src.raw_run ELSE NULL END,
        CASE
          WHEN src.raw_report_key <> '' THEN src.raw_report_key
          WHEN src.raw_run <> '' AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = src.raw_run) THEN src.raw_run
          ELSE NULL
        END,
        src.ev_provider,
        src.ev_model,
        src.files_rep,
        src.ev_time,
        CASE
          WHEN src.ev_time > 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', src.ev_time / 1000.0, 'unixepoch')
          ELSE strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        END
      FROM (
        SELECT
          m.id,
          m.owner,
          m.task,
          m.role,
          m.body,
          m.card,
          ${msgEventTime} AS ev_time,
          ${msgEventProvider} AS ev_provider,
          ${msgEventModel} AS ev_model,
          ${msgFilesReported} AS files_rep,
          CASE
            WHEN instr(${msgEventRun}, ':') > 0 THEN substr(${msgEventRun}, 1, instr(${msgEventRun}, ':') - 1)
            ELSE ${msgEventRun}
          END AS raw_run,
          CASE
            WHEN instr(${msgEventRun}, ':') > 0 THEN substr(${msgEventRun}, instr(${msgEventRun}, ':') + 1)
            ELSE ''
          END AS raw_report_key
        FROM agent_messages m
      ) src
      ORDER BY src.id ASC;
    `);
  }

  const timelineMatchExpr = hasLegacyMessages
    ? `(SELECT m.id FROM agent_messages m WHERE m.card = src.task AND ${msgEventRun} = src.run ORDER BY m.id DESC LIMIT 1)`
    : `(SELECT e.id FROM agent_timeline_entries e WHERE e.subject_task_id = src.task AND e.entry_kind = 'task_event'
        AND ((e.run_id IS NOT NULL AND e.report_key IS NOT NULL AND (e.run_id || ':' || e.report_key) = src.run)
          OR COALESCE(e.run_id, e.report_key, '') = src.run)
        ORDER BY e.id DESC LIMIT 1)`;

  if (hasLegacyArtifacts) {
    db.exec('DROP TABLE IF EXISTS agent_artifacts__new');
    db.exec(`CREATE TABLE agent_artifacts__new (${AGENT_ARTIFACTS_TABLE_COLUMNS_SQL})`);
    db.exec(`
      INSERT INTO agent_artifacts__new (
        id, task_id, run_id, report_key, timeline_entry_id, version, title, body, created_at
      )
      SELECT
        src.id,
        src.task,
        CASE WHEN src.raw_run <> '' AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = src.raw_run) THEN src.raw_run ELSE NULL END,
        NULLIF(src.raw_report_key, ''),
        ${timelineMatchExpr},
        src.version,
        src.title,
        src.body,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM (
        SELECT
          a.id,
          a.task,
          a.run,
          a.version,
          a.title,
          a.body,
          CASE WHEN instr(a.run, ':') > 0 THEN substr(a.run, 1, instr(a.run, ':') - 1) ELSE a.run END AS raw_run,
          CASE WHEN instr(a.run, ':') > 0 THEN substr(a.run, instr(a.run, ':') + 1) ELSE '' END AS raw_report_key
        FROM agent_artifacts a
        WHERE EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = a.task)
      ) src;
    `);
    db.exec('DROP TABLE agent_artifacts');
    db.exec('ALTER TABLE agent_artifacts__new RENAME TO agent_artifacts');
  }

  if (hasLegacyFiles) {
    db.exec('DROP TABLE IF EXISTS agent_output_files__new');
    db.exec(`CREATE TABLE agent_output_files__new (${AGENT_OUTPUT_FILES_TABLE_COLUMNS_SQL})`);
    db.exec(`
      INSERT OR REPLACE INTO agent_output_files__new (
        task_id, run_id, report_key, timeline_entry_id, path, change, created_at
      )
      SELECT
        src.task,
        CASE WHEN src.raw_run <> '' AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = src.raw_run) THEN src.raw_run ELSE NULL END,
        NULLIF(src.raw_report_key, ''),
        ${timelineMatchExpr},
        src.path,
        CASE WHEN src.change IN ('created', 'modified') THEN src.change ELSE 'modified' END,
        strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM (
        SELECT
          f.task,
          f.run,
          f.path,
          f.change,
          f.rowid AS sort_order,
          CASE WHEN instr(f.run, ':') > 0 THEN substr(f.run, 1, instr(f.run, ':') - 1) ELSE f.run END AS raw_run,
          CASE WHEN instr(f.run, ':') > 0 THEN substr(f.run, instr(f.run, ':') + 1) ELSE '' END AS raw_report_key
        FROM agent_output_files f
        WHERE EXISTS (SELECT 1 FROM agent_tasks t WHERE t.id = f.task)
      ) src
      ORDER BY src.sort_order ASC;
    `);
    db.exec('DROP TABLE agent_output_files');
    db.exec('ALTER TABLE agent_output_files__new RENAME TO agent_output_files');
  }

  if (hasLegacyMessages) {
    db.exec('DROP TABLE agent_messages');
  }
}

function hasLegacyTaskEmbeddedColumns(db: Database): boolean {
  if (!tableExists(db, 'agent_tasks')) return false;
  const cols = getColumnNames(db, 'agent_tasks');
  return (
    cols.includes('trackingCron')
    || cols.includes('trackingZone')
    || cols.includes('nextCheck')
    || cols.includes('question')
    || cols.includes('questionId')
  );
}

function migrateLegacyTriggersAndInteractions(db: Database): void {
  const assistantCols = getColumnNames(db, 'agent_assistants');
  if (!assistantCols.includes('paused')) {
    db.exec('ALTER TABLE agent_assistants ADD COLUMN paused INTEGER NOT NULL DEFAULT 0');
  }
  if (!assistantCols.includes('daily_run_limit')) {
    db.exec('ALTER TABLE agent_assistants ADD COLUMN daily_run_limit INTEGER NOT NULL DEFAULT 0');
  }
  if (!assistantCols.includes('max_concurrent_runs')) {
    db.exec('ALTER TABLE agent_assistants ADD COLUMN max_concurrent_runs INTEGER NOT NULL DEFAULT 0');
  } else if (db.prepare("SELECT 1 FROM pragma_table_info('agent_assistants') WHERE name = 'max_concurrent_runs' AND dflt_value = '1'").get()) {
    // Old 1s have no provenance: even saving unrelated preferences persisted 1.
    // The schema default marks this one-time upgrade; future explicit 1s survive restarts.
    db.exec(`
      ALTER TABLE agent_assistants RENAME COLUMN max_concurrent_runs TO legacy_concurrent_runs;
      ALTER TABLE agent_assistants ADD COLUMN max_concurrent_runs INTEGER NOT NULL DEFAULT 0;
      UPDATE agent_assistants SET max_concurrent_runs = legacy_concurrent_runs WHERE legacy_concurrent_runs > 1;
      ALTER TABLE agent_assistants DROP COLUMN legacy_concurrent_runs;
    `);
  }

  const runCols = getColumnNames(db, 'agent_runs');
  if (!runCols.includes('priority')) {
    db.exec('ALTER TABLE agent_runs ADD COLUMN priority INTEGER NOT NULL DEFAULT 50');
    db.exec("UPDATE agent_runs SET priority = 100 WHERE kind = 'main'");
  }
  if (!runCols.includes('trigger_id')) {
    db.exec('ALTER TABLE agent_runs ADD COLUMN trigger_id TEXT REFERENCES agent_triggers(id) ON DELETE SET NULL');
  }
  if (!runCols.includes('end_requested')) {
    db.exec('ALTER TABLE agent_runs ADD COLUMN end_requested INTEGER NOT NULL DEFAULT 0');
    db.exec("UPDATE agent_runs SET end_requested = 1, error = '' WHERE error = 'end_requested'");
  }
  if (!runCols.includes('reporting_mode')) {
    db.exec('ALTER TABLE agent_runs ADD COLUMN reporting_mode TEXT');
    db.exec(`
      UPDATE agent_runs
      SET reporting_mode = NULLIF(json_extract(input, '$.reporting'), '')
      WHERE json_valid(input) AND json_extract(input, '$.reporting') IS NOT NULL
    `);
  }
  if (!runCols.includes('scheduled_for')) {
    db.exec('ALTER TABLE agent_runs ADD COLUMN scheduled_for TEXT');
    db.exec(`
      UPDATE agent_runs
      SET scheduled_for = NULLIF(json_extract(input, '$.scheduledFor'), '')
      WHERE json_valid(input) AND json_extract(input, '$.scheduledFor') IS NOT NULL
    `);
  }
  const timelineCols = getColumnNames(db, 'agent_timeline_entries');
  if (!timelineCols.includes('interaction_id')) {
    db.exec('ALTER TABLE agent_timeline_entries ADD COLUMN interaction_id TEXT REFERENCES agent_interactions(id) ON DELETE SET NULL');
  }

  if (!hasLegacyTaskEmbeddedColumns(db)) {
    const taskCols = getColumnNames(db, 'agent_tasks');
    if (taskCols.includes('permissionMode') && !taskCols.includes('permission_mode')) {
      db.exec('ALTER TABLE agent_tasks RENAME COLUMN permissionMode TO permission_mode');
    }
    return;
  }

  const taskCols = getColumnNames(db, 'agent_tasks');
  const hasTracking = taskCols.includes('trackingCron');
  const hasQuestion = taskCols.includes('question');
  const hasQuestionId = taskCols.includes('questionId');
  const deletionExpr = taskCols.includes('deletion') ? 't.deletion' : '0';
  const cwdExpr = taskCols.includes('cwd') ? 't.cwd' : "''";
  const providerExpr = taskCols.includes('provider') ? 't.provider' : "'opencode'";
  const permExpr = taskCols.includes('permission_mode')
    ? 't.permission_mode'
    : taskCols.includes('permissionMode')
      ? 't.permissionMode'
      : "'default'";
  const effortExpr = taskCols.includes('effort') ? 't.effort' : "''";
  const createdByExpr = taskCols.includes('created_by_run_id')
    ? 'CASE WHEN t.created_by_run_id IS NOT NULL AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = t.created_by_run_id) THEN t.created_by_run_id ELSE NULL END'
    : 'NULL';

  db.exec('DROP TRIGGER IF EXISTS agent_stop_tracking');

  if (hasTracking) {
    const zoneExpr = taskCols.includes('trackingZone')
      ? "CASE WHEN t.trackingZone <> '' THEN t.trackingZone ELSE 'UTC' END"
      : "'UTC'";
    const nextCheckExpr = taskCols.includes('nextCheck') ? 't.nextCheck' : '0';
    db.exec(`
      INSERT INTO agent_triggers (id, owner, task_id, kind, cron, timezone, enabled, next_fire_at)
      SELECT
        ${SQLITE_UUID_SQL},
        t.owner,
        t.id,
        'cron',
        t.trackingCron,
        ${zoneExpr},
        CASE WHEN t.status IN ('stopping', 'stopped', 'completed') OR ${deletionExpr} <> 0 THEN 0 ELSE 1 END,
        CASE WHEN t.status IN ('stopping', 'stopped', 'completed') OR ${deletionExpr} <> 0 THEN 0 ELSE ${nextCheckExpr} END
      FROM agent_tasks t
      WHERE t.trackingCron <> '';
    `);
  }

  if (hasQuestion) {
    const qIdExpr = hasQuestionId
      ? `CASE WHEN t.questionId <> '' THEN t.questionId ELSE ${SQLITE_UUID_SQL} END`
      : SQLITE_UUID_SQL;
    const matchEntrySql = hasQuestionId
      ? `(SELECT e.id FROM agent_timeline_entries e
          WHERE e.owner = t.owner AND e.subject_task_id = t.id AND e.entry_kind = 'task_event' AND e.role = 'question'
          ORDER BY (
            CASE WHEN e.run_id IS NOT NULL AND e.report_key IS NOT NULL THEN e.run_id || ':' || e.report_key
            ELSE COALESCE(e.run_id, e.report_key, '') END = t.questionId
          ) DESC, e.id DESC LIMIT 1)`
      : `(SELECT e.id FROM agent_timeline_entries e
          WHERE e.owner = t.owner AND e.subject_task_id = t.id AND e.entry_kind = 'task_event' AND e.role = 'question'
          ORDER BY e.id DESC LIMIT 1)`;
    const matchRunSql = `(SELECT e.run_id FROM agent_timeline_entries e WHERE e.id = ${matchEntrySql})`;
    db.exec(`
      INSERT OR IGNORE INTO agent_interactions (
        id, owner, task_id, run_id, timeline_entry_id, kind, status, prompt, resolved_at
      )
      SELECT
        ${qIdExpr},
        t.owner,
        t.id,
        ${matchRunSql},
        ${matchEntrySql},
        'question',
        CASE WHEN t.status IN ('stopping', 'stopped', 'completed') OR ${deletionExpr} <> 0 THEN 'cancelled' ELSE 'pending' END,
        t.question,
        CASE WHEN t.status IN ('stopping', 'stopped', 'completed') OR ${deletionExpr} <> 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END
      FROM agent_tasks t
      WHERE t.question <> '';
    `);
    db.exec(`
      UPDATE agent_timeline_entries
      SET interaction_id = (
        SELECT i.id FROM agent_interactions i
        WHERE i.timeline_entry_id = agent_timeline_entries.id
        ORDER BY i.rowid DESC LIMIT 1
      )
      WHERE interaction_id IS NULL
        AND EXISTS (SELECT 1 FROM agent_interactions i WHERE i.timeline_entry_id = agent_timeline_entries.id);
    `);
  }

  db.exec('DROP TABLE IF EXISTS agent_tasks__new');
  db.exec(`CREATE TABLE agent_tasks__new (${AGENT_TASKS_TABLE_COLUMNS_SQL})`);
  db.exec(`
    INSERT INTO agent_tasks__new (
      id, owner, title, requirement, criteria, approval, model, revision, status,
      summary, digest, updated, deletion, cwd, provider, permission_mode, effort, created_by_run_id
    )
    SELECT
      t.id, t.owner, t.title, t.requirement, t.criteria, t.approval, t.model, t.revision, t.status,
      t.summary, ${taskCols.includes('digest') ? 't.digest' : "''"}, t.updated, ${deletionExpr}, ${cwdExpr}, ${providerExpr}, ${permExpr}, ${effortExpr}, ${createdByExpr}
    FROM agent_tasks t;
  `);
  db.exec('DROP TABLE agent_tasks');
  db.exec('ALTER TABLE agent_tasks__new RENAME TO agent_tasks');
}

/** Initialize Personal Agent schema and apply idempotent upgrades for pre-existing databases. */
export function initializePersonalAgent(db: Database) {
  const needsTableRebuild =
    tableExists(db, 'agent_bindings')
    || tableExists(db, 'agent_workspaces')
    || tableExists(db, 'agent_settings')
    || tableExists(db, 'agent_messages')
    || hasLegacyTaskEmbeddedColumns(db)
    || (tableExists(db, 'agent_runs') && getColumnNames(db, 'agent_runs').includes('binding'))
    || (tableExists(db, 'agent_artifacts') && getColumnNames(db, 'agent_artifacts').includes('task'))
    || (tableExists(db, 'agent_output_files') && getColumnNames(db, 'agent_output_files').includes('task'));

  if (needsTableRebuild) {
    db.exec('PRAGMA foreign_keys = OFF');
  }
  try {
    db.transaction(() => {
      if (needsTableRebuild) {
        // SQLite validates cross-table trigger bodies during ALTER TABLE. Reinstall
        // task projections only after the canonical relations are all back in place.
        const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'digest_agent_*'").all() as {name:string}[];
        for (const {name} of triggers) db.exec('DROP TRIGGER "' + name.replaceAll('"','""') + '"');
      }
      db.exec(PERSONAL_AGENT_SCHEMA);

      migrateLegacyAssistantProfiles(db);
      migrateLegacyBindingsAndRuns(db);
      migrateLegacyTimelineAndOutputs(db);
      migrateLegacyTriggersAndInteractions(db);
      if (!getColumnNames(db, 'agent_tasks').includes('digest')) {
        db.exec("ALTER TABLE agent_tasks ADD COLUMN digest TEXT NOT NULL DEFAULT ''");
      }

      // Remove legacy per-row snapshot triggers from earlier installs.
      for (const table of ['settings', 'messages', 'resources', 'tasks', 'artifacts', 'task_resources', 'runs']) {
        for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
          db.exec(`DROP TRIGGER IF EXISTS agent_sync_${table}_${event}`);
        }
      }
      db.exec('DROP TABLE IF EXISTS agent_task_resources; DROP TABLE IF EXISTS agent_resources;');

      // Indexes for Personal Agent tables.
      db.exec('DROP INDEX IF EXISTS agent_runs_by_task');
      db.exec('DROP INDEX IF EXISTS idx_agent_runs_binding');
      db.exec('DROP INDEX IF EXISTS agent_conversation');
      db.exec('DROP INDEX IF EXISTS agent_task_events');
      db.exec('DROP INDEX IF EXISTS agent_due_checks');
      db.exec('CREATE INDEX IF NOT EXISTS agent_task_list ON agent_tasks(owner, updated DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_triggers_due ON agent_triggers(next_fire_at) WHERE enabled = 1 AND next_fire_at > 0');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_triggers_task ON agent_triggers(task_id) WHERE task_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_triggers_owner ON agent_triggers(owner, enabled)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_interactions_task_status ON agent_interactions(task_id, status, created_at DESC)');
      db.exec("CREATE INDEX IF NOT EXISTS idx_agent_interactions_owner_pending ON agent_interactions(owner, created_at DESC) WHERE status = 'pending'");
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_interactions_run ON agent_interactions(run_id) WHERE run_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_interactions_entry ON agent_interactions(timeline_entry_id) WHERE timeline_entry_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_sessions_session ON agent_sessions(session_id) WHERE session_id IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_report_token ON agent_sessions(report_token) WHERE report_token IS NOT NULL');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_current_main ON agent_sessions(owner) WHERE task_id IS NULL AND is_current = 1');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_sessions_current_task ON agent_sessions(owner, task_id) WHERE task_id IS NOT NULL AND is_current = 1');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_sessions_owner_task_gen ON agent_sessions(owner, task_id, generation DESC)');
      const existingWorkIndex = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'agent_work'")
        .get() as { sql: string | null } | undefined;
      if (existingWorkIndex?.sql && !existingWorkIndex.sql.includes('priority')) {
        db.exec('DROP INDEX IF EXISTS agent_work');
      }
      db.exec('CREATE INDEX IF NOT EXISTS agent_work ON agent_runs(state, priority DESC, seq ASC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id, seq DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_agent_session ON agent_runs(agent_session_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_trigger ON agent_runs(trigger_id) WHERE trigger_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_session ON agent_runs(session_id) WHERE session_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_runs_submission ON agent_runs(submission_id) WHERE submission_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_timeline_stream ON agent_timeline_entries(owner, stream_task_id, id)');
      db.exec("CREATE INDEX IF NOT EXISTS idx_agent_timeline_events ON agent_timeline_entries(owner, id) WHERE entry_kind = 'task_event'");
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_timeline_subject ON agent_timeline_entries(owner, subject_task_id, id DESC) WHERE subject_task_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_timeline_run ON agent_timeline_entries(run_id) WHERE run_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_timeline_interaction ON agent_timeline_entries(interaction_id) WHERE interaction_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_artifacts_run ON agent_artifacts(run_id) WHERE run_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_artifacts_entry ON agent_artifacts(timeline_entry_id) WHERE timeline_entry_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_output_files_task ON agent_output_files(task_id, id DESC)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_output_files_run ON agent_output_files(run_id) WHERE run_id IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS idx_agent_output_files_entry ON agent_output_files(timeline_entry_id) WHERE timeline_entry_id IS NOT NULL');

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
