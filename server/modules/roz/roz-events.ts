import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { rozDb } from '@/modules/database/index.js';
import { createNotificationEvent, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { redactSessionText, type RozArtifact, type RozRun, type RozTaskEvent, type RozArchivedMainPage } from '@/shared/index.js';

import { rozDeliveryReplyPrefix, parseRozNextSteps, parseRozChoices, rozChoiceSuffix, rozReplyBody, rozTurnKey, type RozMessageReply, type RozNativeTurn } from '../../../shared/roz.js';

import { rozThreads } from './roz-threads.service.js';
import { followups } from './roz-followups.service.js';
import { RozError, rozStrings } from './roz-i18n.js';
import { outputFileView, rozArtifactPath } from './roz-paths.js';
import { afterCommit, rozService } from './roz.service.js';

const notices = {
  question: { kind: 'action_required', severity: 'warning', label: 'eventQuestion' },
  issue: { kind: 'error', severity: 'error', label: 'eventIssue' },
  delivery: { kind: 'stop', severity: 'info', label: 'eventDelivery' },
} as const;

function notificationSummary(body: string) {
  const plain = redactSessionText(body)
    .replace(/^`{3}[^\n]*/gm, ' ')
    .replace(/^[ \t]*(?:>[ \t]*)*(?:#{1,6}|[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/^[ \t]*>+[ \t]*/gm, '')
    .replace(/!?\[([^[\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/[*`]|~~|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replace(/\s+/g, ' ').trim();
  // Markdown removal can expose a previously decorated credential name.
  const chars = Array.from(redactSessionText(plain));
  return chars.length > 180 ? chars.slice(0, 179).join('').trimEnd() + '…' : chars.join('');
}

/** Shared by public progress and roz-results' internal review handoffs. Returns the task-local timeline entry. */
export function recordTaskActivity(run: Pick<RozRun, 'owner' | 'task'>, body: string, now = Date.now()) {
  rozDb.updateTaskSummary(run.owner, run.task, body, now);
  return rozDb.insertMessage(run.owner, run.task, 'system', body);
}

/** Roz reports and pre-run questions append to the same durable conversation and publish on commit. */
export function recordTaskEvent(
  run: Pick<RozRun, 'id' | 'owner' | 'task' | 'provider' | 'model'>,
  kind: RozTaskEvent['kind'],
  body: string,
  reportKey: string | null = null,
  now = Date.now(),
  preview = body,
  nextStepsJson?: string,
) {
  if (kind === 'progress') recordTaskActivity(run, body, now);
  const eventId = rozDb.insertTaskEventMessage(run, kind, body, now, reportKey, nextStepsJson);
  const { owner, task: taskId, provider } = run;
  const threadId = rozDb.eventThread(owner,eventId);
  afterCommit(() => {
    const rozEventKind = kind === 'progress' || kind === 'system' ? undefined : kind;
    broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event', eventId, threadId, taskId, rozEventKind }), owner);
    if (!rozEventKind) return;
    // A channel failure must not turn a committed report into a failed run.
    try {
      const { label, ...policy } = notices[rozEventKind];
      const title = rozDb.getTask(owner, taskId)?.title.trim() || rozService.displayName(owner);
      const summary = notificationSummary(preview);
      const prefix = rozStrings(owner)[label];
      notifyUserIfEnabled({
        userId: owner,
        event: createNotificationEvent({
          ...policy, provider, code: 'roz.' + rozEventKind, requiresUserAction: kind === 'question',
          dedupeKey: `roz:${taskId}:${rozEventKind}:${eventId}`,
          meta: {
            sessionName: redactSessionText(title), message: summary ? prefix + ': ' + summary : prefix,
            taskId, eventId, rozEventKind, urlPath: '/roz' + (threadId ? '?thread='+threadId : '') + '#roz-event-' + eventId,
          },
        }),
      });
    } catch {
      console.error('Failed to dispatch Roz notification', { eventId });
    }
  });
  return eventId;
}

/** Consolidation notifies the native transcript via its durable cursor, without scheduling a turn. */
export function recordContextNotice(owner: number, body: string, time?: number) {
  const eventId = rozDb.insertContextNotice(owner, body, time);
  broadcastToConnectedClients(JSON.stringify({ kind: 'roz_task_event', eventId, threadId:null }), owner);
}

/** Sidebar snapshot: unlike opening the conversation, observing it must never allocate a session. */
export function mainPresence(owner: number) {
  const binding = rozDb.findLatestRozSession(owner, '');
  return {
    sessionId: binding ? rozDb.getRozSessionRuntimeId(binding.id) || null : null,
    latestId: rozDb.latestIncomingEntryId(owner),
  };
}

// Unknown versions, stale runs and malformed descriptors degrade to the original text.
function questionForm(json: string | null, questionId: string, revision: number, sourceRevision: number, gated: number): RozTaskEvent['form'] {
  if (!json || revision !== sourceRevision + 1) return;
  try {
    const value = JSON.parse(json);
    if (value?.version !== 1 || value.sourceRevision !== sourceRevision ||
        Object.keys(value).some(key => !['version', 'sourceRevision', 'purpose', 'choices'].includes(key)) ||
        (value.purpose !== 'clarify' && !(value.purpose === 'draft' && gated))) return;
    const choices = parseRozChoices(value.choices);
    if (value.choices !== undefined && !choices) return;
    return { questionId, revision, purpose: value.purpose, ...(choices && { choices }) };
  } catch {
    return;
  }
}

// Expose only the user's text. Old or damaged receipts must not hide the stored status.
function questionReply(json: string | null) {
  if (!json) return;
  try {
    const body = JSON.parse(json)?.body;
    if (typeof body === 'string') return body.trim();
  } catch {
    return;
  }
}

function deliverySteps(json: string, revision: number) {
  try {
    const value = JSON.parse(json);
    if (value?.version === 1 && value.revision === revision) return parseRozNextSteps(value.items);
  } catch {
    // Unreadable optional metadata must never hide the original delivery.
  }
}

// Find the checkout even when a task starts in a subdirectory. A .git file also
// marks a linked worktree. Never spawn Git or compute a diff while reading the feed.
function checkoutRoot(cwd: string) {
  try {
    for (let dir = realpathSync.native(cwd); ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, '.git'))) return dir;
      if (dir === path.dirname(dir)) return null;
    }
  } catch {
    return null;
  }
}

