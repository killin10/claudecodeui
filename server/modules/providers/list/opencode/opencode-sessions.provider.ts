import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import type Database from 'better-sqlite3';
import { isSessionNotFoundError } from '@opencode/client';

import { rozHistoryRequest } from '@/modules/database/index.js';
import { openOpenCodeDbReadonly, withOpenCodeDb } from '@/modules/providers/list/opencode/opencode-db.provider.js';
import { readOpenCodeUsage } from '@/modules/providers/list/opencode/opencode-usage.provider.js';
import { OpenCodeForkProvider } from '@/modules/providers/list/opencode/opencode-fork.provider.js';
import { isOpenCodeSessionActive } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import { acquireSharedOpenCodeServer } from '@/modules/providers/list/opencode/opencode-server.provider.js';
import { normalizeOpenCodeTool } from '@/modules/providers/list/opencode/opencode-tools.provider.js';
import { parseFilesInputTag, parseImagesInputTag } from '@/shared/image-attachments.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  SubagentActivity,
  SubagentInfo,
} from '@/shared/types.js';
import {
  createNormalizedMessage,
  createCompactionMessages,
  getOpenCodeDatabasePath,
  normalizeProviderTimestamp,
  readObjectRecord,
  readJsonRecord,
  readOptionalString,
  sliceTailPage,
  truncateSubagentActivity,
  unwrapJsonStringLiteral,
} from '@/shared/utils.js';

import { readOpenCodeCompletion, readOpenCodeExecution } from './opencode-completion.provider.js';

const execFileAsync = promisify(execFile);
const PROVIDER = 'opencode';

/** OpenCode's tool for spawning a subagent; it runs in a child session of the caller. */
const SUBAGENT_TOOL_NAME = 'subagent';

/** Upper bound on how much of a subagent's timeline is sent to the client, as for Claude and Codex. */
const MAX_TRANSMITTED_SUBAGENT_ACTIVITIES = 200;

type OpenCodeHistoryRow = {
  message_id: string;
  message_time_created: number | null;
  message_data: string | null;
  part_id: string | null;
  part_time_created: number | null;
  part_data: string | null;
};

/** Projects V2 message content onto the display rows shared by live and history rendering. */
function messageRows(message: AnyRecord): OpenCodeHistoryRow[] {
  // Instruction updates are model context, regardless of their source or wording.
  // Filter only the display projection; native storage and model input stay intact.
  if (message.type === 'system' && !message.error && message.metadata?.notice === 'instructions') {
    return [];
  }
  const created = message.time?.created ?? 0;
  const messageInfo = JSON.stringify({ role: message.type, error: message.error, model: message.model });
  const base = { message_id: message.id, message_time_created: created, message_data: messageInfo };
  if (message.type === 'idle') {
    return message.outcome === 'failed' && message.error
      ? [{ ...base, message_data: JSON.stringify({ role: 'assistant', error: message.error }), part_id: null, part_time_created: created, part_data: null }]
      : [];
  }
  if (message.type === 'user') {
    return [{ ...base, part_id: '0', part_time_created: created, part_data: JSON.stringify({ type: 'text', text: message.text, attachments: message.files }) }];
  }
  if (message.type !== 'assistant') {
    return [{ ...base, part_id: '0', part_time_created: created, part_data: JSON.stringify(message) }];
  }
  const ordinals = { text: 0, reasoning: 0 };
  const rows = (message.content ?? []).map((part: AnyRecord, index: number) => {
    const state = part.state ?? {};
    const output = state.status !== 'error' && Array.isArray(state.content)
      ? state.content.map((item: AnyRecord) => item.type === 'text' ? item.text : item.uri ?? '').join('\n')
      : undefined;
    const normalizedPart = part.type === 'tool'
      ? { ...part, callID: part.id, ...normalizeOpenCodeTool(part.name, {
        ...state, output, errorType: state.error?.type, error: state.error?.message ?? state.error,
      }) }
      : part;
    return {
      ...base, part_id: part.type === 'text' || part.type === 'reasoning'
        ? `${part.type}_${ordinals[part.type as 'text' | 'reasoning']++}` : String(index), part_time_created: created,
      part_data: JSON.stringify(normalizedPart),
    };
  });
  if (rows.length === 0 && message.error) {
    rows.push({ ...base, part_id: null, part_time_created: created, part_data: null });
  }
  if (message.time?.completed) {
    rows.push({ ...base, part_id: 'end', part_time_created: created, part_data: JSON.stringify({ type: 'step-finish' }) });
  }
  return rows;
}

