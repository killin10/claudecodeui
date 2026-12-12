-- sqlite_master DDL from a fresh eed4f0ac database. Keep independent of the live schema.
CREATE TABLE idempotency_receipts (
  user_id INTEGER NOT NULL,
  scope TEXT NOT NULL,
  token TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,
  session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY(user_id, scope, token)
);
CREATE TABLE session_submissions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  content TEXT NOT NULL,
  options TEXT NOT NULL,
  state TEXT NOT NULL,
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE agent_assistants (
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
CREATE TABLE agent_tasks (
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
);
CREATE INDEX agent_task_list ON agent_tasks(owner,updated DESC);
CREATE TABLE agent_triggers (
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
);
CREATE TABLE agent_sessions (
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
);
CREATE TABLE agent_runs (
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
);
CREATE TABLE agent_timeline_entries (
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
);
CREATE TABLE agent_interactions (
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
);
CREATE TABLE agent_artifacts (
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
);
CREATE TABLE agent_output_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
  report_key TEXT,
  timeline_entry_id INTEGER REFERENCES agent_timeline_entries(id) ON DELETE SET NULL,
  path TEXT NOT NULL,
  change TEXT NOT NULL CHECK (change IN ('created', 'modified')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(task_id, timeline_entry_id, path)
);
CREATE INDEX idx_agent_triggers_due ON agent_triggers(next_fire_at) WHERE enabled = 1 AND next_fire_at > 0;
CREATE INDEX idx_agent_triggers_task ON agent_triggers(task_id) WHERE task_id IS NOT NULL;
CREATE INDEX idx_agent_triggers_owner ON agent_triggers(owner, enabled);
CREATE INDEX idx_agent_interactions_task_status ON agent_interactions(task_id, status, created_at DESC);
CREATE INDEX idx_agent_interactions_owner_pending ON agent_interactions(owner, created_at DESC) WHERE status = 'pending';
CREATE INDEX idx_agent_interactions_run ON agent_interactions(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX idx_agent_interactions_entry ON agent_interactions(timeline_entry_id) WHERE timeline_entry_id IS NOT NULL;
CREATE INDEX idx_agent_sessions_session ON agent_sessions(session_id) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX idx_agent_sessions_report_token ON agent_sessions(report_token) WHERE report_token IS NOT NULL;
CREATE UNIQUE INDEX idx_agent_sessions_current_main ON agent_sessions(owner) WHERE task_id IS NULL AND is_current = 1;
CREATE UNIQUE INDEX idx_agent_sessions_current_task ON agent_sessions(owner, task_id) WHERE task_id IS NOT NULL AND is_current = 1;
CREATE INDEX idx_agent_sessions_owner_task_gen ON agent_sessions(owner, task_id, generation DESC);
CREATE INDEX agent_work ON agent_runs(state, priority DESC, seq ASC);
CREATE INDEX idx_agent_runs_task ON agent_runs(task_id, seq DESC);
CREATE INDEX idx_agent_runs_agent_session ON agent_runs(agent_session_id);
CREATE INDEX idx_agent_runs_trigger ON agent_runs(trigger_id) WHERE trigger_id IS NOT NULL;
CREATE INDEX idx_agent_runs_session ON agent_runs(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX idx_agent_runs_submission ON agent_runs(submission_id) WHERE submission_id IS NOT NULL;
CREATE INDEX idx_agent_timeline_stream ON agent_timeline_entries(owner, stream_task_id, id);
CREATE INDEX idx_agent_timeline_events ON agent_timeline_entries(owner, id) WHERE entry_kind = 'task_event';
CREATE INDEX idx_agent_timeline_subject ON agent_timeline_entries(owner, subject_task_id, id DESC) WHERE subject_task_id IS NOT NULL;
CREATE INDEX idx_agent_timeline_run ON agent_timeline_entries(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX idx_agent_timeline_interaction ON agent_timeline_entries(interaction_id) WHERE interaction_id IS NOT NULL;
CREATE INDEX idx_agent_artifacts_run ON agent_artifacts(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX idx_agent_artifacts_entry ON agent_artifacts(timeline_entry_id) WHERE timeline_entry_id IS NOT NULL;
CREATE INDEX idx_agent_output_files_task ON agent_output_files(task_id, id DESC);
CREATE INDEX idx_agent_output_files_run ON agent_output_files(run_id) WHERE run_id IS NOT NULL;
CREATE INDEX idx_agent_output_files_entry ON agent_output_files(timeline_entry_id) WHERE timeline_entry_id IS NOT NULL;
CREATE TRIGGER agent_session_directory AFTER UPDATE OF project_path ON sessions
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
) WHERE session_id = NEW.session_id; END;
CREATE TRIGGER agent_stop_tracking AFTER UPDATE OF status ON agent_tasks
WHEN NEW.status IN ('stopping', 'stopped', 'completed')
BEGIN
  UPDATE agent_triggers
  SET enabled = 0, next_fire_at = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE task_id = NEW.id AND (enabled = 1 OR next_fire_at > 0);
END;