function inCheckout(root: string, file: string) {
  try {
    const relative = path.relative(root, realpathSync.native(file));
    return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  } catch {
    // A missing or inaccessible preview must not break historical cards.
    return false;
  }
}

/** The native chat fetches events in id order and can catch up after a disconnect. Used by `roz.routes.ts`. */
export function taskEvents(owner: number, after: number, threadId: string | null = null, through?: number): RozTaskEvent[] {
  const archived = threadId && rozDb.thread(owner,threadId).archivedAt;
  const rows = rozDb.listRawTaskEvents(owner, after,threadId,through);
  if (!rows.length) return [];
  const workspaceMoving = rozDb.isWorkspaceMoving(owner);
  const entryIds = rows.map((row) => row.id);
  const artifactsByEntry = new Map<number, NonNullable<RozTaskEvent['artifacts']>>();
  for (const artifact of rozDb.listEventArtifactsForEntries(entryIds)) {
    if (artifact.timelineEntryId == null) continue;
    const list = artifactsByEntry.get(artifact.timelineEntryId) ?? [];
    list.push({
      id: artifact.id,
      title: redactSessionText(artifact.title),
      version: artifact.version,
      path: !workspaceMoving && artifact.baseDirectory
        ? rozArtifactPath(artifact.baseDirectory, artifact.task, artifact.version)
        : undefined,
    });
    artifactsByEntry.set(artifact.timelineEntryId, list);
  }
  const filesByEntry = new Map<number, NonNullable<RozTaskEvent['files']>>();
  for (const file of rozDb.listOutputFilesForEntries(entryIds)) {
    if (file.timelineEntryId == null) continue;
    const list = filesByEntry.get(file.timelineEntryId) ?? [];
    list.push(outputFileView(file));
    filesByEntry.set(file.timelineEntryId, list);
  }
  const roots = new Map<string, string | null>();
  return rows.map(({ cwd, interactionStatus, resolutionJson, formJson, nextStepsJson, revision, sourceRevision, gated, waitZone, waitResult, ...row }) => {
    const files = filesByEntry.get(row.id) ?? [];
    if (row.kind === 'delivery' && !row.deleted && !row.diffCandidate && files.length && cwd && path.isAbsolute(cwd)) {
      if (!roots.has(cwd)) roots.set(cwd, checkoutRoot(cwd));
      const root = roots.get(cwd);
      if (root && files.some(file => inCheckout(root, file.path))) row.diffCandidate = 1;
    }
    const body = questionReply(resolutionJson);
    const nextSteps = !archived && nextStepsJson ? deliverySteps(nextStepsJson, revision) : undefined;
    const form = !archived && row.kind === 'question' && questionForm(formJson, row.run, revision, sourceRevision, gated);
    return {
      ...row,
      title: redactSessionText(row.title),
      body: redactSessionText(row.body),
      question: row.question && redactSessionText(row.question),
      ...(waitResult && (row.kind === 'delivery' || waitZone) && { waitOutcome: waitResult }),
      ...(!archived && waitZone && waitResult === 'timed_out'
        ? { waitTimeoutActions: { revision, timezone: waitZone } }
        : form && { form }),
      ...(row.kind === 'question' && interactionStatus && {
        interaction: { status: interactionStatus, ...(body && { body: redactSessionText(body) }) },
      }),
      ...(nextSteps?.length && { nextSteps }),
      ...((interactionStatus === 'answered' || interactionStatus === 'approved') && { answered: true }),
      artifacts: ['question', 'delivery'].includes(row.kind) ? (artifactsByEntry.get(row.id) ?? []) : [],
      files,
    };
  });
}