function nativeAttachments(value: unknown): { images: AnyRecord[]; files: AnyRecord[] } {
  const result: { images: AnyRecord[]; files: AnyRecord[] } = { images: [], files: [] };
  for (const item of Array.isArray(value) ? value : []) {
    const attachment = readObjectRecord(item);
    if (!attachment || typeof attachment.mime !== 'string' || typeof attachment.data !== 'string') continue;
    const descriptor: AnyRecord = {
      name: attachment.name,
      mimeType: attachment.mime,
      data: `data:${attachment.mime};base64,${attachment.data}`,
    };
    const uri = attachment.source?.type === 'uri' ? attachment.source.uri : undefined;
    if (typeof uri === 'string' && uri.startsWith('file:')) descriptor.path = fileURLToPath(uri);
    (attachment.mime.startsWith('image/') ? result.images : result.files).push(descriptor);
  }
  return result;
}

type MessageBase = Pick<NormalizedMessage, 'id' | 'sessionId' | 'timestamp' | 'provider'>;

// Older deliveries have no metadata. Read only consecutive opening-tag attributes:
// the command and result can contain arbitrary scripts, including attribute-like text.
function receiptAttributes(text: string) {
  const tag = /^<(background-result|shell|subagent)(?=[\s/>]|$)/.exec(text);
  if (!tag) return undefined;
  const attrs = new Map<string, string>();
  const attribute = /\s+([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  attribute.lastIndex = tag[0].length;
  let match;
  while ((match = attribute.exec(text))) {
    if (match[1] !== 'command') attrs.set(match[1], match[2] ?? match[3]);
  }
  if (tag[1] !== 'background-result') attrs.set('kind', tag[1]);
  return attrs;
}

function normalizeSynthetic(part: AnyRecord, base: MessageBase): NormalizedMessage | null {
  const text = readOptionalString(part.text) ?? '';
  const metadata = readObjectRecord(part.metadata) ?? {};
  if (metadata.instruction || /^(?:<system-reminder\b|Instructions from:)/i.test(text)) return null;

  const attrs = receiptAttributes(text);
  const source = metadata.source === 'shell' || metadata.source === 'subagent' ? metadata.source : attrs?.get('kind');
  if (!attrs && !source) {
    return text ? createNormalizedMessage({ ...base, kind: 'text', role: 'system', content: text }) : null;
  }

  const field = (key: string, attribute = key) => {
    const value = readOptionalString(metadata[key]) ?? readOptionalString(attrs?.get(attribute));
    return value && value.length <= 64 && !/[<>\r\n]/.test(value) ? value : undefined;
  };
  const state = field('state') ?? 'updated';
  const agent = field('agent');
  const label = source === 'shell' ? 'Shell'
    : source === 'subagent' ? (agent ? 'Subagent ' + agent : 'Subagent') : 'Background task';
  const exit = typeof metadata.exit === 'number' ? metadata.exit : Number(field('exit'));
  const nonzero = source === 'shell' && Number.isInteger(exit) && exit !== 0;
  const signal = source === 'shell' && field('signal');
  return createNormalizedMessage({
    ...base, kind: 'task_notification',
    taskId: source === 'shell' ? field('shellID', 'id') : field('childID', 'sessionID'),
    status: (nonzero || signal) && state === 'completed' ? 'failed' : state,
    summary: [label, state, nonzero && 'exit ' + exit, signal].filter(Boolean).join(' · '),
  });
}

// null consumes a hidden message; only undefined falls through to ordinary parts.
function normalizeSpecialMessage(part: AnyRecord, base: MessageBase): NormalizedMessage | null | undefined {
  switch (part.type) {
    case 'shell':
      return createNormalizedMessage({
        ...base, kind: 'tool_use', toolName: 'Bash', toolId: part.shellID,
        toolInput: { command: part.command },
        ...(part.status !== 'running' ? { toolResult: {
          content: part.output?.output ?? '', isError: part.status !== 'exited' || part.exit !== 0,
        } } : {}),
      });
    case 'skill':
      return createNormalizedMessage({ ...base, kind: 'text', role: 'assistant', content: `Skill: ${part.name}\n${part.text ?? ''}` });
    case 'system':
      return createNormalizedMessage({
        ...base,
        kind: part.error ? 'error' : 'text',
        role: 'system',
        content: [part.text, readEventError(part.error)].filter(Boolean).join('\n'),
      });
    case 'synthetic':
      return normalizeSynthetic(part, base);
    case 'agent-switched':
      return createNormalizedMessage({ ...base, kind: 'text', role: 'assistant', content: `Agent: ${part.agent}` });
    case 'model-switched':
      return createNormalizedMessage({ ...base, kind: 'text', role: 'assistant', content: `Model: ${part.model?.providerID}/${part.model?.id}` });
    case 'location-switched':
      return createNormalizedMessage({ ...base, kind: 'text', role: 'assistant', content: `Directory: ${part.location?.directory ?? ''}` });
    default:
      return undefined;
  }
}

function readHistoryRows(db: Database.Database, sessionId: string): OpenCodeHistoryRow[] {
  // Older databases store parts inline and may predate the session_part table.
  const hasPartTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_part'").get();
  const partsColumn = hasPartTable ? `(
    SELECT json_group_array(json(p.data) ORDER BY p.ordinal)
    FROM session_part p WHERE p.session_id = m.session_id AND p.message_id = m.id
  )` : 'NULL';
  const rows = db.prepare(`
    SELECT m.id, m.type, m.data, ${partsColumn} AS parts
    FROM session_message m WHERE m.session_id = ? ORDER BY m.seq
  `).all(sessionId) as Array<{ id: string; type: string; data: string; parts: string | null }>;
  // Execution failures may repeat the last assistant error in an idle record.
  // Deduplicate only within one turn; the same error on a later turn must remain visible.
  const turnErrors = new Set<string>();
  return rows.flatMap((row) => {
    const message = { ...JSON.parse(row.data), id: row.id, type: row.type };
    if (row.type === 'assistant' && row.parts && row.parts !== '[]') {
      message.content = JSON.parse(row.parts);
    }
    if (row.type === 'user') turnErrors.clear();
    const error = message.error ? readEventError(message.error) ?? formatToolContent(message.error) : undefined;
    if (row.type === 'idle' && error && turnErrors.has(error)) delete message.error;
    if (row.type === 'assistant' && error) turnErrors.add(error);
    if (row.type === 'idle') turnErrors.clear();
    return messageRows(message);
  });
}

/** Roz handoff only replaces an agent session after a successful native history lookup. */
export function openCodeHistoryExists(sessionId: string): boolean {
  const exists = withOpenCodeDb((db) =>
    Boolean(db.prepare('SELECT 1 FROM session_v2 WHERE id=?').get(sessionId)),
  );
  if (exists === undefined) {
    throw new Error('OpenCode history store unavailable. Retry after it is accessible.');
  }
  return exists;
}

const formatToolContent = (value: unknown): string => {
  if (value === undefined || value === null) {
    return '';
  }

  if (typeof value === 'string') {
    return value;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

const extractText = (value: unknown): string => {
  if (typeof value === 'string') {
    return unwrapJsonStringLiteral(value);
  }

  const record = readObjectRecord(value);
  const text = readOptionalString(record?.text)
    ?? readOptionalString(record?.content)
    ?? '';
  return unwrapJsonStringLiteral(text);
};

// Error events carry an object (`{ name, data }`), not a string.
const readEventError = (value: unknown): string | undefined => {
  const record = readObjectRecord(value);
  if (!record) {
    return readOptionalString(value);
  }

  const data = readObjectRecord(record.data);
  const message = readOptionalString(data?.message) ?? readOptionalString(record.message);
  if (message) {
    return message;
  }

  const name = readOptionalString(record.name);
  const providerId = readOptionalString(data?.providerID) ?? readOptionalString(record.providerID);
  const modelId = readOptionalString(data?.modelID) ?? readOptionalString(record.modelID);
  if (providerId && modelId) {
    return `${name ?? 'Error'}: ${providerId}/${modelId}`;
  }

  const details = data ? JSON.stringify(data).slice(0, 200) : '';
  return [name, details].filter(Boolean).join(': ') || undefined;
};

/** OpenCode's ask-the-user tool. */
const QUESTION_TOOL_NAME = 'question';

/**
 * Rewrites a `question` call onto the AskUserQuestion card the chat already
 * renders for Claude's and Codex's questions: OpenCode's `multiple` becomes
 * `multiSelect`, and the labels the user picked, which OpenCode keeps in
 * `metadata.answers` as one list per question, are folded into the input
 * keyed by question text, the shape the card reads.
 */
const toAskUserQuestionCall = (toolMessage: NormalizedMessage, toolState: AnyRecord): void => {
  const input = readObjectRecord(toolState.input) ?? readObjectRecord(toolMessage.toolInput);
  if (!input || !Array.isArray(input.questions)) {
    return;
  }

  const answerLists = readObjectRecord(toolState.metadata)?.answers;
  const answers: Record<string, string> = {};
  const questions = input.questions.map((entry: unknown, index: number) => {
    const question = readObjectRecord(entry);
    if (!question) {
      return entry;
    }

    const text = readOptionalString(question.question);
    const picked = Array.isArray(answerLists) && Array.isArray(answerLists[index])
      ? (answerLists[index] as unknown[]).filter((label): label is string => typeof label === 'string' && label.trim().length > 0)
      : [];
    if (text && picked.length > 0) {
      answers[text] = picked.join(', ');
    }

    const { multiple, ...rest } = question;
    return { ...rest, multiSelect: multiple === true };
  });

  toolMessage.toolName = 'AskUserQuestion';
  toolMessage.toolInput = Object.keys(answers).length > 0
    ? { ...input, questions, answers }
    : { ...input, questions };
};

/**
 * Whether an assistant message's error only records that its turn was stopped.
 * Stopping a turn aborts the OpenCode session, which stores this error on the
 * message it interrupted; the live chat never shows it as a failure, so the
 * history does not either.
 */
const isStoppedTurnError = (error: unknown): boolean =>
  readOptionalString(readObjectRecord(error)?.name) === 'MessageAbortedError';

const readToolResult = (state: AnyRecord): SubagentActivity['toolResult'] => {
  const status = readOptionalString(state.status);
  if (status !== 'completed' && status !== 'error') {
    return null;
  }

  return {
    content: formatToolContent(state.output ?? state.error),
    isError: status === 'error',
    ...(state.toolUseResult ? { toolUseResult: state.toolUseResult } : {}),
  };
};

/**
 * Flattens the child session a `task` call spawned into the shared subagent
 * timeline. OpenCode keeps it in the same database as the parent.
 */
const readOpenCodeSubagentActivity = (
  db: Database.Database,
  childSessionId: string,
): SubagentActivity[] => {
  const rows = readHistoryRows(db, childSessionId).filter((row) => readJsonRecord(row.message_data)?.role === 'assistant');

  const activity: SubagentActivity[] = [];
  for (const row of rows) {
    const partData = readJsonRecord(row.part_data) ?? {};
    const timestamp = normalizeProviderTimestamp(row.part_time_created);
    const partType = readOptionalString(partData.type);

    if (partType === 'tool') {
      const state = readObjectRecord(partData.state) ?? {};
      activity.push({
        kind: 'tool',
        toolId: readOptionalString(partData.callID) ?? readOptionalString(partData.id),
        toolName: readOptionalString(partData.tool) ?? 'Tool',
        toolInput: state.input ?? {},
        toolResult: readToolResult(state),
        timestamp,
      });
      continue;
    }

    if (partType === 'text' || partType === 'reasoning') {
      const content = extractText(partData);
      if (content.trim()) {
        activity.push({ kind: partType === 'text' ? 'text' : 'thinking', content, timestamp });
      }
    }
  }

  return activity;
};

// The task tool wraps the subagent's answer as `<task …><task_result>…</task_result></task>`.
const TASK_OUTPUT_PATTERN = /<task_(result|error)>\n?([\s\S]*?)\n?<\/task_\1>/;

const unwrapTaskOutput = (content: string): string => {
  const match = TASK_OUTPUT_PATTERN.exec(content);
  return match ? match[2] : content;
};

/**
 * Turns a `task` tool row into a subagent container, the way Claude's `Agent`
 * rows are: identity from the call, timeline from the child session.
 *
 * `runIsLive` says whether a run of this session is still in progress: a task
 * without a result outside one was stopped and will never report.
 */
const attachOpenCodeSubagent = (
  message: NormalizedMessage,
  state: AnyRecord,
  db: Database.Database | null,
  runIsLive: boolean,
  startedAt: number,
): void => {
  if (message.toolName !== SUBAGENT_TOOL_NAME && message.toolName !== 'task') {
    return;
  }

  const input = readObjectRecord(state.input) ?? {};
  const metadata = readObjectRecord(state.metadata) ?? {};
  const childSessionId = readOptionalString(metadata.sessionID) ?? readOptionalString(metadata.sessionId);
  const toolResult = message.toolResult;
  let status: SubagentInfo['status'] = runIsLive ? 'running' : 'stopped';
  if (metadata.interrupted === true) {
    status = 'stopped';
  } else if (metadata.status === 'running' && childSessionId) {
    status = isOpenCodeSessionActive(childSessionId) ? 'running' : 'stopped';
    if (db) {
      const completion = readOpenCodeCompletion(db, childSessionId, startedAt);
      if (completion) status = completion.status;
    }
  } else if (toolResult) {
    status = toolResult.isError ? 'failed' : 'completed';
  }

  if (toolResult?.content) {
    toolResult.content = unwrapTaskOutput(toolResult.content);
  }

  const subagent: SubagentInfo = {
    id: childSessionId ?? message.toolId ?? message.id,
    type: readOptionalString(input.agent) ?? readOptionalString(input.subagent_type),
    description: readOptionalString(input.description),
    status,
    model: readOptionalString(readObjectRecord(metadata.model)?.id),
  };

  if (db && childSessionId) {
    try {
      const activity = readOpenCodeSubagentActivity(db, childSessionId);
      if (activity.length > 0) {
        // Keep the latest steps: the timeline says the missing ones are the earlier ones.
        message.subagentTools = activity
          .slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES)
          .map(truncateSubagentActivity);
        subagent.activityCount = activity.length;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[OpenCodeProvider] Failed to read subagent session ${childSessionId}:`, reason);
    }
  }

  message.subagent = subagent;
};

/** Opens the shared database for a live event, or null when it cannot be read right now. */
const openOpenCodeDatabaseForLiveEvent = (): Database.Database | null => {
  try {
    return openOpenCodeDbReadonly();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn('[OpenCodeProvider] Failed to open opencode.db for a live event:', reason);
    return null;
  }
};

/** Used by the OpenCode provider to render V2 messages consistently in live chat and history. */
export class OpenCodeSessionsProvider implements IProviderSessions {
  readonly searchUsesTranscriptFile = false;
  readonly searchMessages?: IProviderSessions['searchMessages'];
  private readonly branches = new OpenCodeForkProvider();

  constructor(searchMessages?: IProviderSessions['searchMessages']) {
    this.searchMessages = searchMessages;
  }

  watchRootDir = (): string => path.join(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
    'opencode',
  );

  isWatchTargetFile = (filePath: string): boolean =>
    /^opencode\.db(?:-wal)?$/.test(path.basename(filePath));

  resolveEditAnchor(sessionId: string, anchorId: string) {
    return this.branches.resolveEditAnchor(sessionId, anchorId);
  }

  rewindSession(sessionId: string, keepThroughId: string | null) {
    return this.branches.rewindSession(sessionId, keepThroughId);
  }

  /** Used by Providers deletion to remove the native session, including children. */
  async deleteSessionData(providerSessionId: string): Promise<boolean> {
    const signal = AbortSignal.timeout(90_000);
    const { client, server } = await acquireSharedOpenCodeServer(signal);
    try {
      await client.session.remove({ sessionID: providerSessionId }, { signal });
      return true;
    } catch (error) {
      if (isSessionNotFoundError(error)) return false;
      throw error;
    } finally {
      server.close();
    }
  }

  /** Normalizes a V2 message fetched after a content event, using the same ids as history. */
  normalizeMessage(rawMessage: unknown, sessionId: string | null, options: { hydrateSubagents?: boolean } = {}): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (raw?.type !== 'session.message' || !readObjectRecord(raw.message)) return [];
    const message = readObjectRecord(raw.message);
    if (!message) return [];
    const rows = messageRows(message);
    // Open opencode.db lazily only when this message carries a subagent/task tool call.
    const needsSubagentDb =
      options.hydrateSubagents !== false &&
      Array.isArray(message.content) &&
      message.content.some((part: AnyRecord) => {
        const name = typeof part?.name === 'string' ? part.name.toLowerCase() : '';
        return part?.type === 'tool' && (name === 'task' || name === 'agent' || name === 'subagent');
      });
    const db = needsSubagentDb ? openOpenCodeDatabaseForLiveEvent() : null;
    try {
      return this.normalizeHistoryRows(rows, sessionId ?? '', db);
    } finally {
      db?.close();
    }
  }

  /**
   * Loads OpenCode history from the shared SQLite session database.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    // OpenCode's shared sqlite database keys messages by the provider-native
    // session id, not the app-facing id this method is addressed with.
    const providerSessionId = options.providerSessionId ?? sessionId;
    const db = openOpenCodeDbReadonly();
    if (!db) {
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    try {
      const rows = readHistoryRows(db, providerSessionId);

      const normalized = this.normalizeHistoryRows(rows, sessionId, db);
      const tokenUsage = readOpenCodeUsage(db, providerSessionId, true, sessionId);

      const normalizedOffset = Math.max(0, offset);
      const normalizedLimit = limit === null ? null : Math.max(0, limit);
      const total = normalized.length;
      const { page, hasMore } = sliceTailPage(normalized, normalizedLimit, normalizedOffset);

      return {
        messages: page,
        total,
        hasMore,
        offset: normalizedOffset,
        limit: normalizedLimit,
        tokenUsage,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[OpenCodeProvider] Failed to load session ${sessionId}:`, message);
      throw error;
    } finally {
      db.close();
    }
  }

  private normalizeHistoryRows(
    rows: OpenCodeHistoryRow[],
    sessionId: string,
    db: Database.Database | null,
  ): NormalizedMessage[] {
    const normalized: NormalizedMessage[] = [];
    const emittedMessageErrors = new Set<string>();
    const runIsLive = isOpenCodeSessionActive(sessionId);

    for (const row of rows) {
      const timestamp = normalizeProviderTimestamp(row.part_time_created ?? row.message_time_created);
      const baseId = `${row.message_id}_${row.part_id ?? normalized.length}`;
      const messageInfo = readJsonRecord(row.message_data);
      const messageRole = readOptionalString(messageInfo?.role);

      if (
        messageInfo
        && messageRole === 'assistant'
        && messageInfo.error != null
        && !emittedMessageErrors.has(row.message_id)
      ) {
        emittedMessageErrors.add(row.message_id);
        if (!isStoppedTurnError(messageInfo.error)) {
          normalized.push(createNormalizedMessage({
            id: `${baseId}_error`,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'error',
            content: readEventError(messageInfo.error) ?? formatToolContent(messageInfo.error),
          }));
        }
      }

      if (!row.part_id) {
        continue;
      }

      const partData = readJsonRecord(row.part_data) ?? {};
      const partType = readOptionalString(partData.type);
      if (!partType) {
        continue;
      }

      const base = { id: baseId, sessionId, timestamp, provider: PROVIDER } as const;
      if (partType === 'compaction') {
        const phase = partData.status === 'running' ? 'running' : partData.status === 'failed' ? 'failed' : 'done';
        const error = readEventError(partData.error);
        normalized.push(...createCompactionMessages({
          ...base, compact: { phase, trigger: partData.reason, ...(error ? { error } : {}) },
        }, partData.summary));
        continue;
      }

      const special = normalizeSpecialMessage(partData, base);
      if (special !== undefined) {
        if (special) normalized.push(special);
        continue;
      }

      if (partType === 'text') {
        const rawContent = extractText(partData);
        // User prompts sent with attachments carry an <images_input> path
        // list; strip it for display and surface the paths as images.
        const parsedImages = messageRole === 'user'
          ? parseImagesInputTag(rawContent)
          : { text: rawContent, attachments: [] };
        const parsedFiles = messageRole === 'user'
          ? parseFilesInputTag(parsedImages.text)
          : { text: rawContent, attachments: [] };
        const native = nativeAttachments(partData.attachments);
        const images = [...parsedImages.attachments, ...native.images];
        const files = [...parsedFiles.attachments, ...native.files];
        if (
          parsedFiles.text.trim()
          || images.length > 0
          || files.length > 0
        ) {
          normalized.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'text',
            role: messageRole === 'user' ? 'user' : 'assistant',
            content: messageRole === 'user' ? rozHistoryRequest(sessionId, parsedFiles.text) : parsedFiles.text,
            model: messageRole === 'assistant' ? readOptionalString(messageInfo?.model?.id) : undefined,
            images: images.length > 0 ? images : undefined,
            files: files.length > 0 ? files : undefined,
            ...(messageRole === 'user' ? { transcriptAnchorId: row.message_id } : {}),
          }));
        }
        continue;
      }

      if (partType === 'reasoning') {
        const content = extractText(partData);
        if (content.trim()) {
          normalized.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp,
            provider: PROVIDER,
            kind: 'thinking',
            content,
          }));
        }
        continue;
      }

      if (partType === 'tool') {
        const state = readObjectRecord(partData.state) ?? {};
        const status = readOptionalString(state.status);
        const toolMessage = createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName: readOptionalString(partData.tool) ?? 'Tool',
          toolInput: state.input ?? partData.input ?? {},
          toolId: readOptionalString(partData.callID) ?? row.part_id,
          status,
          toolProgress: status === 'running'
            ? readOptionalString(state.metadata?.output) ?? readOptionalString(state.metadata?.description) ?? readOptionalString(state.metadata?.title)
            : undefined,
        });

        if (status === 'completed' || status === 'error') {
          toolMessage.toolResult = {
            content: formatToolContent(state.output ?? state.error),
            isError: status === 'error',
            ...(status === 'error' && readOptionalString(state.errorType) ? { errorType: state.errorType } : {}),
            ...(state.toolUseResult ? { toolUseResult: state.toolUseResult } : {}),
          };
        }

        if (toolMessage.toolName === QUESTION_TOOL_NAME) {
          toAskUserQuestionCall(toolMessage, state);
        }

        attachOpenCodeSubagent(toolMessage, state, db, runIsLive, partData.time?.created ?? row.message_time_created ?? Number.NaN);
        normalized.push(toolMessage);
        continue;
      }

      if (partType === 'step-finish') {
        normalized.push(createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'stream_end',
        }));
        continue;
      }

      if (partType === 'patch' || partType === 'agent') {
        normalized.push(createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp,
          provider: PROVIDER,
          kind: 'tool_use',
          toolName: partType === 'patch' ? 'Patch' : 'Agent',
          toolInput: partData,
          toolId: row.part_id,
        }));
      }
    }

    return normalized;
  }
}

