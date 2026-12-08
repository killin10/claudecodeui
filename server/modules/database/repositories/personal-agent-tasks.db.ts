import { getConnection } from '@/modules/database/connection.js';
import type {
  AgentArtifact,
  AgentDetail,
  AgentExecution,
  AgentMessage,
  AgentRun,
  AgentStatus,
  AgentTask,
  AgentTaskEvent,
} from '@/shared/index.js';

/** Raw task event row before service-layer attachment of artifact paths and output files. */
type PersonalAgentTaskEventRow = Omit<AgentTaskEvent, 'artifacts' | 'files'>;

/** Raw artifact row returned for batch attachment onto task timeline events. */
type PersonalAgentEventArtifactRow = {
  id: string;
  task: string;
  timelineEntryId: number | null;
  title: string;
  version: number;
  baseDirectory: string | null;
};

/** Raw output file row returned for batch attachment onto task timeline events. */
type PersonalAgentEventFileRow = {
  task: string;
  timelineEntryId: number | null;
  path: string;
  change: 'created' | 'modified';
};

/** SQL expression projecting normalized `(run_id, report_key)` into the legacy `run` DTO string. */
const TIMELINE_RUN_REF_SQL = `CASE
  WHEN m.run_id IS NOT NULL AND m.report_key IS NOT NULL THEN m.run_id || ':' || m.report_key
  ELSE COALESCE(m.run_id, m.report_key, '')
END`;

function toNullableId(value: string | null | undefined): string | null {
  return value && value.length > 0 ? value : null;
}

/**
 * Persistence for Personal Agent tasks, timeline entries, artifacts, and output
 * files (`agent_tasks`, `agent_timeline_entries`, `agent_artifacts`, `agent_output_files`).
 * Composed into `personalAgentDb` for `server/modules/personal-agent/`.
 */