/** Roz session dispatch accepts only the clicked part, never client-supplied roles or trust flags. */
export function quotedMessage(owner: number, session: string, threadId: string | null, raw: unknown) {
  if (raw === undefined) return;
  const target = raw as Partial<RozMessageReply> | null;
  if (!target || typeof target.session !== 'string') throw new RozError('denied');
  // Drafts survive a provider rotation, never an owner or conversation change.
  const source = rozDb.findMainRozSessionByRuntimeId(target.session, owner);
  if (source?.threadId !== threadId || (target.session !== session && source.current)) throw new RozError('denied');
  const { entryId, nativeId, time } = target;
  if (entryId !== undefined && (!Number.isSafeInteger(entryId) || entryId < 1)) throw new RozError('denied');
  // A native turn may contain several distinct assistant parts separated by tools.
  // Do not substitute the complete combined turn for a clicked part.
  const body = entryId ? rozDb.replySource(owner, threadId, entryId) : target.body;
  if (typeof body !== 'string' || !body.trim()) throw new RozError('denied');
  const snapshot = rozReplyBody(body);
  const chars = Array.from(snapshot);
  const head = chars.slice(0, 300).join('');
  const tail = chars.slice(-1200).join('');
  const archiveId = !entryId && rozDb.nativeReplyId(owner, source.id, head, tail);
  return {
    role: 'assistant' as const, untrusted: true as const, session: target.session, body: snapshot,
    ...(archiveId && { archiveId }),
    ...(entryId && { entryId }),
    ...(typeof nativeId === 'string' && nativeId.length <= 256 && { nativeId }),
    ...(Number.isSafeInteger(time) && { time }),
  };
}

/** Shared by the executor archive and frozen Side Chat history. */
export function attachReplies(owner: number, threadId: string | null, turns: Array<{ id: number; reply?: RozMessageReply }>) {
  if (!turns.length) return;
  const replies = new Map(rozDb.archivedReplies(owner, threadId, turns[0].id, turns[turns.length - 1].id)
    .map(row => [row.id, JSON.parse(row.reply) as RozMessageReply]));
  for (const turn of turns) {
    const reply = replies.get(turn.id);
    if (reply) turn.reply = reply;
  }
}

