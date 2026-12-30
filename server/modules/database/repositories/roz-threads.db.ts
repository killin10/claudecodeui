import { getConnection } from '@/modules/database/connection.js';
import { AppError } from '@/shared/index.js';

import type { RozExecution, RozPresence, RozThread, RozThreadSource } from '../../../../shared/roz.js';

import { digestTaskEligible, excludedThreadIds } from './digest-exclusion.js';

// Legacy archives may contain a delivery without event metadata. Fail closed when task input is off.
const visibleDigest = `AND id NOT IN (${excludedThreadIds})
  AND NOT EXISTS (SELECT 1 FROM roz_profiles cfg JOIN roz_timeline_entries m ON m.owner=cfg.owner
    WHERE cfg.owner=@owner AND json_extract(cfg.settings,'$.digest.includeTaskSessions')=0
      AND m.thread_id=roz_threads.id AND m.entry_kind='task_event' AND m.role='delivery')`;

const columns = `h.id,h.title,h.auto_title AS autoTitle,h.source_kind AS kind,h.source_ref AS ref,
  h.followup_id AS followupId,f.version AS followupVersion,h.version,
  h.created_at AS createdAt,h.updated_at AS updatedAt,h.archived_at AS archivedAt`;
const from = `FROM roz_threads h LEFT JOIN roz_followups f ON f.id=h.followup_id AND f.owner=h.owner`;
type Row = Omit<RozThread, 'source'> & RozThreadSource;

function decode({ autoTitle, kind, ref, ...row }: Row): RozThread {
  return { ...row, autoTitle: Boolean(autoTitle), source: kind ? { kind, ref } : null };
}

function thread(owner: number, id: string) {
  const row = getConnection().prepare(`SELECT ${columns} ${from} WHERE h.owner=? AND h.id=?`).get(owner, id) as
    | Row
    | undefined;
  if (!row) throw new AppError('Side Chat not found', { statusCode: 404 });
  return decode(row);
}

function writable(owner: number, id: string | null, version?: number) {
  if (id === null) return;
  const row = thread(owner, id);
  if (row.archivedAt || (version !== undefined && row.version !== version))
    throw new AppError('Side Chat changed or archived', { statusCode: 409, details: { threadId: id } });
  return row;
}

// Never coalesce a missing or mis-owned task into the legitimate NULL Main origin.
function taskOrigin(owner: number, task: string) {
  const id = getConnection()
    .prepare('SELECT origin_thread_id FROM roz_tasks WHERE owner=? AND id=? AND deletion<>2')
    .pluck()
    .get(owner, task) as string | null | undefined;
  if (id === undefined) {
    console.error('[Roz] Missing event origin', { owner, task });
    throw new AppError('Unknown task origin', { statusCode: 404 });
  }
  writable(owner, id);
  return id;
}

function bindingThread(owner: number, binding: string) {
  const id = getConnection()
    .prepare('SELECT thread_id FROM roz_sessions WHERE owner=? AND id=? AND task_id IS NULL')
    .pluck()
    .get(owner, binding) as string | null | undefined;
  if (id === undefined) throw new AppError('Unknown interaction binding', { statusCode: 404 });
  return id;
}

