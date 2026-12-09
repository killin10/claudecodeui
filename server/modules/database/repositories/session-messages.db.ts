import { setImmediate } from 'node:timers/promises';

import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
import { sessionExtensionsDb } from '@/modules/database/repositories/session-extensions.db.js';
import type { FetchHistoryOptions, LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

const SESSION_MESSAGES_SCHEMA_SQL = `
-- Managed conversation transcripts for providers without a readable native transcript store.
CREATE TABLE IF NOT EXISTS session_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  role TEXT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE(session_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_session_messages_session_seq
  ON session_messages(session_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_session_messages_search
  ON session_messages(session_id, id)
  WHERE kind = 'text' AND role IN ('user', 'assistant');
`;

function tableExists(db: Database, tableName: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName),
  );
}

/**
 * Creates `session_messages` and atomically migrates any legacy `acp_chat_messages`
 * rows in original insertion order before dropping the legacy table.
 * Consumed by `init-db.ts`.
 */
export function initializeSessionMessagesSchema(db: Database): void {
  db.transaction(() => {
    db.exec(SESSION_MESSAGES_SCHEMA_SQL);
    if (tableExists(db, 'acp_chat_messages')) {
      db.exec(`
        INSERT INTO session_messages (session_id, message_id, kind, role, payload, created_at)
        SELECT
          m.session_id,
          m.message_id,
          COALESCE(NULLIF(json_extract(m.message, '$.kind'), ''), 'text'),
          json_extract(m.message, '$.role'),
          m.message,
          COALESCE(NULLIF(json_extract(m.message, '$.timestamp'), ''), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        FROM acp_chat_messages m
        JOIN sessions s ON s.session_id = m.session_id
        ORDER BY m.rowid ASC
        ON CONFLICT(session_id, message_id) DO NOTHING;
        DROP TABLE acp_chat_messages;
      `);
    }
  })();
}

/**
 * Managed session transcript repository for providers without readable native transcript files
 * (such as ACP / Antigravity). Updates retain their original `id` sequence order.
 * Consumed by `providers` (runtime, terminal handoff, conversation search) and `sessions.db.ts`.
 */
