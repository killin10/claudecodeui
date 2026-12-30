import { randomUUID } from 'node:crypto';

import { rozDb } from '@/modules/database/index.js';
import { providerRuntimeService } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

import type {
  RozEventLocation,
  RozPresence,
  RozThread,
  RozThreadDetail,
  RozThreadDigest,
  RozThreadHistory,
  RozThreadNotification,
  RozThreadSource,
} from '../../../shared/roz.js';

import { attachReplies, mainPresence, taskEvents } from './roz-events.js';
import { followups } from './roz-followups.service.js';
import { afterCommit, bounded, command, rozService } from './roz.service.js';

type Input = Record<string, unknown>;
type Change = Extract<RozThreadNotification, { kind: 'roz_thread_changed' }>['change'];

function fail(statusCode = 400, details?: unknown): never {
  throw new AppError(
    statusCode === 404
      ? 'Side Chat or source not found'
      : statusCode === 409
        ? 'Side Chat changed or busy'
        : 'Invalid Side Chat request',
    { statusCode, details, code: 'ROZ_THREAD' },
  );
}

function title(value: unknown, max = 48) {
  if (typeof value !== 'string') fail();
  return Array.from(
    value
      .replace(/!?\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_~`#>]/g, '')
      .replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ')
      .trim(),
  )
    .slice(0, max)
    .join('')
    .trim();
}

function changed(owner: number, id: string, change: Change) {
  const row = rozDb.thread(owner, id);
  const event: RozThreadNotification = { kind: 'roz_thread_changed', threadId: id, version: row.version, change };
  afterCommit(() => broadcastToConnectedClients(JSON.stringify(event), owner));
  return row;
}

function selected(owner: number, source: RozThreadSource | null) {
  if (!source) return;
  const { kind, ref } = source;
  if (kind === 'followup') return followups.threadMaterial(owner, Number(ref));
  const row = rozDb.followupSource(owner, { kind, ref });
  if (!row) return;
  const excerpt = followups.sourceText(row.body).slice(0, 4096);
  const task = row.taskId ? rozDb.getTask(owner, row.taskId) : undefined;
  const artifacts = task
    ? rozDb
        .listEventArtifactsForEntries([Number(ref)])
        .filter((a) => a.task === task.id)
        .map(({ id, title, version }) => ({ id, title: followups.sourceText(title), version }))
    : [];
  return {
    title: task ? followups.sourceText(task.title) : title(excerpt, 22),
    excerpt,
    taskId: task?.id,
    artifacts,
    href: kind === 'task_delivery' ? location(owner, Number(ref)).url : `/roz?${'threadId' in row && row.threadId ? 'thread=' + row.threadId + '&' : ''}message=${ref}`,
  };
}

function create(owner: number, input: Input) {
  const key = 'thread:' + bounded(input.clientToken, 'clientToken', 128);
  const id = command(owner, key, ['create', input], () => {
    if (Object.keys(input).some((k) => !['source', 'title', 'clientToken', 'followupVersion'].includes(k))) fail();
    let source: RozThreadSource | null = null;
    let followupId: number | null = null;
    let label = '';
    if (input.source !== undefined && input.source !== null) {
      if (typeof input.source !== 'object' || Object.keys(input.source).some((k) => k !== 'kind' && k !== 'ref'))
        fail();
      const { kind, ref } = input.source as Input;
      if (
        (kind !== 'main_message' && kind !== 'task_delivery' && kind !== 'followup') ||
        typeof ref !== 'string' ||
        !/^[1-9]\d*$/.test(ref) ||
        !Number.isSafeInteger(Number(ref))
      )
        fail();
      source = { kind, ref };
      if (kind === 'followup') {
        const item = followups.list(owner).items.find((i) => String(i.id) === ref);
        if (!item) fail(404);
        if (input.followupVersion !== undefined && item.version !== input.followupVersion) fail(409);
        followupId = item.id;
        label = item.title;
        if (item.anchor.kind === 'side_chat') return rozDb.thread(owner, item.anchor.ref).id;
        if (item.anchor.kind === 'task_delivery' || item.anchor.kind === 'main_message')
          source = { kind: item.anchor.kind, ref: item.anchor.ref };
      } else if (followups.mode() !== 'off') {
        followupId = rozDb.followupRows(owner, { kind, ref }).find((f) => !f.closed_at)?.id ?? null;
      }
      const existing = rozDb.bySource(owner, source, followupId);
      if (existing) {
        const row = rozDb.thread(owner, existing);
        if (followupId && !row.followupId && !row.archivedAt) {
          rozDb.linkThread(owner, existing, followupId);
          changed(owner, existing, 'followup');
        }
        return existing;
      }
      const material = selected(owner, source);
      if (!material) fail(404);
      label ||= material.title;
    }
    const name = title(input.title ?? '') || title(label);
    const id = randomUUID();
    rozDb.addThread(owner, id, name || 'New Side Chat', !name, source, followupId);
    return changed(owner, id, 'create').id;
  });
  return detail(owner, id);
}

function detail(owner: number, id: string): RozThreadDetail {
  const row = rozDb.thread(owner, id);
  const digest = row.archivedAt ? (JSON.parse(rozDb.threadDigestRows(owner, id, 'detail')[0].digest) as RozThreadDigest) : null;
  return { ...row, material: selected(owner, row.source) ?? null, digest };
}

// This only selects evidence for the consolidation model, never authorization. Reject ambiguous
// requests and quoted examples rather than promoting an assistant's interpretation of them.
function decisionText(request: string) {
  if (/草稿|待定|未确认|还没|暂不|如果|建议|考虑|帮我|[?？`“”「」>]|\b(?:draft|if|maybe|not|propos\w*)\b/i.test(request)) return;
  return request.split(/[。！!\n]/).map(s => s.trim()).find(sentence =>
    /我(?:们)?(?:已)?决定|最终(?:确定|决定)|确定用|确认采用|以后统一|就按.+执行|\b(?:we decided|I decided|from now on|confirmed decision)\b/i.test(sentence));
}

