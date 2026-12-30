import { getConnection } from '@/modules/database/connection.js';
import { safeRunToolName } from '@/shared/index.js';
import type { RozDetail, RozExecution, RozRun, RozRunStats } from '@/shared/index.js';

import { rozThreadsDb } from './roz-threads.db.js';
import { hasRozSessionsTable, liveRozRunId } from './roz-session.db.js';

type RozRunRow = {
  role: RozRun['role'];
  id: string;
  seq: number;
  owner: number;
  task_id: string | null;
  kind: 'main' | 'task' | 'heartbeat';
  revision: number;
  roz_session_id: string;
  state: RozRun['state'];
  session_id: string | null;
  submission_id: string | null;
  provider: RozExecution['provider'];
  model: string;
  permission_mode: string;
  effort: string;
  input: string;
  error: string;
  capability: string | null;
  reported: number;
};

// Treat persisted observations as untrusted. Reject rather than pass through
// additional fields, unknown labels, or a precise ranking on a partial trace.
function parseStats(raw: unknown): RozRunStats | undefined {
  if (typeof raw !== 'string' || raw.length > 512 || Buffer.byteLength(raw) > 512) return;
  const valid = (n: number, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && n >= 0 && n <= max;
  try {
    const stats = JSON.parse(raw);
    if (stats?.v !== 1 || Object.keys(stats).some(k =>
      !['v', 'coverage', 'calls', 'failed', 'top', 'ttftMs', 'reviewRound'].includes(k))) return;
    const { calls, failed, top, ttftMs, reviewRound } = stats;
    if (ttftMs !== undefined && !valid(ttftMs)) return;
    if (reviewRound !== undefined && (!valid(reviewRound, 3) || !reviewRound)) return;
    if (calls !== undefined && !valid(calls, 256)) return;
    if (stats.coverage === 'partial') {
      if (failed !== undefined || top !== undefined || calls === 0 ||
          (calls === undefined && ttftMs === undefined && reviewRound === undefined)) return;
    } else if (stats.coverage === 'complete') {
      if (calls === undefined || !valid(failed, calls) || !Array.isArray(top) ||
          top.length > Math.min(3, calls) || (calls && !top.length)) return;
      let previous = Number.MAX_SAFE_INTEGER;
      for (const pair of top) {
        if (!Array.isArray(pair) || pair.length !== 2 ||
            safeRunToolName(pair[0]) !== pair[0] || !valid(pair[1], previous)) return;
        previous = pair[1];
      }
    } else return;
    return stats;
  } catch {
    return;
  }
}

function serializeStats(stats?: RozRunStats): string | null {
  if (!stats) return null;
  try {
    const raw = JSON.stringify(stats);
    return parseStats(raw) ? raw : null;
  } catch {
    return null;
  }
}

function refundReviewRounds(taskId: string, count: number) {
  if (count) getConnection().prepare(`UPDATE roz_tasks SET review_policy = json_set(review_policy, '$.round',
    max(0, json_extract(review_policy, '$.round') - ?)) WHERE id=? AND review_policy <> ''`).run(count, taskId);
}

function toNullableId(value: string | null | undefined): string | null {
  return value && value.length > 0 ? value : null;
}

// Steering can change the effective policy without changing the dynamic tools
// Codex froze on thread/start. Both startup migration and worker resume use this value.
const initialReviewTools = `CASE WHEN json_valid(input) THEN
  COALESCE(json_extract(input,'$.nativeReviewTools'), json_extract(input,'$.task.reviewPolicy.enabled')) END`;

// Reused inside the claim transaction: an earlier claim in the same scan may
// have consumed the last opt-in slot or the last run in today's budget.
const RUN_WITH_GOVERNANCE = `FROM roz_runs r
LEFT JOIN roz_tasks t ON t.id = r.task_id AND t.owner = r.owner
LEFT JOIN roz_profiles a ON a.owner = r.owner`;
// CASE keeps malformed JSON local to one task. Its first claim records a durable, non-runnable reason.
const NOT_BLOCKED = `CASE WHEN json_valid(t.worktree)
  THEN json_extract(t.worktree, '$.blockedRunId') IS NOT r.id
    AND json_extract(t.worktree, '$.state') IS NOT 'removing' ELSE 1 END`;
const QUEUED_AND_READY = `r.state = 'queued'
  AND COALESCE(a.target, '') = ''
  AND EXISTS (SELECT 1 FROM roz_sessions scope WHERE scope.id=r.roz_session_id AND scope.owner=r.owner
    AND scope.task_id IS r.task_id AND (
      COALESCE(scope.thread_id,t.origin_thread_id) IS NULL OR (
        (scope.is_current=1 OR r.task_id IS NOT NULL) AND r.trigger_id IS NULL AND r.scheduled_for IS NULL
        AND EXISTS (SELECT 1 FROM roz_threads h WHERE h.id=COALESCE(scope.thread_id,t.origin_thread_id)
          AND h.owner=r.owner AND h.archived_at IS NULL)
        AND (SELECT count(*) FROM roz_runs live JOIN roz_sessions b ON b.id=live.roz_session_id
          LEFT JOIN roz_tasks job ON job.id=live.task_id WHERE live.state='active'
          AND (live.task_id IS NULL)=(r.task_id IS NULL)
          AND COALESCE(b.thread_id,job.origin_thread_id) IS NOT NULL) < CASE WHEN r.task_id IS NULL THEN 1 ELSE 2 END
      )))
  AND (
    r.task_id IS NULL
    OR (
      t.status IN ('queued', 'running')
      AND t.deletion = 0
      AND ${NOT_BLOCKED}
      AND COALESCE(a.paused, 0) = 0
      AND (COALESCE(a.max_concurrent_runs, 0) = 0 OR (
        SELECT COUNT(*) FROM roz_runs act
        WHERE act.owner = r.owner AND act.task_id IS NOT NULL AND act.state = 'active'
      ) < a.max_concurrent_runs)
      AND (
        COALESCE(a.daily_run_limit, 0) = 0
        OR (
          SELECT COUNT(*) FROM roz_runs daily
          WHERE daily.owner = r.owner AND daily.task_id IS NOT NULL
            AND daily.state <> 'cancelled' AND daily.started_at >= ?
        ) < a.daily_run_limit
      )
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM roz_runs earlier
    WHERE earlier.owner = r.owner AND earlier.task_id IS r.task_id
      AND (r.task_id IS NOT NULL OR
        (SELECT thread_id FROM roz_sessions WHERE id=earlier.roz_session_id) IS
        (SELECT thread_id FROM roz_sessions WHERE id=r.roz_session_id))
      AND earlier.seq < r.seq AND earlier.state IN ('active', 'queued')
  )`;

function decodeRun(row: RozRunRow): RozRun {
  return {
    id: row.id,
    role: row.role,
    owner: row.owner,
    task: row.task_id ?? '',
    revision: row.revision,
    model: row.model,
    input: row.input,
    rozSessionId: row.roz_session_id,
    state: row.state,
    session: row.session_id ?? '',
    submission: row.submission_id ?? '',
    error: row.error,
    provider: row.provider,
    permissionMode: row.permission_mode,
    effort: row.effort,
  };
}

// Resolve the anchor within this owner and task. The inspector and read-only API
// must break legacy sequence ties in exactly the same order.
function taskRunPage(owner: number, taskId: string, page?: { limit: number; beforeRun?: string }) {
  const anchor = page?.beforeRun
    ? 'AND (seq, created_at, id) < (SELECT seq, created_at, id FROM roz_runs WHERE owner=? AND task_id=? AND id=?)'
    : '';
  return {
    sql: `FROM roz_runs WHERE owner = ? AND task_id = ? ${anchor}
          ORDER BY seq DESC, created_at DESC, id DESC LIMIT ?`,
    args: [owner, taskId, ...(page?.beforeRun ? [owner, taskId, page.beforeRun] : []), page?.limit ?? -1],
  };
}

/**
 * Persistence for Roz sessions and execution runs
 * (`roz_sessions`, `roz_runs`, and their joins with `sessions` and `session_submissions`).
 * Composed into `rozDb` for `server/modules/roz/`.
 */
export const rozRunsDb = {
  //----------------- AGENT SESSIONS ------------

  // Startup records the public schema once per role and invalidates only threads
  // that actually froze a previous version. Unstarted bindings have no native tools.
  syncCodexToolVersions(versions: Record<'main' | 'executor' | 'reviewer' | 'handoff' | 'side', string>, baseline: Record<string, string>) {
    const db = getConnection();
    db.transaction(() => {
      const get = db.prepare('SELECT value FROM app_config WHERE key=?').pluck();
      const save = db.prepare(`INSERT INTO app_config(key,value) VALUES (?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`);
      const retire = db.prepare(`UPDATE roz_sessions AS b SET legacy_tools=1
        WHERE b.provider='codex' AND b.is_current=1 AND b.legacy_tools=0
          AND b.session_id IN (SELECT session_id FROM sessions WHERE COALESCE(provider_session_id, '') <> '')
          AND CASE WHEN b.thread_id IS NOT NULL THEN 'side' WHEN b.task_id IS NULL THEN 'main' WHEN b.role='reviewer' THEN 'reviewer'
            WHEN (SELECT ${initialReviewTools}
              FROM roz_runs WHERE roz_session_id=b.id AND submission_id IS NOT NULL ORDER BY seq LIMIT 1)
              THEN 'handoff' ELSE 'executor' END = ?`);
      for (const [role, version] of Object.entries(versions)) {
        const key = 'roz.codex-tools.' + role;
        const previous = get.get(key);
        if (previous === version) continue;
        if ((previous ?? baseline[role]) !== version) retire.run(role);
        save.run(key, version);
      }
    })();
  },

  // Codex fixes dynamic tools at thread creation. Only schema upgrades retire main bindings across all owners.
  markLegacyMainTools(owner: number | null, db = getConnection()) {
    db.prepare(`UPDATE roz_sessions SET legacy_tools=1
      WHERE (@owner IS NULL OR owner=@owner) AND task_id IS NULL AND provider='codex'
        AND session_id IN (SELECT session_id FROM sessions WHERE COALESCE(provider_session_id, '') <> '')`).run({ owner });
  },

  findLatestRozSession(owner: number, taskId: string, role: RozRun['role'] = 'executor', threadId: string | null = null) {
    const task = toNullableId(taskId);
    return getConnection()
      .prepare(
        `SELECT id, provider, model, effort, permission_mode AS permissionMode, cwd, legacy_tools AS legacyTools, is_current AS isCurrent
         FROM roz_sessions
         WHERE owner = ? AND task_id IS ? AND role = ? AND thread_id IS ?
         ORDER BY is_current DESC, generation DESC
         LIMIT 1`,
      )
      .get(owner, task, role, threadId) as (RozExecution & { id: string; cwd: string; legacyTools: number; isCurrent: number }) | undefined;
  },

  insertRozSession(input: {
    threadId?: string | null;
    role?: RozRun['role'];
    id: string;
    owner: number;
    task: string;
    model: string;
    directory: string;
    provider: string;
    effort: string;
    permissionMode: string;
    cwd: string;
    reportToken: string;
  }) {
    const db = getConnection();
    const taskId = toNullableId(input.task);
    const role = input.role ?? 'executor';
    const reportToken = taskId && role === 'executor' ? toNullableId(input.reportToken) : null;
    db.transaction(() => {
      const thread = input.threadId ?? null;
      if (taskId && thread) throw new Error('Task bindings cannot own a thread');
      rozThreadsDb.writable(input.owner, thread);
      const next = db
        .prepare('SELECT COALESCE(MAX(generation), 0) + 1 AS generation FROM roz_sessions WHERE owner = ? AND task_id IS ? AND role = ? AND thread_id IS ?')
        .get(input.owner, taskId, role, thread) as { generation: number };
      db.prepare(`UPDATE roz_sessions SET is_current = 0,
          report_token = CASE WHEN task_id IS NULL THEN NULL ELSE report_token END
        WHERE owner = ? AND task_id IS ? AND role = ? AND thread_id IS ? AND is_current = 1`)
        .run(input.owner, taskId, role, thread);
      db.prepare(
        `INSERT INTO roz_sessions (
           id, owner, task_id, role, generation, is_current, provider, model, permission_mode,
           effort, directory, cwd, report_token, created_at, thread_id, last_task_event_id
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           COALESCE((SELECT last_task_event_id FROM roz_sessions WHERE owner=? AND task_id IS NULL
              AND thread_id IS ? AND ? IS NULL ORDER BY generation DESC LIMIT 1),0))`,
      ).run(
        input.id,
        input.owner,
        taskId,
        role,
        next.generation,
        input.provider,
        input.model,
        input.permissionMode,
        input.effort,
        input.directory,
        input.cwd,
        reportToken,
        new Date().toISOString(), thread, input.owner, thread, taskId,
      );
    })();
  },

  // NULL alone can mean first allocation or a retry of a live creation receipt.
  hasDeletedRozRuntime(rozSessionId: string): boolean {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_sessions b
      JOIN idempotency_receipts r ON r.user_id=b.owner AND r.scope='create' AND r.token='roz.' || b.id
      WHERE b.id=? AND b.session_id IS NULL AND json_type(r.response, '$.deleted')='true'`)
      .get(rozSessionId));
  },

  getRozSessionForEnsure(owner: number, rozSessionId: string) {
    return getConnection()
      .prepare(
        `SELECT coalesce(nullif(cwd, ''), directory) AS directory, provider, model, effort,
                permission_mode AS permissionMode, COALESCE(session_id, '') AS session,
                COALESCE(task_id, '') AS task
         FROM roz_sessions
         WHERE owner = ? AND id = ?`,
      )
      .get(owner, rozSessionId) as (RozExecution & { directory: string; session: string; task: string }) | undefined;
  },

  attachRuntimeSession(rozSessionId: string, sessionId: string) {
    getConnection()
      .prepare(`UPDATE roz_sessions SET session_id = @session,
          report_token = CASE WHEN task_id IS NULL AND session_id IS NOT @session THEN NULL ELSE report_token END
        WHERE id = @id`)
      .run({ session: toNullableId(sessionId), id: rozSessionId });
  },

  getRozSessionRuntimeId(rozSessionId: string): string | undefined {
    const row = getConnection()
      .prepare("SELECT COALESCE(session_id, '') AS session FROM roz_sessions WHERE id = ?")
      .get(rozSessionId) as { session: string } | undefined;
    return row?.session;
  },

  getRozSessionRuntimeAndLegacy(rozSessionId: string): { session: string; legacyTools: number } | undefined {
    return getConnection()
      .prepare("SELECT COALESCE(session_id, '') AS session, legacy_tools AS legacyTools FROM roz_sessions WHERE id = ?")
      .get(rozSessionId) as { session: string; legacyTools: number } | undefined;
  },

  // Roz worker checks the first submitted turn before resuming a thread with fixed native tools.
  executorReviewToolsChanged(rozSessionId: string, enabled: boolean) {
    const initial = getConnection().prepare(`SELECT ${initialReviewTools}
      FROM roz_runs WHERE roz_session_id = ? AND submission_id IS NOT NULL ORDER BY seq LIMIT 1`)
      .pluck().get(rozSessionId);
    return initial !== undefined && Boolean(initial) !== enabled;
  },

  // Notifications and live chat use stable app ids, including earlier generations.
  isTaskSession(owner: number, sessionId: string, provider: string): boolean {
    return hasRozSessionsTable() && Boolean(getConnection()
      .prepare("SELECT 1 FROM roz_sessions WHERE owner = ? AND session_id = ? AND provider = ? AND task_id <> ''")
      .get(owner, sessionId, provider));
  },

  findMainRozSessionByRuntimeId(sessionId: string, owner: number) {
    return getConnection()
      .prepare('SELECT id, provider, model, generation, thread_id AS threadId, is_current AS current FROM roz_sessions WHERE session_id = ? AND owner = ? AND task_id IS NULL')
      .get(sessionId, owner) as (Pick<RozExecution, 'provider' | 'model'> & { id: string; generation: number; threadId: string | null; current: number }) | undefined;
  },

  listLegacyRozSessions(owner: number) {
    return getConnection()
      .prepare(
        `SELECT id, directory, COALESCE(task_id, '') AS task
         FROM roz_sessions
         WHERE owner = ? AND cwd = '' AND thread_id IS NULL
         ORDER BY generation DESC, created_at DESC`,
      )
      .all(owner) as Array<{ id: string; directory: string; task: string }>;
  },

  listRelocationCandidates(owner: number, currentDirectory: string) {
    return getConnection()
      .prepare(
        `SELECT b.id, COALESCE(b.session_id, '') AS session, b.provider, s.provider_session_id AS thread
         FROM roz_sessions b
         LEFT JOIN sessions s ON s.session_id = b.session_id
         LEFT JOIN roz_tasks t ON t.id = b.task_id
         WHERE b.owner = ? AND b.cwd = ? AND coalesce(t.cwd, '') = '' AND b.is_current = 1`,
      )
      .all(owner, currentDirectory) as Array<{
      id: string;
      session: string;
      provider: string;
      thread: string | null;
    }>;
  },

  updateRozSessionCwd(rozSessionId: string, cwd: string) {
    getConnection().prepare('UPDATE roz_sessions SET cwd = ? WHERE id = ?').run(cwd, rozSessionId);
  },

  getFirstTaskRozSessionDirectory(owner: number, taskId: string): string | undefined {
    const row = getConnection()
      .prepare('SELECT directory FROM roz_sessions WHERE owner = ? AND task_id = ? AND role = \'executor\' ORDER BY generation ASC LIMIT 1')
      .get(owner, taskId) as { directory: string } | undefined;
    return row?.directory;
  },

  getLatestMainRozSessionDirectory(owner: number): string | undefined {
    const row = getConnection()
      .prepare('SELECT directory FROM roz_sessions WHERE owner = ? AND task_id IS NULL AND thread_id IS NULL ORDER BY is_current DESC, generation DESC LIMIT 1')
      .get(owner) as { directory: string } | undefined;
    return row?.directory;
  },

  // Antigravity context reset also invalidates its live main turn.
  revokeMainMcpToken(session: string) {
    getConnection().prepare(`UPDATE roz_runs SET capability=NULL WHERE session_id=? AND task_id IS NULL
      AND provider='antigravity' AND state='active'`).run(session);
  },

  ensureRozSessionReportToken(rozSessionId: string, reportToken: string) {
    getConnection()
      .prepare(`UPDATE roz_sessions SET report_token = ? WHERE id = ? AND report_token IS NULL
        AND is_current=1 AND task_id IS NOT NULL AND role='executor'`)
      .run(toNullableId(reportToken), rozSessionId);
  },

  clearTaskRozSessionReportTokens(owner: number, taskId: string) {
    getConnection()
      .prepare('UPDATE roz_sessions SET report_token = NULL WHERE owner = ? AND task_id = ?')
      .run(owner, taskId);
  },

  /** Cleanup retires both roles. A later rebuild must preserve fresh, unbound sessions reserved for queued replies. */
  retireWorktreeSessions(owner: number, taskId: string, scope: 'all' | 'bound' = 'all') {
    getConnection().prepare(`UPDATE roz_sessions SET legacy_tools=1, report_token=NULL
      WHERE owner=? AND task_id=? AND (?='all' OR session_id IS NOT NULL)`)
      .run(owner, taskId, scope);
  },

  /** Rotation must not archive a runtime shared with another Roz binding. */
  hasOtherSessionBinding(session: string, binding: string) {
    return Boolean(getConnection().prepare('SELECT 1 FROM roz_sessions WHERE session_id=? AND id<>? LIMIT 1')
      .get(session, binding));
  },

  listTaskRuntimeSessions(owner: number, taskId: string) {
    return getConnection()
      .prepare(
        `SELECT DISTINCT s.session_id, s.provider, s.provider_session_id
         FROM roz_sessions b
         JOIN sessions s ON s.session_id = b.session_id
         WHERE b.owner = ? AND b.task_id = ? AND b.session_id IS NOT NULL`,
      )
      .all(owner, taskId) as Array<{ session_id: string; provider: string; provider_session_id: string | null }>;
  },

  //----------------- RUNS ------------

  insertRun(input: {
    id: string;
    owner: number;
    task: string;
    revision: number;
    model: string;
    input: string;
    rozSessionId: string;
    provider: string;
    effort: string;
    permissionMode: string;
    triggerId?: string | null;
    scheduledFor?: string | null;
    priority?: number;
  }) {
    const taskId = toNullableId(input.task);
    const kind = taskId ? 'task' : 'main';
    const priority = input.priority ?? (taskId ? 50 : 100);
    getConnection()
      .prepare(
        `INSERT INTO roz_runs (
           id, seq, owner, task_id, kind, priority, revision, roz_session_id, trigger_id, provider, model,
           permission_mode, effort, input, scheduled_for, created_at
         ) VALUES (
           ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM roz_runs),
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         )`,
      )
      .run(
        input.id,
        input.owner,
        taskId,
        kind,
        priority,
        input.revision,
        input.rozSessionId,
        toNullableId(input.triggerId),
        input.provider,
        input.model,
        input.permissionMode,
        input.effort,
        input.input,
        toNullableId(input.scheduledFor),
        new Date().toISOString(),
      );
  },

  insertActiveMainRun(input: {
    id: string;
    owner: number;
    revision: number;
    model: string;
    input: string;
    rozSessionId: string;
    session: string;
    submission: string;
    capability: string;
    provider: string;
    effort: string;
    permissionMode: string;
  }) {
    const thread = rozThreadsDb.bindingThread(input.owner,input.rozSessionId);
    if (thread) rozThreadsDb.checkSideSlot(input.owner,thread,false);
    const now = new Date().toISOString();
    getConnection()
      .prepare(
        `INSERT INTO roz_runs (
           id, seq, owner, task_id, kind, priority, revision, roz_session_id, state, session_id, submission_id,
           capability, provider, model, permission_mode, effort, input, created_at, started_at
         ) VALUES (
           ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM roz_runs),
           ?, NULL, 'main', 100, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         )`,
      )
      .run(
        input.id,
        input.owner,
        input.revision,
        input.rozSessionId,
        toNullableId(input.session),
        toNullableId(input.submission),
        toNullableId(input.capability),
        input.provider,
        input.model,
        input.permissionMode,
        input.effort,
        input.input,
        now,
        now,
      );
  },

  // The inspector uses the task-local count for stable numbering, not the global queue sequence.
  taskRunStats(owner: number, taskId: string) {
    return getConnection().prepare(`SELECT COUNT(*) AS runCount,
      COUNT(*) FILTER (WHERE state IN ('queued', 'active')) AS openRuns
      FROM roz_runs WHERE owner=? AND task_id=?`).get(owner, taskId) as { runCount: number; openRuns: number };
  },

  // Page runs, not joined events. Never select input, capability or raw tool statistics.
  readRunIndex(owner: number, taskId: string, page: { limit: number; beforeRun?: string }) {
    const { sql, args } = taskRunPage(owner, taskId, page);
    return getConnection().prepare(`SELECT r.id, r.state, r.revision, b.role, r.session_id AS sessionId,
      r.provider, r.model, r.error, r.created_at AS createdAt, r.started_at AS startedAt, r.finished_at AS finishedAt,
      r.scheduled_for AS scheduledFor, tr.id AS triggerId, tr.kind AS triggerKind,
      (SELECT COUNT(*) FROM roz_sensor_events se WHERE se.run_id=r.id AND se.trigger_id=tr.id) AS sensorEventCount,
      (SELECT COUNT(*) FROM roz_artifacts a WHERE a.task_id=r.task_id AND a.run_id=r.id) AS artifactCount,
      (SELECT json_group_array(json_object('kind',role,'body',body,'createdAt',created_at)) FROM (
        SELECT e.role, e.body, e.created_at FROM roz_timeline_entries e
        WHERE e.owner=r.owner AND e.subject_task_id=r.task_id AND e.run_id=r.id AND e.entry_kind='task_event'
          AND e.role IN ('progress','question','delivery','issue')
        ORDER BY e.id DESC LIMIT 10
      )) AS eventsJson
      FROM (SELECT id, owner, task_id, seq, revision, roz_session_id, session_id, trigger_id, scheduled_for,
        state, provider, model, error, created_at, started_at, finished_at ${sql}) r
      LEFT JOIN roz_sessions b ON b.id=r.roz_session_id AND b.owner=r.owner AND b.task_id=r.task_id
      LEFT JOIN roz_triggers tr ON tr.id=r.trigger_id AND tr.owner=r.owner AND tr.task_id=r.task_id
      ORDER BY r.seq DESC, r.created_at DESC, r.id DESC`).all(...args) as Array<
        Pick<RozRun, 'id' | 'state' | 'revision' | 'provider' | 'model' | 'error'> & {
          role: RozRun['role'] | null; sessionId: string | null; scheduledFor: string | null;
          createdAt: string; startedAt: string | null; finishedAt: string | null;
          triggerId: string | null; triggerKind: string | null; sensorEventCount: number;
          artifactCount: number; eventsJson: string;
        }>;
  },

  listTaskRuns(owner: number, taskId: string, page?: { limit: number; beforeRun?: string }): RozDetail['runs'] {
    const { sql, args } = taskRunPage(owner, taskId, page);
    const rows = getConnection()
      .prepare(
        `SELECT id, (SELECT role FROM roz_sessions WHERE id = roz_runs.roz_session_id) AS role, state, provider, model, effort, permission_mode AS permissionMode, revision,
                COALESCE(session_id, '') AS session, COALESCE(submission_id, '') AS submission, error,
                created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
                run_stats_json AS statsJson, scheduled_for AS scheduledFor, end_requested AS endRequested
         ${sql}`,
      )
      .all(...args) as Array<Omit<RozDetail['runs'][number], 'runStats' | 'endRequested'> & {
        statsJson: string | null; endRequested: number;
      }>;
    return rows.map(({ statsJson, endRequested, ...rest }) => {
      const runStats = parseStats(statsJson);
      return { ...rest, ...(runStats && { runStats }), ...(endRequested && { endRequested: true }) };
    });
  },

  reassignPendingRunsRozSession(newRozSessionId: string, oldRozSessionId: string) {
    getConnection()
      .prepare(
        `UPDATE roz_runs
         SET roz_session_id = ?, session_id = NULL
         WHERE roz_session_id = ? AND submission_id IS NULL AND state IN ('queued', 'active')`,
      )
      .run(newRozSessionId, oldRozSessionId);
  },

  // A failed reviewer invalidates only its own successor, not queued user instructions.
  cancelReviewHandoff(run: RozRun) {
    getConnection().prepare(`UPDATE roz_runs SET state='cancelled', finished_at=?
      WHERE owner=? AND task_id=? AND state='queued' AND json_extract(input,'$.review.sourceRun')=?`)
      .run(new Date().toISOString(), run.owner, run.task, run.id);
  },

  /**
   * Roz edits retire only queued review work. The worker can also withdraw its
   * own claim before submission. Refund exactly the reviewer rows changed in
   * this transaction, never an executor or a review already sent to the model.
   */
  cancelPendingReviews(taskId: string, options: { id?: string; state?: 'queued' | 'active'; includeChanges?: boolean } = {}) {
    const db = getConnection();
    const retired = db.prepare(`UPDATE roz_runs SET state='cancelled', capability=NULL, finished_at=@now
      WHERE task_id=@taskId AND state=@state AND submission_id IS NULL AND (@id IS NULL OR id=@id)
        AND (roz_session_id IN (SELECT id FROM roz_sessions WHERE task_id=@taskId AND role='reviewer')
          OR json_extract(input,'$.review.action')='approve_review' OR json_extract(input,'$.refreshReview')=1
          OR (@includeChanges AND json_extract(input,'$.review.action')='request_changes'))
      RETURNING id, (SELECT role FROM roz_sessions WHERE id=roz_runs.roz_session_id) AS role`)
      .all({ taskId, state: options.state ?? 'queued', id: options.id ?? null,
        includeChanges: Number(Boolean(options.includeChanges)), now: new Date().toISOString() }) as
        Array<Pick<RozRun, 'role' | 'id'>>;
    // A newer instruction can retire a blocked review. Never strand the next FIFO row
    // behind a cancelled id; partial checkouts remain fenced by their own state.
    if (retired.length) db.prepare(`UPDATE roz_tasks SET worktree=json_remove(worktree,'$.blockedRunId','$.reason','$.canRebuild')
      WHERE id=? AND CASE WHEN json_valid(worktree) THEN json_extract(worktree,'$.state') IN ('pending','ready')
        AND json_extract(worktree,'$.blockedRunId') IN (
          SELECT value FROM json_each(?)
        ) END`).run(taskId, JSON.stringify(retired.map(row => row.id)));
    refundReviewRounds(taskId, retired.filter(row => row.role === 'reviewer').length);
    return retired.length;
  },

  // Keep the FIFO slot until submission terminal. The cancellation reason is also
  // the one-shot refund guard across replies, late verdicts and worker restarts.
  supersedeReviewer(taskId: string, refund: boolean) {
    const retired = getConnection().prepare(`UPDATE roz_runs SET error='superseded'
      WHERE task_id=? AND state='active' AND submission_id IS NOT NULL AND error<>'superseded'
        AND roz_session_id IN (SELECT id FROM roz_sessions WHERE task_id=? AND role='reviewer')
      RETURNING session_id AS session, submission_id AS submission`).get(taskId, taskId) as
      Pick<RozRun, 'session' | 'submission'> | undefined;
    if (retired && refund) refundReviewRounds(taskId, 1);
    return retired;
  },

  isSupersededReviewer(runId: string) {
    return Boolean(getConnection().prepare("SELECT 1 FROM roz_runs WHERE id=? AND state='active' AND error='superseded'").get(runId));
  },

  // Used before injection and again in the ACK transaction: a terminal submission
  // can still have an active Roz row while the worker drains native background work.
  steerableExecutor(owner: number, taskId: string): RozRun | undefined {
    const row = getConnection().prepare(`SELECT r.*, b.role FROM roz_runs r
      JOIN roz_sessions b ON b.id=r.roz_session_id AND b.session_id=r.session_id AND b.is_current=1
      JOIN session_submissions s ON s.id=r.submission_id AND s.session_id=r.session_id AND s.user_id=r.owner
      WHERE r.owner=? AND r.task_id=? AND r.state='active' AND b.role='executor'
        AND s.state='running' AND r.reported=0 AND r.trigger_id IS NULL`).get(owner, taskId) as RozRunRow | undefined;
    return row && decodeRun(row);
  },

  // Caller holds the reply ACK transaction. Never consume a later reply, a
  // claimed successor or a fallback that a stop has already cancelled.
  consumeSteeredReply(run: RozRun, fallback: string, revision: number, input: string) {
    const db = getConnection();
    if (!db.prepare(`DELETE FROM roz_runs WHERE id=? AND task_id=? AND revision=?
      AND state='queued' AND submission_id IS NULL`).run(fallback, run.task, revision).changes) return false;
    db.prepare('UPDATE roz_runs SET revision=?, input=? WHERE id=?').run(revision, input, run.id);
    return true;
  },

  /** The worker checks the FIFO tail without counting the queued candidate itself. */
  hasQueuedSuccessor(run: RozRun) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_runs WHERE task_id=? AND state='queued'
      AND seq > (SELECT seq FROM roz_runs WHERE id=?) LIMIT 1`).get(run.task, run.id));
  },

  cancelQueuedTaskRuns(taskId: string) {
    getConnection()
      .prepare("UPDATE roz_runs SET state = 'cancelled', finished_at = ? WHERE task_id = ? AND state = 'queued'")
      .run(new Date().toISOString(), taskId);
  },

  hasRunInState(filter: { threadId?: string|null; id?: string; owner?: number; task?: string; state: 'active' | 'queued' | 'cancelled' }): boolean {
    const clauses = ['state = ?'];
    const params: Array<string | number | null> = [filter.state];
    if (filter.id !== undefined) {
      clauses.push('id = ?');
      params.push(filter.id);
    }
    if (filter.owner !== undefined) {
      clauses.push('owner = ?');
      params.push(filter.owner);
    }
    if (filter.threadId !== undefined) {
      clauses.push('roz_session_id IN (SELECT id FROM roz_sessions WHERE thread_id IS ?)');
      params.push(filter.threadId);
    }
    if (filter.task !== undefined) {
      clauses.push('task_id IS ?');
      params.push(toNullableId(filter.task));
    }
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_runs WHERE ${clauses.join(' AND ')} LIMIT 1`).get(...params));
  },

  getLatestTaskRunStateAndProtocol(taskId: string): { state: string; protocol: string | null } | undefined {
    return getConnection()
      .prepare(
        `SELECT state, reporting_mode AS protocol
         FROM roz_runs
         WHERE task_id = ?
         ORDER BY seq DESC, created_at DESC
         LIMIT 1`,
      )
      .get(taskId) as { state: string; protocol: string | null } | undefined;
  },

  markActiveTaskRunEndRequested(taskId: string) {
    getConnection()
      .prepare("UPDATE roz_runs SET end_requested = 1 WHERE task_id = ? AND state = 'active'")
      .run(taskId);
  },

  listQueuedRunsForRozSessionCwd(owner: number, cwd: string) {
    const rows = getConnection()
      .prepare(
        `SELECT b.role, r.id, r.owner, r.task_id, r.roz_session_id, r.provider, r.model, r.permission_mode, r.effort
         FROM roz_runs r
         JOIN roz_sessions b ON b.id = r.roz_session_id
         WHERE r.owner = ? AND r.state = 'queued' AND b.cwd = ?
         ORDER BY r.seq ASC, r.created_at ASC`,
      )
      .all(owner, cwd) as Array<{
      id: string;
      owner: number;
      role: RozRun['role'];
      task_id: string | null;
      roz_session_id: string;
      provider: RozExecution['provider'];
      model: string;
      permission_mode: string;
      effort: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      owner: row.owner,
      task: row.task_id ?? '',
      role: row.role,
      rozSessionId: row.roz_session_id,
      provider: row.provider,
      model: row.model,
      permissionMode: row.permission_mode,
      effort: row.effort,
    }));
  },

  updateRunRozSession(runId: string, rozSessionId: string) {
    getConnection().prepare('UPDATE roz_runs SET roz_session_id = ? WHERE id = ?').run(rozSessionId, runId);
  },

  getLatestActiveMainRun(owner: number) {
    return getConnection()
      .prepare(
        `SELECT session_id AS session, roz_session_id AS rozSessionId, provider, model, effort,
                permission_mode AS permissionMode
         FROM roz_runs
         WHERE owner = ? AND task_id IS NULL AND state = 'active' AND session_id IS NOT NULL
           AND roz_session_id IN (SELECT id FROM roz_sessions WHERE thread_id IS NULL)
         ORDER BY seq DESC, created_at DESC
         LIMIT 1`,
      )
      .get(owner) as (RozExecution & { session: string; rozSessionId: string }) | undefined;
  },

  findResumableRun(sessionId: string): RozRun | undefined {
    const row = getConnection()
      .prepare(
        `SELECT r.*, b.role FROM roz_runs r
         JOIN roz_sessions b ON b.id = r.roz_session_id AND b.session_id = r.session_id
           AND b.owner = r.owner AND b.task_id IS r.task_id
         JOIN session_submissions s ON s.id = r.submission_id AND s.session_id = r.session_id AND s.user_id = r.owner
         JOIN users u ON u.id = r.owner
         LEFT JOIN roz_tasks t ON t.id = r.task_id AND t.owner = r.owner
         WHERE r.session_id = ? AND r.state = 'active' AND r.reported = 0
           AND (s.state IN ('running', 'interrupted', 'failed', 'cancelled')
             OR (b.role = 'reviewer' AND s.state = 'waiting-for-input'))
           AND (b.role <> 'reviewer' OR b.is_current = 1)
           AND (COALESCE(b.thread_id,t.origin_thread_id) IS NULL OR
             (b.is_current=1 AND r.scheduled_for IS NULL AND r.trigger_id IS NULL AND EXISTS (
                SELECT 1 FROM roz_threads h WHERE h.owner=r.owner AND h.id=COALESCE(b.thread_id,t.origin_thread_id)
                  AND h.archived_at IS NULL)))
           AND (r.task_id IS NULL OR (t.status IN ('running', 'queued') AND t.deletion = 0))
           AND r.seq = (SELECT MAX(seq) FROM roz_runs WHERE session_id = r.session_id AND submission_id IS NOT NULL)`,
      )
      .get(sessionId) as RozRunRow | undefined;
    return row ? decodeRun(row) : undefined;
  },

  markRunInterrupted(runId: string) {
    getConnection()
      .prepare("UPDATE roz_runs SET state = 'interrupted', capability = NULL, finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), runId);
  },

  updateRunForRestart(runId: string, submissionId: string | null, capability: string, input: string) {
    getConnection()
      .prepare('UPDATE roz_runs SET submission_id = ?, capability = ?, input = ? WHERE id = ?')
      .run(submissionId, capability, input, runId);
  },

  /** Runtime interceptor checks the actual dispatch, not a newer run in a reused session. */
  dispatchedTaskBinding(session: string, submission: string, owner: number) {
    return getConnection().prepare(`SELECT b.task_id AS task, b.cwd, b.role, r.id AS runId,
      CASE WHEN b.role='reviewer' AND json_extract(r.input, '$.review.action')='request_review'
        AND json_extract(r.input, '$.task.reviewPolicy.enabled')=1
        AND json_extract(r.input, '$.task.reviewPolicy.round') BETWEEN 1 AND json_extract(r.input, '$.task.reviewPolicy.maxRounds')
        THEN json_extract(r.input, '$.task.reviewPolicy.round') END AS reviewRound,
      json_extract(r.input, '$.restartInstruction') IS NOT NULL OR
        json_extract(r.input, '$.restartRecoveryCount') IS NOT NULL AS recovered,
      json_extract(r.input, '$.task.cwd') AS inputCwd,
      json_extract(r.input, '$.task.worktree.generation') AS generation
      FROM roz_sessions b LEFT JOIN roz_runs r ON r.roz_session_id=b.id AND r.owner=b.owner
        AND r.task_id=b.task_id AND r.session_id=b.session_id AND r.submission_id=? AND r.state='active'
      WHERE b.owner=? AND b.session_id=? AND b.task_id IS NOT NULL`)
      .get(submission, owner, session) as {
        task: string; cwd: string; inputCwd: string | null; generation: number | null;
        role: RozRun['role']; runId: string | null; reviewRound: number | null; recovered: number;
      } | undefined;
  },

  getActiveRunExecutionSnapshot(sessionId: string, submissionId: string, owner: number): RozExecution | undefined {
    return getConnection()
      .prepare(
        `SELECT provider, model, effort, permission_mode AS permissionMode
         FROM roz_runs
         WHERE session_id = ? AND submission_id = ? AND owner = ? AND state = 'active'`,
      )
      .get(sessionId, submissionId, owner) as RozExecution | undefined;
  },

  listEligibleRuns(now = new Date()): RozRun[] {
    const dayStartIso = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
    const rows = getConnection()
      .prepare(
        `SELECT r.*, b.role ${RUN_WITH_GOVERNANCE}
         JOIN roz_sessions b ON b.id = r.roz_session_id AND b.owner = r.owner AND b.task_id IS r.task_id
         WHERE (r.state = 'active' AND NOT EXISTS (
             SELECT 1 FROM sessions s WHERE s.session_id = r.session_id AND s.resume_after_restart = 1
           ))
           OR (${QUEUED_AND_READY})
         ORDER BY (r.state = 'active') DESC, r.priority DESC, r.seq ASC, r.created_at ASC`,
      )
      .all(dayStartIso) as RozRunRow[];
    return rows.map(decodeRun);
  },

  claimQueuedRun(runId: string, inputJson: string, capability: string, reportingMode: string | null = null): boolean {
    const now = new Date().toISOString();
    return (
      getConnection()
        .prepare(
          `UPDATE roz_runs
           SET state = 'active', input = ?, capability = ?, reporting_mode = COALESCE(?, reporting_mode),
               started_at = COALESCE(started_at, ?)
           WHERE id IN (SELECT r.id ${RUN_WITH_GOVERNANCE} WHERE r.id = ? AND ${QUEUED_AND_READY})`,
        )
        .run(inputJson, toNullableId(capability), toNullableId(reportingMode), now, runId, now.slice(0, 10) + 'T00:00:00.000Z').changes > 0
    );
  },

  /** Roz replacement retains the FIFO row and evidence, but never a prior branch's approval or handoff. */
  revokeWorktreeAuthorization(id: string) {
    const update = getConnection().prepare(`UPDATE roz_runs SET capability=NULL, input=json_remove(
      CASE WHEN json_extract(input,'$.review.action')='approve_review'
        THEN json_set(json_remove(input,'$.review'),'$.request','The branch changed. Recheck the task and request fresh review before deployment.')
        ELSE input END, '$.approvalQuestion', '$.humanReviewReply', '$.reviewGit')
      WHERE id=? AND state='queued' AND submission_id IS NULL`).run(id);
    if (!update.changes) throw new Error('Worktree 运行记录已改变。');
  },

  /** Roz worker fences every asynchronous preparation against this exact unsubmitted claim. */
  ownsWorktreeClaim(run: RozRun) {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_runs
      WHERE id=? AND owner=? AND task_id=? AND roz_session_id=? AND state='active'
        AND submission_id IS NULL AND reported=0`)
      .get(run.id, run.owner, run.task, run.rozSessionId));
  },

  /** Called inside the worker's task update transaction; do not rewrite input, seq, role or revision. */
  unclaimWorktreeRun(id: string) {
    const result = getConnection().prepare(`UPDATE roz_runs SET state='queued', started_at=NULL, capability=NULL
      WHERE id=? AND state='active' AND submission_id IS NULL`).run(id);
    if (!result.changes) throw new Error('Worktree 任务已投递。');
  },

  setRunSession(runId: string, sessionId: string) {
    getConnection()
      .prepare('UPDATE roz_runs SET session_id = ? WHERE id = ?')
      .run(toNullableId(sessionId), runId);
  },

  setRunSubmission(runId: string, submissionId: string, input?: string) {
    getConnection()
      .prepare('UPDATE roz_runs SET submission_id = ?, input = COALESCE(?, input) WHERE id = ?')
      .run(toNullableId(submissionId), input ?? null, runId);
  },

  hasAnyOpenWork(now = new Date()): boolean {
    const dayStartIso = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 WHERE
            EXISTS (SELECT 1 FROM roz_runs WHERE state = 'active')
            OR EXISTS (
              SELECT 1 ${RUN_WITH_GOVERNANCE} WHERE ${QUEUED_AND_READY}
            )
            OR EXISTS (SELECT 1 FROM roz_tasks WHERE deletion = 1)
            OR EXISTS (SELECT 1 FROM roz_profiles WHERE error = '' AND target <> '')`,
        )
        .get(dayStartIso),
    );
  },

  markRunReported(runId: string) {
    getConnection().prepare('UPDATE roz_runs SET reported = 1 WHERE id = ?').run(runId);
  },

  isRunEndRequested(runId: string): boolean {
    return Boolean(
      getConnection().prepare('SELECT 1 FROM roz_runs WHERE id = ? AND end_requested = 1').get(runId),
    );
  },

  /** The worker may attribute a session-wide usage snapshot only to its latest run. */
  isLatestSessionRun(sessionId: string, runId: string): boolean {
    const latest = getConnection().prepare('SELECT id FROM roz_runs WHERE session_id = ? ORDER BY seq DESC LIMIT 1')
      .get(sessionId) as { id: string } | undefined;
    return latest?.id === runId;
  },

  recordRunUsage(runId: string, tokensUsed: number | null, costUsd: number | null) {
    if (tokensUsed == null && costUsd == null) return;
    getConnection()
      .prepare(
        `UPDATE roz_runs
         SET tokens_used = COALESCE(?, tokens_used),
             cost_usd = COALESCE(?, cost_usd)
         WHERE id = ?`,
      )
      .run(tokensUsed, costUsd, runId);
  },

  /** Main settlement acknowledges only the snapshot attached to this run, never events that arrived later. */
  advanceMainTaskCursor(owner: number, rozSessionId: string, maxInjectedEventId: number) {
    getConnection().prepare(`UPDATE roz_sessions SET last_task_event_id = ?
      WHERE owner = ? AND id = ? AND task_id IS NULL AND COALESCE(last_task_event_id, 0) < ?`)
      .run(maxInjectedEventId, owner, rozSessionId, maxInjectedEventId);
  },

  settleActiveRun(
    runId: string,
    state: string,
    error: string,
    usage?: { tokensUsed?: number | null; costUsd?: number | null },
    stats?: RozRunStats,
  ): boolean {
    const db = getConnection();
    const nowIso = new Date().toISOString();
    const settled = db
      .prepare(
        `UPDATE roz_runs
         SET state = ?, capability = NULL, error = ?, finished_at = ?, run_stats_json = ?,
             tokens_used = COALESCE(?, tokens_used),
             cost_usd = COALESCE(?, cost_usd)
         WHERE id = ? AND state = 'active'
         RETURNING trigger_id`,
      )
      .get(state, error, nowIso, serializeStats(stats), usage?.tokensUsed ?? null, usage?.costUsd ?? null, runId) as
      | { trigger_id: string | null }
      | undefined;
    if (!settled) return false;
    if (settled.trigger_id) {
      if (state === 'succeeded') {
        db.prepare(
          `UPDATE roz_triggers
           SET last_succeeded_at = ?, last_error = NULL, updated_at = ?
           WHERE id = ?`,
        ).run(Date.now(), nowIso, settled.trigger_id);
      } else if (state === 'failed' || state === 'interrupted') {
        db.prepare(
          `UPDATE roz_triggers
           SET last_error = ?, updated_at = ?
           WHERE id = ?`,
        ).run(error || state, nowIso, settled.trigger_id);
      }
    }
    return true;
  },

  // ACP can finish without text after a successful tool-only report. Scope the
  // checkpoint to this active turn, never to a reusable session report token.
  readActiveReport(capability: string) {
    const row = getConnection().prepare(`SELECT reported, (
      SELECT MAX(e.id) FROM roz_timeline_entries e
      WHERE e.run_id = r.id AND e.entry_kind = 'task_event' AND e.role = 'progress'
    ) AS progress FROM roz_runs r WHERE r.id = ? AND r.state = 'active'`)
      .get(liveRozRunId(capability) ?? null) as { reported: number; progress: number | null } | undefined;
    return { reported: Boolean(row?.reported), progress: row?.progress ?? 0 };
  },

  // A progress receipt keeps the run open to later reports. For triggerless turns use the
  // run snapshot: adding a cron later must not exempt a one-off, nor may a policy edit
  // waive a review already required by the executor. Explicit once/deadline triggers win.
  needsExecutorReport(runId: string): boolean {
    return Boolean(getConnection().prepare(`SELECT 1 FROM roz_runs r
      JOIN roz_tasks t ON t.id = r.task_id
      JOIN roz_sessions b ON b.id = r.roz_session_id
      LEFT JOIN roz_triggers tr ON tr.id = r.trigger_id
      WHERE r.id = ? AND r.state = 'active' AND r.reporting_mode = 'tools' AND b.role = 'executor'
        AND r.reported = 0 AND t.deletion = 0 AND t.status <> 'stopping'
        AND (
          tr.kind IS 'deadline'
          OR (tr.kind IS 'cron' AND tr.sensor_state IS NOT NULL AND json_extract(tr.spec_json,'$.waitOnce')=1)
          -- Review handoffs and replies after a match/timeout have no trigger either.
          OR json_extract(r.input,'$.task.waitOutcome') IN ('matched','timed_out')
          OR (
            NOT (
              t.review_policy = '' AND json_extract(r.input, '$.task.reviewPolicy.enabled') IS NOT 1
              AND (tr.kind IS 'cron' OR (
                r.trigger_id IS NULL AND COALESCE(json_extract(r.input, '$.task.trackingCron'), '') <> ''
              ))
            )
            AND NOT EXISTS (SELECT 1 FROM roz_timeline_entries e
              WHERE e.run_id = r.id AND e.entry_kind = 'task_event' AND e.role = 'progress')
          )
        )`).get(runId));
  },

  getRunReportedFlag(runId: string): number {
    const row = getConnection()
      .prepare('SELECT reported FROM roz_runs WHERE id = ?')
      .get(runId) as { reported: number } | undefined;
    return row?.reported ?? 0;
  },

  deleteTaskRuns(owner: number, taskId: string) {
    const db = getConnection();
    db.prepare(`DELETE FROM roz_sensor_events WHERE trigger_id IN
      (SELECT id FROM roz_triggers WHERE owner=? AND task_id=?)`).run(owner, taskId);
    db.prepare(`UPDATE roz_triggers SET sensor_state=NULL, spec_json=json_remove(spec_json,'$.sensor')
      WHERE owner=? AND task_id=? AND sensor_state IS NOT NULL`).run(owner, taskId);
    getConnection().prepare('DELETE FROM roz_runs WHERE owner = ? AND task_id = ?').run(owner, taskId);
  },

  findLiveRunByCapability(capability: string) {
    const id = liveRozRunId(capability);
    if (!id) return;
    const row = getConnection().prepare(`SELECT r.*, b.role FROM roz_runs r
      JOIN roz_sessions b ON b.id=r.roz_session_id WHERE r.id=?`).get(id) as RozRunRow;
    return { ...decodeRun(row), capability };
  },

  findReportingRunByToken(token: string, session: string) {
    const row = getConnection()
      .prepare(
        `SELECT r.*, b.role
         FROM roz_sessions b
         JOIN roz_runs r ON r.roz_session_id = b.id AND r.session_id = b.session_id
           AND r.owner = b.owner AND r.task_id IS b.task_id
         JOIN sessions a ON a.session_id=b.session_id AND a.provider=b.provider AND a.isArchived=0
           AND (a.user_id=b.owner OR (a.user_id IS NULL AND b.provider<>'antigravity'))
         JOIN roz_tasks t ON t.id=b.task_id AND t.owner=b.owner AND t.deletion=0
         WHERE b.report_token = ? AND b.role = 'executor' AND b.task_id IS NOT NULL AND b.session_id = ?
           AND r.kind='task' AND r.provider=b.provider AND r.reporting_mode='tools'
           AND CASE WHEN json_valid(r.input) THEN json_extract(r.input,'$.review.action') IS NOT 'request_review' END
           AND (r.submission_id IS NULL OR EXISTS (SELECT 1 FROM session_submissions sub
             WHERE sub.id=r.submission_id AND sub.session_id=r.session_id AND sub.user_id=r.owner))
           AND b.is_current = 1 AND r.state IN ('active', 'succeeded')
           AND r.id = (SELECT last.id FROM roz_runs last
             WHERE last.roz_session_id=b.id AND last.session_id=b.session_id
             ORDER BY last.seq DESC, last.created_at DESC LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM roz_runs newer JOIN roz_sessions s ON s.id = newer.roz_session_id
             WHERE newer.task_id = r.task_id AND newer.owner = r.owner AND newer.seq > r.seq
             AND s.role = 'reviewer' AND newer.state IN ('queued','active'))
         LIMIT 1`,
      )
      .get(token, session) as RozRunRow | undefined;
    return row ? { ...decodeRun(row), capability: token, reportSession: session } : undefined;
  },
};