export const personalAgentTasksDb = {
  //----------------- TASKS ------------

  getTask(owner: number, id: string): AgentTask | undefined {
    return getConnection()
      .prepare('SELECT * FROM agent_tasks WHERE id=? AND owner=? AND deletion<>2')
      .get(id, owner) as AgentTask | undefined;
  },

  isTaskCreatedByRun(owner: number, taskId: string, runId: string): boolean {
    return Boolean(
      getConnection()
        .prepare('SELECT 1 FROM agent_tasks WHERE id = ? AND owner = ? AND created_by_run_id = ? LIMIT 1')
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
    createdByRunId?: string | null;
  }) {
    getConnection()
      .prepare(
        `INSERT INTO agent_tasks(id,owner,title,requirement,criteria,approval,model,updated,provider,effort,permissionMode,cwd,created_by_run_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.id,
        input.owner,
        input.title,
        input.requirement,
        input.criteria,
        input.approval,
        input.model,
        input.updated,
        input.provider,
        input.effort,
        input.permissionMode,
        input.cwd,
        input.createdByRunId ?? null,
      );
  },

  listTasks(owner: number, query: string, status: string, since: number, until: number, limit: number, offset: number): AgentTask[] {
    return getConnection()
      .prepare(
        `SELECT t.*,
          (SELECT m.id FROM agent_timeline_entries m
            WHERE m.owner=t.owner AND m.subject_task_id=t.id AND m.entry_kind='task_event' AND m.role='question'
              AND ${TIMELINE_RUN_REF_SQL}=t.questionId
            ORDER BY m.id DESC LIMIT 1) AS questionEvent,
          (SELECT a.id FROM agent_artifacts a WHERE a.task_id=t.id ORDER BY a.version DESC LIMIT 1) AS latestArtifact,
          (SELECT f.path FROM agent_output_files f WHERE f.task_id=t.id ORDER BY f.id DESC LIMIT 1) AS latestFile
          FROM agent_tasks t WHERE owner=? AND deletion<>2 AND instr(lower(title),lower(?))>0 AND (?='' OR status=?)
        AND updated BETWEEN ? AND ? ORDER BY updated DESC,rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(owner, query, status, status, since, until, limit, offset) as AgentTask[];
  },

  updateTaskTracking(owner: number, id: string, cron: string, timezone: string, nextCheck: number) {
    getConnection()
      .prepare('UPDATE agent_tasks SET trackingCron=?,trackingZone=?,nextCheck=? WHERE id=? AND owner=?')
      .run(cron, timezone, nextCheck, id, owner);
  },

  listDueCheckTasks(nowMs: number): Array<{ id: string; owner: number }> {
    return getConnection()
      .prepare(
        `SELECT id,owner FROM agent_tasks t WHERE nextCheck>0 AND nextCheck<=?
         AND status='running' AND deletion=0 AND question='' AND NOT EXISTS (
           SELECT 1 FROM agent_runs r WHERE r.task_id=t.id AND r.state IN ('queued','active')
         ) ORDER BY nextCheck LIMIT 64`,
      )
      .all(nowMs) as Array<{ id: string; owner: number }>;
  },

  advanceTaskCheck(id: string, nextCheckMs: number, nowMs: number, expectedCheckMs: number): boolean {
    return (
      getConnection()
        .prepare(
          `UPDATE agent_tasks SET nextCheck=?,revision=revision+1,updated=? WHERE id=?
           AND nextCheck=? AND status='running' AND deletion=0`,
        )
        .run(nextCheckMs, nowMs, id, expectedCheckMs).changes > 0
    );
  },

  clearTaskApproval(id: string) {
    getConnection().prepare('UPDATE agent_tasks SET approval=0 WHERE id=?').run(id);
  },

  updateTaskAfterReply(id: string, status: string, question: string, questionId: string, updated: number) {
    getConnection()
      .prepare('UPDATE agent_tasks SET revision=revision+1, status=?, question=?, questionId=?, updated=? WHERE id=?')
      .run(status, question, questionId, updated, id);
  },

  markTaskDeleting(id: string, updated: number) {
    getConnection()
      .prepare("UPDATE agent_tasks SET deletion=1,status='stopping',revision=revision+1,updated=? WHERE id=?")
      .run(updated, id);
  },

  bumpTaskRevision(id: string, updated: number) {
    getConnection()
      .prepare('UPDATE agent_tasks SET revision=revision+1,updated=? WHERE id=?')
      .run(updated, id);
  },

  updateTaskCwd(id: string, cwd: string, updated: number) {
    getConnection()
      .prepare('UPDATE agent_tasks SET cwd=?,revision=revision+1,updated=? WHERE id=?')
      .run(cwd, updated, id);
  },

  updateTaskExecution(id: string, execution: AgentExecution, updated: number) {
    getConnection()
      .prepare(
        'UPDATE agent_tasks SET provider=?,model=?,effort=?,permissionMode=?,revision=revision+1,updated=? WHERE id=?',
      )
      .run(execution.provider, execution.model, execution.effort, execution.permissionMode, updated, id);
  },

  clearTaskQuestion(id: string) {
    getConnection().prepare("UPDATE agent_tasks SET question='',questionId='' WHERE id=?").run(id);
  },

  updateTaskStatus(id: string, status: AgentStatus, updated: number) {
    getConnection()
      .prepare('UPDATE agent_tasks SET status=?,revision=revision+1,updated=? WHERE id=?')
      .run(status, updated, id);
  },

  markTaskRunningIfQueued(id: string) {
    getConnection()
      .prepare("UPDATE agent_tasks SET status='running' WHERE id=? AND status IN ('queued','running') AND deletion=0")
      .run(id);
  },

  updateTaskReport(id: string, status: AgentStatus, question: string, questionId: string, summary: string, updated: number) {
    getConnection()
      .prepare('UPDATE agent_tasks SET status=?,question=?,questionId=?,summary=?,updated=?,revision=revision+1 WHERE id=?')
      .run(status, question, questionId, summary, updated, id);
  },

  updateTaskSummary(owner: number, id: string, summary: string, updated: number) {
    getConnection()
      .prepare('UPDATE agent_tasks SET summary=?,updated=? WHERE owner=? AND id=?')
      .run(summary, updated, owner, id);
  },

  completeTaskDeletion(owner: number, id: string) {
    getConnection()
      .prepare(
        `UPDATE agent_tasks SET deletion=2,status='stopped',requirement='',criteria='',summary='',
         question='',questionId='',revision=revision+1 WHERE owner=? AND id=? AND deletion=1`,
      )
      .run(owner, id);
  },

  failTaskDeletion(id: string, summary: string, updated: number) {
    getConnection()
      .prepare("UPDATE agent_tasks SET deletion=0,status='interrupted',summary=?,updated=?,revision=revision+1 WHERE id=?")
      .run(summary, updated, id);
  },

  listPendingDeletionTasks(): Array<{ id: string; owner: number }> {
    return getConnection()
      .prepare(
        `SELECT id,owner FROM agent_tasks t WHERE deletion=1
         AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE task_id=t.id AND state='active')`,
      )
      .all() as Array<{ id: string; owner: number }>;
  },

  findNextDueCheckTime(): number | null {
    const row = getConnection()
      .prepare(
        `SELECT MIN(nextCheck) AS nextCheck FROM agent_tasks
         WHERE nextCheck>0 AND status='running' AND deletion=0 AND question=''`,
      )
      .get() as { nextCheck: number | null } | undefined;
    return row?.nextCheck ?? null;
  },

  hasActiveToolReportingTaskForProvider(provider: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM agent_tasks t WHERE t.status='running' AND EXISTS (
             SELECT 1 FROM agent_runs r WHERE r.task_id=t.id AND r.provider=? AND r.state='succeeded'
             AND json_extract(r.input,'$.reporting')='tools' AND r.seq=(SELECT max(seq) FROM agent_runs WHERE task_id=t.id)
           ) LIMIT 1`,
        )
        .get(provider),
    );
  },

  //----------------- TIMELINE ENTRIES & EVENTS ------------

  listMessages(owner: number, taskId: string, before: number, limit: number): AgentMessage[] {
    const streamTaskId = toNullableId(taskId);
    return (
      getConnection()
        .prepare(
          `SELECT id, COALESCE(stream_task_id, '') AS task, role, body, COALESCE(subject_task_id, '') AS card
           FROM agent_timeline_entries
           WHERE owner = ? AND stream_task_id IS ? AND id < ?
           ORDER BY id DESC LIMIT ?`,
        )
        .all(owner, streamTaskId, before, limit) as AgentMessage[]
    ).reverse();
  },

  insertMessage(owner: number, taskId: string, role: string, body: string, card = ''): number {
    return Number(
      getConnection()
        .prepare(
          `INSERT INTO agent_timeline_entries (owner, stream_task_id, entry_kind, role, body, subject_task_id)
           VALUES (?, ?, 'message', ?, ?, ?)`,
        )
        .run(owner, toNullableId(taskId), role, body, toNullableId(card)).lastInsertRowid,
    );
  },

  getLatestTaskConversationEventId(owner: number, taskId: string, questionId: string): number | undefined {
    const row = getConnection()
      .prepare(
        `SELECT m.id FROM agent_timeline_entries m
         WHERE m.owner = ? AND m.subject_task_id = ? AND m.entry_kind = 'task_event'
         ORDER BY (m.role = 'question' AND ${TIMELINE_RUN_REF_SQL} = ?) DESC, m.id DESC
         LIMIT 1`,
      )
      .get(owner, taskId, questionId) as { id: number } | undefined;
    return row?.id;
  },

  listTaskQuestions(owner: number, taskId: string): AgentMessage[] {
    return getConnection()
      .prepare(
        `SELECT id, COALESCE(stream_task_id, '') AS task, role, body, COALESCE(subject_task_id, '') AS card
         FROM agent_timeline_entries
         WHERE owner = ? AND subject_task_id = ? AND entry_kind = 'task_event' AND role = 'question'
         ORDER BY id DESC LIMIT 200`,
      )
      .all(owner, taskId) as AgentMessage[];
  },

  insertTaskEventMessage(
    run: AgentRun,
    kind: string,
    body: string,
    nowMs: number,
    reportKey: string | null = null,
  ): number {
    const result = getConnection()
      .prepare(
        `INSERT INTO agent_timeline_entries (
           owner, stream_task_id, entry_kind, role, body, subject_task_id,
           run_id, report_key, event_time, event_provider, event_model
         ) VALUES (?, NULL, 'task_event', ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        run.model,
      );
    return Number(result.lastInsertRowid);
  },

  markMessageFilesReported(eventId: number) {
    getConnection().prepare('UPDATE agent_timeline_entries SET files_reported = 1 WHERE id = ?').run(eventId);
  },

  insertDeletionIssueMessage(owner: number, taskId: string, body: string, nowMs: number) {
    getConnection()
      .prepare(
        `INSERT INTO agent_timeline_entries (owner, stream_task_id, entry_kind, role, body, subject_task_id, event_time)
         VALUES (?, NULL, 'task_event', 'issue', ?, ?, ?)`,
      )
      .run(owner, body, taskId, nowMs);
  },

  snapshotDeletedTaskEventMetadata(owner: number, taskId: string) {
    getConnection()
      .prepare(
        `UPDATE agent_timeline_entries AS m
         SET (event_provider, event_model) = (
           SELECT r.provider, r.model FROM agent_runs r WHERE r.id = m.run_id
         )
         WHERE m.owner = ? AND m.subject_task_id = ? AND m.entry_kind = 'task_event'
           AND m.event_provider IS NULL AND m.run_id IS NOT NULL`,
      )
      .run(owner, taskId);
  },

  deleteTaskMessages(owner: number, taskId: string) {
    getConnection()
      .prepare('DELETE FROM agent_timeline_entries WHERE owner = ? AND stream_task_id = ?')
      .run(owner, taskId);
  },

  listRawTaskEvents(owner: number, after: number): PersonalAgentTaskEventRow[] {
    return getConnection()
      .prepare(
        `SELECT
           m.id,
           m.subject_task_id AS task,
           t.title,
           (t.deletion = 2) AS deleted,
           m.files_reported AS filesReported,
           m.role AS kind,
           m.body,
           m.event_time AS time,
           ${TIMELINE_RUN_REF_SQL} AS run,
           COALESCE(m.event_provider, r.provider) AS provider,
           COALESCE(m.event_model, r.model) AS model
         FROM agent_timeline_entries m
         JOIN agent_tasks t ON t.id = m.subject_task_id AND t.owner = m.owner
         LEFT JOIN agent_runs r ON r.id = m.run_id
         WHERE m.owner = ? AND m.entry_kind = 'task_event' AND m.id > ?
         ORDER BY m.id
         LIMIT 100`,
      )
      .all(owner, after) as PersonalAgentTaskEventRow[];
  },

  listEventArtifactsForEntries(entryIds: number[]): PersonalAgentEventArtifactRow[] {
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
             (SELECT directory FROM agent_sessions WHERE task_id = t.id ORDER BY generation ASC, rowid ASC LIMIT 1) END) AS baseDirectory
         FROM agent_artifacts a
         JOIN agent_tasks t ON t.id = a.task_id
         LEFT JOIN agent_assistants w ON w.owner = t.owner
         WHERE a.timeline_entry_id IN (${placeholders})
         ORDER BY a.version`,
      )
      .all(...entryIds) as PersonalAgentEventArtifactRow[];
  },

  listOutputFilesForEntries(entryIds: number[]): PersonalAgentEventFileRow[] {
    if (!entryIds.length) return [];
    const placeholders = entryIds.map(() => '?').join(',');
    return getConnection()
      .prepare(
        `SELECT task_id AS task, timeline_entry_id AS timelineEntryId, path, change
         FROM agent_output_files
         WHERE timeline_entry_id IN (${placeholders})
         ORDER BY id ASC`,
      )
      .all(...entryIds) as PersonalAgentEventFileRow[];
  },

  getTaskContext(owner: number): {
    recent: Array<{ taskId: string; run: string; role: string; body: string }>;
    questions: Array<{ taskId: string; title: string; questionId: string; question: string; revision: number }>;
  } {
    const db = getConnection();
    return {
      recent: (
        db
          .prepare(
            `SELECT m.subject_task_id AS taskId, ${TIMELINE_RUN_REF_SQL} AS run, m.role, m.body
             FROM agent_timeline_entries m
             WHERE m.owner = ? AND m.entry_kind = 'task_event'
             ORDER BY m.id DESC LIMIT 16`,
          )
          .all(owner) as Array<{ taskId: string; run: string; role: string; body: string }>
      ).reverse(),
      questions: db
        .prepare(
          `SELECT id AS taskId,title,questionId,question,revision FROM agent_tasks
           WHERE owner=? AND deletion=0 AND question<>'' AND status NOT IN ('completed','stopped','stopping') ORDER BY updated DESC`,
        )
        .all(owner) as Array<{ taskId: string; title: string; questionId: string; question: string; revision: number }>,
    };
  },

  getReferencedEvent(owner: number, eventId: string) {
    return getConnection()
      .prepare(
        `SELECT m.subject_task_id AS taskId, m.role AS kind, ${TIMELINE_RUN_REF_SQL} AS reference, m.body
         FROM agent_timeline_entries m
         WHERE m.id = ? AND m.owner = ? AND m.entry_kind = 'task_event'`,
      )
      .get(eventId, owner) as { taskId: string; kind: string; reference: string; body: string } | undefined;
  },

  //----------------- ARTIFACTS & OUTPUT FILES ------------

  listTaskArtifacts(taskId: string): AgentArtifact[] {
    return getConnection()
      .prepare('SELECT id, version, title, body FROM agent_artifacts WHERE task_id = ? ORDER BY version DESC')
      .all(taskId) as AgentArtifact[];
  },

  listTaskArtifactVersions(taskId: string): Array<{ version: number; body: string }> {
    return getConnection()
      .prepare('SELECT version, body FROM agent_artifacts WHERE task_id = ? ORDER BY version')
      .all(taskId) as Array<{ version: number; body: string }>;
  },

  listOwnerArtifacts(owner: number): Array<{ task: string; version: number; body: string }> {
    return getConnection()
      .prepare(
        `SELECT a.task_id AS task, a.version, a.body
         FROM agent_artifacts a
         JOIN agent_tasks t ON t.id = a.task_id
         WHERE t.owner = ?`,
      )
      .all(owner) as Array<{ task: string; version: number; body: string }>;
  },

  listLatestRunArtifacts(taskId: string): Array<{ title: string; body: string; version: number }> {
    return getConnection()
      .prepare(
        `SELECT a.title, a.body, a.version
         FROM agent_artifacts a
         JOIN (
           SELECT timeline_entry_id, run_id, report_key
           FROM agent_artifacts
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
        `INSERT INTO agent_artifacts (id, task_id, run_id, report_key, timeline_entry_id, version, title, body)
         SELECT ?, ?, ?, ?, ?, COALESCE(MAX(version), 0) + 1, ?, ?
         FROM agent_artifacts WHERE task_id = ?
         RETURNING version`,
      )
      .get(id, taskId, toNullableId(runId), toNullableId(reportKey), timelineEntryId, title, body, taskId) as {
      version: number;
    };
    return inserted.version;
  },

  listTaskOutputFiles(taskId: string): NonNullable<AgentDetail['files']> {
    return getConnection()
      .prepare('SELECT path, change FROM agent_output_files WHERE task_id = ? ORDER BY id DESC')
      .all(taskId) as NonNullable<AgentDetail['files']>;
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
        `INSERT INTO agent_output_files (task_id, run_id, report_key, timeline_entry_id, path, change)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id, timeline_entry_id, path) DO UPDATE SET
           run_id = excluded.run_id,
           report_key = excluded.report_key,
           change = excluded.change`,
      )
      .run(taskId, toNullableId(runId), toNullableId(reportKey), timelineEntryId, location, change);
  },
};