function digestFor(owner: number, row: RozThread, now: number): RozThreadDigest {
  const { through, deliveries, artifacts, replies, skipped } = rozDb.threadConclusion(
    owner,
    row.id,
    rozService.preferences(owner).digest!.includeTaskSessions,
  );
  const safe = followups.sourceText;
  // Preserve a natural-language answer for navigation. Only explicit user decisions, never the
  // assistant's prose or an archive click, are independent evidence for memory consolidation.
  const reply = replies.find(({body}) => !/^(?:ok|sure|thanks|你好|好的|谢谢|收到|不客气)[!！。 .]*$/i.test(body.trim()));
  const decision = reply && decisionText(reply.request);
  const latest = deliveries[0];
  const body = reply && (!latest || reply.id > latest.eventId) ? reply.body : latest?.body ?? '';
  return {
    version: row.version + 1,
    archivedAt: now,
    through,
    status: skipped ? 'skipped' : 'basic',
    title: safe(row.title),
    summary: skipped ? '' : safe(body).slice(0, 1500) || '未形成结论',
    ...(reply && {conclusionLink:'/roz?thread='+row.id+'&message='+reply.id}),
    ...(decision && {decision:safe(decision).slice(0,1500)}),
    deliveries: deliveries.map(({eventId,taskId,body}) => ({
      eventId,taskId,link:'/roz?thread='+row.id+'#roz-event-'+eventId,summary:safe(body).slice(0,1500),
    })),
    artifacts: artifacts.map((a) => ({ ...a, title: safe(a.title).slice(0,128) })),
  };
}

