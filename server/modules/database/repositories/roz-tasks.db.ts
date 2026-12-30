import { getConnection } from '@/modules/database/connection.js';
import type {
  RozArtifact,
  RozArchivedMainTurn,
  RozDetail,
  RozExecution,
  RozMessage,
  RozRun,
  RozStatus,
  RozTask,
  RozTaskEvent,
  RozTaskSessionContext,
  RozTriggerKind,
  RozTriggerSummary,
} from '@/shared/index.js';

import { rozThreadsDb } from './roz-threads.db.js';

/** Raw task event row before service-layer attachment of artifact paths and output files. */
type RozTaskEventRow = Omit<RozTaskEvent, 'artifacts' | 'files'> & {
  cwd: string | null;
  interactionStatus: NonNullable<RozTaskEvent['interaction']>['status'] | null;
  resolutionJson: string | null;
  formJson: string | null;
  waitZone: string | null;
  waitResult: RozTask['waitOutcome'];
  nextStepsJson: string | null;
  revision: number;
  sourceRevision: number;
  gated: number;
};

type TaskContextEvent = {
  id: number;
  taskId: string;
  title: string;
  revision: number | null;
  run: string;
  role: string;
  body: string | null;
};

/** Raw artifact row returned for batch attachment onto task timeline events. */
type RozEventArtifactRow = {
  id: string;
  task: string;
  timelineEntryId: number | null;
  title: string;
  version: number;
  baseDirectory: string | null;
};

/** Raw output file row returned for batch attachment onto task timeline events. */
type RozEventFileRow = {
  retiredRoot: string | null;
  task: string;
  timelineEntryId: number | null;
  path: string;
  change: 'created' | 'modified';
};

// A reused absolute path is not evidence that an earlier delivery is readable again.
const OUTPUT_FILES = `SELECT f.task_id AS task, f.timeline_entry_id AS timelineEntryId, f.path, f.change,
  CASE WHEN json_valid(t.worktree) THEN CASE
    WHEN f.id <= json_extract(t.worktree,'$.removedThrough') OR json_extract(t.worktree,'$.state') IN ('removed','removing')
    THEN json_extract(t.worktree,'$.worktreePath') END END AS retiredRoot
  FROM roz_output_files f JOIN roz_tasks t ON t.id=f.task_id`;

/** SQL expression projecting normalized `(interaction_id, run_id, report_key)` into the legacy `run`/`reference` DTO string. */
const TIMELINE_RUN_REF_SQL = `COALESCE(
  m.interaction_id,
  CASE
    WHEN m.run_id IS NOT NULL AND m.report_key IS NOT NULL THEN m.run_id || ':' || m.report_key
    ELSE COALESCE(m.run_id, m.report_key, '')
  END
)`;

// Trigger admission counts queued reservations as well as turns already started.
const TASK_RUN_IN_BUDGET_WINDOW = `task_id IS NOT NULL AND state <> 'cancelled' AND COALESCE(started_at, created_at) >= ?`;

// Keep old runs accessible in history, but don't advertise a rotated executor as the
// current session before the new generation has started its first native turn.
const SHOW_EXECUTOR_SESSION = `b.is_current=1 OR NOT EXISTS (
  SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='cron' AND tr.enabled=1
)`;

// Keep API key diagnostics and the task inspector on the same session, including cron resets.
const latestExecutor = (field: 'session_id' | 'state') => `(SELECT CASE WHEN ${SHOW_EXECUTOR_SESSION} THEN r.${field} END
  FROM roz_runs r JOIN roz_sessions b ON b.id=r.roz_session_id
  WHERE r.task_id=t.id AND r.owner=t.owner AND b.owner=t.owner AND b.task_id=t.id AND b.role='executor'
  AND r.session_id IS NOT NULL ORDER BY r.seq DESC, r.created_at DESC, r.id DESC LIMIT 1)`;

const latestSessions = `${latestExecutor('session_id')} AS latestSessionId,
  (SELECT r.session_id FROM roz_runs r JOIN roz_sessions b ON b.id=r.roz_session_id
    WHERE r.task_id=t.id AND r.owner=t.owner AND b.owner=t.owner AND b.task_id=t.id AND b.role='reviewer'
    AND r.session_id IS NOT NULL ORDER BY r.seq DESC, r.created_at DESC, r.id DESC LIMIT 1) AS latestReviewSessionId`;

// Both the timer and dispatcher defer Wait-Once expiry to an existing run or human decision.
const DEADLINE_DUE = `(tr.kind='deadline' AND t.status NOT IN ('completed','stopped','stopping')
  AND (NOT EXISTS (SELECT 1 FROM roz_triggers c WHERE c.task_id=t.id AND c.kind='cron'
         AND json_extract(c.spec_json,'$.waitOnce')=1)
    OR (NOT EXISTS (SELECT 1 FROM roz_runs r WHERE r.task_id=t.id AND r.state IN ('queued','active'))
      AND NOT EXISTS (SELECT 1 FROM roz_interactions i WHERE i.task_id=t.id AND i.status='pending'))))`;

const TIMEOUT_QUESTION = `i.status='pending' AND i.kind='question'
  AND CASE WHEN json_valid(i.payload_json) THEN
    json_extract(i.payload_json,'$.source') IS NOT 'review'
    AND json_extract(i.payload_json,'$.form.purpose') IS NOT 'draft' END`;

const LATEST_CRON = `FROM roz_triggers c WHERE c.task_id=t.id AND c.kind='cron'
  ORDER BY c.enabled DESC,c.rowid DESC LIMIT 1`;

/** Shared SQL projection on `roz_tasks t` keeping full backwards-compatible `RozTask` DTO fields. */
const taskProjection = (slim: boolean, display = false) => {
  // Keep the task used for execution intact. Lists search the same masked fields they display.
  const field = (sql: string) => display ? `roz_read_text(${sql})` : sql;
  return `t.id, t.owner, ${field('t.title')} AS title, t.origin_thread_id AS originThreadId,
  ${slim ? "'' AS requirement, '' AS criteria" : 't.requirement, t.criteria'}, t.approval, t.model,
  t.revision, t.status, ${field('t.summary')} AS summary, t.updated, t.deletion, t.cwd, t.worktree, t.provider, t.depends_on, t.review_policy,
  t.git_base_sha AS gitBaseSha, t.git_head_sha AS gitHeadSha,
  t.permission_mode AS permissionMode, t.effort, t.created_by_run_id,
  EXISTS(SELECT 1 FROM roz_triggers tr WHERE tr.task_id=t.id AND tr.kind='cron'
    AND tr.enabled=1 AND tr.sensor_state IS NOT NULL) AS sensorBound,
  (SELECT json_extract(c.spec_json,'$.waitOnce') ${LATEST_CRON}) AS waitOnce,
  (SELECT json_extract(c.spec_json,'$.waitOutcome') ${LATEST_CRON}) AS waitOutcome,
  ${latestSessions},
  (SELECT b.role FROM roz_runs r JOIN roz_sessions b ON b.id=r.roz_session_id
    WHERE r.task_id=t.id AND r.owner=t.owner AND r.state='active'
    AND r.session_id IS NOT NULL LIMIT 1) AS activeSessionRole,
  COALESCE((
    SELECT tr.cron FROM roz_triggers tr
    WHERE tr.task_id = t.id AND tr.kind = 'cron' AND tr.enabled = 1
    ORDER BY tr.rowid DESC LIMIT 1
  ), '') AS trackingCron,
  COALESCE((
    SELECT tr.timezone FROM roz_triggers tr
    WHERE tr.task_id = t.id AND tr.kind IN ('cron', 'once') AND tr.enabled = 1
    ORDER BY (tr.kind = 'cron') DESC, tr.rowid DESC LIMIT 1
  ), '') AS trackingZone,
  COALESCE((
    SELECT MIN(tr.next_fire_at) FROM roz_triggers tr
    WHERE tr.task_id = t.id AND tr.kind IN ('cron', 'once') AND tr.enabled = 1 AND tr.next_fire_at > 0
  ), 0) AS nextCheck,
  COALESCE((
    SELECT MIN(tr.next_fire_at) FROM roz_triggers tr
    WHERE tr.task_id = t.id AND tr.kind = 'deadline' AND tr.enabled = 1 AND tr.next_fire_at > 0
  ), 0) AS deadline,
  COALESCE((
    SELECT ${field('i.prompt')} FROM roz_interactions i
    WHERE i.task_id = t.id AND i.status = 'pending'
    ORDER BY i.rowid DESC LIMIT 1
  ), '') AS question,
  COALESCE((
    SELECT i.id FROM roz_interactions i
    WHERE i.task_id = t.id AND i.status = 'pending'
    ORDER BY i.rowid DESC LIMIT 1
  ), '') AS questionId`;
};

const ROZ_TASK_PROJECTION_SQL = taskProjection(false);

// Only inspect unfinished turns. A later queued follow-up must not hide an active turn,
// and a completed report must not keep its old turn visible during executor cleanup.
const displayProjection = (slim: boolean) => `${taskProjection(slim, true)},
  ${latestExecutor('state')} AS latestSessionRunState,
  (SELECT json_extract(c.sensor_state,'$.failures') FROM roz_triggers c
    WHERE c.task_id=t.id AND c.kind='cron' AND c.enabled=1 AND c.sensor_state IS NOT NULL
      AND json_extract(c.spec_json,'$.waitOnce')=1 LIMIT 1) AS waitFailures,
  (SELECT i.timeline_entry_id FROM roz_interactions i
    WHERE i.task_id = t.id AND i.owner = t.owner AND i.status = 'pending'
    ORDER BY i.rowid DESC LIMIT 1) AS questionEvent,
  CASE WHEN t.status IN ('running', 'queued') THEN (
    SELECT MAX(r.state = 'active' AND r.started_at IS NOT NULL AND s.state IS NOT 'queued')
    FROM roz_runs r LEFT JOIN session_submissions s ON s.id = r.submission_id
    WHERE r.task_id = t.id AND r.state IN ('active', 'queued') AND r.reported = 0
  ) END AS startedOpenRun`;