/** Task removal cancels future native wakeups belonging to this task session and verifies quiescence. */
export async function cancelRozAutomations(sessionId: string) {
  const pendingIds = withOpenCodeDb((store) => {
    if (!store.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation'").get()) {
      return [] as string[];
    }
    return (
      store
        .prepare("SELECT id FROM automation WHERE session_id=? AND status IN ('active','paused')")
        .all(sessionId) as { id: string }[]
    ).map((row) => row.id);
  });
  if (pendingIds === undefined) throw new Error('OpenCode history store unavailable.');
  // Close opencode.db before spawning CLI deletion commands so SQLite handles are not held across subprocess waits.
  for (const id of pendingIds) {
    await execFileAsync(
      'opencode',
      ['api', '--standalone', 'experimental.automation.delete', '--param', `automationID=${id}`],
      { timeout: 30000 },
    );
  }
  const stillActive = withOpenCodeDb((store) => {
    if (store.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation'").get()) {
      if (store.prepare("SELECT id FROM automation WHERE session_id=? AND status IN ('active','paused')").get(sessionId)) {
        return 'automation';
      }
    }
    if (readOpenCodeExecution(store, sessionId, 1)?.status === 'running') {
      return 'running';
    }
    return null;
  });
  if (stillActive === undefined) throw new Error('OpenCode history store unavailable.');
  if (stillActive === 'automation') throw new Error('OpenCode automation cancellation was not confirmed.');
  if (stillActive === 'running') throw new Error('OpenCode session is still running.');
}
