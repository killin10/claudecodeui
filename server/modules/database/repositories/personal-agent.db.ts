import type { Database } from 'better-sqlite3';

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
} from '../../../../shared/personal-agent.js';

export type PersonalAgentWorkspaceRow = {
  owner: number;
  directory: string;
  target: string;
  error: string;
  revision: number;
  saved: number;
  renames: string;
  identity: string;
};

/** Initialized additively on both fresh installs and upgrades. Binding paths are stable across restarts. */
const PERSONAL_AGENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_workspaces (
 owner INTEGER PRIMARY KEY REFERENCES users(id), directory TEXT NOT NULL DEFAULT '',
 target TEXT NOT NULL DEFAULT '', renames TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
 saved INTEGER NOT NULL DEFAULT 0, identity TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_settings (
 owner INTEGER PRIMARY KEY REFERENCES users(id), settings TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_tasks (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL,
 requirement TEXT NOT NULL, criteria TEXT NOT NULL, approval INTEGER NOT NULL,
 model TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'queued',
 summary TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_task_list ON agent_tasks(owner,updated DESC);
CREATE TABLE IF NOT EXISTS agent_messages (
 id INTEGER PRIMARY KEY, owner INTEGER NOT NULL REFERENCES users(id), task TEXT NOT NULL,
 role TEXT NOT NULL, body TEXT NOT NULL, card TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS agent_conversation ON agent_messages(owner,task,id);
CREATE TABLE IF NOT EXISTS agent_bindings (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL, task TEXT NOT NULL, model TEXT NOT NULL,
 directory TEXT NOT NULL UNIQUE, session TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS agent_runs (
 id TEXT PRIMARY KEY, owner INTEGER NOT NULL, task TEXT NOT NULL, revision INTEGER NOT NULL,
 model TEXT NOT NULL, input TEXT NOT NULL, binding TEXT NOT NULL REFERENCES agent_bindings(id),
 state TEXT NOT NULL DEFAULT 'queued', session TEXT NOT NULL DEFAULT '', submission TEXT NOT NULL DEFAULT '',
 error TEXT NOT NULL DEFAULT '', capability TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS agent_work ON agent_runs(state);
CREATE TABLE IF NOT EXISTS agent_artifacts (
 id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES agent_tasks(id), run TEXT NOT NULL,
 version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(task,version)
);
CREATE TABLE IF NOT EXISTS agent_commands (
 owner INTEGER NOT NULL, id TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL,
 PRIMARY KEY(owner,id)
);
`;

/** Upgrade existing bindings and run snapshots to the executor they originally used. */
export function initializePersonalAgent(db: Database) {
  db.transaction(() => {
    db.exec(PERSONAL_AGENT_SCHEMA);
    const taskColumns = db.pragma('table_info(agent_tasks)') as { name: string }[];
    if (!taskColumns.some(column => column.name === 'deletion')) {
      db.exec('ALTER TABLE agent_tasks ADD COLUMN deletion INTEGER NOT NULL DEFAULT 0');
      // Previously created Codex threads keep their original dynamic tool schemas.
      const existing = db.pragma('table_info(agent_bindings)') as { name: string }[];
      if (existing.some(column => column.name === 'legacyTools'))
        db.exec("UPDATE agent_bindings SET legacyTools=1 WHERE provider='codex' AND session<>''");
    }
    db.exec(`CREATE TABLE IF NOT EXISTS agent_output_files (
      task TEXT NOT NULL REFERENCES agent_tasks(id), run TEXT NOT NULL, path TEXT NOT NULL,
      change TEXT NOT NULL, PRIMARY KEY(task,run,path)
    )`);
    const messageColumns = db.pragma('table_info(agent_messages)') as { name: string }[];
    if (!messageColumns.some(column => column.name === 'eventProvider')) {
      db.exec("ALTER TABLE agent_messages ADD COLUMN eventProvider TEXT; ALTER TABLE agent_messages ADD COLUMN eventModel TEXT; ALTER TABLE agent_messages ADD COLUMN filesReported INTEGER;");
    }
    if (!messageColumns.some(column => column.name === 'eventRun')) {
      db.exec(`ALTER TABLE agent_messages ADD COLUMN eventRun TEXT NOT NULL DEFAULT '';
        ALTER TABLE agent_messages ADD COLUMN eventTime INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE agent_tasks ADD COLUMN questionId TEXT NOT NULL DEFAULT '';
        UPDATE agent_tasks SET questionId=lower(hex(randomblob(16))) WHERE question<>'';
        INSERT INTO agent_messages(owner,task,role,body,card,eventRun,eventTime)
        SELECT owner,'','question',question,id,questionId,updated FROM agent_tasks WHERE question<>'';
        CREATE INDEX agent_task_events ON agent_messages(owner,id) WHERE eventTime>0;`);
    }
    for (const table of ['agent_tasks', 'agent_bindings']) {
      const columns = db.pragma('table_info(' + table + ')') as { name: string }[];
      if (!columns.some(column => column.name === 'cwd'))
        db.exec('ALTER TABLE ' + table + " ADD COLUMN cwd TEXT NOT NULL DEFAULT ''");
    }
    db.exec("CREATE INDEX IF NOT EXISTS agent_bound_session ON agent_bindings(session)");
    // Native transcripts can retain the directory recorded at thread creation. Indexing one must
    // preserve the live, verified cwd of the bound app session after a workspace move.
    db.exec(`CREATE TRIGGER IF NOT EXISTS agent_session_directory AFTER UPDATE OF project_path ON sessions
      WHEN EXISTS(SELECT 1 FROM agent_bindings WHERE session=NEW.session_id AND cwd<>'' AND cwd<>NEW.project_path)
      BEGIN UPDATE sessions SET project_path=(SELECT cwd FROM agent_bindings WHERE session=NEW.session_id)
        WHERE session_id=NEW.session_id; END`);
    // Remove legacy per-row snapshot triggers from earlier installs; artifacts and settings
    // files are now written directly on demand instead of dumping all tables every tick.
    for (const table of ['settings', 'messages', 'resources', 'tasks', 'artifacts', 'task_resources', 'runs']) {
      for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`DROP TRIGGER IF EXISTS agent_sync_${table}_${event}`);
      }
    }
    for (const table of ['agent_tasks', 'agent_runs', 'agent_bindings']) {
      const columns = db.pragma('table_info(' + table + ')') as { name: string }[];
      if (!columns.some(({ name }) => name === 'provider'))
        db.exec('ALTER TABLE ' + table + " ADD COLUMN provider TEXT NOT NULL DEFAULT 'opencode'");
      if (!columns.some(({ name }) => name === 'permissionMode'))
        db.exec('ALTER TABLE ' + table + " ADD COLUMN permissionMode TEXT NOT NULL DEFAULT 'default'");
      if (!columns.some(({ name }) => name === 'effort'))
        db.exec('ALTER TABLE ' + table + " ADD COLUMN effort TEXT NOT NULL DEFAULT ''");
    }
    const bindings = db.pragma('table_info(agent_bindings)') as { name: string }[];
    const runs = db.pragma('table_info(agent_runs)') as { name: string }[];
    if (!runs.some(column => column.name === 'reported')) db.exec('ALTER TABLE agent_runs ADD COLUMN reported INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS agent_runs_by_task ON agent_runs(task)');
    const hadReportToken = bindings.some(column => column.name === 'reportToken');
    if (!hadReportToken) {
      db.exec("ALTER TABLE agent_bindings ADD COLUMN reportToken TEXT NOT NULL DEFAULT ''");
      db.exec("CREATE UNIQUE INDEX agent_reporting_binding ON agent_bindings(reportToken) WHERE reportToken<>''");
    }
    if (!bindings.some(column => column.name === 'legacyTools')) {
      // Codex persists dynamic tool schemas when it creates a native thread.
      db.exec(`ALTER TABLE agent_bindings ADD COLUMN legacyTools INTEGER NOT NULL DEFAULT 0;
        UPDATE agent_bindings SET legacyTools=1 WHERE provider='codex' AND session IN
          (SELECT session_id FROM sessions WHERE provider_session_id <> '');`);
    }
    if (!hadReportToken) {
      db.exec("UPDATE agent_bindings SET legacyTools=1 WHERE provider='codex' AND task<>'' AND session<>''");
    }
    if (!taskColumns.some(column => column.name === 'trackingCron')) {
      db.exec(`ALTER TABLE agent_tasks ADD COLUMN trackingCron TEXT NOT NULL DEFAULT '';
        ALTER TABLE agent_tasks ADD COLUMN trackingZone TEXT NOT NULL DEFAULT '';
        ALTER TABLE agent_tasks ADD COLUMN nextCheck INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX agent_due_checks ON agent_tasks(nextCheck) WHERE nextCheck>0;
        UPDATE agent_bindings SET legacyTools=1 WHERE task='' AND provider='codex' AND session<>'';`);
    }
    // Remove unused legacy resource tables if present from earlier releases.
    db.exec('DROP TABLE IF EXISTS agent_task_resources; DROP TABLE IF EXISTS agent_resources;');
    db.exec(`CREATE TRIGGER IF NOT EXISTS agent_stop_tracking AFTER UPDATE OF status ON agent_tasks
      WHEN NEW.trackingCron<>'' AND NEW.status IN ('stopping','stopped','completed')
      BEGIN UPDATE agent_tasks SET trackingCron='',trackingZone='',nextCheck=0 WHERE id=NEW.id; END`);
  })();
}

/**
 * Persistence repository for the Personal Agent module (`agent_*` tables and
 * their joins with `sessions`, `session_submissions`, and `users`).
 * Used exclusively by `server/modules/personal-agent/` services and worker.
 */
export const personalAgentDb = {
  //----------------- COMMAND RECEIPTS ------------

  getCommand(owner: number, key: string) {
    return getConnection()
      .prepare('SELECT fingerprint,result FROM agent_commands WHERE owner=? AND id=?')
      .get(owner, key) as { fingerprint: string; result: string } | undefined;
  },

  insertCommand(owner: number, key: string, fingerprint: string, resultJson: string) {
    getConnection()
      .prepare('INSERT INTO agent_commands VALUES (?,?,?,?)')
      .run(owner, key, fingerprint, resultJson);
  },

  pruneOldCommands(keepPerOwner: number) {
    const db = getConnection();
    const owners = db.prepare('SELECT DISTINCT owner FROM agent_commands').all() as { owner: number }[];
    const stmt = db.prepare(`DELETE FROM agent_commands WHERE owner=? AND rowid NOT IN (
      SELECT rowid FROM agent_commands WHERE owner=? ORDER BY rowid DESC LIMIT ?
    )`);
    for (const { owner } of owners) {
      stmt.run(owner, owner, keepPerOwner);
    }
  },

  hasCommandCreatedTask(owner: number, runId: string, taskId: string): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM agent_commands WHERE owner=? AND id LIKE ?
           AND json_extract(result,'$.id')=? LIMIT 1`,
        )
        .get(owner, runId + ':create:%', taskId),
    );
  },

  //----------------- SETTINGS ------------

  getSettingsJson(owner: number): string | undefined {
    const row = getConnection()
      .prepare('SELECT settings FROM agent_settings WHERE owner=?')
      .get(owner) as { settings: string } | undefined;
    return row?.settings;
  },

  saveSettingsJson(owner: number, settingsJson: string) {
    getConnection()
      .prepare('INSERT OR REPLACE INTO agent_settings VALUES (?,?)')
      .run(owner, settingsJson);
  },

  //----------------- WORKSPACES ------------

  ensureWorkspace(owner: number, identity: string): PersonalAgentWorkspaceRow {
    const db = getConnection();
    db.prepare('INSERT OR IGNORE INTO agent_workspaces(owner,identity) VALUES (?,?)').run(owner, identity);
    return db.prepare('SELECT * FROM agent_workspaces WHERE owner=?').get(owner) as PersonalAgentWorkspaceRow;
  },

  getWorkspacePath(owner: number): string {
    const row = getConnection()
      .prepare('SELECT directory FROM agent_workspaces WHERE owner=?')
      .get(owner) as { directory: string } | undefined;
    return row?.directory ?? '';
  },

  isWorkspaceMoving(owner: number): boolean {
    return Boolean(
      getConnection()
        .prepare("SELECT 1 FROM agent_workspaces WHERE owner=? AND target<>''")
        .get(owner),
    );
  },

  listOtherOwnerWorkspaces(owner: number): Array<{ directory: string; target: string }> {
    return getConnection()
      .prepare('SELECT directory,target FROM agent_workspaces WHERE owner<>?')
      .all(owner) as Array<{ directory: string; target: string }>;
  },

  requestWorkspaceMove(owner: number, target: string, renamesJson: string, expectedDirectory: string): boolean {
    return (
      getConnection()
        .prepare(
          "UPDATE agent_workspaces SET target=?,renames=?,error='' WHERE owner=? AND directory=? AND (target='' OR target=?)",
        )
        .run(target, renamesJson, owner, expectedDirectory, target).changes > 0
    );
  },

  completeWorkspaceMove(owner: number, revision: number) {
    getConnection()
      .prepare("UPDATE agent_workspaces SET directory=target,target='',error='',saved=? WHERE owner=?")
      .run(revision, owner);
  },

  listPendingWorkspaceMoves(): PersonalAgentWorkspaceRow[] {
    return getConnection()
      .prepare("SELECT * FROM agent_workspaces WHERE error='' AND target<>''")
      .all() as PersonalAgentWorkspaceRow[];
  },

  failWorkspaceMove(owner: number, target: string, error: string) {
    getConnection()
      .prepare("UPDATE agent_workspaces SET target='',error=? WHERE owner=? AND target=?")
      .run(error, owner, target);
  },

  //----------------- BINDINGS ------------

  findLatestBinding(owner: number, taskId: string) {
    return getConnection()
      .prepare(
        'SELECT id,provider,model,cwd,legacyTools FROM agent_bindings WHERE owner=? AND task=? ORDER BY rowid DESC LIMIT 1',
      )
      .get(owner, taskId) as (AgentExecution & { id: string; cwd: string; legacyTools: number }) | undefined;
  },

  insertBinding(input: {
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
    getConnection()
      .prepare(
        'INSERT INTO agent_bindings(id,owner,task,model,directory,provider,effort,permissionMode,cwd,reportToken) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        input.id,
        input.owner,
        input.task,
        input.model,
        input.directory,
        input.provider,
        input.effort,
        input.permissionMode,
        input.cwd,
        input.reportToken,
      );
  },

  getBindingForSessionEnsure(owner: number, bindingId: string) {
    return getConnection()
      .prepare(
        "SELECT coalesce(nullif(cwd,''),directory) AS directory,provider,model,effort,permissionMode,session,task FROM agent_bindings WHERE owner=? AND id=?",
      )
      .get(owner, bindingId) as AgentExecution & { directory: string; session: string; task: string };
  },

  setBindingSession(bindingId: string, sessionId: string) {
    getConnection().prepare('UPDATE agent_bindings SET session=? WHERE id=?').run(sessionId, bindingId);
  },

  getBindingSession(bindingId: string): string {
    const row = getConnection()
      .prepare('SELECT session FROM agent_bindings WHERE id=?')
      .get(bindingId) as { session: string };
    return row.session;
  },

  getBindingSessionAndLegacy(bindingId: string) {
    return getConnection()
      .prepare('SELECT session,legacyTools FROM agent_bindings WHERE id=?')
      .get(bindingId) as { session: string; legacyTools: number };
  },

  findMainBindingBySession(sessionId: string, owner: number) {
    return getConnection()
      .prepare("SELECT id,provider,model FROM agent_bindings WHERE session=? AND owner=? AND task=''")
      .get(sessionId, owner) as (AgentExecution & { id: string }) | undefined;
  },

  listLegacyBindings(owner: number) {
    return getConnection()
      .prepare("SELECT id,directory,task FROM agent_bindings WHERE owner=? AND cwd='' ORDER BY rowid DESC")
      .all(owner) as Array<{ id: string; directory: string; task: string }>;
  },

  listRelocationCandidates(owner: number, currentDirectory: string) {
    return getConnection()
      .prepare(
        `SELECT b.id,b.session,b.provider,s.provider_session_id AS thread
         FROM agent_bindings b LEFT JOIN sessions s ON s.session_id=b.session LEFT JOIN agent_tasks t ON t.id=b.task
         WHERE b.owner=? AND b.cwd=? AND coalesce(t.cwd,'')='' AND b.rowid=(SELECT max(other.rowid) FROM agent_bindings other
         WHERE other.owner=b.owner AND other.task=b.task)`,
      )
      .all(owner, currentDirectory) as Array<{
      id: string;
      session: string;
      provider: string;
      thread: string | null;
    }>;
  },

  updateBindingCwd(bindingId: string, cwd: string) {
    getConnection().prepare('UPDATE agent_bindings SET cwd=? WHERE id=?').run(cwd, bindingId);
  },

  getFirstTaskBindingDirectory(owner: number, taskId: string): string | undefined {
    const row = getConnection()
      .prepare('SELECT directory FROM agent_bindings WHERE owner=? AND task=? ORDER BY rowid LIMIT 1')
      .get(owner, taskId) as { directory: string } | undefined;
    return row?.directory;
  },

  getLatestMainBindingDirectory(owner: number): string | undefined {
    const row = getConnection()
      .prepare("SELECT directory FROM agent_bindings WHERE owner=? AND task='' ORDER BY rowid DESC LIMIT 1")
      .get(owner) as { directory: string } | undefined;
    return row?.directory;
  },

  ensureBindingReportToken(bindingId: string, reportToken: string) {
    getConnection()
      .prepare("UPDATE agent_bindings SET reportToken=? WHERE id=? AND reportToken=''")
      .run(reportToken, bindingId);
  },

  clearTaskBindingReportTokens(owner: number, taskId: string) {
    getConnection()
      .prepare("UPDATE agent_bindings SET reportToken='' WHERE owner=? AND task=?")
      .run(owner, taskId);
  },

  listTaskSessionBindings(owner: number, taskId: string) {
    return getConnection()
      .prepare(
        `SELECT DISTINCT s.session_id,s.provider,s.provider_session_id FROM agent_bindings b
         JOIN sessions s ON s.session_id=b.session WHERE b.owner=? AND b.task=?`,
      )
      .all(owner, taskId) as Array<{ session_id: string; provider: string; provider_session_id: string | null }>;
  },

  //----------------- TASKS ------------

  getTask(owner: number, id: string): AgentTask | undefined {
    return getConnection()
      .prepare('SELECT * FROM agent_tasks WHERE id=? AND owner=? AND deletion<>2')
      .get(id, owner) as AgentTask | undefined;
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
  }) {
    getConnection()
      .prepare(
        `INSERT INTO agent_tasks(id,owner,title,requirement,criteria,approval,model,updated,provider,effort,permissionMode,cwd) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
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
      );
  },

  listTasks(owner: number, query: string, status: string, since: number, until: number, limit: number, offset: number): AgentTask[] {
    return getConnection()
      .prepare(
        `SELECT t.*,
          (SELECT m.id FROM agent_messages m WHERE m.owner=t.owner AND m.card=t.id AND m.role='question'
            AND m.eventRun=t.questionId ORDER BY m.id DESC LIMIT 1) AS questionEvent,
          (SELECT a.id FROM agent_artifacts a WHERE a.task=t.id ORDER BY a.version DESC LIMIT 1) AS latestArtifact,
          (SELECT f.path FROM agent_output_files f WHERE f.task=t.id ORDER BY f.rowid DESC LIMIT 1) AS latestFile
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
           SELECT 1 FROM agent_runs r WHERE r.task=t.id AND r.state IN ('queued','active')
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

  revertDeletingTaskToInterrupted(id: string, summary: string) {
    getConnection()
      .prepare("UPDATE agent_tasks SET deletion=0,status='interrupted',summary=?,revision=revision+1 WHERE id=?")
      .run(summary, id);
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
         AND NOT EXISTS(SELECT 1 FROM agent_runs WHERE task=t.id AND state='active')`,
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

  hasActiveOpenCodeToolReportingTask(): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 FROM agent_tasks t WHERE t.status='running' AND EXISTS (
             SELECT 1 FROM agent_runs r WHERE r.task=t.id AND r.provider='opencode' AND r.state='succeeded'
             AND json_extract(r.input,'$.reporting')='tools' AND r.rowid=(SELECT max(rowid) FROM agent_runs WHERE task=t.id)
           ) LIMIT 1`,
        )
        .get(),
    );
  },

  //----------------- MESSAGES & EVENTS ------------

  listMessages(owner: number, taskId: string, before: number, limit: number): AgentMessage[] {
    return (
      getConnection()
        .prepare(
          'SELECT id,task,role,body,card FROM agent_messages WHERE owner=? AND task=? AND id<? ORDER BY id DESC LIMIT ?',
        )
        .all(owner, taskId, before, limit) as AgentMessage[]
    ).reverse();
  },

  insertMessage(owner: number, taskId: string, role: string, body: string, card = ''): number {
    return Number(
      getConnection()
        .prepare('INSERT INTO agent_messages(owner,task,role,body,card) VALUES (?,?,?,?,?)')
        .run(owner, taskId, role, body, card).lastInsertRowid,
    );
  },

  getLatestTaskConversationEventId(owner: number, taskId: string, questionId: string): number | undefined {
    const row = getConnection()
      .prepare(
        `SELECT id FROM agent_messages WHERE owner=? AND card=? AND eventTime>0
         ORDER BY (role='question' AND eventRun=?) DESC,id DESC LIMIT 1`,
      )
      .get(owner, taskId, questionId) as { id: number } | undefined;
    return row?.id;
  },

  listTaskQuestions(owner: number, taskId: string): AgentMessage[] {
    return getConnection()
      .prepare(
        `SELECT id,task,role,body,card FROM agent_messages
         WHERE owner=? AND card=? AND role='question' AND eventTime>0 ORDER BY id DESC LIMIT 200`,
      )
      .all(owner, taskId) as AgentMessage[];
  },

  insertTaskEventMessage(run: AgentRun, kind: string, body: string, nowMs: number): number {
    const result = getConnection()
      .prepare(
        `INSERT INTO agent_messages
         (owner,task,role,body,card,eventRun,eventTime,eventProvider,eventModel) VALUES (?,'',?,?,?,?,?,?,?)`,
      )
      .run(run.owner, kind, body, run.task, run.id, nowMs, run.provider, run.model);
    return Number(result.lastInsertRowid);
  },

  markMessageFilesReported(eventId: number) {
    getConnection().prepare('UPDATE agent_messages SET filesReported=1 WHERE id=?').run(eventId);
  },

  insertDeletionIssueMessage(owner: number, taskId: string, body: string, nowMs: number) {
    getConnection()
      .prepare("INSERT INTO agent_messages(owner,task,role,body,card,eventTime) VALUES (?,'','issue',?,?,?)")
      .run(owner, body, taskId, nowMs);
  },

  snapshotDeletedTaskEventMetadata(owner: number, taskId: string) {
    getConnection()
      .prepare(
        `UPDATE agent_messages AS m SET (eventProvider,eventModel)=(
           SELECT provider,model FROM agent_runs WHERE task=m.card AND id=CASE WHEN instr(m.eventRun,':')>0
           THEN substr(m.eventRun,1,instr(m.eventRun,':')-1) ELSE m.eventRun END)
         WHERE owner=? AND card=? AND eventTime>0 AND eventProvider IS NULL`,
      )
      .run(owner, taskId);
  },

  deleteTaskMessages(owner: number, taskId: string) {
    getConnection().prepare('DELETE FROM agent_messages WHERE owner=? AND task=?').run(owner, taskId);
  },

  listTaskEvents(owner: number, after: number): AgentTaskEvent[] {
    const db = getConnection();
    const rows = db
      .prepare(
        `SELECT m.id,m.card AS task,t.title,(t.deletion=2) AS deleted,m.filesReported,m.role AS kind,m.body,m.eventTime AS time,m.eventRun AS run,coalesce(m.eventProvider,r.provider) AS provider,coalesce(m.eventModel,r.model) AS model
         FROM agent_messages m JOIN agent_tasks t ON t.id=m.card AND t.owner=m.owner
         LEFT JOIN agent_runs r ON r.owner=m.owner AND r.task=m.card AND r.id=
           CASE WHEN instr(m.eventRun,':')>0 THEN substr(m.eventRun,1,instr(m.eventRun,':')-1) ELSE m.eventRun END
         WHERE m.owner=? AND m.eventTime>0 AND m.id>? ORDER BY m.id LIMIT 100`,
      )
      .all(owner, after) as AgentTaskEvent[];
    const artifacts = db.prepare(
      `SELECT a.id,a.title,
         coalesce(nullif(w.directory,''), CASE WHEN t.deletion=2 THEN
           (SELECT directory FROM agent_bindings WHERE task=t.id ORDER BY rowid LIMIT 1) END)
           || '/.cloudcli-assistant/artifacts/' || a.task || '/' || a.version || '.md' AS path
       FROM agent_artifacts a JOIN agent_tasks t ON t.id=a.task LEFT JOIN agent_workspaces w ON w.owner=t.owner
       WHERE a.task=? AND a.run=? ORDER BY a.version`,
    );
    for (const row of rows) {
      row.artifacts = ['question', 'delivery'].includes(row.kind)
        ? (artifacts.all(row.task, row.run) as AgentTaskEvent['artifacts'])
        : [];
    }
    const files = db.prepare('SELECT path,change FROM agent_output_files WHERE task=? AND run=?');
    for (const row of rows) {
      row.files = files.all(row.task, row.run) as AgentTaskEvent['files'];
    }
    return rows;
  },

  getTaskContext(owner: number) {
    const db = getConnection();
    return {
      recent: db
        .prepare(
          `SELECT card AS taskId,eventRun AS run,role,body FROM agent_messages
           WHERE owner=? AND eventTime>0 ORDER BY id DESC LIMIT 16`,
        )
        .all(owner)
        .reverse(),
      questions: db
        .prepare(
          `SELECT id AS taskId,title,questionId,question,revision FROM agent_tasks
           WHERE owner=? AND deletion=0 AND question<>'' AND status NOT IN ('completed','stopped','stopping') ORDER BY updated DESC`,
        )
        .all(owner),
    };
  },

  getReferencedEvent(owner: number, eventId: string) {
    return getConnection()
      .prepare(
        `SELECT card AS taskId,role AS kind,eventRun AS reference,body
         FROM agent_messages WHERE id=? AND owner=? AND eventTime>0`,
      )
      .get(eventId, owner) as { taskId: string; kind: string; reference: string; body: string } | undefined;
  },

  //----------------- ARTIFACTS & OUTPUT FILES ------------

  listTaskArtifacts(taskId: string): AgentArtifact[] {
    return getConnection()
      .prepare('SELECT id,version,title,body FROM agent_artifacts WHERE task=? ORDER BY version DESC')
      .all(taskId) as AgentArtifact[];
  },

  listTaskArtifactVersions(taskId: string): Array<{ version: number; body: string }> {
    return getConnection()
      .prepare('SELECT version,body FROM agent_artifacts WHERE task=? ORDER BY version')
      .all(taskId) as Array<{ version: number; body: string }>;
  },

  listOwnerArtifacts(owner: number): Array<{ task: string; version: number; body: string }> {
    return getConnection()
      .prepare('SELECT a.task,a.version,a.body FROM agent_artifacts a JOIN agent_tasks t ON t.id=a.task WHERE t.owner=?')
      .all(owner) as Array<{ task: string; version: number; body: string }>;
  },

  listLatestRunArtifacts(taskId: string) {
    return getConnection()
      .prepare(
        `SELECT title,body,version FROM agent_artifacts WHERE run=(
           SELECT run FROM agent_artifacts WHERE task=? ORDER BY version DESC LIMIT 1
         ) ORDER BY version`,
      )
      .all(taskId);
  },

  insertArtifact(id: string, taskId: string, runId: string, title: string, body: string): number {
    const inserted = getConnection()
      .prepare(
        `INSERT INTO agent_artifacts(id,task,run,version,title,body) SELECT ?,?,?,COALESCE(MAX(version),0)+1,?,?
         FROM agent_artifacts WHERE task=? RETURNING version`,
      )
      .get(id, taskId, runId, title, body, taskId) as { version: number };
    return inserted.version;
  },

  listTaskOutputFiles(taskId: string): NonNullable<AgentDetail['files']> {
    return getConnection()
      .prepare('SELECT path,change FROM agent_output_files WHERE task=? ORDER BY rowid DESC')
      .all(taskId) as NonNullable<AgentDetail['files']>;
  },

  upsertOutputFile(taskId: string, runId: string, location: string, change: string) {
    getConnection()
      .prepare('INSERT OR REPLACE INTO agent_output_files VALUES (?,?,?,?)')
      .run(taskId, runId, location, change);
  },

  //----------------- RUNS ------------

  insertRun(input: {
    id: string;
    owner: number;
    task: string;
    revision: number;
    model: string;
    input: string;
    binding: string;
    provider: string;
    effort: string;
    permissionMode: string;
  }) {
    getConnection()
      .prepare(
        'INSERT INTO agent_runs(id,owner,task,revision,model,input,binding,provider,effort,permissionMode) VALUES (?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        input.id,
        input.owner,
        input.task,
        input.revision,
        input.model,
        input.input,
        input.binding,
        input.provider,
        input.effort,
        input.permissionMode,
      );
  },

  insertActiveMainRun(input: {
    id: string;
    owner: number;
    revision: number;
    model: string;
    input: string;
    binding: string;
    session: string;
    submission: string;
    capability: string;
    provider: string;
    effort: string;
    permissionMode: string;
  }) {
    getConnection()
      .prepare(
        `INSERT INTO agent_runs(id,owner,task,revision,model,input,binding,state,session,submission,capability,provider,effort,permissionMode)
         VALUES (?,?,'',?,?,?,?,'active',?,?,?,?,?,?)`,
      )
      .run(
        input.id,
        input.owner,
        input.revision,
        input.model,
        input.input,
        input.binding,
        input.session,
        input.submission,
        input.capability,
        input.provider,
        input.effort,
        input.permissionMode,
      );
  },

  listTaskRuns(owner: number, taskId: string): AgentDetail['runs'] {
    return getConnection()
      .prepare(
        "SELECT id,state,provider,model,effort,permissionMode,revision,session,submission,error,json_extract(input,'$.scheduledFor') AS scheduledFor FROM agent_runs WHERE owner=? AND task=? ORDER BY rowid DESC",
      )
      .all(owner, taskId) as AgentDetail['runs'];
  },

  reassignPendingRunsBinding(newBinding: string, oldBinding: string) {
    getConnection()
      .prepare(
        "UPDATE agent_runs SET binding=?,session='' WHERE binding=? AND submission='' AND state IN ('queued','active')",
      )
      .run(newBinding, oldBinding);
  },

  cancelQueuedTaskRuns(taskId: string) {
    getConnection()
      .prepare("UPDATE agent_runs SET state='cancelled' WHERE task=? AND state='queued'")
      .run(taskId);
  },

  hasActiveTaskRun(taskId: string): boolean {
    return Boolean(getConnection().prepare("SELECT id FROM agent_runs WHERE task=? AND state='active'").get(taskId));
  },

  hasQueuedTaskRun(taskId: string): boolean {
    return Boolean(getConnection().prepare("SELECT id FROM agent_runs WHERE task=? AND state='queued'").get(taskId));
  },

  hasActiveOwnerRun(owner: number): boolean {
    return Boolean(getConnection().prepare("SELECT 1 FROM agent_runs WHERE owner=? AND state='active'").get(owner));
  },

  hasQueuedRunForOwnerTask(owner: number, taskId: string): boolean {
    return Boolean(
      getConnection()
        .prepare("SELECT 1 FROM agent_runs WHERE owner=? AND task=? AND state='queued'")
        .get(owner, taskId),
    );
  },

  getLatestTaskRunStateAndProtocol(taskId: string): { state: string; protocol: string | null } {
    return getConnection()
      .prepare("SELECT state, json_extract(input,'$.reporting') AS protocol FROM agent_runs WHERE task=? ORDER BY rowid DESC LIMIT 1")
      .get(taskId) as { state: string; protocol: string | null };
  },

  markActiveTaskRunEndRequested(taskId: string) {
    getConnection()
      .prepare("UPDATE agent_runs SET error='end_requested' WHERE task=? AND state='active'")
      .run(taskId);
  },

  listQueuedRunsForBindingCwd(owner: number, cwd: string) {
    return getConnection()
      .prepare(
        `SELECT r.* FROM agent_runs r JOIN agent_bindings b ON b.id=r.binding
         WHERE r.owner=? AND r.state='queued' AND b.cwd=? ORDER BY r.rowid`,
      )
      .all(owner, cwd) as Array<AgentExecution & { id: string; owner: number; task: string; binding: string }>;
  },

  updateRunBinding(runId: string, bindingId: string) {
    getConnection().prepare('UPDATE agent_runs SET binding=? WHERE id=?').run(bindingId, runId);
  },

  getLatestActiveMainRun(owner: number) {
    return getConnection()
      .prepare(
        `SELECT session,binding,provider,model,effort,permissionMode
         FROM agent_runs WHERE owner=? AND task='' AND state='active' AND session<>'' ORDER BY rowid DESC LIMIT 1`,
      )
      .get(owner) as (AgentExecution & { session: string; binding: string }) | undefined;
  },

  findResumableRun(sessionId: string): AgentRun | undefined {
    return getConnection()
      .prepare(
        `SELECT r.* FROM agent_runs r
         JOIN agent_bindings b ON b.id=r.binding AND b.session=r.session AND b.owner=r.owner AND b.task=r.task
         JOIN session_submissions s ON s.id=r.submission AND s.session_id=r.session AND s.user_id=r.owner
         JOIN users u ON u.id=r.owner
         LEFT JOIN agent_tasks t ON t.id=r.task AND t.owner=r.owner
         WHERE r.session=? AND r.state='active' AND r.reported=0
           AND s.state IN ('running','interrupted','failed','cancelled')
           AND (r.task='' OR (t.status IN ('running','queued') AND t.deletion=0))
           AND r.rowid=(SELECT max(rowid) FROM agent_runs WHERE session=r.session AND submission<>'')`,
      )
      .get(sessionId) as AgentRun | undefined;
  },

  markRunInterrupted(runId: string) {
    getConnection().prepare("UPDATE agent_runs SET state='interrupted', capability='' WHERE id=?").run(runId);
  },

  updateRunForRestart(runId: string, submissionId: string, capability: string, instruction: string) {
    getConnection()
      .prepare("UPDATE agent_runs SET submission=?, capability=?, input=json_set(input,'$.restartInstruction',?) WHERE id=?")
      .run(submissionId, capability, instruction, runId);
  },

  getActiveRunExecutionSnapshot(sessionId: string, submissionId: string, owner: number): AgentExecution | undefined {
    return getConnection()
      .prepare(
        "SELECT provider,model,effort,permissionMode FROM agent_runs WHERE session=? AND submission=? AND owner=? AND state='active'",
      )
      .get(sessionId, submissionId, owner) as AgentExecution | undefined;
  },

  listEligibleRuns(): AgentRun[] {
    return getConnection()
      .prepare(
        `SELECT r.* FROM agent_runs r LEFT JOIN agent_tasks t ON t.id=r.task
         WHERE (r.state='active' AND NOT EXISTS (SELECT 1 FROM sessions s
           WHERE s.session_id=r.session AND s.resume_after_restart=1)) OR (r.state='queued' AND (r.task='' OR t.status IN ('queued','running'))
           AND NOT EXISTS(SELECT 1 FROM agent_runs earlier WHERE earlier.owner=r.owner AND earlier.task=r.task
             AND earlier.rowid<r.rowid AND earlier.state IN ('active','queued')))
         ORDER BY r.rowid`,
      )
      .all() as AgentRun[];
  },

  claimQueuedRun(runId: string, inputJson: string, capability: string): boolean {
    return (
      getConnection()
        .prepare("UPDATE agent_runs SET state='active',input=?,capability=? WHERE id=? AND state='queued'")
        .run(inputJson, capability, runId).changes > 0
    );
  },

  setRunSession(runId: string, sessionId: string) {
    getConnection().prepare('UPDATE agent_runs SET session=? WHERE id=?').run(sessionId, runId);
  },

  setRunSubmission(runId: string, submissionId: string) {
    getConnection().prepare('UPDATE agent_runs SET submission=? WHERE id=?').run(submissionId, runId);
  },

  hasAnyOpenWork(): boolean {
    return Boolean(
      getConnection()
        .prepare(
          `SELECT 1 WHERE
            EXISTS (SELECT 1 FROM agent_runs WHERE state IN ('active','queued'))
            OR EXISTS (SELECT 1 FROM agent_tasks WHERE deletion=1)
            OR EXISTS (SELECT 1 FROM agent_workspaces WHERE error='' AND target<>'')`,
        )
        .get(),
    );
  },

  markRunReported(runId: string) {
    getConnection().prepare('UPDATE agent_runs SET reported=1 WHERE id=?').run(runId);
  },

  isRunEndRequested(runId: string): boolean {
    return Boolean(
      getConnection().prepare("SELECT 1 FROM agent_runs WHERE id=? AND error='end_requested'").get(runId),
    );
  },

  settleActiveRun(runId: string, state: string, error: string): boolean {
    return (
      getConnection()
        .prepare("UPDATE agent_runs SET state=?,capability='',error=? WHERE id=? AND state='active'")
        .run(state, error, runId).changes > 0
    );
  },

  getRunReportedFlag(runId: string): number {
    const row = getConnection()
      .prepare('SELECT reported FROM agent_runs WHERE id=?')
      .get(runId) as { reported: number };
    return row.reported;
  },

  deleteTaskRuns(owner: number, taskId: string) {
    getConnection().prepare('DELETE FROM agent_runs WHERE owner=? AND task=?').run(owner, taskId);
  },

  findLiveRunByCapability(capability: string): (AgentRun & { capability: string }) | undefined {
    return getConnection()
      .prepare(
        `SELECT r.* FROM agent_runs r JOIN session_submissions s ON s.id=r.submission
         WHERE r.capability=? AND s.user_id=r.owner AND s.session_id=r.session AND r.state='active' AND s.state='running'`,
      )
      .get(capability) as (AgentRun & { capability: string }) | undefined;
  },

  findReportingRunByToken(token: string): (AgentRun & { capability: string }) | undefined {
    return getConnection()
      .prepare(
        `SELECT r.*,b.reportToken AS capability FROM agent_bindings b
         JOIN agent_runs r ON r.binding=b.id AND r.session=b.session AND r.owner=b.owner AND r.task=b.task
         WHERE b.reportToken=? AND b.task<>'' AND b.session<>'' AND r.state IN ('active','succeeded')
         AND b.rowid=(SELECT max(rowid) FROM agent_bindings WHERE owner=b.owner AND task=b.task)
         ORDER BY r.rowid DESC LIMIT 1`,
      )
      .get(token) as (AgentRun & { capability: string }) | undefined;
  },
};