const TASK_DISPLAY_PROJECTION_SQL = displayProjection(false);
const LIST_OUTPUTS = `(SELECT a.id FROM roz_artifacts a WHERE a.task_id=t.id ORDER BY a.version DESC LIMIT 1) AS latestArtifact,
  (SELECT f.path FROM roz_output_files f WHERE f.task_id=t.id ORDER BY f.id DESC LIMIT 1) AS latestFile`;
const SLIM_LIST = `SELECT t.rowid AS listOrder, ${displayProjection(true)}, ${LIST_OUTPUTS} FROM roz_tasks t`;
// MCP and restricted reads use identical ordering and literal title matching.
// Only search labels the caller is allowed to see.
const taskSearch = (visibility: string) => `FROM roz_tasks t
  WHERE t.owner=? AND ${visibility} AND instr(lower(roz_read_text(t.title)),lower(?))>0 AND (?='' OR t.status=?)
  AND t.updated BETWEEN ? AND ? ORDER BY t.updated DESC, t.rowid DESC LIMIT ? OFFSET ?`;
const CLOSED = "t.status IN ('completed','stopped')";

type TaskRow = Omit<RozTask, 'worktree'> & { depends_on: string; review_policy: string; worktree: string | null };

// An ordinary edit must never extend an idle lease. Keep the transition in the status UPDATE.
const WORKTREE_CLOCK = `CASE WHEN json_valid(worktree) THEN CASE
  WHEN @status NOT IN ('completed','stopped','failed','interrupted')
    THEN json_remove(worktree,'$.terminalAt','$.needsAttention')
  WHEN status IS NOT @status OR json_extract(worktree,'$.terminalAt') IS NULL
    THEN json_set(worktree,'$.terminalAt',CAST(@updated AS INTEGER))
  ELSE worktree END ELSE worktree END`;

/** Shared by task reads and the active Roz session binding. Damaged records never become ordinary tasks. */
export function decodeWorktree(raw: string | null): RozTask['worktree'] {
  if (raw === null) return null;
  const invalid = { state: 'invalid' as const, reason: 'Worktree 记录损坏，已阻止运行。' };
  try {
    const w = JSON.parse(raw);
    if (w?.state === 'invalid') return { ...invalid, blockedRunId: w.blockedRunId };
    if (!w || !['pending', 'creating', 'ready', 'removing', 'removed'].includes(w.state)
      || !['auto', 'existing', 'create'].includes(w.branchMode)
      || ![w.repoRoot, w.commonDir, w.worktreePath, w.branch].every(s => typeof s === 'string' && s)
      || typeof w.relativeDir !== 'string' || typeof w.branchOwned !== 'boolean'
      || !Number.isSafeInteger(w.generation) || w.generation < 1
      || (w.state === 'pending' && w.branchOwned)
      || (w.terminalAt !== undefined && (!Number.isSafeInteger(w.terminalAt) || w.terminalAt < 0))
      || (w.baseline !== undefined && (typeof w.baseline !== 'string' || !w.baseline || w.baseline === w.branch))
      || [w.tip, w.baseSha, w.mergedBaseSha, w.rebuildFrom].some(sha => sha !== undefined
        && (typeof sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)))
      || (['ready','removed','removing'].includes(w.state) && (w.branchOwned !== (w.branchMode !== 'existing')
        || typeof w.baseSha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(w.baseSha)))) return invalid;
    return w;
  } catch { return invalid; }
}

function decodeTask({ depends_on, review_policy, worktree, sensorBound, waitOnce, waitOutcome, ...row }: TaskRow): RozTask {
  return { ...row, ...(waitOnce && { waitOnce: true, waitOutcome }), ...(sensorBound && { sensorBound: true }), originUrl: row.originThreadId ? '/roz?thread=' + row.originThreadId : '/roz', worktree: decodeWorktree(worktree), dependsOn: JSON.parse(depends_on), reviewPolicy: review_policy ? JSON.parse(review_policy) : null };
}

// Resolve the entire page in one owner-scoped read, including parents outside the page.
function attachDependencies(owner: number, tasks: RozTask[]) {
  const ids = new Set(tasks.flatMap(task => task.dependsOn ?? []));
  if (!ids.size) return;
  const rows = getConnection().prepare(`SELECT id, roz_read_text(title) AS title, status FROM roz_tasks
    WHERE owner = ? AND deletion = 0 AND id IN (SELECT value FROM json_each(?))`)
    .all(owner, JSON.stringify([...ids])) as NonNullable<RozTask['dependencies']>;
  const byId = new Map(rows.map(row => [row.id, row]));
  for (const task of tasks) {
    if (task.dependsOn?.length) task.dependencies = task.dependsOn.flatMap(id => byId.get(id) ?? []);
  }
}

type TaskDisplayRow = TaskRow & { waitFailures: number | null; startedOpenRun: 0 | 1 | null };

function withDisplayStatus({ startedOpenRun, waitFailures, ...task }: TaskDisplayRow, now: number) {
  let displayStatus: NonNullable<RozTask['displayStatus']> = task.status;
  if (task.status === 'queued' || task.status === 'running') {
    if (task.question) displayStatus = 'waiting';
    else if (startedOpenRun !== null) displayStatus = startedOpenRun ? 'running' : 'queued';
    else if (task.nextCheck) displayStatus = task.nextCheck > now ? 'scheduled' : 'queued';
    // An executor may finish its turn before sending the asynchronous result.
    else if (task.status === 'running') displayStatus = 'awaitingResult';
  }
  return { ...decodeTask(task), displayStatus, ...(waitFailures && { waitRetrying: true }) };
}

function toNullableId(value: string | null | undefined): string | null {
  return value && value.length > 0 ? value : null;
}

/**
 * Persistence for Roz tasks, triggers, interactions, timeline entries,
 * artifacts, and output files (`roz_tasks`, `roz_triggers`, `roz_interactions`,
 * `roz_timeline_entries`, `roz_artifacts`, `roz_output_files`).
 * Composed into `rozDb` for `server/modules/roz/`.
 */