/** Roz services use this facade for owner-checked provenance, archive fences and list projections. */
export const rozThreadsDb = {
  thread,
  writable,
  taskOrigin,
  bindingThread,

  creationOrigin(owner: number, runId: string) {
    const row = getConnection()
      .prepare(
        `SELECT b.thread_id AS id,r.input FROM roz_runs r JOIN roz_sessions b
      ON b.owner=r.owner AND r.roz_session_id=b.id AND b.task_id IS NULL AND b.is_current=1
      WHERE b.session_id IS r.session_id AND r.owner=? AND r.id=? AND r.kind='main' AND r.task_id IS NULL AND r.state='active'
        AND r.trigger_id IS NULL AND r.scheduled_for IS NULL`,
      )
      .get(owner, runId) as { id: string | null; input: string } | undefined;
    if (row === undefined) throw new AppError('Inactive Roz turn', { statusCode: 409 });
    writable(owner, row.id);
    return row;
  },

  listThreads(owner: number, archived: boolean, limit: number, offset: number) {
    return (
      getConnection()
        .prepare(
          `SELECT ${columns} ${from}
      WHERE h.owner=? AND h.archived_at IS ${archived ? 'NOT' : ''} NULL
      ORDER BY h.updated_at DESC,h.id LIMIT ? OFFSET ?`,
        )
        .all(owner, limit, offset) as Row[]
    ).map(decode);
  },

  bySource(owner: number, source: RozThreadSource | null, followupId: number | null) {
    return getConnection()
      .prepare(
        `SELECT id FROM roz_threads WHERE owner=? AND
      ((source_kind=? AND source_ref=?) OR followup_id=?)`,
      )
      .pluck()
      .get(owner, source?.kind ?? null, source?.ref ?? null, followupId) as string | undefined;
  },

  addThread(
    owner: number,
    id: string,
    title: string,
    auto: boolean,
    source: RozThreadSource | null,
    followupId: number | null,
  ) {
    const now = Date.now();
    getConnection()
      .prepare(
        `INSERT INTO roz_threads
      (id,owner,title,auto_title,source_kind,source_ref,followup_id,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(id, owner, title, Number(auto), source?.kind ?? null, source?.ref ?? null, followupId, now, now);
  },

  linkThread(owner: number, id: string, followup: number) {
    writable(owner, id);
    if (
      !getConnection()
        .prepare(
          `UPDATE roz_threads SET followup_id=?,version=version+1 WHERE owner=? AND id=?
      AND followup_id IS NULL AND EXISTS(SELECT 1 FROM roz_followups WHERE owner=? AND id=?)`,
        )
        .run(followup, owner, id, owner, followup).changes
    )
      throw new AppError('Follow-up changed', { statusCode: 409 });
  },

  touchThread(owner: number, id: string, title?: string, automatic = false) {
    const row = writable(owner, id)!;
    if (title && (!automatic || row.autoTitle)) {
      getConnection()
        .prepare(`UPDATE roz_threads SET title=?,auto_title=0,version=version+1,updated_at=? WHERE owner=? AND id=?`)
        .run(title, Date.now(), owner, id);
    } else
      getConnection().prepare('UPDATE roz_threads SET updated_at=? WHERE owner=? AND id=?').run(Date.now(), owner, id);
  },

  // Use live task state, not historical questions or the first page of the task list.
  needsInput(owner: number) {
    return getConnection().prepare(`SELECT t.id AS taskId, m.id AS eventId,
      CASE WHEN m.id IS NULL THEN t.origin_thread_id ELSE m.thread_id END AS threadId,
      CASE WHEN t.status<>'waiting' THEN 'issue'
        WHEN t.approval=1 AND CASE WHEN json_valid(i.payload_json)
          THEN json_extract(i.payload_json,'$.form.purpose')='draft' END THEN 'draft'
        ELSE 'question' END AS kind
      FROM roz_tasks t LEFT JOIN roz_interactions i ON i.rowid=(
        SELECT q.rowid FROM roz_interactions q WHERE q.task_id=t.id AND q.owner=t.owner AND q.status='pending'
        ORDER BY q.rowid DESC LIMIT 1)
      LEFT JOIN roz_timeline_entries m ON m.owner=t.owner AND m.subject_task_id=t.id AND m.id=CASE
        WHEN t.status='waiting' THEN i.timeline_entry_id ELSE (
          SELECT MAX(e.id) FROM roz_timeline_entries e WHERE e.owner=t.owner AND e.subject_task_id=t.id
          AND e.entry_kind='task_event' AND e.role='issue') END
      WHERE t.owner=? AND t.deletion=0 AND (t.status IN ('failed','interrupted') OR (t.status='waiting' AND i.id IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM roz_threads h WHERE h.owner=t.owner AND h.id=t.origin_thread_id AND h.archived_at IS NOT NULL)
      ORDER BY t.updated DESC,t.id`).all(owner) as NonNullable<RozPresence['needsInput']>;
  },

  threadPresence(owner: number) {
    return getConnection()
      .prepare(
        `SELECT h.id AS threadId,h.version,
      COALESCE((SELECT MAX(m.id) FROM roz_timeline_entries m WHERE m.owner=h.owner AND m.thread_id=h.id
        AND m.stream_task_id IS NULL AND (m.entry_kind='task_event' OR (m.role='assistant' AND m.subject_task_id IS NULL))),0) AS latestId,
      (SELECT count(*) FROM roz_tasks t JOIN roz_interactions i ON i.owner=t.owner AND i.task_id=t.id
        WHERE t.owner=h.owner AND t.origin_thread_id=h.id AND t.deletion=0 AND i.status='pending'
        AND t.status NOT IN ('completed','stopping','stopped')) AS pending,
      (SELECT count(*) FROM roz_tasks t WHERE t.owner=h.owner AND t.origin_thread_id=h.id
        AND t.deletion=0 AND t.status IN ('queued','running')) AS running
      FROM roz_threads h WHERE h.owner=? AND h.archived_at IS NULL`,
      )
      .all(owner) as RozPresence['threads'];
  },

  eventThread(owner: number, event: number) {
    return getConnection()
      .prepare(`SELECT thread_id FROM roz_timeline_entries WHERE owner=? AND id=? AND stream_task_id IS NULL`)
      .pluck()
      .get(owner, event) as string | null | undefined;
  },

  archiveBlockers(owner: number, id: string) {
    return getConnection()
      .prepare(
        `SELECT t.id AS taskId,i.timeline_entry_id AS eventId FROM roz_tasks t
      LEFT JOIN roz_interactions i ON i.task_id=t.id AND i.owner=t.owner AND i.status='pending'
      WHERE t.owner=@owner AND t.origin_thread_id=@id AND t.deletion<>2 AND
      (t.deletion=1 OR t.status NOT IN ('completed','stopped') OR i.id IS NOT NULL
       OR EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.enabled=1)
       OR CASE WHEN json_valid(t.worktree) THEN json_extract(t.worktree,'$.state')='removing' END)
      UNION SELECT b.task_id,NULL FROM roz_sessions b LEFT JOIN roz_tasks t ON t.id=b.task_id AND t.owner=b.owner
      WHERE b.owner=@owner AND (b.thread_id=@id OR t.origin_thread_id=@id) AND (
        EXISTS(SELECT 1 FROM roz_runs r WHERE r.roz_session_id=b.id AND r.state IN ('queued','active'))
        OR EXISTS(SELECT 1 FROM session_submissions s WHERE s.session_id=b.session_id AND s.state IN ('queued','running','waiting-for-input'))
        OR EXISTS(SELECT 1 FROM session_drafts d WHERE d.draft_scope=b.session_id AND d.queued_message IS NOT NULL)
        OR EXISTS(SELECT 1 FROM scheduled_messages m WHERE m.session_id=b.session_id AND m.status='pending')
        OR EXISTS(SELECT 1 FROM sessions s WHERE s.session_id=b.session_id AND s.resume_after_restart=1))`,
      )
      .all({ owner, id }) as { taskId: string | null; eventId: number | null }[];
  },

  threadSessions(owner: number, id: string) {
    return getConnection()
      .prepare(
        `SELECT b.session_id AS session,b.provider FROM roz_sessions b
      LEFT JOIN roz_tasks t ON t.id=b.task_id AND t.owner=b.owner
      WHERE b.owner=? AND (b.thread_id=? OR t.origin_thread_id=?) AND b.session_id IS NOT NULL`,
      )
      .all(owner, id, id) as { session: string; provider: RozExecution['provider'] }[];
  },

  archiveThread(owner: number, id: string, archivedAt: number | null, digest: string | null) {
    const db = getConnection();
    db.prepare(
      `UPDATE roz_threads SET archived_at=?,updated_at=?,version=version+1,digest_json=?
      WHERE owner=? AND id=?`,
    ).run(archivedAt, Date.now(), digest, owner, id);
    if (archivedAt) {
      db.prepare(
        `UPDATE sessions SET isArchived=1 WHERE session_id IN
        (SELECT session_id FROM roz_sessions WHERE owner=? AND thread_id=?)`,
      ).run(owner, id);
      db.prepare('UPDATE roz_sessions SET is_current=0 WHERE owner=? AND thread_id=?').run(owner, id);
    }
  },

  // Use bounded projections. Excluded task/session sources never contribute text or labels.
  threadConclusion(owner: number, id: string, includeTasks: boolean) {
    const db = getConnection();
    const through = db
      .prepare(
        `SELECT COALESCE(MAX(id),0) FROM roz_timeline_entries
      WHERE owner=? AND thread_id=? AND stream_task_id IS NULL`,
      )
      .pluck()
      .get(owner, id) as number;
    const excluded = db.prepare(`SELECT @id IN (${excludedThreadIds})`).pluck().get({id});
    const deliveries = includeTasks && !excluded ? db.prepare(`
      SELECT e.id AS eventId,t.id AS taskId,e.body FROM roz_timeline_entries e
      JOIN roz_tasks t ON t.id=e.subject_task_id AND t.owner=e.owner AND t.origin_thread_id=e.thread_id
      WHERE e.owner=@owner AND e.thread_id=@id AND e.stream_task_id IS NULL AND e.entry_kind='task_event'
        AND e.role='delivery' AND t.status='completed' AND ${digestTaskEligible}
      ORDER BY e.id DESC
    `).all({owner,id}) as {eventId:number; taskId:string; body:string}[] : [];
    const artifacts = deliveries.length ? db.prepare(`
      SELECT a.id,a.title FROM roz_artifacts a JOIN roz_tasks t ON t.id=a.task_id
      JOIN roz_timeline_entries m ON m.id=a.timeline_entry_id AND m.subject_task_id=t.id
      WHERE t.owner=? AND t.origin_thread_id=? AND m.id IN (SELECT value FROM json_each(?))
      ORDER BY m.id DESC,a.version DESC LIMIT 10
    `).all(owner,id,JSON.stringify(deliveries.map(d=>d.eventId))) as {id:string; title:string}[] : [];
    // Pair settled assistant text with the actual accepted user turn, not a nearby task card.
    const replies = excluded ? [] : db.prepare(`
      SELECT m.id,m.body,u.body AS request FROM roz_timeline_entries m
      JOIN roz_runs r ON r.id=m.run_id AND r.owner=m.owner AND r.kind='main' AND r.state='succeeded'
      JOIN roz_sessions b ON b.id=r.roz_session_id AND b.thread_id=m.thread_id AND b.owner=m.owner
      JOIN roz_timeline_entries u ON u.id=r.revision AND u.owner=m.owner AND u.thread_id=m.thread_id AND u.role='user'
      WHERE m.owner=@owner AND m.thread_id=@id AND m.stream_task_id IS NULL AND m.entry_kind='message'
        AND m.role='assistant' AND trim(m.body)<>''
      ORDER BY m.id DESC LIMIT 50
    `).all({owner,id}) as {id:number; body:string; request:string}[];
    const skipped = !!excluded || (!deliveries.length && !replies.length && !!db.prepare(`
      SELECT 1 FROM roz_timeline_entries WHERE owner=? AND thread_id=? AND stream_task_id IS NULL
        AND role IN ('delivery','assistant') AND body<>''
    `).get(owner,id));
    return {through,deliveries,artifacts,replies,skipped};
  },

  // The active row survives foreground output until the worker observes host quiescence.
  checkSideSlot(owner: number, id: string, task: boolean, runId = '') {
    writable(owner, id);
    const busy = getConnection()
      .prepare(
        `SELECT r.owner,COALESCE(b.thread_id,t.origin_thread_id) AS threadId
      FROM roz_runs r JOIN roz_sessions b ON b.id=r.roz_session_id LEFT JOIN roz_tasks t ON t.id=r.task_id
      WHERE r.state='active' AND (r.task_id IS NOT NULL)=? AND COALESCE(b.thread_id,t.origin_thread_id) IS NOT NULL
        AND r.id<>? ORDER BY r.seq LIMIT 1 OFFSET ?`,
      )
      .get(Number(task), runId, Number(task)) as { owner: number; threadId: string } | undefined;
    if (busy)
      throw new AppError('Side Chat execution slot busy', {
        statusCode: 409,
        code: 'SIDE_BUSY',
        details: busy.owner === owner ? { threadId: busy.threadId, url: '/roz?thread=' + busy.threadId } : undefined,
      });
  },

  checkDispatch(owner: number, session: string, submission: string) {
    const row = getConnection()
      .prepare(
        `SELECT r.id,r.task_id AS task,COALESCE(b.thread_id,t.origin_thread_id) AS thread,
      b.is_current AS current,r.trigger_id AS triggerId,r.scheduled_for AS scheduled
      FROM roz_runs r JOIN roz_sessions b ON b.id=r.roz_session_id AND b.owner=r.owner AND b.task_id IS r.task_id
        AND b.session_id=r.session_id LEFT JOIN roz_tasks t ON t.id=r.task_id AND t.owner=r.owner
      WHERE r.owner=? AND r.session_id=? AND r.submission_id=? AND r.state='active'`,
      )
      .get(owner, session, submission) as
      | {
          id: string;
          task: string | null;
          thread: string | null;
          current: number;
          triggerId: string | null;
          scheduled: string | null;
        }
      | undefined;
    if (!row) throw new AppError('Invalid Roz binding', { statusCode: 409 });
    if (row.thread) {
      if (!row.current || row.triggerId || row.scheduled)
        throw new AppError('Invalid Side Chat dispatch', { statusCode: 409 });
      this.checkSideSlot(owner, row.thread, !!row.task, row.id);
    }
  },

  quarantineSideTriggers() {
    const count = getConnection()
      .prepare(
        `UPDATE roz_triggers SET enabled=0,last_error='Side Chat cannot schedule tasks'
      WHERE enabled=1 AND task_id IN (SELECT id FROM roz_tasks WHERE origin_thread_id IS NOT NULL)`,
      )
      .run().changes;
    if (count) console.error('[Roz] Disabled invalid Side Chat triggers', { count });
  },

  // Filter before pagination. Use only the frozen, exclusion-aware archive, never live thread text.
  threadDigestIncrements(owner: number, since: number, afterId: string) {
    return getConnection().prepare(`
      SELECT id, archived_at AS archivedAt, json_extract(digest_json,'$.title') AS title,
        CASE WHEN json_type(digest_json,'$.deliveries') IS NULL THEN json_extract(digest_json,'$.summary')
          ELSE json_extract(digest_json,'$.decision') END AS summary,
        json_extract(digest_json,'$.conclusionLink') AS link
      FROM roz_threads WHERE owner=@owner AND archived_at IS NOT NULL AND (archived_at,id)>(@since,@afterId) ${visibleDigest}
        AND CASE WHEN json_valid(digest_json) THEN
          json_extract(digest_json,'$.status')='basic' AND json_type(digest_json,'$.title')='text'
          AND json_type(digest_json,'$.summary')='text'
          AND trim(summary,char(9,10,13,32)) NOT IN ('','未形成结论')
          AND NOT EXISTS (SELECT 1 FROM roz_timeline_entries m WHERE m.owner=@owner AND m.thread_id=roz_threads.id
            AND m.role='delivery' AND m.entry_kind='task_event' AND substr(m.body,1,1500)=summary)
        END
      ORDER BY archived_at,id LIMIT 50
    `).all({owner,since,afterId}) as { id:string; archivedAt:number; title:string; summary:string; link:string|null }[];
  },

  threadDigestRows(owner: number, id?: string, view: 'history' | 'detail' = 'history') {
    const visible = view === 'detail' ? '' : visibleDigest;
    return getConnection()
      .prepare(
        `SELECT id,digest_json AS digest FROM roz_threads
      WHERE owner=@owner AND archived_at IS NOT NULL AND (@id IS NULL OR id=@id) ${visible}`,
      )
      .all({ owner, id: id ?? null }) as { id: string; digest: string }[];
  },
};