async function mutate(owner: number, id: string, action: 'rename' | 'archive' | 'restore', input: Input) {
  const key = 'thread:' + bounded(input.clientToken, 'clientToken', 128);
  const apply = () =>
    command(owner, key, [action, id, input], () => {
      const row = rozDb.thread(owner, id);
      if (!Number.isSafeInteger(input.version) || Number(input.version) < 1) fail();
      if (row.version !== input.version || !!row.archivedAt !== (action === 'restore'))
        fail(409, { threadId: id, version: row.version });
      if (action === 'rename') {
        const name = title(input.title);
        if (!name) fail();
        rozDb.touchThread(owner, id, name);
      } else if (action === 'restore') {
        rozDb.archiveThread(owner, id, null, null);
      } else {
        const blockers = rozDb
          .archiveBlockers(owner, id)
          .map((b) => ({
            ...b,
            url: b.eventId
              ? '/roz?thread=' + id + '#roz-event-' + b.eventId
              : b.taskId
                ? '/roz/tasks/' + b.taskId
                : '/roz?thread=' + id,
          }));
        if (blockers.length) fail(409, { threadId: id, blockers });
        if ((input.followupId ?? null) !== row.followupId) fail(409, { threadId: id, followupId: row.followupId });
        const now = Date.now();
        if (row.followupId) {
          const state = rozDb.followupState(owner, row.followupId);
          if (!state) fail(409);
          if (!state.closed_at) {
            if (
              input.followupVersion !== state.version ||
              !rozDb.updateFollowup(owner, row.followupId, state.version, now, null, true)
            )
              fail(409, { followupId: row.followupId });
            afterCommit(() =>
              broadcastToConnectedClients(JSON.stringify({ kind: 'roz_followups_changed', id: row.followupId }), owner),
            );
          }
        }
        const digest = digestFor(owner, row, now);
        const sessions = rozDb.threadSessions(owner, id);
        rozDb.archiveThread(owner, id, now, JSON.stringify(digest));
        afterCommit(() => {
          for (const { provider, session } of sessions)
            void providerRuntimeService
              .closeSession(provider, session)
              .catch((error) => console.warn('[Roz] Side Chat close failed', error));
        });
      }
      return changed(owner, id, action);
    });
  // Replay before any idle checks. Never re-close a subsequently reopened Follow-up.
  if (action !== 'archive' || rozDb.getCommand(owner, key)) return apply();
  rozDb.thread(owner, id);
  const binding = rozDb.findLatestRozSession(owner, '', 'executor', id);
  const session = binding?.isCurrent && rozDb.getRozSessionRuntimeId(binding.id);
  if (!session) return apply();
  try {
    return await sessionControlService.withIdleSession(session, apply);
  } catch (error) {
    if (error instanceof AppError && error.code === 'SESSION_BUSY')
      fail(409, { threadId: id, url: '/roz?thread=' + id });
    throw error;
  }
}

function history(owner: number, id: string, before: number): RozThreadHistory {
  rozDb.thread(owner, id);
  const rows = rozDb.listMessages(owner, '', before, 101, id);
  const entries = rows.slice(-100);
  attachReplies(owner, id, entries);
  const cards = new Map(
    entries.length ? taskEvents(owner, entries[0].id - 1, id, before - 1).map((e) => [e.id, e]) : [],
  );
  return { entries: entries.map((m) => cards.get(m.id) ?? m), before: rows.length > 100 ? entries[0].id : null };
}

function location(owner: number, eventId: number): RozEventLocation {
  const threadId = rozDb.eventThread(owner, eventId);
  if (threadId === undefined) fail(404);
  if (threadId) rozDb.thread(owner, threadId);
  return { eventId, threadId, url: '/roz' + (threadId ? '?thread=' + threadId : '') + '#roz-event-' + eventId };
}

/** Roz HTTP routes and interactive turns share the same source lookup and write fences. */
export const rozThreads = {
  create,
  detail,
  mutate,
  history,
  location,
  selected,
  list(owner: number, archived: boolean, limit: number, offset: number) {
    const rows = rozDb.listThreads(owner, archived, limit + 1, offset);
    return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
  },
  presence(owner: number): RozPresence {
    return { ...mainPresence(owner), threads: rozDb.threadPresence(owner), needsInput: rozDb.needsInput(owner) };
  },
  firstMessage(owner: number, id: string, body: string) {
    if (rozDb.thread(owner, id).autoTitle) {
      rozDb.touchThread(owner, id, title(body, 22) || 'New Side Chat', true);
      changed(owner, id, 'rename');
    }
  },
};
