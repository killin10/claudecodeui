import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';

import { canonicalFuturePath } from '@/shared/index.js';
import type { ActiveRozRunContext, RozMemoryTask } from '@/shared/index.js';

import { getConnection, getDatabasePath } from '../connection.js';
import { isRetainedRozWorkspace } from '../roz-storage-directories.js';

import { decodeWorktree } from './roz-tasks.db.js';

/** Roz and ordinary Worktrees share the same reserved root, independent of DB aliases. */
export function rozWorktreeRoot(): string {
  return path.join(path.dirname(canonicalFuturePath(getDatabasePath())), 'roz-worktrees');
}

/** Database and Worktrees protect both the reserved spelling and symlink aliases of managed entries. */
export function isRozWorktree(directory: string, root = rozWorktreeRoot()): boolean {
  const inside = (candidate: string) => {
    const relative = path.relative(root, candidate);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (inside(path.resolve(directory))) return true;
  try { return inside(canonicalFuturePath(directory)); }
  catch { return false; } // A stale ordinary project may no longer be traversable.
}

// Cache only positive existence per SQLite connection so migrations/tests that
// create `roz_sessions` later on the same connection observe it immediately.
const rozSessionsTableExists = new WeakMap<object, boolean>();

/**
 * Checks whether the optional Roz `roz_sessions` table has been initialized.
 * Consumed by `session-visibility.ts` and `roz-session.db.ts` to gate optional roz-session SQL predicates.
 */
export function hasRozSessionsTable(): boolean {
  const db = getConnection();
  if (rozSessionsTableExists.get(db)) {
    return true;
  }
  const exists = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='roz_sessions'").get(),
  );
  if (exists) {
    rozSessionsTableExists.set(db, true);
  }
  return exists;
}

/**
 * Identifies workspace directories allocated exclusively by the Roz task store.
 * Consumed by Providers, Projects, and WebSocket sidebar/watcher filters via `@/modules/database/index.js`.
 */
export function rozWorkspace(directory: string | null | undefined): boolean {
  if (!directory) return false;
  const dbRoot = path.dirname(getDatabasePath());
  const resolved = path.resolve(directory);
  return isRozWorktree(resolved) || path.dirname(resolved) === path.resolve(dbRoot, 'roz-workspaces') || isRetainedRozWorkspace(dbRoot, resolved);
}

/**
 * Checks whether a session ID (app or provider-native) is bound to a Roz task/workspace.
 * Consumed by Providers, Session Control, and WebSocket via `@/modules/database/index.js`.
 */
export function rozSession(session: string | null | undefined): boolean {
  if (!session || !hasRozSessionsTable()) return false;
  return Boolean(
    getConnection()
      .prepare(
        `SELECT 1 FROM roz_sessions WHERE session_id = ? OR session_id = (
           SELECT session_id FROM sessions WHERE provider_session_id = ? LIMIT 1)`,
      )
      .get(session, session),
  );
}

// SQLite stores only the rotation nonce in the historical capability column.
// The actual bearer is bound to a submission and dies with this server process.
const runKey = randomBytes(32);
const runScope = `json_array(r.capability, r.id, r.owner, r.task_id, b.id, b.role, r.session_id, r.submission_id, r.provider)`;
const sideOrigin = 'COALESCE(b.thread_id,t.origin_thread_id)';
const liveBinding = `
  FROM roz_runs r
  JOIN roz_sessions b ON b.id=r.roz_session_id AND b.owner=r.owner AND b.task_id IS r.task_id
    AND b.session_id=r.session_id AND b.provider=r.provider AND b.is_current=1
  JOIN sessions a ON a.session_id=r.session_id AND a.provider=r.provider AND a.isArchived=0
    AND (a.user_id=r.owner OR (a.user_id IS NULL AND b.provider<>'antigravity'))
  JOIN session_submissions s ON s.id=r.submission_id AND s.user_id=r.owner AND s.session_id=r.session_id
  LEFT JOIN roz_tasks t ON t.id=r.task_id AND t.owner=r.owner
  WHERE (${sideOrigin} IS NULL OR EXISTS (SELECT 1 FROM roz_threads h
      WHERE h.owner=r.owner AND h.id=${sideOrigin} AND h.archived_at IS NULL))
    AND r.state='active' AND NULLIF(r.capability,'') IS NOT NULL
    AND ((r.task_id IS NULL AND r.kind='main' AND r.scheduled_for IS NULL AND r.trigger_id IS NULL AND b.role='executor')
      OR (r.task_id IS NOT NULL AND r.kind='task'
        AND b.role=CASE WHEN NOT json_valid(r.input) THEN NULL
          WHEN json_extract(r.input,'$.review.action')='request_review' THEN 'reviewer' ELSE 'executor' END
        AND t.id IS NOT NULL))`;