export const rozTasksDb = {
  //----------------- TASKS ------------

  getTask(owner: number, id: string): RozTask | undefined {
    const row = getConnection()
      .prepare(`SELECT ${ROZ_TASK_PROJECTION_SQL} FROM roz_tasks t WHERE t.id = ? AND t.owner = ? AND t.deletion <> 2`)
      .get(id, owner) as TaskRow | undefined;
    return row && decodeTask(row);
  },

  /** Worker and delivery transactions update Git metadata without advancing the task revision. */
  recordTaskCommit(owner: number, id: string, boundary: 'base' | 'head', sha: string) {
    // A late settlement must not move an endpoint already pinned by a concurrent delivery.
    const sql = boundary === 'base'
      ? 'UPDATE roz_tasks SET git_base_sha=? WHERE owner=? AND id=? AND deletion=0 AND git_base_sha IS NULL'
      : "UPDATE roz_tasks SET git_head_sha=? WHERE owner=? AND id=? AND deletion=0 AND (status<>'completed' OR git_head_sha IS NULL)";
    getConnection().prepare(sql).run(sha, owner, id);
  },

  /** Roz worker snapshots identities only; each operation reloads the task under its own fence. */
  worktreeCandidates(recovery: boolean) {
    return getConnection().prepare(`SELECT owner,id,worktree FROM roz_tasks t
      WHERE deletion=0 AND CASE WHEN json_valid(worktree) THEN json_extract(worktree,'$.state') END
      ${recovery ? "IN ('creating','removing','ready')" : `= 'ready' AND status IN ('completed','stopped')
        AND NOT EXISTS (SELECT 1 FROM roz_runs WHERE task_id=t.id AND state IN ('queued','active'))`}`)
      .all() as Array<{ owner: number; id: string; worktree: string }>;
  },

  /** Roz keeps historical paths even across reconstruction at the same location. */
  lastOutputId(id: string) {
    return getConnection().prepare('SELECT COALESCE(MAX(id),0) FROM roz_output_files WHERE task_id=?').pluck().get(id) as number;
  },

  /** Roz worker has checked the generation, operation and run inside this same transaction. */
  saveWorktree(owner: number, id: string, record: NonNullable<RozTask['worktree']>) {
    const updated = getConnection().prepare(`UPDATE roz_tasks SET worktree=?,
      status=CASE WHEN ? AND status='running' THEN 'queued' ELSE status END
      WHERE owner=? AND id=? AND worktree IS NOT NULL`)
      .run(JSON.stringify(record), Number(Boolean(record.blockedRunId)), owner, id);
    if (!updated.changes) throw new Error('Worktree 任务已改变。');
  },

  getTaskForDisplay(owner: number, id: string): RozTask | undefined {
    const row = getConnection()
      .prepare(`SELECT ${TASK_DISPLAY_PROJECTION_SQL} FROM roz_tasks t WHERE t.id = ? AND t.owner = ? AND t.deletion <> 2`)
      .get(id, owner) as TaskDisplayRow | undefined;
    if (!row) return undefined;
    const task = withDisplayStatus(row, Date.now());
    attachDependencies(owner, [task]);
    return task;
  },

  findTaskSessionRun(owner: number, session: string) {
    // A native thread can span several turns. Its run number is task-local, unlike seq.
    return getConnection().prepare(
      `SELECT b.role, r.task_id AS taskId, r.id AS runId, r.state AS runState, r.provider, r.model,
              COALESCE(NULLIF(b.cwd, ''), b.directory) AS cwd,
              (SELECT COUNT(*) FROM roz_runs n WHERE n.task_id = r.task_id AND n.seq <= r.seq) AS runNumber
       FROM roz_runs r JOIN roz_sessions b ON b.id = r.roz_session_id AND b.owner = r.owner AND b.task_id = r.task_id
       WHERE r.session_id = ? AND r.owner = ? AND r.task_id IS NOT NULL AND r.kind = 'task'
       ORDER BY r.seq DESC LIMIT 1`,
    ).get(session, owner) as Pick<RozTaskSessionContext,
      'role' | 'taskId' | 'runId' | 'runState' | 'provider' | 'model' | 'cwd' | 'runNumber'> | undefined;
  },

  isTaskCreatedByRun(owner: number, taskId: string, runId: string): boolean {
    return Boolean(
      getConnection()
        .prepare('SELECT 1 FROM roz_tasks WHERE id = ? AND owner = ? AND created_by_run_id = ? LIMIT 1')
        .get(taskId, owner, runId),
    );
  },

  insertTask(input: {
    id: string;
    owner: number;
    title: string;
    requirement: string;
    criteria: string;
    approval: number;
    model: string;
    updated: number;
    provider: string;
    effort: string;
    permissionMode: string;
    cwd: string;
    status?: RozStatus;
    originThreadId?: string | null;
    createdByRunId?: string | null;
    dependsOn?: string[];
    reviewPolicy?: RozTask['reviewPolicy'];
    worktree?: RozTask['worktree'];
  }) {
    getConnection()
      .prepare(
        `INSERT INTO roz_tasks(id,owner,title,requirement,criteria,approval,model,status,updated,provider,effort,permission_mode,cwd,created_by_run_id,depends_on,review_policy,worktree,origin_thread_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.id,
        input.owner,
        input.title,
        input.requirement,
        input.criteria,
        input.approval,
        input.model,
        input.status ?? 'queued',
        input.updated,
        input.provider,
        input.effort,
        input.permissionMode,
        input.cwd,
        input.createdByRunId ?? null,
        JSON.stringify(input.dependsOn ?? []),
        input.reviewPolicy ? JSON.stringify(input.reviewPolicy) : '',
        input.worktree ? JSON.stringify(input.worktree) : null,
        input.originThreadId ?? null,
      );
  },

  listTasks(owner: number, query: string, status: string, since: number, until: number, limit: number, offset: number, threadId?: string | null,
    view: 'display' | 'history' = 'display'): RozTask[] {
    // The UI shows pending deletions, but history must omit them before pagination.
    const visible = view === 'history' ? 't.deletion=0' : 't.deletion<>2';
    const rows = getConnection()
      .prepare(
        `SELECT ${TASK_DISPLAY_PROJECTION_SQL}, ${LIST_OUTPUTS}
          ${taskSearch(threadId !== undefined ? visible + ' AND t.origin_thread_id IS ?' : visible)}`,
      )
      .all(owner, ...(threadId !== undefined ? [threadId] : []), query, status, status, since, until, limit, offset) as TaskDisplayRow[];
    const now = Date.now();
    const tasks = rows.map(row => withDisplayStatus(row, now));
    attachDependencies(owner, tasks);
    return tasks;
  },

  // Keep task inputs, workspace configuration and artifact bodies out of API key queries.
  readTaskIndex(owner: number, query: string, status: string, since: number, until: number, limit: number, offset: number) {
    return getConnection().prepare(`SELECT t.id, roz_read_text(t.title) AS title, t.status, t.updated
      ${taskSearch('t.deletion=0')}`)
      .all(owner, query, status, status, since, until, limit, offset) as Array<Pick<RozTask, 'id' | 'title' | 'status' | 'updated'>>;
  },

  readTaskStatus(owner: number, id: string) {
    return getConnection().prepare(`SELECT t.id, t.revision, t.status, t.updated, t.summary,
      ${latestSessions}, ${latestExecutor('state')} AS latestSessionRunState,
      (SELECT i.prompt FROM roz_interactions i WHERE i.owner=t.owner AND i.task_id=t.id AND i.status='pending'
        ORDER BY i.rowid DESC LIMIT 1) AS question
      FROM roz_tasks t WHERE t.owner=? AND t.id=? AND t.deletion=0`).get(owner, id) as
      (Pick<RozTask, 'id' | 'revision' | 'status' | 'updated' | 'summary' | 'latestSessionId' |
        'latestReviewSessionId' | 'latestSessionRunState'> & { question: string | null }) | undefined;
  },

  readArtifactIndex(owner: number, id: string) {
    return getConnection().prepare(`SELECT a.id, a.version, roz_read_text(a.title) AS title
      FROM roz_artifacts a JOIN roz_tasks t ON t.id=a.task_id
      WHERE t.owner=? AND t.id=? AND t.deletion=0 ORDER BY a.version DESC`)
      .all(owner, id) as Array<Pick<RozArtifact, 'id' | 'version' | 'title'>>;
  },

  // Use a subquery so search sees exactly the current prompt and enabled cron shown in the UI.
  // SQLite prunes unused projections for COUNT and evaluates output metadata only for the page.
  taskList(owner: number, query: string, now: number) {
    const db = getConnection();
    const visible = 't.owner=@owner AND t.deletion<>2';
    const source = (closed: boolean) => `FROM (
      ${SLIM_LIST} WHERE ${visible} AND ${closed ? CLOSED : 'NOT ' + CLOSED}
    )${query ? ' WHERE roz_contains(@query, title, summary, question, cwd, provider, model, trackingCron)' : ''}`;
    const params = { owner, query: query.toLowerCase() };
    const rows = (closed: boolean, limit: number, offset: number) => {
      const result = db.prepare(`SELECT * ${source(closed)} ORDER BY updated DESC, listOrder DESC LIMIT @limit OFFSET @offset`)
        .all({ ...params, limit, offset }) as (TaskDisplayRow & { listOrder: number })[];
      return result.map(({ listOrder: _, ...row }) => withDisplayStatus(row, now));
    };
    return {
      open: () => rows(false, -1, 0),
      closedCount: () => db.prepare(query ? `SELECT COUNT(*) ${source(true)}`
        : `SELECT COUNT(*) FROM roz_tasks t WHERE ${visible} AND ${CLOSED}`).pluck().get(params) as number,
      closed: (limit: number, offset: number) => rows(true, limit, offset),
      attach: (tasks: RozTask[]) => attachDependencies(owner, tasks),
    };
  },

  // Only startup omits owner. Events never scan the task history or inspect unrelated owners.
  pendingDependents(owner?: number, changedTaskId?: string) {
    const rows = getConnection().prepare(`SELECT t.owner, t.id
      FROM roz_tasks t INDEXED BY idx_roz_tasks_pending_deps
      WHERE t.deletion = 0 AND t.status = 'queued' AND t.depends_on <> '[]'
        ${owner === undefined ? '' : 'AND t.owner = @owner'}
        ${changedTaskId ? 'AND EXISTS (SELECT 1 FROM json_each(t.depends_on) WHERE value = @changedTaskId)' : ''}
        AND NOT EXISTS (SELECT 1 FROM roz_runs r WHERE r.task_id = t.id)
        AND NOT EXISTS (SELECT 1 FROM roz_interactions i WHERE i.task_id = t.id AND i.status = 'pending')`)
      .all({ owner, changedTaskId });
    return rows as Array<{ owner: number; id: string }>;
  },

  dependencyStates(owner: number, ids: string[]) {
    // LEFT JOIN preserves missing IDs and the request order without exposing other owners.
    return getConnection().prepare(`SELECT dep.value AS id, t.title, t.deletion,
        CASE WHEN t.review_policy <> '' AND t.status='completed' AND NOT EXISTS (
          SELECT 1 FROM roz_timeline_entries e WHERE e.role='delivery' AND e.subject_task_id=t.id
            AND e.owner=t.owner AND e.run_id=(SELECT id FROM roz_runs WHERE task_id=t.id ORDER BY seq DESC LIMIT 1)
        ) THEN 'stopped' ELSE t.status END AS status,
        EXISTS (SELECT 1 FROM roz_runs r WHERE r.task_id = t.id AND r.state IN ('active','queued')) AS busy
      FROM json_each(?) dep LEFT JOIN roz_tasks t ON t.id = dep.value AND t.owner = ?
      ORDER BY dep.key`).all(JSON.stringify(ids), owner) as Array<{
        id: string; title: string | null; status: RozStatus | null; deletion: number | null; busy: number;
      }>;
  },

  dependencyGraph(owner: number) {
    const rows = getConnection().prepare(`SELECT id, depends_on FROM roz_tasks
      WHERE owner = ? AND deletion = 0 AND depends_on <> '[]'`).all(owner) as Array<{ id: string; depends_on: string }>;
    return new Map(rows.map(row => [row.id, JSON.parse(row.depends_on) as string[]]));
  },

  updateDependencies(id: string, ids: string[], status: RozStatus, updated: number) {
    getConnection().prepare(`UPDATE roz_tasks SET depends_on = ?, status = ?, revision = revision + 1, updated = ?
      WHERE id = ?`).run(JSON.stringify(ids), status, updated, id);
  },

  isReviewQuestion(owner: number, taskId: string, id: string) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_interactions
      WHERE owner=? AND task_id=? AND id=? AND json_extract(payload_json, '$.source')='review'`)
      .get(owner, taskId, id));
  },

  isTimeoutQuestion(id: string) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_interactions i WHERE i.id=? AND ${TIMEOUT_QUESTION}`).get(id));
  },

  isDependencyQuestion(id: string) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_interactions WHERE id = ? AND status = 'pending'
      AND kind = 'question' AND json_extract(payload_json, '$.source') = 'dependencies'`).get(id));
  },

  upstreamOutput(owner: number, id: string) {
    const db = getConnection();
    const task = db.prepare('SELECT id, title, summary FROM roz_tasks WHERE owner = ? AND id = ? AND deletion = 0')
      .get(owner, id) as Pick<RozTask, 'id' | 'title' | 'summary'> | undefined;
    if (!task) return undefined;
    const artifacts = db.prepare('SELECT title, version FROM roz_artifacts WHERE task_id = ? ORDER BY version DESC LIMIT 10')
      .all(id) as Array<{ title: string; version: number }>;
    return { ...task, artifacts };
  },

  //----------------- TRIGGERS ------------

  upsertTaskTrigger(input: {
    id: string;
    owner: number;
    taskId: string | null;
    kind: RozTriggerKind;
    cron: string | null;
    timezone: string;
    nextFireAt: number;
    specJson?: string;
  }): string {
    const db = getConnection();
    if (input.taskId && rozThreadsDb.taskOrigin(input.owner,input.taskId)) throw new Error('Side Chat cannot schedule tasks');
    const existing = db
      .prepare(
        `SELECT id FROM roz_triggers
         WHERE owner = ? AND task_id IS ? AND kind = ? AND enabled = 1
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(input.owner, input.taskId, input.kind) as { id: string } | undefined;
    if (existing) {
      db.prepare(
        `UPDATE roz_triggers
         SET cron = ?, timezone = ?, next_fire_at = ?, spec_json = COALESCE(?, spec_json),
             updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ?`,
      ).run(input.cron, input.timezone, input.nextFireAt, input.specJson ?? null, existing.id);
      return existing.id;
    }
    db.prepare(
      `INSERT INTO roz_triggers (id, owner, task_id, kind, cron, timezone, spec_json, enabled, next_fire_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      input.id,
      input.owner,
      input.taskId,
      input.kind,
      input.cron,
      input.timezone,
      input.specJson ?? '{}',
      input.nextFireAt,
    );
    return input.id;
  },

  // Completion has already disabled the triggers via roz_stop_tracking.
  markWaitOutcome(owner: number, taskId: string, outcome: NonNullable<RozTask['waitOutcome']>, now: number) {
    const result = getConnection().prepare(`UPDATE roz_triggers
      SET spec_json=json_set(spec_json,'$.waitOutcome',?,'$.waitResolvedAt',?)
      WHERE owner=? AND id=(SELECT id FROM roz_triggers WHERE task_id=? AND kind='cron'
        ORDER BY enabled DESC,rowid DESC LIMIT 1) AND json_extract(spec_json,'$.waitOnce')=1`)
      .run(outcome, now, owner, taskId);
    if (!result.changes) throw new Error('Wait-Once trigger missing');
  },

  rearmWaitOnceCron(owner: number, taskId: string, input: { cron: string; timezone: string; nextFireAt: number }) {
    const result = getConnection().prepare(`UPDATE roz_triggers SET enabled=1,next_fire_at=?,cron=?,timezone=?,
        spec_json=json_remove(spec_json,'$.waitOutcome','$.waitResolvedAt'),
        updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE owner=? AND id=(SELECT id FROM roz_triggers WHERE task_id=? AND kind='cron' ORDER BY rowid DESC LIMIT 1)
        AND enabled=0 AND json_extract(spec_json,'$.waitOnce')=1 AND json_extract(spec_json,'$.waitOutcome')='timed_out'`)
      .run(input.nextFireAt, input.cron, input.timezone, owner, taskId);
    if (!result.changes) throw new Error('Wait-Once trigger changed');
  },

  disableTaskTriggersByKind(owner: number, taskId: string, kinds: RozTriggerKind[]) {
    if (!kinds.length) return;
    const placeholders = kinds.map(() => '?').join(',');
    getConnection()
      .prepare(
        `UPDATE roz_triggers
         SET enabled = 0, next_fire_at = 0, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE owner = ? AND task_id = ? AND kind IN (${placeholders}) AND enabled = 1`,
      )
      .run(owner, taskId, ...kinds);
  },

  listTaskTriggers(taskId: string): RozTriggerSummary[] {
    const rows = getConnection()
      .prepare(
        `SELECT id, kind, cron, timezone, enabled, next_fire_at, last_fired_at, last_succeeded_at, last_error,
           created_at, json_extract(spec_json,'$.waitDeadline') AS waitDeadline,
           json_extract(spec_json,'$.waitResolvedAt') AS waitResolvedAt,
           json_extract(spec_json,'$.waitProbes') AS waitProbes
         FROM roz_triggers
         WHERE task_id = ?
         ORDER BY enabled DESC, next_fire_at ASC, rowid DESC`,
      )
      .all(taskId) as Array<{
      id: string;
      kind: RozTriggerKind;
      cron: string | null;
      timezone: string;
      enabled: number;
      next_fire_at: number;
      last_fired_at: number | null;
      last_succeeded_at: number | null;
      last_error: string | null;
      created_at: string;
      waitDeadline: number | null;
      waitResolvedAt: number | null;
      waitProbes: number | null;
    }>;
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      cron: row.cron,
      timezone: row.timezone,
      enabled: Boolean(row.enabled),
      nextFireAt: row.next_fire_at,
      lastFiredAt: row.last_fired_at,
      lastSucceededAt: row.last_succeeded_at,
      lastError: row.last_error,
      ...(row.waitDeadline && { waitStartedAt: Date.parse(row.created_at), waitDeadline: row.waitDeadline }),
      ...(row.waitResolvedAt && { waitResolvedAt: row.waitResolvedAt }),
      ...(row.waitProbes && { waitProbes: row.waitProbes }),
    }));
  },

  listDueTriggers(nowMs: number, dayStartIso: string): Array<{
    triggerId: string;
    taskId: string | null;
    owner: number;
    kind: RozTriggerKind;
    cron: string | null;
    timezone: string;
    nextFireAt: number;
    ownerPaused: number;
    dailyRunLimit: number;
    taskStatus: RozStatus | null;
    taskTitle: string | null;
  }> {
    return getConnection()
      .prepare(
        `SELECT
           tr.id AS triggerId,
           tr.task_id AS taskId,
           tr.owner,
           tr.kind,
           tr.cron,
           tr.timezone,
           tr.next_fire_at AS nextFireAt,
           COALESCE(a.paused, 0) AS ownerPaused,
           COALESCE(a.daily_run_limit, 0) AS dailyRunLimit,
           t.status AS taskStatus,
           t.title AS taskTitle
         FROM roz_triggers tr
         LEFT JOIN roz_tasks t ON t.id = tr.task_id
         LEFT JOIN roz_profiles a ON a.owner = tr.owner
         WHERE tr.enabled = 1 AND t.origin_thread_id IS NULL
           AND tr.sensor_state IS NULL AND tr.next_fire_at > 0
           AND tr.next_fire_at <= ?
           AND (
             (tr.kind = 'heartbeat' AND COALESCE(a.paused, 0) = 0)
             OR (
               t.id IS NOT NULL
               AND t.deletion = 0
               AND (
                 (tr.kind IN ('cron', 'once')
                   AND COALESCE(a.paused, 0) = 0
                   AND t.status = 'running'
                   AND (COALESCE(a.daily_run_limit, 0) = 0 OR (
                     SELECT COUNT(*) FROM roz_runs WHERE owner = tr.owner AND ${TASK_RUN_IN_BUDGET_WINDOW}
                   ) < a.daily_run_limit)
                   AND NOT EXISTS (SELECT 1 FROM roz_interactions i WHERE i.task_id = t.id AND i.status = 'pending')
                   AND NOT EXISTS (SELECT 1 FROM roz_runs r WHERE r.task_id = t.id AND r.state IN ('queued', 'active')))
                 OR ${DEADLINE_DUE}
               )
             )
           )
         ORDER BY
           CASE tr.kind
             WHEN 'deadline' THEN 1
             WHEN 'once' THEN 2
             WHEN 'cron' THEN 3
             WHEN 'heartbeat' THEN 4
             ELSE 5
           END ASC,
           tr.next_fire_at ASC
         LIMIT 64`,
      )
      .all(nowMs, dayStartIso) as Array<{
      triggerId: string;
      taskId: string | null;
      owner: number;
      kind: RozTriggerKind;
      cron: string | null;
      timezone: string;
      nextFireAt: number;
      ownerPaused: number;
      dailyRunLimit: number;
      taskStatus: RozStatus | null;
      taskTitle: string | null;
    }>;
  },

  advanceTrigger(input: {
    triggerId: string;
    taskId: string | null;
    nextFireAt: number;
    nowMs: number;
    expectedFireAt: number;
    disable?: boolean;
    markSucceeded?: boolean;
  }): boolean {
    const db = getConnection();
    const enabled = input.disable ? 0 : 1;
    const nextFireAt = input.disable ? 0 : input.nextFireAt;
    const succeededSql = input.markSucceeded ? ', last_succeeded_at = ?, last_error = NULL' : '';
    const params: Array<number | string | null> = [nextFireAt, input.nowMs, enabled];
    if (input.markSucceeded) params.push(input.nowMs);
    params.push(input.triggerId, input.expectedFireAt);
    const advanced =
      db
        .prepare(
          `UPDATE roz_triggers
           SET next_fire_at = ?, last_fired_at = ?, enabled = ?${succeededSql},
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ? AND enabled = 1 AND sensor_state IS NULL AND next_fire_at = ?
             AND NOT EXISTS (SELECT 1 FROM roz_tasks WHERE id=roz_triggers.task_id AND origin_thread_id IS NOT NULL)`,
        )
        .run(...params).changes > 0;
    if (advanced && input.taskId) {
      db.prepare('UPDATE roz_tasks SET revision = revision + 1, updated = ? WHERE id = ?').run(
        input.nowMs,
        input.taskId,
      );
    }
    return advanced;
  },

  hasOwnerAttentionItems(owner: number, nowMs: number): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 WHERE
            EXISTS (
              SELECT 1 FROM roz_interactions i
              JOIN roz_tasks t ON t.id = i.task_id
              WHERE i.owner = ? AND i.status = 'pending' AND t.deletion = 0
                AND t.status NOT IN ('completed', 'stopped', 'stopping')
            )
            OR EXISTS (
              SELECT 1 FROM roz_tasks t
              WHERE t.owner = ? AND t.deletion = 0 AND t.status IN ('failed', 'interrupted')
            )
            OR EXISTS (
              SELECT 1 FROM roz_triggers tr
              JOIN roz_tasks t ON t.id = tr.task_id
              WHERE tr.owner = ? AND tr.kind = 'deadline' AND tr.enabled = 1
                AND tr.next_fire_at > 0 AND tr.next_fire_at <= ?
                AND t.deletion = 0 AND t.status NOT IN ('completed', 'stopped', 'stopping')
            )`,
        )
        .get(owner, owner, owner, nowMs),
    );
  },

  countTaskRunsSince(owner: number, sinceIso: string): number {
    const row = getConnection()
      .prepare(
        `SELECT COUNT(*) AS count
         FROM roz_runs
         WHERE owner = ? AND ${TASK_RUN_IN_BUDGET_WINDOW}`,
      )
      .get(owner, sinceIso) as { count: number };
    return row.count;
  },

  findNextDueCheckTime(): number | null {
    const row = getConnection()
      .prepare(
        `SELECT MIN(tr.next_fire_at) AS nextCheck
         FROM roz_triggers tr
         LEFT JOIN roz_tasks t ON t.id = tr.task_id
         LEFT JOIN roz_profiles a ON a.owner = tr.owner
         WHERE tr.enabled = 1 AND t.origin_thread_id IS NULL
           AND tr.sensor_state IS NULL AND tr.next_fire_at > 0
           AND (
             (tr.kind = 'heartbeat' AND COALESCE(a.paused, 0) = 0)
             OR (
               t.id IS NOT NULL AND t.deletion = 0
               AND (
                 (tr.kind IN ('cron', 'once') AND COALESCE(a.paused, 0) = 0 AND t.status = 'running'
                   AND NOT EXISTS (SELECT 1 FROM roz_interactions i WHERE i.task_id = t.id AND i.status = 'pending'))
                 OR ${DEADLINE_DUE}
               )
             )
           )`,
      )
      .get() as { nextCheck: number | null } | undefined;
    return row?.nextCheck ?? null;
  },

  //----------------- INTERACTIONS ------------

  createInteraction(input: {
    id: string;
    owner: number;
    taskId: string;
    runId?: string | null;
    timelineEntryId?: number | null;
    kind: 'question' | 'action_approval' | 'verify_action';
    prompt: string;
    targetAccount?: string | null;
    targetObject?: string | null;
    payloadJson?: string;
    expiresAt?: string | null;
  }): string {
    const db = getConnection();
    db.prepare(
      `INSERT INTO roz_interactions (
         id, owner, task_id, run_id, timeline_entry_id, kind, status, prompt,
         target_account, target_object, payload_json, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
    ).run(
      input.id,
      input.owner,
      input.taskId,
      toNullableId(input.runId),
      input.timelineEntryId ?? null,
      input.kind,
      input.prompt,
      input.targetAccount ?? null,
      input.targetObject ?? null,
      input.payloadJson ?? '{}',
      input.expiresAt ?? null,
    );
    if (input.timelineEntryId != null) {
      db.prepare('UPDATE roz_timeline_entries SET interaction_id = ? WHERE id = ?').run(
        input.id,
        input.timelineEntryId,
      );
    }
    return input.id;
  },

  resolveInteraction(
    interactionId: string,
    status: 'answered' | 'approved' | 'rejected' | 'expired' | 'verified' | 'cancelled',
    resolutionJson?: string | null,
  ) {
    getConnection()
      .prepare(
        `UPDATE roz_interactions
         SET status = ?, resolution_json = COALESCE(?, resolution_json), resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE id = ? AND status = 'pending'`,
      )
      .run(status, resolutionJson ?? null, interactionId);
  },

  cancelPendingInteractions(taskId: string) {
    getConnection()
      .prepare(
        `UPDATE roz_interactions
         SET status = 'cancelled', resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE task_id = ? AND status = 'pending'`,
      )
      .run(taskId);
  },

  // An explicit end also sets completed, but only an actual delivery exhausts a draft gate.
  latestRunDelivered(id: string) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_timeline_entries
      WHERE subject_task_id=? AND entry_kind='task_event' AND role='delivery'
        AND run_id=(SELECT id FROM roz_runs WHERE task_id=? ORDER BY seq DESC LIMIT 1)`).get(id, id));
  },

  // A deadline, prerequisite, reviewer escalation or question from an ungated phase is not a draft.
  isDraftQuestion(taskId: string, questionId: string) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_interactions i
      JOIN roz_runs r ON r.id=i.run_id AND r.task_id=i.task_id
      JOIN roz_sessions s ON s.id=r.roz_session_id
      WHERE i.task_id=? AND i.id=? AND i.status='pending' AND s.role='executor'
        AND json_extract(r.input, '$.task.approval')=1
        AND CASE WHEN json_valid(i.payload_json) THEN
          json_extract(i.payload_json, '$.escalation') IS NOT 1 AND
          (json_type(i.payload_json, '$.form') IS NULL OR
            (json_extract(i.payload_json, '$.form.version')=1 AND json_extract(i.payload_json, '$.form.purpose')='draft'))
          ELSE i.payload_json IS NULL END`).get(taskId, questionId));
  },

  updateTaskAfterReply(id: string, status: string, updated: number, stage: Pick<RozTask, 'title' | 'criteria' | 'approval' | 'reviewPolicy'>) {
    // Omission must preserve any round refund from cancelPendingReviews. The NOT NULL column encodes disabled as ''.
    const policy = stage.reviewPolicy;
    getConnection().prepare(`UPDATE roz_tasks SET revision = revision + 1, status = ?, updated = ?,
      worktree=CASE WHEN json_valid(worktree) THEN json_remove(worktree,'$.terminalAt','$.needsAttention') ELSE worktree END,
      title = ?, criteria = ?, approval = ?, review_policy = COALESCE(?, review_policy) WHERE id = ?`)
      .run(status, updated, stage.title, stage.criteria, stage.approval, policy === undefined ? null : policy ? JSON.stringify(policy) : '', id);
  },

  markTaskDeleting(id: string, updated: number) {
    getConnection()
      .prepare("UPDATE roz_tasks SET deletion=1,status='stopping',revision=revision+1,updated=? WHERE id=?")
      .run(updated, id);
  },

  bumpTaskRevision(id: string, updated: number) {
    getConnection()
      .prepare('UPDATE roz_tasks SET revision=revision+1,updated=? WHERE id=?')
      .run(updated, id);
  },

  updateTaskRequirement(id: string, requirement: string, criteria: string, updated: number) {
    getConnection()
      .prepare('UPDATE roz_tasks SET requirement=?,criteria=?,revision=revision+1,updated=? WHERE id=?')
      .run(requirement, criteria, updated, id);
  },

  updateTaskCwd(id: string, cwd: string, updated: number) {
    getConnection()
      .prepare('UPDATE roz_tasks SET cwd=?,git_base_sha=NULL,git_head_sha=NULL,revision=revision+1,updated=? WHERE id=?')
      .run(cwd, updated, id);
  },

  advanceReview(owner: number, id: string) {
    getConnection().prepare(`UPDATE roz_tasks SET review_policy = json_set(review_policy, '$.round',
      json_extract(review_policy, '$.round') + 1) WHERE owner=? AND id=?`).run(owner, id);
  },

  updateTaskExecution(id: string, execution: RozExecution, updated: number) {
    getConnection()
      .prepare(
        'UPDATE roz_tasks SET provider=?,model=?,effort=?,permission_mode=?,revision=revision+1,updated=? WHERE id=?',
      )
      .run(execution.provider, execution.model, execution.effort, execution.permissionMode, updated, id);
  },

  clearTaskQuestion(id: string) {
    getConnection()
      .prepare(
        `UPDATE roz_interactions
         SET status = 'cancelled', resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
         WHERE task_id = ? AND status = 'pending'`,
      )
      .run(id);
  },

  updateTaskStatus(id: string, status: RozStatus, updated: number) {
    getConnection()
      .prepare(`UPDATE roz_tasks SET status=@status,revision=revision+1,updated=@updated,worktree=${WORKTREE_CLOCK} WHERE id=@id`)
      .run({ status, updated, id });
  },

  markTaskRunningIfQueued(id: string) {
    getConnection()
      .prepare("UPDATE roz_tasks SET status='running' WHERE id=? AND status IN ('queued','running') AND deletion=0")
      .run(id);
  },

  updateTaskReport(id: string, status: RozStatus, summary: string, updated: number, digest = '', advanceRevision = true) {
    getConnection()
      .prepare(`UPDATE roz_tasks SET status=@status, summary=@summary, digest=COALESCE(NULLIF(@digest,''),digest),
        updated=@updated, revision=revision+@advance,worktree=${WORKTREE_CLOCK} WHERE id=@id`)
      .run({ status, summary, digest, updated, advance: Number(advanceRevision), id });
  },

  // Failure settlement emits an issue followed by its task-local copy. A queued
  // successor emits only the issue; notify_user writes progress even with identical text.
  hasFailureSummary(owner: number, id: string, summary: string) {
    return Boolean(getConnection().prepare(`
      SELECT 1 FROM (
        SELECT e.role, e.body FROM roz_timeline_entries e
        WHERE e.owner=@owner AND e.subject_task_id=@id AND e.entry_kind='task_event'
          AND (e.role<>'issue' OR EXISTS (
            SELECT 1 FROM roz_timeline_entries m
            WHERE m.owner=@owner AND m.stream_task_id=@id AND m.id>e.id
              AND m.entry_kind='message' AND m.role='system' AND m.body=e.body
          ))
        ORDER BY e.id DESC LIMIT 1
      ) event WHERE event.role='issue' AND event.body=@summary`).get({ owner, id, summary }));
  },

  updateTaskSummary(owner: number, id: string, summary: string, updated: number) {
    getConnection()
      .prepare('UPDATE roz_tasks SET summary=?,updated=? WHERE owner=? AND id=?')
      .run(summary, updated, owner, id);
  },

  completeTaskDeletion(owner: number, id: string) {
    const db = getConnection();
    db.prepare(
      `UPDATE roz_interactions
       SET status = 'cancelled', resolved_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE task_id = ? AND status = 'pending'`,
    ).run(id);
    db.prepare(
      `UPDATE roz_tasks SET deletion=2,status='stopped',git_base_sha=NULL,git_head_sha=NULL,requirement='',criteria='',summary='',
       revision=revision+1 WHERE owner=? AND id=? AND deletion=1`,
    ).run(owner, id);
  },

  failTaskDeletion(id: string, summary: string, updated: number) {
    getConnection()
      .prepare("UPDATE roz_tasks SET deletion=0,status='interrupted',summary=?,updated=?,revision=revision+1 WHERE id=?")
      .run(summary, updated, id);
  },

  listPendingDeletionTasks(): Array<{ id: string; owner: number }> {
    return getConnection()
      .prepare(
        `SELECT id,owner FROM roz_tasks t WHERE deletion=1
         AND NOT EXISTS(SELECT 1 FROM roz_runs WHERE task_id=t.id AND state='active')`,
      )
      .all() as Array<{ id: string; owner: number }>;
  },

  hasActiveToolReportingTaskForProvider(provider: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM roz_tasks t WHERE t.status='running' AND EXISTS (
             SELECT 1 FROM roz_runs r WHERE r.task_id=t.id AND r.provider=? AND r.state='succeeded'
             AND r.reporting_mode='tools' AND r.seq=(SELECT max(seq) FROM roz_runs WHERE task_id=t.id)
           ) LIMIT 1`,
        )
        .get(provider),
    );
  },

  //----------------- TIMELINE ENTRIES & EVENTS ------------

  // Creation writes the requirement as the first user message. Only later messages supplement it.
  firstRunAdditions(owner: number, taskId: string) {
    return getConnection().prepare(`SELECT COALESCE(group_concat(body, char(10) || char(10)), '') FROM (
      SELECT body FROM roz_timeline_entries
      WHERE owner = ? AND stream_task_id = ? AND entry_kind = 'message' AND role = 'user'
      ORDER BY id LIMIT -1 OFFSET 1
    )`).pluck().get(owner, taskId) as string;
  },

  listMessages(owner: number, taskId: string, before: number, limit: number, threadId: string | null = null): RozMessage[] {
    const streamTaskId = toNullableId(taskId);
    return (
      getConnection()
        .prepare(
          `SELECT id, COALESCE(stream_task_id, '') AS task, role, body, COALESCE(subject_task_id, '') AS card
           FROM roz_timeline_entries
           WHERE owner = ? AND stream_task_id IS ? AND thread_id IS ? AND id < ?
           ORDER BY id DESC LIMIT ?`,
        )
        .all(owner, streamTaskId, threadId, before, limit) as RozMessage[]
    ).reverse();
  },

  // Only a durable assistant row in this conversation may supply an archive quote.
  replySource(owner: number, threadId: string | null, id: number) {
    return getConnection().prepare(`SELECT body FROM roz_timeline_entries
      WHERE owner=? AND thread_id IS ? AND id=? AND entry_kind='message' AND role='assistant'
        AND stream_task_id IS NULL AND subject_task_id IS NULL`).pluck().get(owner, threadId, id) as string | undefined;
  },

  // A provider can split a turn around tools. Pin a future archive jump only when
  // one settled turn contains the selected part, never by a guessed timeline id.
  nativeReplyId(owner: number, binding: string, head: string, tail: string) {
    const rows = getConnection().prepare(`SELECT e.id FROM roz_runs r
      JOIN roz_timeline_entries e ON e.owner=r.owner AND e.run_id=r.id
      WHERE r.owner=? AND r.roz_session_id=? AND r.kind='main' AND r.task_id IS NULL
        AND e.role='assistant' AND e.entry_kind='message' AND e.stream_task_id IS NULL
        AND e.subject_task_id IS NULL AND instr(e.body,?) AND instr(e.body,?) LIMIT 2`)
      .pluck().all(owner, binding, head, tail) as number[];
    return rows.length === 1 ? rows[0] : undefined;
  },

  // The latest admitted user message supersedes the previous question even before a reply settles.
  nativeTail(owner: number, binding: string) {
    return getConnection().prepare(`SELECT r.revision AS id, e.body
      FROM roz_runs r LEFT JOIN roz_timeline_entries e ON e.run_id=r.id AND e.owner=r.owner
        AND e.entry_kind='message' AND e.role='assistant' AND e.stream_task_id IS NULL
      WHERE r.owner=? AND r.roz_session_id=? AND r.kind='main' AND r.task_id IS NULL
      ORDER BY r.seq DESC LIMIT 1`).get(owner, binding) as { id: number; body: string | null } | undefined;
  },

  // Native history has provider-specific ids. Only load the current binding, never another thread.
  nativeTurns(owner: number, binding: string, includeAssistant: boolean) {
    // Separate indexed joins: a combined OR can scan the whole feed for every run.
    const join = (user: boolean) => `
      FROM roz_runs r JOIN roz_sessions s ON s.owner=r.owner AND s.id=r.roz_session_id
      JOIN roz_timeline_entries e ON ${user ? "e.id=r.revision AND e.role='user'" : "e.run_id=r.id AND e.role='assistant'"}
      WHERE r.owner=@owner AND r.roz_session_id=@binding AND r.kind='main' AND r.task_id IS NULL
        AND e.owner=r.owner AND e.thread_id IS s.thread_id AND e.stream_task_id IS NULL
        AND e.subject_task_id IS NULL AND e.entry_kind='message'`;
    return getConnection().prepare(`
      SELECT e.id, e.role, e.body, e.created_at AS created,
        CASE WHEN instr(r.input,'"quotedMessage":') AND json_valid(r.input)
          THEN json_extract(r.input,'$.quotedMessage') END AS reply
      ${join(true)}
      UNION ALL SELECT e.id, e.role, e.body, e.created_at, NULL ${join(false)} AND @includeAssistant
    `).iterate({ owner, binding, includeAssistant: Number(includeAssistant) }) as Iterable<{
      id: number; role: 'user' | 'assistant'; body: string; created: string; reply: string | null;
    }>;
  },

  // Rehydrate headers only for the visible archive page, never into replayed model history.
  archivedReplies(owner: number, threadId: string | null, first: number, last: number) {
    return getConnection().prepare(`
      SELECT r.revision AS id, json_extract(r.input,'$.quotedMessage') AS reply
      FROM roz_runs r JOIN roz_sessions s ON s.id=r.roz_session_id AND s.owner=r.owner
      WHERE r.owner=? AND s.thread_id IS ? AND r.kind='main' AND r.task_id IS NULL
        AND r.revision BETWEEN ? AND ? AND json_valid(r.input) AND json_type(r.input,'$.quotedMessage')='object'
    `).all(owner, threadId, first, last) as Array<{ id: number; reply: string }>;
  },

  // Legacy main rows have no run_id. Each interactive run's revision is its user
  // entry ID: the first native turn is an exclusive boundary, even for identical text.
  listArchivedMainTurns(owner: number, generation: number, before: number, limit: number, threadId: string | null = null): RozArchivedMainTurn[] {
    return getConnection().prepare(`
      WITH boundary AS (
        SELECT MIN(r.revision) AS firstNative FROM roz_sessions s
        JOIN roz_runs r ON r.roz_session_id = s.id AND r.owner = s.owner
        WHERE s.owner = @owner AND s.task_id IS NULL AND s.thread_id IS @threadId AND s.generation >= @generation
          AND r.kind = 'main' AND r.task_id IS NULL
      )
      SELECT m.id, m.role, m.body, ROUND((julianday(m.created_at) - 2440587.5) * 86400000) AS time
      FROM roz_timeline_entries m
      LEFT JOIN roz_runs r ON r.id = m.run_id AND r.owner = m.owner
      LEFT JOIN roz_sessions s ON s.id = r.roz_session_id AND s.owner = m.owner
      WHERE m.owner = @owner AND m.stream_task_id IS NULL AND m.thread_id IS @threadId AND m.subject_task_id IS NULL
        AND m.entry_kind = 'message' AND m.role IN ('user','assistant') AND m.body <> '' AND m.id < @before
        AND (
          (m.run_id IS NULL AND m.id < COALESCE((SELECT firstNative FROM boundary), @before))
          OR (r.kind = 'main' AND r.task_id IS NULL AND s.task_id IS NULL AND s.generation < @generation)
        )
      ORDER BY m.id DESC LIMIT @limit
    `).all({ owner, generation, before, limit, threadId }) as RozArchivedMainTurn[];
  },

  insertMessage(owner: number, taskId: string, role: string, body: string, card = '', runId: string | null = null, threadId: string | null = null): number {
    if (taskId) rozThreadsDb.taskOrigin(owner,taskId);
    else if (card) threadId = rozThreadsDb.taskOrigin(owner,card);
    if (threadId) rozThreadsDb.touchThread(owner,threadId);
    return Number(
      getConnection()
        .prepare(
          `INSERT INTO roz_timeline_entries (owner, stream_task_id, entry_kind, role, body, subject_task_id, run_id, thread_id)
           VALUES (?, ?, 'message', ?, ?, ?, ?, ?)`,
        )
        .run(owner, toNullableId(taskId), role, body, toNullableId(card), runId, threadId).lastInsertRowid,
    );
  },

  getLatestTaskConversationEventId(owner: number, taskId: string, questionId: string): number | undefined {
    const row = getConnection()
      .prepare(
        `SELECT m.id FROM roz_timeline_entries m
         WHERE m.owner = ? AND m.subject_task_id = ? AND m.entry_kind = 'task_event'
         ORDER BY (m.role = 'question' AND ${TIMELINE_RUN_REF_SQL} = ?) DESC, m.id DESC
         LIMIT 1`,
      )
      .get(owner, taskId, questionId) as { id: number } | undefined;
    return row?.id;
  },

  listTaskQuestions(owner: number, taskId: string): NonNullable<RozDetail['questions']> {
    return getConnection()
      .prepare(
        `SELECT m.id, COALESCE(m.stream_task_id, '') AS task, m.role, m.body, m.subject_task_id AS card,
           json_extract(i.payload_json, '$.summaryMessageId') AS summaryMessageId
         FROM roz_timeline_entries m
         LEFT JOIN roz_interactions i ON i.id=m.interaction_id AND i.owner=m.owner
         WHERE m.owner = ? AND m.subject_task_id = ? AND m.entry_kind = 'task_event' AND m.role = 'question'
         ORDER BY m.id DESC LIMIT 200`,
      )
      .all(owner, taskId) as NonNullable<RozDetail['questions']>;
  },

  // Owner-scoped incoming event, deliberately not a task, run or provider message.
  insertContextNotice(owner: number, body: string, time = Date.now()) {
    return Number(getConnection().prepare(
      `INSERT INTO roz_timeline_entries(owner,entry_kind,role,body,event_time) VALUES(?,'task_event','system',?,?)`,
    ).run(owner, body, time).lastInsertRowid);
  },

  insertTaskEventMessage(
    run: Pick<RozRun, 'id' | 'owner' | 'task' | 'provider' | 'model'>,
    kind: string,
    body: string,
    nowMs: number,
    reportKey: string | null = null,
    nextStepsJson: string | null = null,
  ): number {
    const thread = rozThreadsDb.taskOrigin(run.owner,run.task);
    if (thread) rozThreadsDb.touchThread(run.owner,thread);
    const result = getConnection()
      .prepare(
        `INSERT INTO roz_timeline_entries (
           owner, stream_task_id, entry_kind, role, body, subject_task_id,
           run_id, report_key, event_time, event_provider, event_model, thread_id, next_steps_json
         ) VALUES (?, NULL, 'task_event', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.owner,
        kind,
        body,
        toNullableId(run.task),
        toNullableId(run.id),
        toNullableId(reportKey),
        nowMs,
        run.provider,
        run.model, thread, nextStepsJson,
      );
    return Number(result.lastInsertRowid);
  },

  markMessageFilesReported(eventId: number) {
    getConnection().prepare('UPDATE roz_timeline_entries SET files_reported = 1 WHERE id = ?').run(eventId);
  },

  insertDeletionIssueMessage(owner: number, taskId: string, body: string, nowMs: number) {
    const thread = rozThreadsDb.taskOrigin(owner,taskId);
    if (thread) rozThreadsDb.touchThread(owner,thread);
    return Number(getConnection().prepare(`INSERT INTO roz_timeline_entries
      (owner, thread_id, entry_kind, role, body, subject_task_id, event_time)
      VALUES (?, ?, 'task_event', 'issue', ?, ?, ?)`).run(owner,thread,body,taskId,nowMs).lastInsertRowid);
  },

  snapshotDeletedTaskEventMetadata(owner: number, taskId: string) {
    getConnection()
      .prepare(
        `UPDATE roz_timeline_entries AS m
         SET (event_provider, event_model) = (
           SELECT r.provider, r.model FROM roz_runs r WHERE r.id = m.run_id
         )
         WHERE m.owner = ? AND m.subject_task_id = ? AND m.entry_kind = 'task_event'
           AND m.event_provider IS NULL AND m.run_id IS NOT NULL`,
      )
      .run(owner, taskId);
  },

  deleteTaskMessages(owner: number, taskId: string) {
    getConnection()
      .prepare('DELETE FROM roz_timeline_entries WHERE owner = ? AND stream_task_id = ?')
      .run(owner, taskId);
  },

  /** Only incoming main-chat entries count: task creation cards and user edits are not messages to read. */
  latestIncomingEntryId(owner: number): number {
    const row = getConnection().prepare(
      `SELECT COALESCE(MAX(id), 0) AS latest FROM roz_timeline_entries
       WHERE owner = ? AND stream_task_id IS NULL AND thread_id IS NULL AND (entry_kind = 'task_event'
         OR (role = 'assistant' AND subject_task_id IS NULL))`,
    ).get(owner) as { latest: number };
    return row.latest;
  },

  listRawTaskEvents(owner: number, after: number, threadId: string | null = null, through = Number.MAX_SAFE_INTEGER): RozTaskEventRow[] {
    return getConnection()
      .prepare(
        `SELECT
           m.id,
           COALESCE(m.subject_task_id,'') AS task,
           COALESCE(t.title,'') AS title,
           (t.deletion <> 0) AS deleted,
           r.session_id AS sessionId,
           t.cwd,
           (t.deletion=0 AND (t.worktree IS NOT NULL OR CASE WHEN m.role='delivery'
             THEN COALESCE(t.git_base_sha,'')<>'' AND COALESCE(t.git_head_sha,'')<>'' AND t.git_base_sha<>t.git_head_sha
             ELSE t.cwd<>'' END)) AS diffCandidate,
           m.files_reported AS filesReported,
           m.role AS kind,
           i.prompt AS question,
           i.status AS interactionStatus,
           CASE WHEN t.deletion=0 AND m.role='question' AND i.task_id=t.id AND i.kind='question'
             AND i.status<>'pending' THEN i.resolution_json END AS resolutionJson,
           CASE WHEN i.status='pending' OR m.next_steps_json IS NOT NULL THEN t.revision ELSE 0 END AS revision,
           CASE WHEN m.next_steps_json IS NOT NULL AND m.role='delivery'
             AND t.deletion=0 AND t.status='completed' AND t.origin_thread_id IS m.thread_id
             AND NOT EXISTS (SELECT 1 FROM roz_timeline_entries newer
               WHERE newer.owner=m.owner AND newer.subject_task_id=t.id
                 AND newer.entry_kind='task_event' AND newer.id>m.id)
             AND NOT EXISTS (SELECT 1 FROM roz_timeline_entries msg
               WHERE msg.owner=m.owner AND msg.thread_id IS m.thread_id AND msg.stream_task_id IS NULL
                 AND msg.entry_kind='message' AND msg.role='user' AND msg.id>m.id)
             THEN m.next_steps_json END AS nextStepsJson,
           r.revision AS sourceRevision,
           CASE WHEN m.role IN ('question','delivery') THEN
             (SELECT json_extract(c.spec_json,'$.waitOutcome') ${LATEST_CRON}) END AS waitResult,
           CASE WHEN m.role='question' AND t.deletion=0 AND t.status='waiting' AND ${TIMEOUT_QUESTION}
             AND i.task_id=t.id AND i.timeline_entry_id=m.id
             AND i.id=(SELECT q.id FROM roz_interactions q WHERE q.task_id=t.id AND q.status='pending' ORDER BY q.rowid DESC LIMIT 1)
             THEN (SELECT CASE WHEN json_extract(c.spec_json,'$.waitOnce')=1 THEN c.timezone END ${LATEST_CRON})
             END AS waitZone,
           CASE WHEN i.status='pending' AND t.deletion=0 AND t.status='waiting'
             AND i.task_id=t.id AND i.timeline_entry_id=m.id AND i.run_id=r.id AND i.kind='question'
             AND EXISTS (SELECT 1 FROM roz_sessions s WHERE s.id=r.roz_session_id AND s.role='executor')
             AND i.id=(SELECT q.id FROM roz_interactions q WHERE q.task_id=t.id AND q.status='pending' ORDER BY q.rowid DESC LIMIT 1)
             AND json_valid(i.payload_json) THEN json_extract(i.payload_json, '$.form') END AS formJson,
           CASE WHEN i.status='pending' AND t.approval=1 AND json_valid(r.input)
             THEN json_extract(r.input, '$.task.approval')=1 ELSE 0 END AS gated,
           m.body,
           m.event_time AS time,
           ${TIMELINE_RUN_REF_SQL} AS run,
           COALESCE(m.event_provider, r.provider) AS provider,
           COALESCE(m.event_model, r.model) AS model
         FROM roz_timeline_entries m
         LEFT JOIN roz_tasks t ON t.id = m.subject_task_id AND t.owner = m.owner
         LEFT JOIN roz_interactions i ON i.id=m.interaction_id AND i.owner=m.owner
         LEFT JOIN roz_runs r ON r.id = m.run_id AND r.owner = m.owner AND r.task_id = m.subject_task_id
         WHERE m.owner = ? AND m.stream_task_id IS NULL AND m.thread_id IS ? AND m.entry_kind = 'task_event' AND m.id > ? AND m.id <= ?
           AND (t.id IS NOT NULL OR m.role='system')
         ORDER BY m.id
         LIMIT 100`,
      )
      .all(owner, threadId, after, through) as RozTaskEventRow[];
  },

  listEventArtifactsForEntries(entryIds: number[]): RozEventArtifactRow[] {
    if (!entryIds.length) return [];
    const placeholders = entryIds.map(() => '?').join(',');
    return getConnection()
      .prepare(
        `SELECT
           a.id,
           a.task_id AS task,
           a.timeline_entry_id AS timelineEntryId,
           a.title,
           a.version,
           COALESCE(NULLIF(w.directory, ''), CASE WHEN t.deletion = 2 THEN
             (SELECT directory FROM roz_sessions WHERE task_id = t.id AND role='executor' ORDER BY generation ASC, rowid ASC LIMIT 1) END) AS baseDirectory
         FROM roz_artifacts a
         JOIN roz_tasks t ON t.id = a.task_id
         LEFT JOIN roz_profiles w ON w.owner = t.owner
         JOIN roz_timeline_entries event ON event.id=a.timeline_entry_id AND event.owner=t.owner AND COALESCE(event.subject_task_id,event.stream_task_id)=t.id
         WHERE a.timeline_entry_id IN (${placeholders})
         ORDER BY a.version`,
      )
      .all(...entryIds) as RozEventArtifactRow[];
  },

  listOutputFilesForEntries(entryIds: number[]): RozEventFileRow[] {
    if (!entryIds.length) return [];
    const placeholders = entryIds.map(() => '?').join(',');
    return getConnection()
      .prepare(
        `${OUTPUT_FILES} JOIN roz_timeline_entries event ON event.id=f.timeline_entry_id AND event.owner=t.owner
           AND COALESCE(event.subject_task_id,event.stream_task_id)=t.id WHERE f.timeline_entry_id IN (${placeholders}) ORDER BY f.id ASC`,
      )
      .all(...entryIds) as RozEventFileRow[];
  },

  getTaskContext(owner: number, rozSessionId = '') {
    const db = getConnection();
    const threadId = rozSessionId ? rozThreadsDb.bindingThread(owner,rozSessionId) : null;
    const cursor = (db.prepare('SELECT last_task_event_id FROM roz_sessions WHERE owner=? AND id=? AND task_id IS NULL')
      .pluck().get(owner, rozSessionId) as number | null | undefined) ?? 0;
    const limit = 16;
    // Keep each event, but use the task's current revision even for older runs.
    const events = `SELECT m.id, m.subject_task_id AS taskId, COALESCE(t.title, '') AS title, t.revision,
      ${TIMELINE_RUN_REF_SQL} AS run, m.role, CASE WHEN m.id > @cursor THEN m.body END AS body
      FROM roz_timeline_entries m LEFT JOIN roz_tasks t ON t.id=m.subject_task_id AND t.owner=m.owner
      WHERE m.owner=@owner AND m.stream_task_id IS NULL AND m.thread_id IS @threadId AND m.entry_kind='task_event' AND m.role <> 'system'`;
    // Legacy Main opens on its latest window. New Side Chats drain every event, even from cursor zero.
    const coldMain = !cursor && !threadId;
    const unread = coldMain ? [] : db.prepare(`${events} AND m.id > @cursor ORDER BY m.id LIMIT @limit`)
      .all({ owner, cursor, threadId, limit }) as TaskContextEvent[];
    const through = coldMain ? Number.MAX_SAFE_INTEGER : cursor;
    const older = db.prepare(`${events} AND m.id <= @through ORDER BY m.id DESC LIMIT @limit`)
      .all({ owner, cursor, threadId, through, limit: limit - unread.length }) as TaskContextEvent[];
    return {
      cursor,
      threadId,
      recent: older.reverse().concat(unread),
      questions: db
        .prepare(
          `SELECT i.task_id AS taskId, t.title, i.id AS questionId, i.prompt AS question, t.revision
           FROM roz_interactions i
           JOIN roz_tasks t ON t.id = i.task_id
           WHERE i.owner = ? AND t.owner=i.owner AND t.origin_thread_id IS ? AND i.status = 'pending'
             AND t.deletion = 0 AND t.status NOT IN ('completed', 'stopped', 'stopping')
           ORDER BY t.updated DESC`,
        )
        .all(owner,threadId) as Array<{ taskId: string; title: string; questionId: string; question: string; revision: number }>,
    };
  },

  getReferencedEvent(owner: number, eventId: string) {
    return getConnection()
      .prepare(
        `SELECT m.subject_task_id AS taskId, m.role AS kind, ${TIMELINE_RUN_REF_SQL} AS reference, m.body
         FROM roz_timeline_entries m
         WHERE m.id = ? AND m.owner = ? AND m.entry_kind = 'task_event' AND m.role <> 'system'
           AND EXISTS (SELECT 1 FROM roz_tasks t WHERE t.id=m.subject_task_id AND t.owner=m.owner AND t.deletion=0)`,
      )
      .get(eventId, owner) as { taskId: string; kind: string; reference: string; body: string } | undefined;
  },

  //----------------- ARTIFACTS & OUTPUT FILES ------------

  listTaskArtifacts(taskId: string): RozArtifact[] {
    return getConnection()
      .prepare('SELECT id, version, title, body FROM roz_artifacts WHERE task_id = ? ORDER BY version DESC')
      .all(taskId) as RozArtifact[];
  },

  listTaskArtifactVersions(taskId: string): Array<{ version: number; body: string }> {
    return getConnection()
      .prepare('SELECT version, body FROM roz_artifacts WHERE task_id = ? ORDER BY version')
      .all(taskId) as Array<{ version: number; body: string }>;
  },

  listOwnerArtifacts(owner: number): Array<{ task: string; version: number; body: string }> {
    return getConnection()
      .prepare(
        `SELECT a.task_id AS task, a.version, a.body
         FROM roz_artifacts a
         JOIN roz_tasks t ON t.id = a.task_id
         WHERE t.owner = ?`,
      )
      .all(owner) as Array<{ task: string; version: number; body: string }>;
  },

  listLatestRunArtifacts(taskId: string): Array<{ title: string; body: string; version: number }> {
    return getConnection()
      .prepare(
        `SELECT a.title, a.body, a.version
         FROM roz_artifacts a
         JOIN (
           SELECT timeline_entry_id, run_id, report_key
           FROM roz_artifacts
           WHERE task_id = ?
           ORDER BY version DESC
           LIMIT 1
         ) latest ON (
           (latest.timeline_entry_id IS NOT NULL AND a.timeline_entry_id = latest.timeline_entry_id)
           OR (latest.timeline_entry_id IS NULL AND a.run_id IS latest.run_id AND a.report_key IS latest.report_key)
         )
         WHERE a.task_id = ?
         ORDER BY a.version`,
      )
      .all(taskId, taskId) as Array<{ title: string; body: string; version: number }>;
  },

  insertArtifact(
    id: string,
    taskId: string,
    runId: string,
    reportKey: string | null,
    timelineEntryId: number | null,
    title: string,
    body: string,
  ): number {
    const inserted = getConnection()
      .prepare(
        `INSERT INTO roz_artifacts (id, task_id, run_id, report_key, timeline_entry_id, version, title, body)
         SELECT ?, ?, ?, ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?
         FROM roz_artifacts WHERE task_id = ?
         RETURNING version`,
      )
      .get(id, taskId, toNullableId(runId), toNullableId(reportKey), timelineEntryId, title, body, taskId) as {
      version: number;
    };
    return inserted.version;
  },

  listTaskOutputFiles(taskId: string, limit = -1) {
    return getConnection()
      .prepare(`${OUTPUT_FILES} WHERE f.task_id = ? ORDER BY f.id DESC LIMIT ?`)
      .all(taskId, limit) as RozEventFileRow[];
  },

  upsertOutputFile(
    taskId: string,
    runId: string,
    reportKey: string | null,
    timelineEntryId: number | null,
    location: string,
    change: string,
  ) {
    getConnection()
      .prepare(
        `INSERT INTO roz_output_files (task_id, run_id, report_key, timeline_entry_id, path, change)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, timeline_entry_id, path) DO UPDATE SET
           run_id = excluded.run_id,
           report_key = excluded.report_key,
           change = excluded.change`,
      )
      .run(taskId, toNullableId(runId), toNullableId(reportKey), timelineEntryId, location, change);
  },
};