export const sessionMessagesDb = {
  /** Stream visible conversation text in bounded pages, skipping non-text payloads via partial index. */
  async *searchMessages(sessionId: string, userId: number, isAborted: () => boolean) {
    const page = getConnection().prepare(`
      SELECT m.id AS cursor, m.message_id AS id,
        json_extract(m.payload, '$.content') AS text,
        m.role AS role,
        json_extract(m.payload, '$.timestamp') AS timestamp
      FROM session_messages m
      JOIN sessions s ON s.session_id = m.session_id
      WHERE m.session_id = ?
        AND s.user_id = ?
        AND s.isArchived = 0
        AND m.id > ?
        AND m.kind = 'text'
        AND m.role IN ('user', 'assistant')
        AND json_type(m.payload, '$.content') = 'text'
      ORDER BY m.id
      LIMIT 100
    `);
    let cursor = 0;
    while (!isAborted()) {
      const rows = page.all(sessionId, userId, cursor) as Array<{
        cursor: number; id: string; role: string; text: string; timestamp: string | null;
      }>;
      for (const row of rows) {
        if (isAborted()) return;
        cursor = row.cursor;
        yield row;
      }
      if (rows.length < 100) return;
      await setImmediate();
    }
  },

  /** Atomically clears a terminal handoff checkpoint and appends newly imported transcript messages. */
  finishTerminal(sessionId: string, nativeId: string, messages: NormalizedMessage[]) {
    const db = getConnection();
    db.transaction(() => {
      if (!sessionExtensionsDb.clearTerminalCheckpoint(sessionId, nativeId)) return;
      for (const message of messages) this.save(message);
    })();
  },

  /** Upserts a normalized message while keeping its original sequence `id` and `created_at`. */
  save(message: NormalizedMessage) {
    const db = getConnection();
    const createdAt = message.timestamp || new Date().toISOString();
    db.prepare(`
      INSERT INTO session_messages (session_id, message_id, kind, role, payload, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id, message_id) DO UPDATE SET
        kind = excluded.kind,
        role = excluded.role,
        payload = excluded.payload
    `).run(
      message.sessionId,
      message.id,
      message.kind,
      message.role ?? null,
      JSON.stringify(message),
      createdAt,
    );
    // Managed-transcript providers have no filesystem watcher; keep sessions.updated_at in sync.
    db.prepare(`UPDATE sessions SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE session_id = ?`)
      .run(message.sessionId);
  },

  /** Records a context-clear boundary and drops cached context extension state for the session. */
  recordContextCleared(sessionId: string, providerSessionId: string, provider: LLMProvider = 'antigravity') {
    this.save(createNormalizedMessage({
      id: `context_cleared_${providerSessionId}`,
      sessionId,
      provider,
      kind: 'text',
      role: 'assistant',
      content: 'Context cleared',
      contextCleared: true,
    }));
    sessionExtensionsDb.clearContextState(sessionId);
  },

  /** Copies transcript messages (optionally up to `upToAnchorId`) and extension context state when forking a managed-transcript session. Used by `sessionsDb.createForkedSession`. */
  copySessionData(sourceSessionId: string, targetSessionId: string, upToAnchorId?: string) {
    const db = getConnection();
    let maxRowId: number | null = null;
    if (upToAnchorId) {
      const match = db.prepare(`
        SELECT MAX(id) AS max_id
        FROM session_messages
        WHERE session_id = ? AND json_extract(payload, '$.transcriptAnchorId') = ?
      `).get(sourceSessionId, upToAnchorId) as { max_id: number | null } | undefined;
      if (match?.max_id != null) {
        maxRowId = match.max_id;
      }
    }
    if (maxRowId != null) {
      db.prepare(`
        INSERT INTO session_messages (session_id, message_id, kind, role, payload, created_at)
        SELECT ?, message_id, kind, role, json_set(payload, '$.sessionId', ?), created_at
        FROM session_messages
        WHERE session_id = ? AND id <= ?
        ORDER BY id ASC
      `).run(targetSessionId, targetSessionId, sourceSessionId, maxRowId);
    } else {
      db.prepare(`
        INSERT INTO session_messages (session_id, message_id, kind, role, payload, created_at)
        SELECT ?, message_id, kind, role, json_set(payload, '$.sessionId', ?), created_at
        FROM session_messages
        WHERE session_id = ?
        ORDER BY id ASC
      `).run(targetSessionId, targetSessionId, sourceSessionId);
    }
    sessionExtensionsDb.copyContextState(sourceSessionId, targetSessionId);
  },

  /** Lists messages after the latest `contextCleared` boundary in ascending sequence order. Used by `list/pi/pi-fork.provider.ts`. */
  listActiveSegmentMessages(sessionId: string): NormalizedMessage[] {
    const db = getConnection();
    const cleared = db.prepare(`
      SELECT MAX(id) AS cleared_id
      FROM session_messages
      WHERE session_id = ? AND json_extract(payload, '$.contextCleared') = 1
    `).get(sessionId) as { cleared_id: number | null } | undefined;
    const afterId = cleared?.cleared_id ?? 0;
    const rows = db.prepare(`
      SELECT payload
      FROM session_messages
      WHERE session_id = ? AND id > ?
      ORDER BY id ASC
    `).all(sessionId, afterId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as NormalizedMessage);
  },

  /** Truncates `session_messages` after `keepThroughAnchorId` (or after the latest context clear when null). Used by `list/pi/pi-fork.provider.ts`. */
  truncateAfterAnchor(sessionId: string, keepThroughAnchorId: string | null): void {
    const db = getConnection();
    if (keepThroughAnchorId === null) {
      const cleared = db.prepare(`
        SELECT MAX(id) AS cleared_id
        FROM session_messages
        WHERE session_id = ? AND json_extract(payload, '$.contextCleared') = 1
      `).get(sessionId) as { cleared_id: number | null } | undefined;
      const afterId = cleared?.cleared_id ?? 0;
      db.prepare('DELETE FROM session_messages WHERE session_id = ? AND id > ?').run(sessionId, afterId);
      sessionExtensionsDb.clearContextState(sessionId);
      return;
    }
    const match = db.prepare(`
      SELECT MAX(id) AS max_id
      FROM session_messages
      WHERE session_id = ? AND json_extract(payload, '$.transcriptAnchorId') = ?
    `).get(sessionId, keepThroughAnchorId) as { max_id: number | null } | undefined;
    if (match?.max_id != null) {
      db.prepare('DELETE FROM session_messages WHERE session_id = ? AND id > ?').run(sessionId, match.max_id);
    }
  },

  /** Returns a reverse-paginated slice of messages and current token usage for the session. */
  async fetchHistory(sessionId: string, { limit = null, offset = 0 }: FetchHistoryOptions = {}) {
    const db = getConnection();
    const { total } = db.prepare('SELECT count(*) AS total FROM session_messages WHERE session_id = ?')
      .get(sessionId) as { total: number };
    const rows = db.prepare('SELECT payload FROM session_messages WHERE session_id = ? ORDER BY id DESC LIMIT ? OFFSET ?')
      .all(sessionId, limit ?? -1, offset) as { payload: string }[];
    const messages = rows.reverse().map(row => JSON.parse(row.payload) as NormalizedMessage);
    return {
      messages,
      total,
      offset,
      limit,
      tokenUsage: sessionExtensionsDb.readUsage(sessionId) ?? null,
      hasMore: offset + messages.length < total,
    };
  },
};
