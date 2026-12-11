import { getConnection } from '../connection.js';

import { ownerVisibilityFilter } from './session-visibility.js';

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const eligible = `s.isArchived=0 AND NOT EXISTS(SELECT 1 FROM agent_sessions a WHERE a.session_id=s.session_id)
  AND COALESCE(d.excluded,0)=0 AND (d.owner IS NULL OR d.owner=@owner)
  AND (s.user_id=@owner OR (s.user_id IS NULL AND s.provider<>'antigravity'
    AND @owner=(SELECT min(id) FROM users WHERE is_active=1 HAVING count(*)=1)))`;
const source = `FROM sessions s LEFT JOIN session_digests d ON d.session_id=s.session_id WHERE ${eligible}`;
const CURRENT_DIGEST_VERSION = 2;
const dirty = `(d.source_updated_at IS NULL OR d.source_updated_at<>s.updated_at
  OR (d.digest_version<${CURRENT_DIGEST_VERSION} AND d.status IN ('ready','pending')))`;
type Candidate = {
  id: string;
  title: string;
  provider: string;
  project: string | null;
  updated: string;
  time: number;
  cursor: number;
  savedCursor: string | null;
  version: number;
  completedAt: string | null;
  users: number;
  chars: number;
  changes: number;
  retry: number;
  summary: string;
  topics: string;
  decisions: string;
  artifacts: string;
  openItems: string;
};
const columns = `s.session_id AS id,COALESCE(s.custom_name,s.session_id) AS title,s.provider,s.project_path AS project,s.updated_at AS updated,
  unixepoch(s.updated_at,'subsec')*1000 AS time,d.source_updated_at AS completedAt,CAST(COALESCE(d.last_cursor_value,'0') AS INTEGER) AS cursor,d.last_cursor_value AS savedCursor,COALESCE(d.digest_version,0) AS version,
  COALESCE(d.source_user_count,0) AS users,COALESCE(d.source_text_chars,0) AS chars,COALESCE(d.source_has_changes,0) AS changes,
  COALESCE(d.retry_count,0) AS retry,d.summary,d.topics_json AS topics,d.decisions_json AS decisions,d.artifacts_json AS artifacts,d.open_items_json AS openItems`;
type Digest = {
  summary: string;
  topics: string[];
  decisions: string[];
  artifacts: string[];
  openItems: string[];
};

