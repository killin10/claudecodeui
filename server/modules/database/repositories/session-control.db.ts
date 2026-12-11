import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
import type { SessionSubmission } from '@/shared/index.js';

import { idempotencyReceiptsDb } from './idempotency-receipts.db.js';
import { ownerVisibilityFilter } from './session-visibility.js';
import { normalizeSessionRows, sessionsDb } from './sessions.db.js';

/** Schema consumed by database initialization for durable session submissions. */
const SESSION_CONTROL_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS session_submissions (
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
CREATE INDEX IF NOT EXISTS session_submissions_queue ON session_submissions(state, created_at, id);
CREATE INDEX IF NOT EXISTS session_submissions_session ON session_submissions(session_id, state);
`;

/**
 * Initializes `session_submissions` and drops the dead `sessions_control_listing` index.
 * Consumed by `init-db.ts` right after `initializeIdempotencyReceiptsSchema`.
 */
export function initializeSessionControlSchema(db: Database): void {
  db.transaction(() => {
    db.exec(SESSION_CONTROL_TABLES_SQL);
    db.exec('DROP INDEX IF EXISTS sessions_control_listing');
  })();
}

type SubmissionRow = {
  id: string;
  session_id: string;
  user_id: number;
  content: string;
  options: string;
  state: SessionSubmission['state'];
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

function decode(row: SubmissionRow): SessionSubmission {
  return {
    submissionId: row.id, sessionId: row.session_id, userId: row.user_id,
    content: row.content, options: JSON.parse(row.options), state: row.state,
    result: row.result ? JSON.parse(row.result) : [], error: row.error,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** Persistence used by session-control and the shared chat gateway. */
export const sessionControlDb = {
  listSessions(input: {
    userId: number;
    provider?: string;
    projectPath?: string;
    search?: string;
    archiveState: string;
    runningIds?: string[];
    idleIds?: string[];
    cursor?: [
      string,
      string
    ];
    limit: number;
  }) {
    const ownerFilter = ownerVisibilityFilter(input.userId, { alias: 'sessions', excludeAssistantSessions: true });
    const predicates = [`1=1${ownerFilter.clause}`];
    const args: Array<string | number> = [...ownerFilter.params];
    if (input.archiveState !== 'all') {
      predicates.push('isArchived=?');
      args.push(input.archiveState === 'archived' ? 1 : 0);
    }
    if (input.provider) {
      predicates.push('provider=?');
      args.push(input.provider);
    }
    if (input.projectPath) {
      predicates.push('project_path=?');
      args.push(input.projectPath);
    }
    if (input.search) {
      predicates.push("instr(lower(COALESCE(custom_name,'')),lower(?))>0");
      args.push(input.search);
    }
    if (input.runningIds) {
      predicates.push(`session_id IN (${input.runningIds.map(() => '?').join(',') || "NULL"})`);
      args.push(...input.runningIds);
    }
    if (input.idleIds?.length) {
      predicates.push(`session_id NOT IN (${input.idleIds.map(() => '?').join(',')})`);
      args.push(...input.idleIds);
    }
    if (input.cursor) {
      predicates.push("(julianday(COALESCE(updated_at, created_at, '1970-01-01T00:00:00.000Z')), session_id) < (julianday(?), ?)");
      args.push(...input.cursor);
    }
    const rows = getConnection()
      .prepare(
        `SELECT * FROM sessions ${predicates.length ? 'WHERE ' + predicates.join(' AND ') : ''} ORDER BY julianday(COALESCE(updated_at, created_at, '1970-01-01T00:00:00.000Z')) DESC, session_id DESC LIMIT ?`,
      )
      .all(...args, input.limit) as NonNullable<ReturnType<typeof sessionsDb.getSessionById>>[];
    return normalizeSessionRows(rows);
  },
  /** Restart recovery yields to ready user messages, but not future scheduled messages. */
  hasReadyFollowup(sessionId: string): boolean {
    return Boolean(getConnection().prepare(`SELECT 1 FROM session_submissions WHERE session_id = ? AND state = 'queued'
      UNION ALL SELECT 1 FROM session_drafts WHERE draft_scope = ? AND queued_message IS NOT NULL
      UNION ALL SELECT 1 FROM scheduled_messages WHERE session_id = ? AND status = 'pending'
        AND julianday(scheduled_for) <= julianday('now') LIMIT 1`).get(sessionId, sessionId, sessionId));
  },
  hasOtherPending(sessionId: string): boolean {
    const db = getConnection();
    return Boolean(db.prepare("SELECT 1 FROM session_drafts WHERE draft_scope=? AND queued_message IS NOT NULL LIMIT 1").get(sessionId)
      || db.prepare("SELECT 1 FROM scheduled_messages WHERE session_id=? AND status='pending' LIMIT 1").get(sessionId));
  },
  receipt(userId: number, operation: string, token: string) {
    return idempotencyReceiptsDb.get(userId, operation, token);
  },
  saveReceipt(
    userId: number,
    operation: string,
    token: string,
    fingerprint: string,
    response: unknown,
    sessionId?: string | null,
  ) {
    idempotencyReceiptsDb.save(userId, operation, token, fingerprint, response, sessionId);
  },
  insert(row: SessionSubmission) {
    getConnection().prepare('INSERT INTO session_submissions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.submissionId, row.sessionId, row.userId, row.content, JSON.stringify(row.options), row.state, null, null, row.createdAt, row.updatedAt);
  },
  get(id: string, userId: number): SessionSubmission | null {
    const row = getConnection().prepare('SELECT * FROM session_submissions WHERE id=? AND user_id=?').get(id, userId) as SubmissionRow | undefined;
    return row ? decode(row) : null;
  },
  queuedTail(): Pick<SessionSubmission, 'createdAt' | 'submissionId'> | undefined {
    return getConnection().prepare(
      "SELECT created_at AS createdAt, id AS submissionId FROM session_submissions WHERE state='queued' ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get() as Pick<SessionSubmission, 'createdAt' | 'submissionId'> | undefined;
  },
  queued(after?: SessionSubmission, through?: Pick<SessionSubmission, 'createdAt' | 'submissionId'>): SessionSubmission[] {
    const rows = getConnection().prepare(`SELECT * FROM session_submissions WHERE state='queued'
      ${after ? 'AND (created_at, id) > (?, ?)' : ''}
      ${through ? 'AND (created_at, id) <= (?, ?)' : ''}
      ORDER BY created_at, id LIMIT 100`).all(
      ...(after ? [after.createdAt, after.submissionId] : []),
      ...(through ? [through.createdAt, through.submissionId] : []),
    ) as SubmissionRow[];
    return rows.map(decode);
  },
  pending(sessionId: string): number {
    return (getConnection().prepare("SELECT count(*) AS n FROM session_submissions WHERE session_id=? AND state IN ('queued','running','waiting-for-input')").get(sessionId) as {
      n: number;
    }).n;
  },
  transition(id: string, from: SessionSubmission['state'][], state: SessionSubmission['state'], result: unknown = null, error: string | null = null): boolean {
    return getConnection().prepare(`UPDATE session_submissions SET state=?, result=COALESCE(?,result), error=?, updated_at=? WHERE id=? AND state IN (${from.map(() => '?').join(',')})`)
      .run(state, result === null ? null : JSON.stringify(result), error, new Date().toISOString(), id, ...from).changes > 0;
  },
  recover() {
    getConnection().prepare("UPDATE session_submissions SET state='interrupted', error='Server restarted during execution; inspect history before resubmitting.', updated_at=? WHERE state IN ('running','waiting-for-input')")
      .run(new Date().toISOString());
  },
  pruneOldReceipts(keep = 2000, maxAgeDays = 30, nowMs = Date.now()): number {
    return idempotencyReceiptsDb.pruneSessionControl(keep, maxAgeDays, nowMs);
  },
  /**
   * Retains the newest `keep` settled submissions that are no longer referenced by
   * `schedule_runs` or `agent_runs`, keeping active work and linked run records intact.
   */
  pruneSettledSubmissions(keep = 2000): number {
    const db = getConnection();
    const limit = Math.max(0, Math.floor(keep));
    const hasScheduleRuns = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schedule_runs'").get(),
    );
    const hasAgentRuns = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_runs'").get(),
    );
    const scheduleGuard = hasScheduleRuns
      ? ' AND NOT EXISTS (SELECT 1 FROM schedule_runs r WHERE r.submission_id = session_submissions.id)'
      : '';
    const agentGuard = hasAgentRuns
      ? ' AND NOT EXISTS (SELECT 1 FROM agent_runs a WHERE a.submission_id = session_submissions.id)'
      : '';
    const eligible = `state NOT IN ('queued','running','waiting-for-input')${scheduleGuard}${agentGuard}`;
    return db
      .prepare(
        `DELETE FROM session_submissions
         WHERE ${eligible}
           AND rowid NOT IN (
             SELECT rowid FROM session_submissions
             WHERE ${eligible}
             ORDER BY updated_at DESC, rowid DESC
             LIMIT ?
           )`,
      )
      .run(limit).changes;
  },
};
