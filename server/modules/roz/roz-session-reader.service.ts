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

function inspect(owner: number, input: Input, ownedOnly: boolean, threadId?: string | null, page: { limit?: number; offset?: number; ids?: string[] } = {}) {
  if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error('Missing owner.');
  const field = (name: string) => {
    const value = input[name];
    if (value === undefined || typeof value === 'string') return value;
    throw new Error(`Invalid ${name}.`);
  };
  for (const key of ['includeArchived', 'includeMainHistory']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') throw new Error(`Invalid ${key}.`);
  }
  const kind = field('kind');
  if (kind && !['chat', 'roz_main', 'roz_task', 'roz_side', 'all'].includes(kind)) throw new Error('Invalid kind.');
  const { total, sessions } = sessionsDb.inspectionRows(owner, {
    ...page,
    ownedOnly, threadId,
    id: field('sessionId'),
    since: field('since'),
    until: field('until'),
    projectPath: field('projectPath'),
    provider: field('provider'),
    kind,
    includeArchived: input.includeArchived !== false,
    includeMainHistory: input.includeMainHistory !== false,
  });
  return {
    total,
    sessions: sessions.map((row) => ({
      ...row,
      title: redactSessionText(row.title),
      taskId: row.taskId ?? undefined,
      threadId: row.threadId ?? undefined,
      digestExcluded: Boolean(row.digestExcluded),
      currentMain: Boolean(row.currentMain),
      hasDigest: Boolean(row.hasDigest),
      isArchived: Boolean(row.isArchived),
      link: row.kind === 'roz_main' ? '/roz' : row.threadId ? `/roz?thread=${encodeURIComponent(row.threadId)}` : row.taskId
        ? `/roz/tasks/${encodeURIComponent(row.taskId)}`
        : `/session/${encodeURIComponent(row.sessionId)}`,
    })),
  };
}

