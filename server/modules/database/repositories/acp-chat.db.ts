import { getConnection } from '@/modules/database/connection.js';
import type { FetchHistoryOptions, NormalizedMessage } from '@/shared/types.js';

/** Providers use this transcript for CloudCLI-originated ACP turns. Updates retain their original row order. */
function readUsage(sessionId: string) {
  return getConnection().prepare('SELECT used, total FROM acp_context_usage WHERE session_id = ?')
    .get(sessionId) as { used: number; total: number } | undefined;
}

export const acpChatDb = {
  readUsage,
  terminalCheckpoint(sessionId: string) {
    return getConnection().prepare('SELECT native_id, event_count, digest FROM acp_terminal_checkpoints WHERE session_id = ?')
      .get(sessionId) as { native_id: string; event_count: number; digest: string } | undefined;
  },
  startTerminal(sessionId: string, nativeId: string, count: number, digest: string) {
    getConnection().prepare('INSERT INTO acp_terminal_checkpoints VALUES (?, ?, ?, ?)').run(sessionId, nativeId, count, digest);
  },
  finishTerminal(sessionId: string, nativeId: string, messages: NormalizedMessage[]) {
    const db = getConnection();
    db.transaction(() => {
      if (!db.prepare('DELETE FROM acp_terminal_checkpoints WHERE session_id = ? AND native_id = ?')
        .run(sessionId, nativeId).changes) return;
      for (const message of messages) this.save(message);
      if (messages.length) db.prepare('UPDATE sessions SET updated_at = CURRENT_TIMESTAMP WHERE session_id = ?').run(sessionId);
    })();
  },
  saveUsage(sessionId: string, used: number, total: number) {
    getConnection().prepare(`INSERT INTO acp_context_usage(session_id, used, total) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET used = excluded.used, total = excluded.total`)
      .run(sessionId, used, total);
  },
  save(message: NormalizedMessage) {
    getConnection().prepare(`INSERT INTO acp_chat_messages(session_id, message_id, message) VALUES (?, ?, ?)
      ON CONFLICT(session_id, message_id) DO UPDATE SET message = excluded.message`)
      .run(message.sessionId, message.id, JSON.stringify(message));
  },
  async fetchHistory(sessionId: string, { limit = null, offset = 0 }: FetchHistoryOptions = {}) {
    const db = getConnection();
    const { total } = db.prepare('SELECT count(*) AS total FROM acp_chat_messages WHERE session_id = ?')
      .get(sessionId) as { total: number };
    const rows = db.prepare('SELECT message FROM acp_chat_messages WHERE session_id = ? ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(sessionId, limit ?? -1, offset) as { message: string }[];
    const messages = rows.reverse().map(row => JSON.parse(row.message) as NormalizedMessage);
    return { messages, total, offset, limit, tokenUsage: readUsage(sessionId) ?? null, hasMore: offset + messages.length < total };
  },
};
