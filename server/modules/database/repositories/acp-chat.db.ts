import { getConnection } from '@/modules/database/connection.js';
import type { FetchHistoryOptions, NormalizedMessage } from '@/shared/types.js';

/** Providers use this transcript for CloudCLI-originated ACP turns. Updates retain their original row order. */
export const acpChatDb = {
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
    return { messages, total, offset, limit, hasMore: offset + messages.length < total };
  },
};
