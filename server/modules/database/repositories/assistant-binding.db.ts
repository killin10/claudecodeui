import path from 'node:path';

import { getConnection, getDatabasePath } from '../connection.js';

// Cache only positive existence per SQLite connection so migrations/tests that
// create `agent_sessions` later on the same connection observe it immediately.
const agentSessionsTableExists = new WeakMap<object, boolean>();

/**
 * Checks whether the optional Personal Agent `agent_sessions` table has been initialized.
 * Consumed by `sessions.db.ts` and `projects.db.ts` to gate optional assistant-session SQL predicates.
 */
export function hasAgentBindingsTable(): boolean {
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
  if (!session || !hasAgentBindingsTable()) return false;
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
 * Consumed by Providers (`assistant-mcp-bridge.service.ts`) via `@/modules/database/index.js`.
 */
export function findActiveAssistantBinding(
  directory: string,
  session: string | null,
  submissionId: string,
): { owner: number; task: string; capability: string; context: string | null } | null {
  if (!hasAgentBindingsTable()) return null;
  const resolvedDirectory = path.resolve(directory);
  const row = getConnection()
    .prepare(
      `SELECT r.owner,
              COALESCE(r.task_id, '') AS task,
              CASE WHEN r.task_id IS NOT NULL AND json_extract(r.input, '$.reporting') = 'tools'
                THEN COALESCE(b.report_token, '') ELSE COALESCE(r.capability, '') END AS capability,
              CASE WHEN json_extract(r.input, '$.interactive') = 1
                OR json_type(r.input, '$.authorizedSources') = 'array' THEN r.input END AS context
       FROM agent_runs r
       JOIN agent_sessions b ON b.id = r.agent_session_id
       WHERE COALESCE(NULLIF(b.cwd, ''), b.directory) IN (?, ?)
         AND b.session_id = ?
         AND r.submission_id = ?
         AND r.state = 'active'
         AND r.session_id = b.session_id`,
    )
    .get(resolvedDirectory, directory, session, submissionId) as
    | { owner: number; task: string; capability: string; context: string | null }
    | undefined;
  return row ?? null;
}

/**
 * Resolves the displayable user request for older dispatcher turns whose full JSON context
 * was stored as native prompt text. Consumed by Providers history readers via `@/modules/database/index.js`.
 */
export function assistantHistoryRequest(session: string, content: string): string {
  if (!content.startsWith('{"instructions":') || !hasAgentBindingsTable()) return content;
  const row = getConnection()
    .prepare(
      `SELECT json_extract(r.input, '$.request') AS request
       FROM agent_runs r
       JOIN session_submissions s ON s.id = r.submission_id
       WHERE r.session_id = ? AND r.task_id IS NULL AND (s.content = ? OR r.input = ?)
       LIMIT 1`,
    )
    .get(session, content, content) as { request: string } | undefined;
  return row?.request ?? content;
}
