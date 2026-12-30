import { setImmediate } from 'node:timers/promises';

import { openOpenCodeDbReadonly } from '@/modules/providers/list/opencode/opencode-db.provider.js';
import { OpenCodeSessionsProvider } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { readJsonRecord } from '@/shared/utils.js';

type SearchRow = { id: string; type: string; seq: number; data: string };

function* searchableMessages(row: SearchRow, sessionId: string, normalizer: OpenCodeSessionsProvider, onIncomplete?: () => void) {
  const data = readJsonRecord(row.data);
  if (!data) { onIncomplete?.(); return; }
  // Exclude tool output, credentials in arguments, and recursive subagent history.
  const content = Array.isArray(data.content)
    ? data.content.filter((part) => part?.type === 'text' || (!onIncomplete && part?.type === 'reasoning')) : [];
  const messages = normalizer.normalizeMessage({ type: 'session.message', message: {
    ...data, id: row.id, type: row.type, content,
  } }, sessionId, { hydrateSubagents: false });
  for (const message of messages) {
    if ((message.kind === 'text' || message.kind === 'thinking') && message.content?.trim()) {
      yield { id: message.id, role: row.type, text: message.content, timestamp: message.timestamp ?? null };
    }
  }
}

/** Used by conversation search to scan visible V2 session text without indexing tools or unrelated sessions. */
export async function* readOpenCodeSearchMessages(sessionId: string, isAborted: () => boolean, onIncomplete?: () => void) {
  if (isAborted()) return;
  const db = openOpenCodeDbReadonly();
  if (!db) return;
  const normalizer = new OpenCodeSessionsProvider();
  try {
    const page = db.prepare(`SELECT id, type, seq, data FROM session_message
      WHERE session_id = ? AND seq > ? AND type IN ('user', 'assistant') ORDER BY seq LIMIT 100`);
    let after = -1;
    while (!isAborted()) {
      const rows = page.all(sessionId, after) as SearchRow[];
      if (rows.length === 0) return;
      for (const row of rows) {
        if (isAborted()) return;
        after = row.seq;
        yield* searchableMessages(row, sessionId, normalizer, onIncomplete);
      }
      // Let cancelled HTTP searches release the reader before scanning another page.
      await setImmediate();
    }
  } finally {
    db.close();
  }
}
