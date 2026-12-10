import path from 'node:path';

import { getConnection, getDatabasePath } from '../connection.js';

// Cache only positive existence per SQLite connection so migrations/tests that
// create `agent_sessions` later on the same connection observe it immediately.
const agentSessionsTableExists = new WeakMap<object, boolean>();

/**
 * Checks whether the optional Personal Agent `agent_sessions` table has been initialized.
 * Consumed by `session-visibility.ts` and `assistant-session.db.ts` to gate optional assistant-session SQL predicates.
 */
export function hasAgentSessionsTable(): boolean {
  const db = getConnection();
  if (agentSessionsTableExists.get(db)) {
    return true;
  }
  const exists = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_sessions'").get(),
  );
  if (exists) {
    agentSessionsTableExists.set(db, true);
  }
  return exists;
}

/**
 * Identifies workspace directories allocated exclusively by the Personal Agent task store.
 * Consumed by Providers, Projects, and WebSocket sidebar/watcher filters via `@/modules/database/index.js`.
 */
export function assistantWorkspace(directory: string | null | undefined): boolean {
  return Boolean(
    directory &&
      path.dirname(path.resolve(directory)) ===
        path.resolve(path.dirname(getDatabasePath()), 'assistant-workspaces'),
  );
}

/**
 * Checks whether a session ID (app or provider-native) is bound to a Personal Agent task/workspace.
 * Consumed by Providers, Session Control, Schedules, and WebSocket via `@/modules/database/index.js`.
 */
export function assistantSession(session: string | null | undefined): boolean {
  if (!session || !hasAgentSessionsTable()) return false;
  return Boolean(
    getConnection()
      .prepare(
        `SELECT 1 FROM agent_sessions WHERE session_id = ? OR session_id = (
           SELECT session_id FROM sessions WHERE provider_session_id = ? LIMIT 1)`,
      )
      .get(session, session),
  );
}

/**
 * Pure persistence lookup for an active assistant run matching `(directory, session, submissionId)`.
 * Consumed by Personal Agent (`assistant-runtime-interceptor.ts`) via `@/modules/database/index.js`.
 */
export function findActiveAssistantContext(
  directory: string,
  session: string | null,
  submissionId: string,
  turnScoped = false,
): { owner: number; task: string; capability: string; reportToken: string; context: string | null } | null {
  if (!hasAgentSessionsTable()) return null;
  const resolvedDirectory = path.resolve(directory);
  const row = getConnection()
    .prepare(
      `SELECT r.owner,
              COALESCE(r.task_id, '') AS task,
              CASE WHEN @turnScoped = 0 AND r.task_id IS NOT NULL AND r.reporting_mode = 'tools'
                THEN COALESCE(b.report_token, '') ELSE COALESCE(r.capability, '') END AS capability,
              CASE WHEN r.task_id IS NOT NULL AND r.reporting_mode = 'tools'
                THEN COALESCE(b.report_token, '') ELSE '' END AS reportToken,
              CASE WHEN @turnScoped = 1 OR json_extract(r.input, '$.interactive') = 1
                OR json_type(r.input, '$.authorizedSources') = 'array' THEN r.input END AS context
       FROM agent_runs r
       JOIN agent_sessions b ON b.id = r.agent_session_id
       WHERE COALESCE(NULLIF(b.cwd, ''), b.directory) IN (@resolvedDirectory, @directory)
         AND b.session_id = @session
         AND r.submission_id = @submissionId
         AND r.state = 'active'
         AND r.session_id = b.session_id
         AND (@turnScoped = 0 OR EXISTS (
           SELECT 1 FROM session_submissions s
           WHERE s.id = r.submission_id AND s.session_id = r.session_id
             AND s.user_id = r.owner AND s.state = 'running'
         ))`,
    )
    .get({ turnScoped: Number(turnScoped), resolvedDirectory, directory, session, submissionId }) as
    | { owner: number; task: string; capability: string; reportToken: string; context: string | null }
    | undefined;
  return row ?? null;
}

/**
 * Resolves the displayable user request for assistant turns whose full JSON context
 * was stored as native prompt text (legacy runs and oversized-context fallbacks).
 * Matches strictly on `agent_runs.input` so user-pasted JSON is never misidentified
 * or collided with another turn's `session_submissions.content`.
 * Consumed by Providers history readers via `@/modules/database/index.js`.
 */
export function assistantHistoryRequest(session: string, content: string): string {
  if (!content.startsWith('{') || !hasAgentSessionsTable()) return content;
  const row = getConnection()
    .prepare(
      `SELECT json_extract(r.input, '$.request') AS request
       FROM agent_runs r
       WHERE r.session_id = ? AND r.task_id IS NULL AND r.input = ?
       ORDER BY r.seq DESC
       LIMIT 1`,
    )
    .get(session, content) as { request: unknown } | undefined;
  return typeof row?.request === 'string' ? row.request : content;
}