function runToken(scope: string) {
  return createHmac('sha256', runKey).update(scope).digest();
}

/** Resolves live native credentials for roz-runs.db. Only active scopes are compared, without a persistent bearer cache. */
export function liveRozRunId(token: string) {
  if (!/^[a-f0-9]{64}$/.test(token)) return;
  const candidate = Buffer.from(token, 'hex');
  const rows = getConnection().prepare(`SELECT r.id, ${runScope} AS scope ${liveBinding}
    AND s.state IN ('running','waiting-for-input')`).iterate() as Iterable<{ id: string; scope: string }>;
  for (const row of rows) {
    if (timingSafeEqual(candidate, runToken(row.scope))) return row.id;
  }
}

/** Roz dispatch resolves the same credentials for every provider. Only prompt placement varies by host. */
export function findActiveRozContext(
  directory: string,
  session: string | null,
  submissionId: string,
  turnScoped = false,
): (ActiveRozRunContext & { memoryTask?: RozMemoryTask }) | null {
  if (!hasRozSessionsTable()) return null;
  const resolvedDirectory = isRozWorktree(directory) ? canonicalFuturePath(directory) : path.resolve(directory);
  const row = getConnection().prepare(`
    SELECT r.owner, b.role, ${sideOrigin} AS thread, COALESCE(r.task_id, '') AS task, ${runScope} AS scope,
           json_extract(r.input, '$.task.reviewPolicy.enabled') AS reviewEnabled,
           CASE WHEN b.cwd=a.project_path AND b.cwd=@directory THEN t.cwd END AS source,
           t.worktree, t.status, t.deletion,
           CASE WHEN r.task_id IS NOT NULL AND r.reporting_mode='tools' AND b.role='executor'
             THEN COALESCE(b.report_token, '') ELSE '' END AS reportToken,
           CASE WHEN @turnScoped=1 OR json_extract(r.input, '$.interactive')=1
             OR json_type(r.input, '$.sensorBatch')='object'
             OR json_type(r.input, '$.authorizedSources')='array' THEN r.input END AS context
    ${liveBinding}
      AND COALESCE(NULLIF(b.cwd, ''), b.directory) IN (@resolvedDirectory, @directory)
      AND b.session_id=@session AND r.submission_id=@submissionId AND s.state='running'`)
    .get({ turnScoped: Number(turnScoped), resolvedDirectory, directory, session, submissionId }) as
      | (Omit<ActiveRozRunContext, 'capability' | 'reviewEnabled'> & { scope: string; thread: string|null; reviewEnabled: number | null;
          source: string | null; worktree: string | null; status: RozMemoryTask['status']; deletion: number })
      | undefined;
  if (!row) return null;
  const { scope, reviewEnabled, thread, source, worktree, status, deletion, ...context } = row;
  // Internal only: the runtime removes the binding before returning provider credentials.
  const memoryTask = source && context.task && context.context
    ? { id: context.task, cwd: source, worktree: decodeWorktree(worktree), status, deletion } : undefined;
  return { ...context, ...(memoryTask && { memoryTask }), ...(thread && {sideChat:true}), reviewEnabled: Boolean(reviewEnabled), capability: runToken(scope).toString('hex') };
}

/**
 * Resolves the displayable user request for Roz turns whose full JSON context
 * was stored as native prompt text (legacy runs and oversized-context fallbacks).
 * Matches strictly on `roz_runs.input` so user-pasted JSON is never misidentified
 * or collided with another turn's `session_submissions.content`.
 * Consumed by Providers history readers via `@/modules/database/index.js`.
 */
export function rozHistoryRequest(session: string, content: string): string {
  if (!content.startsWith('{') || !hasRozSessionsTable()) return content;
  const row = getConnection()
    .prepare(
      `SELECT json_extract(r.input, '$.request') AS request
       FROM roz_runs r
       WHERE r.session_id = ? AND r.task_id IS NULL AND r.input = ?
       ORDER BY r.seq DESC
       LIMIT 1`,
    )
    .get(session, content) as { request: unknown } | undefined;
  return typeof row?.request === 'string' ? row.request : content;
}