function messageBody(msg: Pick<NormalizedMessage,
  'kind' | 'content' | 'toolName' | 'toolInput' | 'toolResult' | 'compact' | 'isCompactSummary' | 'displayText'
>, tools: boolean): string {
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

const MAX = Number.MAX_SAFE_INTEGER;
type Meta = ReturnType<typeof inspect>['sessions'][number];

function mainMatches(owner: number, meta: Meta, query: string) {
  const needle = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const snippets: string[] = [];
  for (const row of sessionsDb.completedMainMessages(owner, meta.sessionId)) {
    const text = redactSessionText(row.content).replace(/\s+/g, ' ');
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    snippets.push(text.slice(Math.max(0, at - 75), at + 225));
    if (snippets.length === 2) break;
  }
  return snippets.length || meta.title.toLowerCase().replace(/\s+/g, ' ').includes(needle) ? snippets : undefined;
}

// Offsets count Unicode code points in the redacted representation, never provider bytes or raw secrets.
function fragment(text: string, start: number, cap: number) {
  const chars = /[\u{10000}-\u{10ffff}]/u.test(text) ? Array.from(text) : text;
  if (start > chars.length) throw new Error('Invalid charOffset.');
  const part = chars.slice(start, start + cap);
  const truncated = start + part.length < chars.length;
  return {
    content: typeof part === 'string' ? part : part.join(''),
    totalChars: chars.length, charOffset: start, truncated,
    nextCharOffset: truncated ? start + part.length : null,
  };
}

/** Roz MCP and digest inspection. Scope and automatic collection guards come only from the caller. */
export const rozSessionReader = {
  list(owner: number, input: Input, ownedOnly = false, threadId?: string | null) {
    const offset = number(input.offset, 0, 0, MAX);
    const page = inspect(owner, input, ownedOnly, threadId, { offset, limit: number(input.limit, 30, 1, 100) });
    const next = offset + page.sessions.length;
    return { ...page, nextOffset: next < page.total ? next : null };
  },

  async search(owner: number, input: Input, ownedOnly = false, threadId?: string | null) {
    if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 500)
      throw new Error('Invalid query.');
    const limit = number(input.limit, 20, 1, 100);
    const offset = number(input.cursor, 0, 0, MAX);
    // Page candidates, not snippets. Two snippets per session must never exhaust the provider budget early.
    const window = Math.min(100, Math.max(10, limit * 3));
    const { sessions: candidates, total } = inspect(owner, input, ownedOnly, threadId, { offset, limit: window });
    const titles = new Map(candidates.filter(row => !row.currentMain).map(row => [row.sessionId, row.title]));
    const failures = new Map<string, string>();
    const result = await searchConversations(input.query, window * 2, null, null, null, owner, {
      titles, redact: redactSessionText,
      issue: (id, reason) => { if (!failures.has(id)) failures.set(id, reason); },
    });
    const matches = new Map(result.titleResults.map(row => [row.sessionId, [] as string[]]));
    for (const project of result.results) {
      for (const session of project.sessions)
        matches.set(session.sessionId, session.matches.map(m => m.snippet.slice(0, 300)));
    }
    // Don't return stale snippets or even the ID of an object that ceased to be visible during I/O.
    const visible = inspect(owner, input, ownedOnly, threadId, { ids: candidates.map(row => row.sessionId) });
    const rows = new Map(visible.sessions.map(row => [row.sessionId, row]));
    const sessions: (Meta & { snippets: string[] })[] = [];
    const issues: { sessionId?: string; reason: string }[] = [];
    let scanned = 0;
    for (const before of candidates) {
      const id = before.sessionId;
      const row = rows.get(id);
      const snippets = row?.currentMain ? mainMatches(owner, row, input.query) : matches.get(id);
      if (row && snippets && sessions.length === limit) break;
      scanned++;
      if (!row || row.currentMain !== before.currentMain) {
        issues.push({ reason: 'visibility_changed' });
        continue;
      }
      const reason = failures.get(id);
      if (reason) issues.push({ sessionId: id, reason });
      if (snippets) sessions.push({ ...row, snippets });
    }
    const nextCursor = offset + scanned < total ? offset + scanned : null;
    const partial = issues.filter(issue => issue.reason === 'invalid_record' || issue.reason === 'read_failed').length;
    return { sessions, totalCandidates: total, scanned, skipped: issues.length - partial, partial, issues,
      incomplete: issues.length > 0 || nextCursor !== null, nextCursor };
  },

  async read(owner: number, input: Input, ownedOnly = false, threadId?: string | null, valid?: () => boolean) {
    const id = input.sessionId;
    if (typeof id !== 'string' || !id.trim() || /^roz-(main|side):/.test(id))
      throw new Error('Expected a CloudCLI session ID, not a digest reference.');
    const visible = () => {
      if (valid && !valid()) throw new Error('Digest source changed.');
      const row = sessionsDb.canAccessSession(id, owner) &&
        inspect(owner, { sessionId: id }, ownedOnly, threadId).sessions[0];
      if (!row) {
        if (sessionsDb.deletedInspectionTask(owner, id)) throw new Error('Session belongs to a deleted task.');
        if (threadId !== undefined && inspect(owner, { sessionId: id }, ownedOnly).sessions.length)
          throw new Error('Session is outside this thread. Omit currentThreadOnly for account history.');
        throw new Error('Session not found. Check the CloudCLI session ID and thread filter.');
      }
      return row;
    };
    const meta = visible();
    const source = { link: meta.link, digestExcluded: meta.digestExcluded, ...(meta.kind === 'roz_side' && { title: meta.title }) };
    const single = input.messageIndex !== undefined;
    if (!single && input.charOffset !== undefined) throw new Error('charOffset requires messageIndex.');
    if (single && input.cursor !== undefined) throw new Error('Use messageIndex without cursor.');
    const start = number(input.charOffset, 0, 0, MAX);
    const size = single ? 1 : number(input.limit, 25, 1, 100);
    const cap = number(input.maxCharsPerMessage, 1500, 1, 4000);
    const cursor = number(single ? input.messageIndex : input.cursor, 0, 0, MAX);
    if (input.direction !== undefined && !['forward', 'latest'].includes(String(input.direction)))
      throw new Error('Invalid direction.');
    const forward = single || input.direction === 'forward';
    // Never ask a native adapter for the current Main, even for an empty timeline or a tool request.
    const mainCount = meta.currentMain ? sessionsDb.completedMainCount(owner, id) : undefined;
    const fetch = async (offset: number, limit: number) => {
      if (mainCount !== undefined) {
        return { total: mainCount, messages: [...sessionsDb.completedMainMessages(owner, id, offset, limit)].reverse() };
      }
      let page;
      try {
        page = await sessionsService.fetchHistory(id, { offset, limit, readOnly: true });
      } catch {
        visible();
        throw new Error('Session history source is missing or unreadable.');
      }
      if (!page.total) {
        visible();
        throw new Error('No readable history source for this session.');
      }
      return page;
    };
    // Provider offsets count backwards from the tail; forward cursors count from the start.
    let limit = size;
    let offset = cursor;
    let snapshot: number | undefined;
    if (forward) {
      const total = mainCount ?? (await fetch(0, 1)).total;
      if (visible().currentMain !== meta.currentMain) throw new Error('Session changed during read. Retry.');
      snapshot = total;
      limit = Math.min(size, Math.max(0, total - cursor));
      offset = Math.max(0, total - cursor - limit);
      if (!limit && single) throw new Error('Invalid message index.');
      if (!limit) return { ...source, messages: [], total, nextCursor: null };
    }
    const page = await fetch(offset, limit);
    if (visible().currentMain !== meta.currentMain || (snapshot !== undefined && page.total !== snapshot))
      throw new Error('History changed during read. Retry this cursor.');
    const messages = page.messages.map((msg, index) => ({
      messageId: msg.id,
      messageIndex: page.total - offset - page.messages.length + index,
      role: msg.role,
      kind: msg.kind,
      timestamp: msg.timestamp,
      ...fragment(redactSessionText(messageBody(msg, input.includeTools === true)), start, cap),
    }));
    const next = cursor + messages.length;
    return { ...source, messages, total: page.total, nextCursor: !single && messages.length && next < page.total ? next : null };
  },
};
