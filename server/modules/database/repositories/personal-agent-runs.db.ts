import { getConnection } from '@/modules/database/connection.js';
import type { AgentDetail, AgentExecution, AgentRun } from '@/shared/index.js';

/**
 * Persistence for Personal Agent session bindings and execution runs
 * (`agent_bindings`, `agent_runs`, and their joins with `sessions` and `session_submissions`).
 * Composed into `personalAgentDb` for `server/modules/personal-agent/`.
 */
export const personalAgentRunsDb = {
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
      .get(owner, bindingId) as (AgentExecution & { directory: string; session: string; task: string }) | undefined;
  },

  setBindingSession(bindingId: string, sessionId: string) {
    getConnection().prepare('UPDATE agent_bindings SET session=? WHERE id=?').run(sessionId, bindingId);
  },

  getBindingSession(bindingId: string): string | undefined {
    const row = getConnection()
      .prepare('SELECT session FROM agent_bindings WHERE id=?')
      .get(bindingId) as { session: string } | undefined;
    return row?.session;
  },

  getBindingSessionAndLegacy(bindingId: string): { session: string; legacyTools: number } | undefined {
    return getConnection()
      .prepare('SELECT session,legacyTools FROM agent_bindings WHERE id=?')
      .get(bindingId) as { session: string; legacyTools: number } | undefined;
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

  hasRunInState(filter: { owner?: number; task?: string; state: 'active' | 'queued' }): boolean {
    const clauses = ['state=?'];
    const params: Array<string | number> = [filter.state];
    if (filter.owner !== undefined) {
      clauses.push('owner=?');
      params.push(filter.owner);
    }
    if (filter.task !== undefined) {
      clauses.push('task=?');
      params.push(filter.task);
    }
    return Boolean(getConnection().prepare(`SELECT 1 FROM agent_runs WHERE ${clauses.join(' AND ')} LIMIT 1`).get(...params));
  },

  getLatestTaskRunStateAndProtocol(taskId: string): { state: string; protocol: string | null } | undefined {
    return getConnection()
      .prepare("SELECT state, json_extract(input,'$.reporting') AS protocol FROM agent_runs WHERE task=? ORDER BY rowid DESC LIMIT 1")
      .get(taskId) as { state: string; protocol: string | null } | undefined;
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
      .get(runId) as { reported: number } | undefined;
    return row?.reported ?? 0;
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
