import { getConnection } from '@/modules/database/connection.js';

import type { FollowupAnchor } from '../../../../shared/roz.js';

type Row = {
  id: number;
  version: number;
  title: string;
  point: string;
  source_excerpt: string | null;
  anchor_kind: FollowupAnchor['kind'];
  anchor_ref: string;
  updated_at: number;
  snoozed_until: number | null;
  closed_at: number | null;
  available: number;
  taskId: string | null;
  threadId: string | null;
};

// Shared workspace visibility is insufficient: require the exact app ID and an explicit owner.
// A Roz binding must also belong to that owner and must not reference a removed task.
const validSession = `NOT EXISTS (
  SELECT 1 FROM roz_sessions b LEFT JOIN roz_tasks t ON t.id=b.task_id AND t.owner=b.owner AND t.deletion=0
  WHERE b.session_id=s.session_id AND (b.owner<>s.user_id OR (b.task_id IS NOT NULL AND t.id IS NULL))
)`;

// Historical task events survive deletion. A surviving id alone is not evidence of access.
const sources = `FROM roz_timeline_entries e
  LEFT JOIN roz_tasks t ON t.id=e.subject_task_id AND t.owner=e.owner AND t.deletion=0
  WHERE e.owner=@owner AND e.stream_task_id IS NULL AND e.body<>''
    AND ((@kind='main_message' AND e.entry_kind='message' AND e.role IN ('user','assistant') AND e.subject_task_id IS NULL)
      OR (@kind='task_delivery' AND e.entry_kind='task_event' AND e.role='delivery' AND t.id IS NOT NULL))`;