function nativeTurns(owner: number, binding: string, threadId: string | null): RozNativeTurn[] {
  const saved = new Set(rozDb.followupRows(owner)
    .filter(row => row.anchor_kind === 'main_message' && row.threadId === threadId)
    .map(row => Number(row.anchor_ref)));
  const marked = new Set<string>();
  const rows: RozNativeTurn[] = [];
  for (const row of rozDb.nativeTurns(owner, binding, saved.size > 0)) {
    const key = rozTurnKey(row.body);
    if (row.reply || saved.has(row.id)) marked.add(row.role + key);
    rows.push({ id: row.id, role: row.role, time: Date.parse(row.created), key,
      ...(row.reply && { reply: JSON.parse(row.reply) as RozMessageReply }) });
  }
  // Include unmarked duplicates so e.g. two "ok" replies cannot share a header.
  return rows.filter(row => marked.has(row.role + row.key));
}

/** Used by the Roz archive route. The mounted native session determines which generations are history. */
export function archivedMainTurns(owner: number, session: string, before: number, limit: number): RozArchivedMainPage {
  const binding = rozDb.findMainRozSessionByRuntimeId(session, owner);
  if (!binding) throw new RozError('denied', 404);
  const rows = rozDb.listArchivedMainTurns(owner, binding.generation, before, limit + 1,binding.threadId);
  const turns = rows.slice(0, limit).reverse();
  attachReplies(owner, binding.threadId, turns);
  const tail = before === Number.MAX_SAFE_INTEGER && rozDb.nativeTail(owner, binding.id);
  return {
    turns,
    before: rows.length > limit ? turns[0].id : null,
    ...(tail && { tail: { id: tail.id, suffix: rozChoiceSuffix(tail.body ?? '') } }),
    ...(before === Number.MAX_SAFE_INTEGER && { native: nativeTurns(owner, binding.id, binding.threadId) }),
  };
}

/** Recent task messages and outstanding questions for the main task snapshot and Roz service input type. */
export function taskContext(owner: number, rozSessionId = '') {
  const { cursor, recent, questions, threadId } = rozDb.getTaskContext(owner, rozSessionId);
  // A run may report several times. Batch by the exact timeline entries, never by run or task.
  const byEntry = new Map<number, Pick<RozArtifact, 'id' | 'title' | 'version'>[]>();
  for (const { timelineEntryId, id, title, version } of rozDb.listEventArtifactsForEntries(recent.map(row => row.id))) {
    if (timelineEntryId == null) continue;
    const artifacts = byEntry.get(timelineEntryId) ?? [];
    artifacts.push({ id, title, version });
    byEntry.set(timelineEntryId, artifacts);
  }
  return {
    questions,
    maxInjectedEventId: recent.at(-1)?.id ?? 0,
    recent: recent.map(({ id, body, ...event }, index) => {
      const artifacts = byEntry.get(id);
      const includeBody = cursor || threadId ? id > cursor : index >= recent.length - 6;
      return { ...event, ...(includeBody && body !== null && { body }), ...(artifacts && { artifacts }) };
    }),
  };
}

// Pair only equal-length backtick runs within a paragraph. Index the last possible
// closer first so unmatched openers neither hide later links nor rescan the suffix.
function maskInlineCode(paragraph: string) {
  if (!paragraph.includes('`')) return paragraph;
  const last = new Map<number, number>();
  for (const match of paragraph.matchAll(/`+/g)) last.set(match[0].length, match.index);
  const parts: string[] = [];
  let start = 0, width = 0;
  for (const match of paragraph.matchAll(/`+/g)) {
    if (width) {
      if (match[0].length === width) {
        start = match.index + width;
        width = 0;
      }
      continue;
    }
    let before = match.index;
    while (before && paragraph[before - 1] === '\\') before--;
    const escaped = (match.index - before) % 2;
    const size = match[0].length - escaped;
    if ((last.get(size) ?? -1) > match.index) {
      parts.push(paragraph.slice(start, match.index + escaped));
      width = size;
    }
  }
  parts.push(paragraph.slice(start));
  return parts.join(' ');
}