/** Persistence for serial digest sweeps. Conditional writes never revive removed, rebound or excluded sessions. */
export const digestQueueDb = {
  owners() {
    return getConnection()
      .prepare(
        `SELECT owner FROM agent_assistants JOIN users ON id=owner WHERE is_active AND json_valid(settings) AND json_extract(settings,'$.digest.enabled')=1`,
      )
      .all() as { owner: number }[];
  },
  candidates(owner: number, days: number, idle: number, after = '', limit = 3) {
    const rows = getConnection()
      .prepare(
        `SELECT ${columns} ${source} AND ${dirty} AND COALESCE(d.status,'pending')<>'failed'
      AND julianday(s.updated_at) BETWEEN julianday('now')-@days AND julianday('now')-@idle/1440.0
      AND (d.next_retry_at IS NULL OR julianday(d.next_retry_at)<=julianday('now')) ORDER BY (s.session_id>@after) DESC,s.session_id LIMIT @limit`,
      )
      .all({ owner, days, idle, after, limit }) as Candidate[];
    // Re-read the transcript on format upgrades; rolling up from the old end cursor would just copy v1.
    return rows.map((c) => {
      if (c.version >= CURRENT_DIGEST_VERSION) return c;
      return {
        ...c, cursor: 0, completedAt: null, users: 0, chars: 0, changes: 0,
        summary: '', topics: '[]', decisions: '[]', artifacts: '[]', openItems: '[]',
      };
    });
  },
  current(owner: number, c: Candidate) {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 ${source} AND s.session_id=@id AND s.updated_at=@updated AND COALESCE(d.digest_version,0)=@version AND d.last_cursor_value IS @savedCursor`,
        )
        .get({ owner, id: c.id, updated: c.updated, version: c.version, savedCursor: c.savedCursor }),
    );
  },
  save(
    owner: number,
    c: Candidate,
    out: Digest,
    progress: { cursor: number; complete: boolean; users: number; chars: number; changes: boolean },
    model: string,
  ) {
    if (!this.current(owner, c)) return;
    getConnection()
      .prepare(
        `INSERT INTO session_digests(session_id,owner,provider,project_path,title,source_updated_at,last_cursor_kind,last_cursor_value,source_msg_count,digest_version,source_user_count,source_text_chars,source_has_changes,
      summary,topics_json,decisions_json,artifacts_json,open_items_json,status,model_used,last_activity_at)
      VALUES(@id,@owner,@provider,@project,@title,@source,'message_index',@cursor,@cursor,@version,@users,@chars,@changes,@summary,@topics,@decisions,@artifacts,@openItems,@status,@model,@activity)
      ON CONFLICT(session_id) DO UPDATE SET provider=excluded.provider,project_path=excluded.project_path,title=excluded.title,source_updated_at=excluded.source_updated_at,
      last_cursor_kind='message_index',last_cursor_value=excluded.last_cursor_value,source_msg_count=excluded.source_msg_count,digest_version=excluded.digest_version,
      source_user_count=excluded.source_user_count,source_text_chars=excluded.source_text_chars,source_has_changes=excluded.source_has_changes,
      summary=excluded.summary,topics_json=excluded.topics_json,decisions_json=excluded.decisions_json,artifacts_json=excluded.artifacts_json,open_items_json=excluded.open_items_json,
      status=excluded.status,model_used=excluded.model_used,last_activity_at=excluded.last_activity_at,retry_count=0,next_retry_at=NULL,last_error=NULL,updated_at=${now}`,
      )
      .run({
        id: c.id,
        owner,
        provider: c.provider,
        project: c.project,
        title: c.title,
        source: progress.complete ? c.updated : null,
        cursor: progress.cursor,
        version: CURRENT_DIGEST_VERSION,
        status: progress.complete ? 'ready' : 'pending',
        users: c.users + progress.users,
        chars: c.chars + progress.chars,
        changes: Number(Boolean(c.changes) || progress.changes),
        summary: out.summary,
        topics: JSON.stringify(out.topics),
        decisions: JSON.stringify(out.decisions),
        artifacts: JSON.stringify(out.artifacts),
        openItems: JSON.stringify(out.openItems),
        model,
        activity: new Date(c.time).toISOString(),
      });
    if (!progress.complete) {
      return getConnection().prepare(`SELECT ${columns} ${source} AND s.session_id=@id`)
        .get({ owner, id: c.id }) as Candidate | undefined;
    }
  },
  fail(owner: number, c: Candidate, error: string) {
    if (!this.current(owner, c)) return;
    const retry = c.retry + 1;
    const delay = [5, 20, 60][retry - 1];
    getConnection()
      .prepare(
        `INSERT INTO session_digests(session_id,owner,status,retry_count,next_retry_at,last_error) VALUES(?,?,?,?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET status=excluded.status,retry_count=excluded.retry_count,next_retry_at=excluded.next_retry_at,last_error=excluded.last_error,updated_at=${now}`,
      )
      .run(
        c.id,
        owner,
        delay ? 'pending' : 'failed',
        retry,
        delay ? new Date(Date.now() + delay * 60000).toISOString() : null,
        error,
      );
  },
  retry(owner: number) {
    getConnection()
      .prepare(
        "UPDATE session_digests SET status='pending',next_retry_at=NULL,retry_count=0 WHERE owner=? AND status='failed'",
      )
      .run(owner);
  },
  hourly(owner: number) {
    return (
      getConnection()
        .prepare('SELECT count(*) AS n FROM digest_attempts WHERE owner=? AND attempted_at>?')
        .get(owner, Date.now() - 3600000) as { n: number }
    ).n;
  },
  reserve(owner: number, limit: number) {
    return getConnection()
      .transaction(() => {
        getConnection()
          .prepare('DELETE FROM digest_attempts WHERE attempted_at<=?')
          .run(Date.now() - 3600000);
        if (this.hourly(owner) >= limit) return false;
        getConnection().prepare('INSERT INTO digest_attempts VALUES(?,?)').run(owner, Date.now());
        return true;
      })
      .immediate();
  },
  recordSweep(owner: number, error: string | null) {
    getConnection()
      .prepare(
        `INSERT INTO digest_sweeps(owner,last_run_at,last_error) VALUES(?,${now},?)
      ON CONFLICT(owner) DO UPDATE SET last_run_at=excluded.last_run_at,last_error=excluded.last_error`,
      )
      .run(owner, error);
  },
  lastSweep(owner: number) {
    return getConnection()
      .prepare('SELECT last_run_at AS lastRunAt,last_error AS lastError FROM digest_sweeps WHERE owner=?')
      .get(owner) as { lastRunAt: string; lastError: string | null } | undefined;
  },
  counts(owner: number, days: number) {
    return getConnection()
      .prepare(
        `SELECT count(*) FILTER(WHERE d.status='ready' AND NOT ${dirty}) AS readyCount,
      count(*) FILTER(WHERE ${dirty} AND COALESCE(d.status,'pending') NOT IN ('failed','skipped') AND julianday(s.updated_at)>=julianday('now')-@days) AS pendingCount,
      count(*) FILTER(WHERE d.status='failed') AS failedCount,count(*) FILTER(WHERE d.status='skipped') AS skippedCount ${source}`,
      )
      .get({ owner, days }) as Record<'readyCount' | 'pendingCount' | 'failedCount' | 'skippedCount', number>;
  },
  hot(owner: number, input: { since?: string; until?: string; projectPath?: string }, days: number) {
    const visible = ownerVisibilityFilter(owner, { alias: 's', excludeAssistantSessions: true });
    return getConnection()
      .prepare(
        `SELECT s.session_id AS sessionId,COALESCE(s.custom_name,s.session_id) AS title,s.provider,s.project_path AS projectPath,s.updated_at AS updatedAt
      FROM sessions s LEFT JOIN session_digests d ON d.session_id=s.session_id AND d.owner=? WHERE s.isArchived=0 ${visible.clause}
      AND COALESCE(d.excluded,0)=0 AND ${dirty} AND julianday(s.updated_at)>=julianday('now')-?
      AND (? IS NULL OR s.project_path=?) AND (? IS NULL OR julianday(s.updated_at)>=julianday(?)) AND (? IS NULL OR julianday(s.updated_at)<=julianday(?))
      ORDER BY julianday(s.updated_at) DESC LIMIT 10`,
      )
      .all(
        owner,
        ...visible.params,
        days,
        input.projectPath ?? null,
        input.projectPath ?? null,
        input.since ?? null,
        input.since ?? null,
        input.until ?? null,
        input.until ?? null,
      ) as Array<{ sessionId: string; title: string }>;
  },
};
