import { setImmediate } from 'node:timers/promises';

import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
import { sessionExtensionsDb } from '@/modules/database/repositories/session-extensions.db.js';
import type { FetchHistoryOptions, LLMProvider, NormalizedMessage } from '@/shared/types.js';
import { createNormalizedMessage } from '@/shared/utils.js';

const ACP_CHAT_SCHEMA_SQL = `
-- Rows actually observed by CloudCLI; resuming an ACP session need not replay them.
CREATE TABLE IF NOT EXISTS acp_chat_messages (
  session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  message TEXT NOT NULL,
  UNIQUE(session_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_acp_chat_session ON acp_chat_messages(session_id);
`;

/** Creates the ACP transcript table. Consumed by `init-db.ts`. */
export function initializeAcpChatSchema(db: Database): void {
  db.exec(ACP_CHAT_SCHEMA_SQL);
}

/** Providers use this transcript for CloudCLI-originated ACP turns. Updates retain their original row order. */
export const acpChatDb = {
  /** Stream visible conversation text in bounded pages, without materializing tool payloads in the server. */
  async *searchMessages(sessionId: string, userId: number, isAborted: () => boolean) {
    const page = getConnection().prepare(`SELECT m.rowid AS cursor, m.message_id AS id,
        json_extract(m.message, '$.content') AS text, json_extract(m.message, '$.role') AS role,
        json_extract(m.message, '$.timestamp') AS timestamp
      FROM acp_chat_messages m JOIN sessions s ON s.session_id = m.session_id
      WHERE m.session_id = ? AND s.user_id = ? AND s.isArchived = 0 AND m.rowid > ?
        AND json_extract(m.message, '$.kind') = 'text'
        AND json_extract(m.message, '$.role') IN ('user', 'assistant')
        AND json_type(m.message, '$.content') = 'text'
      ORDER BY m.rowid LIMIT 100`);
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
  finishTerminal(sessionId: string, nativeId: string, messages: NormalizedMessage[]) {
    const db = getConnection();
    db.transaction(() => {
      if (!sessionExtensionsDb.clearTerminalCheckpoint(sessionId, nativeId)) return;
      for (const message of messages) this.save(message);
    })();
  },
  save(message: NormalizedMessage) {
    const db = getConnection();
    db.prepare(`INSERT INTO acp_chat_messages(session_id, message_id, message) VALUES (?, ?, ?)
      ON CONFLICT(session_id, message_id) DO UPDATE SET message = excluded.message`)
      .run(message.sessionId, message.id, JSON.stringify(message));
    // ACP has no filesystem watcher; keep sessions.updated_at in sync with transcript writes.
    db.prepare(`UPDATE sessions SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE session_id = ?`)
      .run(message.sessionId);
  },
  /** Records a context-clear boundary and drops cached token usage for an ACP session. */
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
  /** Copies transcript messages and extension context state when forking an ACP session. Used by `sessionsDb.createForkedSession`. */
  copySessionData(sourceSessionId: string, targetSessionId: string) {
    const db = getConnection();
    db.prepare(`INSERT INTO acp_chat_messages(session_id, message_id, message)
      SELECT ?, message_id, json_set(message, '$.sessionId', ?) FROM acp_chat_messages WHERE session_id = ? ORDER BY rowid`)
      .run(targetSessionId, targetSessionId, sourceSessionId);
    sessionExtensionsDb.copyContextState(sourceSessionId, targetSessionId);
  },
  async fetchHistory(sessionId: string, { limit = null, offset = 0 }: FetchHistoryOptions = {}) {
    const db = getConnection();
    const { total } = db.prepare('SELECT count(*) AS total FROM acp_chat_messages WHERE session_id = ?')
      .get(sessionId) as { total: number };
    const rows = db.prepare('SELECT message FROM acp_chat_messages WHERE session_id = ? ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(sessionId, limit ?? -1, offset) as { message: string }[];
    const messages = rows.reverse().map(row => JSON.parse(row.message) as NormalizedMessage);
    return { messages, total, offset, limit, tokenUsage: sessionExtensionsDb.readUsage(sessionId) ?? null, hasMore: offset + messages.length < total };
  },
};
