import type { Database } from 'better-sqlite3';

import { ensureTrigger, getConnection } from '@/modules/database/connection.js';
import type { Schedule, ScheduleRun } from '@/shared/index.js';

const SCHEDULES_TABLE_COLUMNS_SQL = `
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  message TEXT NOT NULL,
  cron TEXT,
  run_at TEXT,
  timezone TEXT NOT NULL,
  misfire_policy TEXT NOT NULL CHECK (misfire_policy IN ('skip', 'latest')),
  model TEXT,
  permission_mode TEXT,
  enabled INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  next_run_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
`;

/** Database initialization installs task/run storage and lifecycle guards for every session deletion path. */
const SCHEDULES_SCHEMA = `
CREATE TABLE IF NOT EXISTS schedules (${SCHEDULES_TABLE_COLUMNS_SQL});
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, deleted, next_run_at);
CREATE INDEX IF NOT EXISTS schedules_owner ON schedules(user_id, deleted, id);
CREATE INDEX IF NOT EXISTS schedules_session ON schedules(session_id);
CREATE TABLE IF NOT EXISTS schedule_runs (
 id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
 session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
 occurrence_key TEXT NOT NULL, scheduled_for TEXT NOT NULL, source TEXT NOT NULL,
 state TEXT NOT NULL, reason TEXT, submission_id TEXT REFERENCES session_submissions(id) ON DELETE SET NULL,
 snapshot TEXT NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(schedule_id, occurrence_key)
);
CREATE INDEX IF NOT EXISTS schedule_runs_history ON schedule_runs(schedule_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS schedule_runs_submission ON schedule_runs(submission_id);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_session ON schedule_runs(session_id);
`;

const SCHEDULES_ARCHIVE_TRIGGER_SQL = `CREATE TRIGGER schedules_archive AFTER UPDATE OF isArchived ON sessions
WHEN NEW.isArchived=1 AND OLD.isArchived=0
BEGIN
 UPDATE schedules SET enabled=0, next_run_at=NULL, revision=revision+1,
 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
 WHERE session_id=NEW.session_id AND enabled=1 AND deleted=0;
END`;

/** Rebuilds legacy `schedules` tables that still pack fields inside a `definition` JSON column. */
function migrateFlattenedSchedulesTable(db: Database): void {
  const columns = db.pragma('table_info(schedules)') as Array<{ name: string }>;
  if (!columns.some((column) => column.name === 'definition')) {
    return;
  }

  db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS schedules__new');
      db.exec(`CREATE TABLE schedules__new (${SCHEDULES_TABLE_COLUMNS_SQL})`);
      db.exec(`
        INSERT INTO schedules__new (
          id, user_id, session_id, name, message, cron, run_at, timezone, misfire_policy,
          model, permission_mode, enabled, deleted, revision, next_run_at, created_at, updated_at
        )
        SELECT
          id,
          user_id,
          session_id,
          COALESCE(json_extract(definition, '$.name'), ''),
          COALESCE(json_extract(definition, '$.message'), ''),
          json_extract(definition, '$.cron'),
          json_extract(definition, '$.runAt'),
          COALESCE(json_extract(definition, '$.timezone'), 'UTC'),
          CASE
            WHEN json_extract(definition, '$.misfirePolicy') IN ('skip', 'latest')
            THEN json_extract(definition, '$.misfirePolicy')
            ELSE 'skip'
          END,
          json_extract(definition, '$.model'),
          json_extract(definition, '$.permissionMode'),
          enabled,
          deleted,
          revision,
          next_run_at,
          created_at,
          updated_at
        FROM schedules
      `);
      db.exec('DROP TRIGGER IF EXISTS schedules_archive');
      db.exec('DROP TABLE schedules');
      db.exec('ALTER TABLE schedules__new RENAME TO schedules');
      db.exec('CREATE INDEX IF NOT EXISTS schedules_due ON schedules(enabled, deleted, next_run_at)');
      db.exec('CREATE INDEX IF NOT EXISTS schedules_owner ON schedules(user_id, deleted, id)');
      db.exec('CREATE INDEX IF NOT EXISTS schedules_session ON schedules(session_id)');
    })();
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

