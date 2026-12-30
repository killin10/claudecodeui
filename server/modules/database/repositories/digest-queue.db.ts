import type { RozDigestExclusion } from '../../../../shared/roz.js';
import { getConnection } from '../connection.js';

import { digestReason, digestRuleJoins, excludedThreadIds } from './digest-exclusion.js';
import { sessionExtensionsDb } from './session-extensions.db.js';

const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const entryTime = (alias: '' | 'm.') => `coalesce(nullif(${alias}event_time,0),round(unixepoch(${alias}created_at,'subsec')*1000))`;
const mainTime = entryTime('');
const mainDate = `date(${mainTime}/1000.0,'unixepoch')`;
// Daily rollups lack per-message attribution. Exclude the whole affected UTC day, including any
// prior draft, if either the accepted request or its reply belongs to an excluded Main generation.
const excludedMainDays = `WITH hidden AS MATERIALIZED (
    SELECT r.id,r.revision FROM roz_sessions b JOIN sessions s ON s.session_id=b.session_id
      ${digestRuleJoins('b.owner')} JOIN roz_runs r ON r.roz_session_id=b.id AND r.owner=b.owner
    WHERE b.owner=@owner AND b.task_id IS NULL AND b.thread_id IS NULL AND r.kind='main'
      AND ${digestReason} IS NOT NULL)
  SELECT DISTINCT ${mainDate} FROM roz_timeline_entries
    WHERE owner=@owner AND thread_id IS NULL AND stream_task_id IS NULL AND entry_kind='message'
      AND (id IN (SELECT revision FROM hidden) OR run_id IN (SELECT id FROM hidden))`;
// This projection must never include task events, task streams or native provider history.
const conversation = `FROM roz_timeline_entries WHERE owner=@owner AND stream_task_id IS NULL
  AND subject_task_id IS NULL AND entry_kind='message' AND role IN ('user','assistant')`;
const mainSource = conversation + ` AND thread_id IS NULL AND ${mainDate} NOT IN (${excludedMainDays})`;
const activeChat = `SELECT b.thread_id FROM roz_runs r JOIN roz_sessions b ON b.id=r.roz_session_id AND b.owner=r.owner
  WHERE r.owner=@owner AND r.task_id IS NULL AND r.state='active'`;
const eligible = `s.isArchived=0 AND NOT EXISTS(SELECT 1 FROM roz_sessions a WHERE a.session_id=s.session_id)
  AND (NULLIF(s.provider_session_id,'') IS NOT NULL OR NULLIF(s.jsonl_path,'') IS NOT NULL
    OR EXISTS(SELECT 1 FROM session_messages m WHERE m.session_id=s.session_id)
    OR EXISTS(SELECT 1 FROM superseded_provider_sessions h WHERE h.session_id=s.session_id))
  AND (d.owner IS NULL OR d.owner=@owner)
  AND (s.user_id=@owner OR (s.user_id IS NULL AND s.provider<>'antigravity'
    AND @owner=(SELECT min(id) FROM users WHERE is_active=1 HAVING count(*)=1)))`;
const visible = `FROM sessions s LEFT JOIN session_digests d ON d.session_id=s.session_id ${digestRuleJoins('@owner')} WHERE ${eligible}`;
const source = visible + ` AND ${digestReason} IS NULL`;
const withinWindow = "julianday(s.updated_at)>=julianday('now')-@days";
const CURRENT_DIGEST_VERSION = 2;
const dirty = `(d.source_updated_at IS NULL OR d.source_updated_at<>s.updated_at
  OR (d.digest_version<${CURRENT_DIGEST_VERSION} AND d.status IN ('ready','pending')))`;
