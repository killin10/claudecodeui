import type { Database } from 'better-sqlite3';

import { ensureTrigger, getConnection } from '@/modules/database/connection.js';

const DEFAULT_RECEIPT_TTL_DAYS = 30;
const ROZ_COMMAND_SCOPE = 'roz.command';

const IDEMPOTENCY_RECEIPTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS idempotency_receipts (
  user_id INTEGER NOT NULL,
  scope TEXT NOT NULL,
  token TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,
  session_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY(user_id, scope, token)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_receipts_session
  ON idempotency_receipts(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_idempotency_receipts_created
  ON idempotency_receipts(created_at DESC);
`;

// Retire bindings before ON DELETE SET NULL loses the runtime id. Keep the rows for run history.
const IDEMPOTENCY_RECEIPTS_DELETE_SESSION_TRIGGER_SQL = `CREATE TRIGGER idempotency_receipts_delete_session BEFORE DELETE ON sessions
BEGIN
  UPDATE roz_sessions SET is_current = 0 WHERE session_id = OLD.session_id AND is_current = 1;
  UPDATE idempotency_receipts
  SET response = json_object('sessionId', OLD.session_id, 'deleted', json('true'))
  WHERE session_id = OLD.session_id;
END`;

/** initializeRoz installs this after legacy binding tables have been renamed to roz_sessions. */
export function initializeSessionDeletionTrigger(db: Database): void {
  ensureTrigger(db, 'idempotency_receipts_delete_session', IDEMPOTENCY_RECEIPTS_DELETE_SESSION_TRIGGER_SQL);
}

function tableExists(db: Database, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

function extractReceiptSessionId(response: unknown, explicitSessionId?: string | null): string | null {
  if (typeof explicitSessionId === 'string' && explicitSessionId.trim()) {
    return explicitSessionId.trim();
  }
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    const candidate = (response as Record<string, unknown>).sessionId;
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  return null;
}

/**
 * Creates the unified `idempotency_receipts` table, atomically migrates any legacy
 * `session_control_receipts` and `agent_commands` rows before dropping both tables.
 * Consumed by `init-db.ts`.
 */
export function initializeIdempotencyReceiptsSchema(db: Database): void {
  db.transaction(() => {
    db.exec(IDEMPOTENCY_RECEIPTS_SCHEMA_SQL);
    db.exec('DROP TRIGGER IF EXISTS session_control_delete_receipts');
    db.exec('DROP INDEX IF EXISTS session_control_receipt_session');

    if (tableExists(db, 'session_control_receipts')) {
      const cols = (db.pragma('table_info(session_control_receipts)') as Array<{ name: string }>)
        .map((column) => column.name);
      const sessionIdExpr = cols.includes('session_id')
        ? "COALESCE(session_id, CASE WHEN json_type(response, '$.sessionId') = 'text' THEN json_extract(response, '$.sessionId') END)"
        : "CASE WHEN json_type(response, '$.sessionId') = 'text' THEN json_extract(response, '$.sessionId') END";
      const createdAtExpr = cols.includes('created_at')
        ? "COALESCE(NULLIF(created_at, ''), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))"
        : "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

      db.exec(`
        INSERT INTO idempotency_receipts (user_id, scope, token, fingerprint, response, session_id, created_at)
        SELECT user_id, operation, token, fingerprint, response, ${sessionIdExpr}, ${createdAtExpr}
        FROM session_control_receipts
        ORDER BY rowid ASC
        ON CONFLICT(user_id, scope, token) DO NOTHING;
        DROP TABLE session_control_receipts;
      `);
    }

    if (tableExists(db, 'agent_commands')) {
      db.exec(`
        INSERT INTO idempotency_receipts (user_id, scope, token, fingerprint, response, session_id, created_at)
        SELECT owner, '${ROZ_COMMAND_SCOPE}', id, fingerprint, result, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM agent_commands
        ORDER BY rowid ASC
        ON CONFLICT(user_id, scope, token) DO NOTHING;
        DROP TABLE agent_commands;
      `);
    }
  })();
}

/**
 * Unified idempotency receipt repository shared across Session Control
 * and Roz commands with explicit `session_id` tracking and TTL + count pruning.
 * Consumed by `session-control.db.ts`, `roz-workspace.db.ts`, and tests.
 */
export const idempotencyReceiptsDb = {
  /** Reads a stored receipt by `(userId, scope, token)`. */
  get(userId: number, scope: string, token: string): { fingerprint: string; response: string } | undefined {
    return getConnection()
      .prepare('SELECT fingerprint, response FROM idempotency_receipts WHERE user_id = ? AND scope = ? AND token = ?')
      .get(userId, scope, token) as { fingerprint: string; response: string } | undefined;
  },

  /** Persists a serialized receipt with automatic `session_id` extraction and UTC `created_at`. */
  save(
    userId: number,
    scope: string,
    token: string,
    fingerprint: string,
    response: unknown,
    sessionId?: string | null,
  ): void {
    const serialized = typeof response === 'string' ? response : JSON.stringify(response);
    const resolvedSessionId = extractReceiptSessionId(response, sessionId);
    getConnection()
      .prepare(
        `INSERT INTO idempotency_receipts (user_id, scope, token, fingerprint, response, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, scope, token, fingerprint, serialized, resolvedSessionId, new Date().toISOString());
  },

  /**
   * Prunes ordinary session-control receipts older than `maxAgeDays` and retains at most
   * the newest `keep` remaining entries ordered by `created_at DESC, rowid DESC`.
   * Roz commands are pruned separately. Roz session creation receipts (`scope = 'create' AND token LIKE 'roz.%'`)
   * are preserved so retries after UI language changes keep matching the original fingerprint.
   */
  pruneSessionControl(keep = 2000, maxAgeDays = DEFAULT_RECEIPT_TTL_DAYS, nowMs = Date.now()): number {
    const db = getConnection();
    const limit = Math.max(0, Math.floor(keep));
    const cutoffIso = maxAgeDays > 0 ? new Date(nowMs - maxAgeDays * 24 * 60 * 60 * 1000).toISOString() : null;
    const eligible = `scope <> '${ROZ_COMMAND_SCOPE}' AND NOT (scope = 'create' AND token LIKE 'roz.%')`;
    return db.transaction(() => {
      let deleted = 0;
      if (cutoffIso) {
        deleted += db
          .prepare(`DELETE FROM idempotency_receipts WHERE ${eligible} AND created_at < ?`)
          .run(cutoffIso).changes;
      }
      deleted += db
        .prepare(
          `DELETE FROM idempotency_receipts
           WHERE ${eligible}
             AND rowid NOT IN (
               SELECT rowid FROM idempotency_receipts
               WHERE ${eligible}
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?
             )`,
        )
        .run(limit).changes;
      return deleted;
    })();
  },

  /**
   * Prunes Roz command receipts (`scope = 'roz.command'`) older than `maxAgeDays`
   * and retains at most the newest `keepPerOwner` entries per user.
   */
  pruneRozCommands(keepPerOwner = 1000, maxAgeDays = DEFAULT_RECEIPT_TTL_DAYS, nowMs = Date.now()): number {
    const db = getConnection();
    const limit = Math.max(0, Math.floor(keepPerOwner));
    const cutoffIso = maxAgeDays > 0 ? new Date(nowMs - maxAgeDays * 24 * 60 * 60 * 1000).toISOString() : null;
    return db.transaction(() => {
      let deleted = 0;
      if (cutoffIso) {
        deleted += db
          .prepare(`DELETE FROM idempotency_receipts WHERE scope = ? AND created_at < ?`)
          .run(ROZ_COMMAND_SCOPE, cutoffIso).changes;
      }
      const owners = db
        .prepare('SELECT DISTINCT user_id FROM idempotency_receipts WHERE scope = ?')
        .all(ROZ_COMMAND_SCOPE) as Array<{ user_id: number }>;
      const pruneOwner = db.prepare(
        `DELETE FROM idempotency_receipts
         WHERE scope = ? AND user_id = ?
           AND rowid NOT IN (
             SELECT rowid FROM idempotency_receipts
             WHERE scope = ? AND user_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )`,
      );
      for (const { user_id: owner } of owners) {
        deleted += pruneOwner.run(ROZ_COMMAND_SCOPE, owner, ROZ_COMMAND_SCOPE, owner, limit).changes;
      }
      return deleted;
    })();
  },
};