/**
 * Applies schedules schema, flattens legacy `definition` JSON rows into explicit columns,
 * updates the archive trigger, and strips legacy duplicated replies from schedule-linked
 * submissions so only state/error remain while transcript output stays single-sourced.
 * Consumed by `init-db.ts` right after `initializeSessionControlSchema`.
 */
export function initializeSchedulesSchema(db: Database): void {
  db.exec(SCHEDULES_SCHEMA);
  migrateFlattenedSchedulesTable(db);
  ensureTrigger(db, 'schedules_archive', SCHEDULES_ARCHIVE_TRIGGER_SQL);
  db.exec(`
    UPDATE session_submissions SET result='[]'
    WHERE result IS NOT NULL AND result<>'[]'
      AND id IN (SELECT submission_id FROM schedule_runs WHERE submission_id IS NOT NULL)
  `);
}

type TaskRow = {
  id: string;
  user_id: number;
  session_id: string;
  name: string;
  message: string;
  cron: string | null;
  run_at: string | null;
  timezone: string;
  misfire_policy: Schedule['misfirePolicy'];
  model: string | null;
  permission_mode: Schedule['permissionMode'];
  enabled: number;
  deleted: number;
  revision: number;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
  session_title?: string | null;
  project_path?: string | null;
  provider?: string;
  last_state?: ScheduleRun['state'] | null;
};
type RunRow = {
  id: string;
  schedule_id: string;
  session_id: string;
  scheduled_for: string;
  source: ScheduleRun['source'];
  state: ScheduleRun['state'];
  reason: string | null;
  submission_id: string | null;
  snapshot: string;
  created_at: string;
};

function task(row: TaskRow): Schedule {
  return {
    scheduleId: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    name: row.name,
    message: row.message,
    cron: row.cron ?? null,
    runAt: row.run_at ?? null,
    timezone: row.timezone,
    misfirePolicy: row.misfire_policy,
    model: row.model ?? null,
    permissionMode: row.permission_mode ?? null,
    enabled: Boolean(row.enabled),
    deleted: Boolean(row.deleted),
    revision: row.revision,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sessionTitle: row.session_title,
    projectPath: row.project_path,
    provider: row.provider,
    lastState: row.last_state,
  };
}
function run(row: RunRow): ScheduleRun {
  return {
    runId: row.id,
    scheduleId: row.schedule_id,
    sessionId: row.session_id,
    scheduledFor: row.scheduled_for,
    source: row.source,
    state: row.state,
    reason: row.reason,
    submissionId: row.submission_id,
    snapshot: JSON.parse(row.snapshot),
    createdAt: row.created_at,
  };
}
const TASK_SELECT = `SELECT s.*, p.custom_name AS session_title, p.project_path, p.provider,
 (SELECT COALESCE(q.state,r.state) FROM schedule_runs r LEFT JOIN session_submissions q ON q.id=r.submission_id
 WHERE r.schedule_id=s.id ORDER BY r.created_at DESC,r.id DESC LIMIT 1) AS last_state
 FROM schedules s JOIN sessions p ON p.session_id=s.session_id`;
const RUN_SELECT = `SELECT r.*, COALESCE(s.state,r.state) AS state, COALESCE(s.error,r.reason) AS reason
 FROM schedule_runs r LEFT JOIN session_submissions s ON s.id=r.submission_id`;

