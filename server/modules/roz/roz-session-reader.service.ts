import { sessionsDb } from '@/modules/database/index.js';
import { searchConversations, sessionsService } from '@/modules/providers/index.js';
import { redactSessionText, type NormalizedMessage } from '@/shared/index.js';

type Input = Record<string, unknown>;

function number(input: unknown, fallback: number, min: number, max: number): number {
  if (input === undefined) return fallback;
  if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < min)
    throw new Error('Invalid range.');
  return Math.min(input, max);
}

function inspect(owner: number, input: Input, ownedOnly: boolean, threadId?: string, page: { limit?: number; offset?: number; ids?: string[] } = {}) {
  if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Missing owner.');
  const field = (name: string) => {
    const value = input[name];
    if (value === undefined || typeof value === 'string') return value;
    throw new Error(`Invalid ${name}.`);
  };
  const kind = field('kind');
  if (kind && !['chat', 'roz_task', 'roz_side', 'all'].includes(kind)) throw new Error('Invalid kind.');
  const { total, sessions } = sessionsDb.inspectionRows(owner, {
    ...page,
    ownedOnly, threadId,
    id: field('sessionId'),
    since: field('since'),
    until: field('until'),
    projectPath: field('projectPath'),
    provider: field('provider'),
    kind,
    includeArchived: input.includeArchived === undefined ? undefined : input.includeArchived === true,
    includeMainHistory: input.includeMainHistory === true,
  });
  return {
    total,
    sessions: sessions.map((row) => ({
      ...row,
      title: redactSessionText(row.title),
      taskId: row.taskId ?? undefined,
      threadId: row.threadId ?? undefined,
      hasDigest: Boolean(row.hasDigest),
      isArchived: Boolean(row.isArchived),
      link: row.threadId ? `/roz?thread=${encodeURIComponent(row.threadId)}` : row.taskId
        ? `/roz/tasks/${encodeURIComponent(row.taskId)}`
        : `/session/${encodeURIComponent(row.sessionId)}`,
    })),
  };
}

function messageBody(msg: NormalizedMessage, tools: boolean): string {
  if (msg.kind === 'tool_use' || msg.kind === 'tool_result') {
    const label = `[${msg.kind}: ${msg.toolName || 'tool'}]`;
    if (!tools) return label;
    const detail =
      msg.kind === 'tool_use' ? JSON.stringify(msg.toolInput) : (msg.toolResult?.content ?? msg.content);
    return `${label} ${detail || ''}`;
  }
  // Keep the row for forward digest cursors, but don't summarize model context as conversation.
  if (msg.kind === 'thinking' || msg.compact || msg.isCompactSummary) return '';
  return msg.content ?? msg.displayText ?? '';
}

/** Roz MCP and digest inspection. Only the caller, never tool input, can select executor scope. */
export const rozSessionReader = {
  list(owner: number, input: Input, ownedOnly = false, threadId?: string) {
    return inspect(owner, input, ownedOnly, threadId, {
      offset: number(input.offset, 0, 0, Number.MAX_SAFE_INTEGER),
      limit: number(input.limit, 30, 1, 100),
    });
  },

  async search(owner: number, input: Input, ownedOnly = false, threadId?: string) {
    if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 500)
      throw new Error('Invalid query.');
    const filters = { ...input, includeArchived: undefined, includeMainHistory: false };
    const candidates = inspect(owner, filters, ownedOnly, threadId).sessions;
    const limit = number(input.limit, 20, 1, 100);
    const result = await searchConversations(input.query, limit, null, null, null, owner, {
      titles: new Map(candidates.map((row) => [row.sessionId, row.title])),
      redact: redactSessionText,
    });
    const matches = new Map(result.titleResults.map((row) => [row.sessionId, [] as string[]]));
    for (const project of result.results) {
      for (const session of project.sessions)
        matches.set(
          session.sessionId,
          session.matches.map((m) => redactSessionText(m.snippet).slice(0, 300)),
        );
    }
    return {
      sessions: inspect(owner, filters, ownedOnly, threadId, { ids: [...matches.keys()], limit }).sessions.map((row) => ({
        ...row,
        snippets: matches.get(row.sessionId),
      })),
    };
  },

  async read(owner: number, input: Input, ownedOnly = false, threadId?: string) {
    const id = input.sessionId;
    const visible = () =>
      typeof id === 'string' &&
      sessionsDb.canAccessSession(id, owner) &&
      inspect(owner, { sessionId: id, includeMainHistory: true, includeArchived: true }, ownedOnly, threadId).sessions[0];
    const meta = visible();
    if (!meta) throw new Error('Session not found.');
    const source = { link: meta.link, ...(meta.kind === 'roz_side' && { title: meta.title }) };
    const size = number(input.limit, 25, 1, 100);
    const cap = number(input.maxCharsPerMessage, 1500, 1, 4000);
    const cursor = number(input.cursor, 0, 0, Number.MAX_SAFE_INTEGER);
    if (input.direction !== undefined && !['forward', 'latest'].includes(String(input.direction)))
      throw new Error('Invalid direction.');
    const forward = input.direction === 'forward';
    // Provider offsets count backwards from the tail; forward cursors count from the start.
    let limit = size;
    let offset = cursor;
    let snapshot: number | undefined;
    if (forward) {
      const { total } = await sessionsService.fetchHistory(meta.sessionId, { limit: 1, readOnly: true });
      if (!visible()) throw new Error('Session not found.');
      snapshot = total;
      limit = Math.min(size, Math.max(0, total - cursor));
      offset = Math.max(0, total - cursor - limit);
      if (!limit) return { ...source, messages: [], total, nextCursor: null };
    }
    const page = await sessionsService.fetchHistory(meta.sessionId, { offset, limit, readOnly: true });
    if (!visible()) throw new Error('Session not found.');
    if (snapshot !== undefined && page.total !== snapshot)
      throw new Error('History changed during read. Retry this cursor.');
    const messages = page.messages.map((msg) => ({
      role: msg.role,
      kind: msg.kind,
      timestamp: msg.timestamp,
      content: redactSessionText(messageBody(msg, input.includeTools === true)).slice(0, cap),
    }));
    const next = cursor + messages.length;
    return {
      ...source,
      messages,
      total: page.total,
      nextCursor: messages.length && next < page.total ? next : null,
    };
  },
};