// Fences take precedence over inline spans. A quoted fence ends with its blockquote;
// an unclosed top-level fence consumes the rest of the message.
function* prose(request: string) {
  const lines: string[] = [];
  let fence = '';
  let depth = 0;
  for (const line of request.split(/\r\n?|\n/)) {
    const prefix = /^[ \t]*(?:>[ \t]*)*/.exec(line)![0];
    const level = prefix.split('>').length - 1;
    const content = line.slice(prefix.length);
    if (level !== depth || !content) {
      if (lines.length) yield maskInlineCode(lines.join('\n'));
      lines.length = 0;
      if (level < depth) fence = '';
      if (!fence) depth = level;
    }
    if (fence) {
      const close = /^(`{3,}|~{3,})[ \t]*$/.exec(content);
      if (level === depth && close?.[1].startsWith(fence)) fence = '';
      continue;
    }
    const open = /^(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})/.exec(content);
    if (open && (open[1][0] === '~' || !content.includes('`', open[0].length))) {
      if (lines.length) yield maskInlineCode(lines.join('\n'));
      lines.length = 0;
      fence = open[1];
    } else if (content) lines.push(line);
  }
  if (lines.length) yield maskInlineCode(lines.join('\n'));
}

// Tokenize brackets rather than retrying a full label match at every '['.
// Destination segments cannot consume a later link's opening parenthesis.
function* referenceLinks(request: string) {
  const token = /\\.|!\[|\[|\n|\]\(\/(roz|assistant)(?:(?:\?thread=[0-9a-f-]{36})?#\1-event-(\d+)|\/tasks\/([^()\s/#?]+)(?:[?#][^()\s]*)?)\)|\]/g;
  for (const paragraph of prose(request)) {
    const labels: boolean[] = [];
    for (const [part, prefix, eventId, taskId] of paragraph.matchAll(token)) {
      if (part === '\n') labels.length = 0;
      else if (part === '[' || part === '![') labels.push(part === '[');
      else if (part[0] === ']' && labels.pop() && prefix) yield { eventId, taskId };
    }
  }
}

/** The chat transaction checks the original card before inserting the user row that retires it. */
export function matchesDeliveryReply(owner: number, thread: string | null, id: number, content: string) {
  const [event] = taskEvents(owner, id - 1, thread, id);
  if (!event?.nextSteps || event.id !== id) return false;
  const prefix = rozDeliveryReplyPrefix(id, event.title);
  if (!event.nextSteps.some(item => content === prefix + item)) return false;
  const links = [...referenceLinks(content)];
  return links.length === 1 && links[0].eventId === String(id);
}

/** Roz main runs and MCP guards resolve links from the user request, never from supplied labels or cached context. */
export function referencedEvents(owner: number, request: string, quoted?: Set<string>) {
  const quotes: NonNullable<ReturnType<typeof rozDb.getReferencedEvent>>[] = [];
  if (typeof request !== 'string' || !request.includes('](/')) return quotes;
  const seen = new Set<string>();
  for (const { eventId, taskId } of referenceLinks(request)) {
    const task = taskId && rozDb.getTask(owner, taskId);
    const quote = eventId ? rozDb.getReferencedEvent(owner, eventId)
      : task && { taskId: task.id, kind: 'task', reference: task.id, body: task.title };
    if (!quote) continue;
    if (eventId) quoted?.add(eventId);
    const key = JSON.stringify([quote.taskId, quote.kind, quote.reference]);
    if (seen.has(key)) continue;
    seen.add(key);
    quotes.push(quote);
  }
  return quotes;
}

/** Backward-compatible first quote for Roz's single-reference consumers and regression tests. */
export function referencedEvent(owner: number, request: string) {
  return referencedEvents(owner, request).at(0);
}

/** Interactive roz-session and queued roz-worker turns use the same owner-scoped task snapshot. */
export function mainTaskContext(owner: number, request: string, rozSessionId = '') {
  const quoted = new Set<string>();
  const quotes = referencedEvents(owner, request, quoted);
  const threadId = rozSessionId ? rozDb.bindingThread(owner,rozSessionId) : null;
  const workingMemory = followups.memory(owner, request, quoted,threadId);
  return {
    ...(threadId && {sideChat:{threadId,material:rozThreads.selected(owner,rozDb.thread(owner,threadId).source)}}),
    ...(workingMemory && {workingMemory}),
    taskUpdates: taskContext(owner, rozSessionId),
    quotedEvent: quotes[0],
    quotedEvents: quotes.length > 1 ? quotes : undefined,
  };
}