/** Schedules service owns transactions; repository reads are bounded and owner-scoped at the service boundary. */
export const schedulesDb = {
  get(id: string): Schedule | null {
    const row = getConnection()
      .prepare(TASK_SELECT + ' WHERE s.id=?')
      .get(id) as TaskRow | undefined;
    return row ? task(row) : null;
  },
  list(userId: number, after: string, limit: number) {
    return (
      getConnection()
        .prepare(
          TASK_SELECT + ' WHERE s.user_id=? AND s.deleted=0 AND s.id>? ORDER BY s.id LIMIT ?',
        )
        .all(userId, after, limit) as TaskRow[]
    ).map(task);
  },
  /** Lists non-deleted schedules attached to a session so archive/delete flows can broadcast `schedules_changed`. */
  listForSession(
    sessionId: string,
    options: { enabledOnly?: boolean } = {},
  ): Array<{ scheduleId: string; userId: number; sessionId: string }> {
    const db = getConnection();
    const hasTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schedules'").get(),
    );
    if (!hasTable) return [];
    const enabledClause = options.enabledOnly ? ' AND enabled = 1' : '';
    const rows = db
      .prepare(`SELECT id, user_id, session_id FROM schedules WHERE session_id = ? AND deleted = 0${enabledClause}`)
      .all(sessionId) as Array<{ id: string; user_id: number; session_id: string }>;
    return rows.map((row) => ({ scheduleId: row.id, userId: row.user_id, sessionId: row.session_id }));
  },
  save(value: Schedule) {
    getConnection()
      .prepare(
        `INSERT INTO schedules (
          id, user_id, session_id, name, message, cron, run_at, timezone, misfire_policy,
          model, permission_mode, enabled, deleted, revision, next_run_at, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          session_id=excluded.session_id,
          name=excluded.name,
          message=excluded.message,
          cron=excluded.cron,
          run_at=excluded.run_at,
          timezone=excluded.timezone,
          misfire_policy=excluded.misfire_policy,
          model=excluded.model,
          permission_mode=excluded.permission_mode,
          enabled=excluded.enabled,
          deleted=excluded.deleted,
          revision=excluded.revision,
          next_run_at=excluded.next_run_at,
          updated_at=excluded.updated_at`,
      )
      .run(
        value.scheduleId,
        value.userId,
        value.sessionId,
        value.name,
        value.message,
        value.cron,
        value.runAt,
        value.timezone,
        value.misfirePolicy,
        value.model,
        value.permissionMode,
        Number(value.enabled),
        Number(value.deleted),
        value.revision,
        value.nextRunAt,
        value.createdAt,
        value.updatedAt,
      );
  },
  due(now: string) {
    return (
      getConnection()
        .prepare(
          'SELECT * FROM schedules WHERE enabled=1 AND deleted=0 AND next_run_at<=? ORDER BY next_run_at LIMIT 100',
        )
        .all(now) as TaskRow[]
    ).map(task);
  },
  pending(id: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM schedule_runs r JOIN session_submissions s ON s.id=r.submission_id
      WHERE r.schedule_id=? AND s.state IN ('queued','running','waiting-for-input') LIMIT 1`,
        )
        .get(id),
    );
  },
  addRun(value: ScheduleRun, key: string) {
    getConnection()
      .prepare('INSERT INTO schedule_runs VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        value.runId,
        value.scheduleId,
        value.sessionId,
        key,
        value.scheduledFor,
        value.source,
        value.state,
        value.reason,
        value.submissionId,
        JSON.stringify(value.snapshot),
        value.createdAt,
      );
    schedulesDb.pruneRuns(value.scheduleId);
  },
  /** Scheduler and run insertion retain the latest ten records per task plus unfinished work.
   * Submission content and idempotency receipts are independent and must not be deleted here.
   */
  pruneRuns(scheduleId?: string) {
    return getConnection().prepare(`
      WITH ranked AS (
        SELECT r.id, COALESCE(s.state, r.state) AS state,
          ROW_NUMBER() OVER (PARTITION BY r.schedule_id ORDER BY r.created_at DESC, r.id DESC) AS position
        FROM schedule_runs r LEFT JOIN session_submissions s ON s.id = r.submission_id
        ${scheduleId ? 'WHERE r.schedule_id = ?' : ''}
      )
      DELETE FROM schedule_runs WHERE id IN (
        SELECT id FROM ranked WHERE position > 10
          AND state IN ('succeeded', 'failed', 'cancelled', 'interrupted', 'skipped')
      )
    `).run(...(scheduleId ? [scheduleId] : [])).changes;
  },
  run(id: string): ScheduleRun | null {
    const row = getConnection()
      .prepare(RUN_SELECT + ' WHERE r.id=?')
      .get(id) as RunRow | undefined;
    return row ? run(row) : null;
  },
  runs(id: string, before: [string, string] | null, limit: number) {
    const condition = before ? ' AND (r.created_at,r.id)<(?,?)' : '';
    return (
      getConnection()
        .prepare(
          RUN_SELECT +
            ` WHERE r.schedule_id=?${condition} ORDER BY r.created_at DESC,r.id DESC LIMIT ?`,
        )
        .all(id, ...(before ?? []), limit) as RunRow[]
    ).map(run);
  },
};