/** The Roz facade uses these owner-scoped queries inside its existing command transactions. */
export const rozFollowupsDb = {
  followupRows(owner: number, selector?: FollowupAnchor | number): Row[] {
    // The panel only sees live rows. Exact lookups also see closed sources retained by Side Chats.
    const [filter, ...args] = typeof selector === 'number'
      ? ['f.id=?', selector]
      : selector ? ['f.anchor_kind=? AND f.anchor_ref=?', selector.kind, selector.ref] : ['f.closed_at IS NULL'];
    return getConnection()
      .prepare(
        `SELECT f.*, COALESCE(e.thread_id,t.origin_thread_id,
          CASE WHEN f.anchor_kind='side_chat' THEN f.anchor_ref END,
          (SELECT COALESCE(b.thread_id,p.origin_thread_id) FROM roz_sessions b
            LEFT JOIN roz_tasks p ON p.id=b.task_id AND p.owner=b.owner
            WHERE b.owner=f.owner AND b.session_id=s.session_id)) AS threadId, COALESCE(e.subject_task_id,t.id) AS taskId,
        (e.id IS NOT NULL OR t.id IS NOT NULL OR s.session_id IS NOT NULL OR
          (f.anchor_kind='side_chat' AND EXISTS(SELECT 1 FROM roz_threads h WHERE h.owner=f.owner AND h.id=f.anchor_ref))) AS available
      FROM roz_followups f LEFT JOIN roz_timeline_entries e ON e.owner=f.owner
      AND e.id=CAST(f.anchor_ref AS INTEGER) AND e.stream_task_id IS NULL AND e.body<>''
      AND ((f.anchor_kind='main_message' AND e.entry_kind='message' AND e.role IN ('user','assistant') AND e.subject_task_id IS NULL)
        OR (f.anchor_kind='task_delivery' AND e.entry_kind='task_event' AND e.role='delivery' AND EXISTS (
          SELECT 1 FROM roz_tasks t WHERE t.owner=f.owner AND t.id=e.subject_task_id AND t.deletion=0)))
      LEFT JOIN roz_tasks t ON f.anchor_kind='task' AND t.id=f.anchor_ref AND t.owner=f.owner AND t.deletion=0
      LEFT JOIN sessions s ON f.anchor_kind='session' AND s.session_id=f.anchor_ref AND s.user_id=f.owner AND ${validSession}
      WHERE f.owner=? AND ${filter}`,
      )
      .all(owner, ...args) as Row[];
  },

  followupSource(owner: number, anchor: FollowupAnchor) {
    if (anchor.kind === 'side_chat') return getConnection().prepare(
      'SELECT title AS body,NULL AS taskId FROM roz_threads WHERE owner=? AND id=?'
    ).get(owner,anchor.ref) as {body:string;taskId:null}|undefined;
    if (anchor.kind === 'task' || anchor.kind === 'session') {
      const query = anchor.kind === 'task'
        ? 'SELECT title AS body, id AS taskId FROM roz_tasks WHERE owner=? AND id=? AND deletion=0'
        : `SELECT COALESCE(s.custom_name,'') AS body, NULL AS taskId FROM sessions s
           WHERE s.user_id=? AND s.session_id=? AND ${validSession}`;
      return getConnection().prepare(query).get(owner, anchor.ref) as { body: string; taskId: string | null } | undefined;
    }
    return getConnection()
      .prepare(`SELECT e.body, e.subject_task_id AS taskId, e.thread_id AS threadId ${sources} AND e.id=@ref`)
      .get({ owner, ...anchor }) as { body: string; taskId: string | null; threadId: string | null } | undefined;
  },

  // The caller already resolved the owner-scoped source. Deliveries belong to the
  // task's conversation, not to whichever main turn happened to precede them.
  followupQuestion(owner: number, id: number, task: string | null) {
    const db = getConnection();
    if (task) {
      return db.prepare(`SELECT body FROM roz_timeline_entries WHERE owner=? AND stream_task_id=? AND id<?
        AND entry_kind='message' AND role='user' ORDER BY id DESC LIMIT 1`).pluck().get(owner, task, id) as string | undefined;
    }
    // An assistant's run pins its exact question, even if another turn arrived
    // before the answer. For a user bookmark, stay within that session generation.
    const turn = db.prepare(`SELECT e.role,e.run_id,r.revision,r.roz_session_id AS binding
      FROM roz_timeline_entries e LEFT JOIN roz_runs r ON r.owner=e.owner AND r.kind='main' AND r.task_id IS NULL
        AND ((e.role='assistant' AND r.id=e.run_id) OR (e.role='user' AND r.revision=e.id))
      WHERE e.owner=? AND e.id=?`).get(owner, id) as {
        role: string; run_id: string | null; revision: number | null; binding: string | null;
      };
    const question = `SELECT body,id FROM roz_timeline_entries WHERE owner=? AND stream_task_id IS NULL
      AND thread_id IS (SELECT thread_id FROM roz_timeline_entries WHERE id=?)
      AND subject_task_id IS NULL AND entry_kind='message' AND role='user' AND id<?`;
    if (turn.role === 'assistant' && turn.run_id) {
      return db.prepare(question + ' AND id=?').pluck().get(owner, id, id, turn.revision) as string | undefined;
    }
    if (turn.binding) {
      return db.prepare(question + ` AND id=(SELECT MAX(revision) FROM roz_runs
        WHERE owner=? AND roz_session_id=? AND kind='main' AND task_id IS NULL AND revision<?)`)
        .pluck().get(owner, id, id, owner, turn.binding, id) as string | undefined;
    }
    // Legacy messages have no binding. Do not borrow a question from a native run.
    return db.prepare(`SELECT body FROM (${question} ORDER BY id DESC LIMIT 1) AS legacy
      WHERE NOT EXISTS (SELECT 1 FROM roz_runs WHERE owner=? AND kind='main' AND revision=legacy.id)`)
      .pluck().get(owner, id, id, owner) as string | undefined;
  },

  followupState(owner: number, id: number) {
    return getConnection()
      .prepare('SELECT version,closed_at,snoozed_until,anchor_kind FROM roz_followups WHERE owner=? AND id=?')
      .get(owner, id) as Pick<Row, 'version' | 'closed_at' | 'snoozed_until' | 'anchor_kind'> | undefined;
  },

  insertFollowup(owner: number, anchor: FollowupAnchor, title: string, point: string, now: number, excerpt: string | null = null) {
    return Number(
      getConnection()
        .prepare(
          `INSERT INTO roz_followups
      (owner,anchor_kind,anchor_ref,title,point,updated_at,source_excerpt) VALUES (?,?,?,?,?,?,?)`,
        )
        .run(owner, anchor.kind, anchor.ref, title, point, now, excerpt).lastInsertRowid,
    );
  },

  updateFollowup(owner: number, id: number, version: number, now: number, until: number | null, closed: boolean) {
    return getConnection()
      .prepare(
        `UPDATE roz_followups SET version=version+1,updated_at=?,snoozed_until=?,closed_at=?
      WHERE owner=? AND id=? AND version=?`,
      )
      .run(now, until, closed ? now : null, owner, id, version).changes;
  },

  editFollowup(owner: number, id: number, version: number, now: number, title: string, point: string) {
    return getConnection().prepare(`UPDATE roz_followups SET title=?,point=?,updated_at=?,version=version+1
      WHERE owner=? AND id=? AND version=? AND closed_at IS NULL`)
      .run(title, point, now, owner, id, version).changes;
  },

  deleteClosedFollowup(owner: number, id: number) {
    getConnection().prepare('DELETE FROM roz_followups WHERE owner=? AND id=? AND closed_at IS NOT NULL').run(owner, id);
  },

  pruneFollowups(owner: number, cutoff: number) {
    getConnection()
      .prepare(
        `DELETE FROM roz_followups WHERE id IN
      (SELECT id FROM roz_followups WHERE owner=? AND closed_at<? AND id NOT IN
        (SELECT followup_id FROM roz_threads WHERE followup_id IS NOT NULL) LIMIT 100)`,
      )
      .run(owner, cutoff);
  },

  hasFollowupTrigger(owner: number, task: string) {
    return !!getConnection().prepare('SELECT 1 FROM roz_triggers WHERE owner=? AND task_id=? LIMIT 1').get(owner, task);
  },

  // Use the same authoritative associations in reverse. A legacy entry without a run
  // is archive-only, even if its text also occurs in the current conversation.
  followupNativeTurn(owner: number, id: number) {
    return getConnection().prepare(`
      SELECT e.role, s.session_id AS session, s.id AS binding
      FROM roz_timeline_entries e JOIN roz_runs r ON r.owner=e.owner AND
        ((e.role='user' AND r.revision=e.id) OR (e.role='assistant' AND r.id=e.run_id))
      JOIN roz_sessions s ON s.id=r.roz_session_id AND s.owner=e.owner AND s.task_id IS NULL
      WHERE e.owner=? AND e.id=? AND e.entry_kind='message' AND e.stream_task_id IS NULL AND e.thread_id IS s.thread_id
        AND e.subject_task_id IS NULL AND r.kind='main' AND r.task_id IS NULL AND s.session_id IS NOT NULL
    `).get(owner, id) as { role: 'user' | 'assistant'; session: string; binding: string } | undefined;
  },

  // User revision and assistant run_id are the only supported native -> timeline associations.
  followupCandidates(
    owner: number,
    binding: string,
    role: 'user' | 'assistant',
    before: number,
    submission: string | null,
    body: string | null,
    prefix = false,
  ) {
    const normalized = "trim(replace(e.body,char(13),''),char(10)||char(9)||' ')";
    const match = prefix ? `instr(${normalized},?)=1` : `${normalized}=?`;
    const join = role === 'user' ? 'e.id=r.revision' : 'e.run_id=r.id';
    return getConnection()
      .prepare(
        `SELECT DISTINCT e.id, e.body, e.created_at
      FROM roz_runs r JOIN roz_timeline_entries e ON ${join} AND e.owner=r.owner
      WHERE r.owner=? AND r.roz_session_id=? AND r.kind='main' AND r.task_id IS NULL
        AND e.entry_kind='message' AND e.stream_task_id IS NULL AND e.thread_id IS (SELECT thread_id FROM roz_sessions WHERE id=r.roz_session_id AND owner=r.owner)
        AND e.subject_task_id IS NULL AND e.role=? AND e.body<>'' AND e.id<? AND (? IS NULL OR r.submission_id=?)
        AND (? IS NULL OR ${match})
      ORDER BY e.id DESC LIMIT 11`,
      )
      .all(owner, binding, role, before, submission, submission, body, body) as Array<{
      id: number;
      body: string;
      created_at: string;
    }>;
  },
};