const status = `CASE WHEN ${digestReason} IS NOT NULL THEN 'excluded' WHEN d.status IN ('failed','skipped') THEN d.status
  WHEN d.status IS NULL OR d.status='pending' OR ${dirty} THEN 'pending' ELSE 'ready' END`;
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
  excludedMainDays(owner: number) {
    return new Set(getConnection().prepare(excludedMainDays).pluck().all({owner}) as string[]);
  },
  isExcludedMainEntry(owner: number, id: number) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_timeline_entries
      WHERE id=@id AND owner=@owner AND ${mainDate} IN (${excludedMainDays})`).get({owner,id}));
  },
  mainIdle(owner: number, after: number, idleMinutes: number) {
    const latest = getConnection().prepare(`SELECT ${mainTime} AS time ${mainSource} AND id>@after
      AND NOT EXISTS (${activeChat} AND b.thread_id IS NULL)
      ORDER BY id DESC LIMIT 1`).get({owner,after}) as { time:number|null } | undefined;
    return latest?.time != null && latest.time <= Date.now() - idleMinutes * 60000;
  },
  // Keep each branch's idle window and watermark independent, including across session rotation.
  sideChats(owner: number) {
    return getConnection().prepare(`SELECT h.id,h.title,m.id AS latest,${entryTime('m.')} AS time,
        EXISTS (${activeChat} AND b.thread_id=h.id) AS busy
      FROM roz_threads h JOIN roz_timeline_entries m ON m.id=(
        SELECT id ${conversation} AND thread_id=h.id ORDER BY id DESC LIMIT 1)
      WHERE h.owner=@owner AND h.archived_at IS NULL AND h.id NOT IN (${excludedThreadIds})
      ORDER BY m.id`).all({owner}) as {id:string; title:string; latest:number; time:number; busy:number}[];
  },
  mainMessages(owner: number, after: number, threadId: string | null = null) {
    // One lookahead entry distinguishes a finished date from an unfinished slice.
    return getConnection().prepare(`SELECT id,role,body,${mainTime} AS time ${threadId ? conversation + ' AND thread_id=@threadId' : mainSource}
      AND id>@after ORDER BY id LIMIT 101`).all({owner,after,threadId}) as
      {id:number; role:'user'|'assistant'; body:string; time:number}[];
  },
  owners() {
    return getConnection()
      .prepare(
        `SELECT owner FROM roz_profiles JOIN users ON id=owner WHERE is_active AND json_valid(settings)
          AND (json_extract(settings,'$.digest.enabled')=1 OR json_extract(settings,'$.consolidation.enabled')=1)`,
      )
      .all() as { owner: number }[];
  },
  // A secondary cursor prevents losing rows that share a millisecond at the batch boundary.
  increments(owner: number, since: string, afterId: string) {
    return getConnection().prepare(
      `SELECT d.session_id AS id, d.updated_at AS updated, d.summary, d.decisions_json AS decisions, d.topics_json AS topics,
         COALESCE(d.project_path,s.project_path) AS project,
         COALESCE(unixepoch(d.last_activity_at,'subsec'),unixepoch(d.source_updated_at,'subsec'),unixepoch(s.updated_at,'subsec'))*1000 AS activity
       ${source} AND d.status='ready' AND d.owner=@owner
       AND (d.updated_at>@since OR (d.updated_at=@since AND d.session_id>@afterId))
       ORDER BY d.updated_at,d.session_id LIMIT 50`,
    ).all({ owner, since, afterId }) as { id:string; updated:string; project:string|null; activity:number|null; summary:string; decisions:string; topics:string }[];
  },
  candidates(owner: number, days: number, idle: number, after = '', limit = 3, target: string | null = null) {
    const rows = getConnection()
      .prepare(
        `SELECT ${columns} ${source} AND ${status}='pending'
      AND ((@target IS NULL AND julianday(s.updated_at) BETWEEN julianday('now')-@days AND julianday('now')-@idle/1440.0) OR s.session_id=@target)
      AND (d.next_retry_at IS NULL OR julianday(d.next_retry_at)<=julianday('now')) ORDER BY (s.session_id>@after) DESC,s.session_id LIMIT @limit`,
      )
      .all({ owner, days, idle, after, limit, target }) as Candidate[];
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
  recentUpdatedTimestamps(owner: number, sinceIso: string): number[] {
    const timestamps = getConnection()
      .prepare('SELECT updated_at FROM session_digests WHERE owner=? AND updated_at>?')
      .pluck().all(owner, sinceIso) as string[];
    return timestamps.map(value => Date.parse(value));
  },
  counts(owner: number, days: number, idle: number) {
    return getConnection().prepare(`SELECT count(*) FILTER(WHERE state='ready') AS readyCount,
      count(*) FILTER(WHERE state='pending') AS pendingCount, count(*) FILTER(WHERE state='failed') AS failedCount,
      count(*) FILTER(WHERE state='skipped') AS skippedCount, count(*) FILTER(WHERE state='excluded') AS excludedCount,
      count(*) FILTER(WHERE state='pending' AND julianday(updated)>julianday('now')-@idle/1440.0) AS coolingCount,
      count(*) FILTER(WHERE state='pending' AND julianday(retry)>julianday('now')) AS retryingCount
      FROM (SELECT ${status} AS state,s.updated_at AS updated,d.next_retry_at AS retry ${visible} AND ${withinWindow})`)
      .get({owner,days,idle}) as Record<'readyCount'|'pendingCount'|'failedCount'|'skippedCount'|'excludedCount'|'coolingCount'|'retryingCount',number>;
  },
  items(owner: number, days: number, filter: string, limit: number) {
    return getConnection().prepare(`SELECT ${columns},${status} AS state,${digestReason} AS reason,e.digest_excluded AS flag,d.model_used AS modelUsed,
      COALESCE(d.source_msg_count,0) AS sourceMsgCount,d.next_retry_at AS nextRetryAt,d.last_error AS lastError,d.updated_at AS updatedAt
      ${visible} AND ${withinWindow} AND (@filter='all' OR ${status}=@filter)
      ORDER BY julianday(s.updated_at) DESC,s.session_id LIMIT @limit`).all({owner,days,filter,limit}) as
      Array<Candidate & {state:string;reason:RozDigestExclusion['reason'];flag:number|null;modelUsed:string|null;sourceMsgCount:number;nextRetryAt:string|null;lastError:string|null;updatedAt:string|null}>;
  },
  exclusion(owner: number, id: string): RozDigestExclusion | undefined {
    const row = getConnection().prepare(`SELECT ${digestReason} AS reason,e.digest_excluded AS flag
      ${visible} AND s.session_id=@id`).get({owner,id}) as {reason:RozDigestExclusion['reason'];flag:number|null} | undefined;
    if (row) return {excluded:row.reason !== null, override:row.flag === null ? null : Boolean(row.flag), reason:row.reason};
  },
  control(owner: number, id: string, action: 'rerun' | boolean | null) {
    const db = getConnection();
    return db.transaction(() => {
      const before = this.exclusion(owner,id);
      if (!before) return 'missing';
      if (action === 'rerun') {
        if (before.excluded) return 'excluded';
        db.prepare('DELETE FROM session_digests WHERE session_id=? AND owner=?').run(id,owner);
        return before;
      }
      sessionExtensionsDb.setDigestExcluded(id,action);
      const after = this.exclusion(owner,id)!;
      if (before.excluded && !after.excluded) {
        db.prepare(`UPDATE session_digests SET status='pending',next_retry_at=NULL,retry_count=0,last_error=NULL
          WHERE session_id=? AND owner=? AND NOT (status='ready' AND digest_version>=?
            AND source_updated_at IS (SELECT updated_at FROM sessions WHERE session_id=?))`).run(id,owner,CURRENT_DIGEST_VERSION,id);
      }
      return after;
    })();
  },
  hot(owner: number, input: { since?: string; until?: string; projectPath?: string }, days: number) {
    return getConnection()
      .prepare(
        `SELECT s.session_id AS sessionId,COALESCE(s.custom_name,s.session_id) AS title,s.provider,s.project_path AS projectPath,s.updated_at AS updatedAt
      ${source} AND ${status}='pending' AND ${withinWindow}
      AND (@project IS NULL OR s.project_path=@project) AND (@since IS NULL OR julianday(s.updated_at)>=julianday(@since))
      AND (@until IS NULL OR julianday(s.updated_at)<=julianday(@until)) ORDER BY julianday(s.updated_at) DESC LIMIT 10`,
      )
      .all({ owner, days, project: input.projectPath ?? null, since: input.since ?? null, until: input.until ?? null }) as Array<{ sessionId: string; title: string }>;
  },
};
