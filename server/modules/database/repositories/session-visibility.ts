import { getConnection } from '@/modules/database/connection.js';
import { hasAgentSessionsTable } from '@/modules/database/repositories/assistant-session.db.js';
import { isOwnerScopedProvider, OWNER_SCOPED_PROVIDERS } from '@/shared/index.js';

/**
 * Shared SQL visibility predicate for owner-scoped providers (`antigravity`) and
 * Personal Agent sessions. Fail-closed when `userId` is null or omitted unless
 * `allowUnscoped` is explicitly requested by an internal administrative check.
 * Consumed by `sessions.db.ts` and `session-control.db.ts`.
 */
export function ownerVisibilityFilter(
  userId: number | null | undefined,
  options: { alias?: string; excludeAssistantSessions?: boolean; allowUnscoped?: boolean } = {},
): { clause: string; params: number[] } {
  const { alias = '', excludeAssistantSessions = false, allowUnscoped = false } = options;
  if (allowUnscoped && userId === undefined) return { clause: '', params: [] };
  const prefix = `${alias || 'sessions'}.`;
  const hasAgentSessions = hasAgentSessionsTable();
  const ownerScopedSqlList = OWNER_SCOPED_PROVIDERS.map((provider) => `'${provider}'`).join(', ');
  if (userId === null || userId === undefined) {
    const assistantClause = hasAgentSessions
      ? ` AND NOT EXISTS (SELECT 1 FROM agent_sessions b WHERE b.session_id = ${prefix}session_id)`
      : '';
    return {
      clause: ` AND ${prefix}provider NOT IN (${ownerScopedSqlList})${assistantClause}`,
      params: [],
    };
  }
  const assistantClause = !hasAgentSessions
    ? ''
    : excludeAssistantSessions
      ? `AND NOT EXISTS (SELECT 1 FROM agent_sessions b WHERE b.session_id = ${prefix}session_id)`
      : `AND NOT EXISTS (SELECT 1 FROM agent_sessions b WHERE b.session_id = ${prefix}session_id AND b.owner <> ?)`;
  return {
    clause: ` AND (${prefix}provider NOT IN (${ownerScopedSqlList}) OR ${prefix}user_id = ?) ${assistantClause}`,
    params: !hasAgentSessions || excludeAssistantSessions ? [userId] : [userId, userId],
  };
}

/**
 * Authorizes access to any indexed session: ordinary workspaces are shared,
 * while owner-scoped providers (`antigravity`) and assistant sessions require
 * a matching authenticated owner id.
 * Consumed by `sessions.db.ts`.
 */
export function canAccessIndexedSession(session: string, owner: unknown): boolean {
  const query = hasAgentSessionsTable()
    ? `SELECT s.provider, s.user_id, b.owner AS assistant_owner
       FROM sessions s LEFT JOIN agent_sessions b ON b.session_id = s.session_id
       WHERE s.session_id = ? OR s.provider_session_id = ?
       ORDER BY (s.session_id = ?) DESC LIMIT 1`
    : `SELECT s.provider, s.user_id, NULL AS assistant_owner
       FROM sessions s
       WHERE s.session_id = ? OR s.provider_session_id = ?
       ORDER BY (s.session_id = ?) DESC LIMIT 1`;
  const row = getConnection()
    .prepare(query)
    .get(session, session, session) as
    | { provider: string; user_id: number | null; assistant_owner: number | null }
    | undefined;
  if (!row) return true;
  const ownerScoped = isOwnerScopedProvider(row.provider);
  if (!ownerScoped && row.assistant_owner == null) return true;
  const ownerId =
    typeof owner === 'number' || (typeof owner === 'string' && owner.trim() !== '') ? Number(owner) : NaN;
  if (!Number.isSafeInteger(ownerId)) return false;
  if (ownerScoped && row.user_id !== ownerId) return false;
  if (row.assistant_owner != null && row.assistant_owner !== ownerId) return false;
  return true;
}

/**
 * SQL clause hiding Personal Agent task/assistant workspaces from ordinary project listings.
 * Consumed by `projects.db.ts`.
 */
export function projectAssistantExclusionClause(tableAlias = 'projects'): string {
  return hasAgentSessionsTable()
    ? ` AND NOT EXISTS (SELECT 1 FROM agent_sessions b WHERE b.directory=${tableAlias}.project_path)`
    : '';
}
