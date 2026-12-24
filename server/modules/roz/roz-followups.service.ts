import { setTimeout as delay } from 'node:timers/promises';

import { rozDb } from '@/modules/database/index.js';
import { broadcastToConnectedClients } from '@/modules/websocket/index.js';
import { AppError, redactSessionText, type RozRun, type RozTask } from '@/shared/index.js';

import {
  FOLLOWUP_DAY as day,
  FOLLOWUP_LIMITS as limits,
  unsafeFollowupText,
  type Followup,
  type FollowupAnchor,
  type FollowupReceipt,
  type FollowupResolution,
  type FollowupSnapshot,
} from '../../../shared/roz.js';

import { afterCommit, command, runCommittedTransaction } from './roz.service.js';

type Input = Record<string, unknown>;
type Row = ReturnType<typeof rozDb.followupRows>[number];

function mode(): FollowupSnapshot['mode'] {
  const value = process.env.ROZ_FOLLOWUPS_MODE;
  return value === 'off' || value === 'auto' ? value : 'manual';
}

function fail(code = 'invalid_followup', statusCode = 400, details?: unknown): never {
  throw new AppError(code, { code, statusCode, details });
}

function enabled() {
  if (mode() === 'off') fail('unavailable', 404);
}

function fields(value: unknown, allowed: string[]): asserts value is Input {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    fail();
}

function positive(id: unknown): number {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) fail();
  return id;
}

function text(value: unknown, max: number) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 2 * max + 16 ||
    Array.from(value.trim()).length > max ||
    /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) ||
    unsafeFollowupText(value) ||
    redactSessionText(value) !== value
  )
    fail();
  return value.trim();
}

function key(requestId: unknown) {
  if (typeof requestId !== 'string' || !/^[\w-]{1,100}$/.test(requestId)) fail();
  return 'followup:web:' + requestId;
}

function clip(value: string, limit: number) {
  const chars = Array.from(value.slice(0, limit * 2 + 2));
  return chars.length <= limit ? value : chars.slice(0, limit - 1).join('') + '…';
}

function item(row: Row, now: number): Followup {
  const { id, version, title, point, anchor_kind: kind, anchor_ref: ref, updated_at: updatedAt } = row;
  const snoozedUntil = row.snoozed_until;
  const href = kind === 'task_delivery' ? '/roz#roz-event-' + ref : '/roz?followupSource=' + id;
  return {
    id,
    version,
    title,
    point,
    anchor: { kind, ref },
    updatedAt,
    snoozedUntil,
    state: snoozedUntil && snoozedUntil > now ? 'snoozed' : 'open',
    source: { available: !!row.available, href: row.available ? href : null },
  };
}

function touched(i: Followup) {
  return Math.max(i.updatedAt, i.snoozedUntil ?? 0);
}

function list(owner: number): FollowupSnapshot {
  const serverNow = Date.now();
  const items = mode() === 'off' ? [] : rozDb.followupRows(owner).map((row) => item(row, serverNow));
  items.sort(
    (a, b) => Number(a.state === 'snoozed') - Number(b.state === 'snoozed') || touched(b) - touched(a) || b.id - a.id,
  );
  return { serverNow, mode: mode(), items };
}

function source(owner: number, id: number) {
  positive(id);
  const found = list(owner).items.find((i) => i.id === id);
  const row = found?.source.available && rozDb.followupSource(owner, found.anchor);
  if (!found || !row) fail('unavailable', 404);
  return { anchor: found.anchor, href: found.source.href, excerpt: clip(redactSessionText(row.body), 600) };
}

function resolve(owner: number, args: Input): FollowupResolution {
  enabled();
  fields(args, ['session', 'role', 'submissionId', 'body', 'before']);
  const { session, role, submissionId, body } = args;
  if (
    typeof session !== 'string' ||
    !session ||
    session.length > 256 ||
    (role !== 'user' && role !== 'assistant') ||
    (submissionId !== undefined && (typeof submissionId !== 'string' || !submissionId || submissionId.length > 256)) ||
    (body !== undefined && (typeof body !== 'string' || !body.trim() || Array.from(body).length > 16384))
  )
    fail();
  const binding = rozDb.findMainRozSessionByRuntimeId(session, owner);
  if (!binding) fail('unavailable', 404);
  const cursor = args.before === undefined ? Number.MAX_SAFE_INTEGER : positive(args.before);
  const query = (submission: string | null, match: string | null) =>
    rozDb.followupCandidates(owner, binding.id, role, cursor, submission, match);
  const match = body?.replaceAll('\r', '').trim() || null;
  let rows = query(submissionId ?? null, match);
  let exact = !!match && rows.length === 1 && !args.before;
  if (!rows.length && !args.before) {
    if (submissionId) rows = query(submissionId, null);
    if (!rows.length && match) {
      rows = query(null, match);
      exact = !submissionId && rows.length === 1;
    }
    if (!rows.length) rows = query(null, null);
  }
  return {
    exact,
    candidates: rows.slice(0, 10).map((r) => ({
      anchor: { kind: 'main_message', ref: String(r.id) },
      at: Date.parse(r.created_at),
      excerpt: clip(redactSessionText(r.body), 160),
    })),
    before: rows.length > 10 ? rows[9].id : null,
  };
}

function changed(owner: number, receipt: FollowupReceipt, auto = false) {
  afterCommit(() => {
    try {
      broadcastToConnectedClients(JSON.stringify({ kind: 'roz_followups_changed', ...receipt, auto }), owner);
    } catch {
      console.warn('Follow-ups notification failed');
    }
  });
  return receipt;
}

const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase();

function insert(owner: number, anchor: FollowupAnchor, title: string, point: string, auto: boolean): FollowupReceipt {
  const now = Date.now();
  rozDb.pruneFollowups(owner, now - 7 * day);
  const origin = rozDb.followupSource(owner, anchor);
  if (!origin) fail('unavailable', 404);
  const existing = rozDb.followupRows(owner, anchor)[0];
  if (existing) {
    const { id, version } = existing;
    if (existing.closed_at) fail('closed', 409, { id, version });
    return { id, version, effect: 'existing' };
  }
  const live = rozDb.followupRows(owner);
  if (live.length >= (auto ? limits.auto : limits.manual)) fail('capacity', 409);
  if (auto && live.some((r) => r.taskId === origin.taskId || normalize(r.title) === normalize(title)))
    fail('duplicate', 409);
  const id = rozDb.insertFollowup(owner, anchor, title, point, now);
  return changed(owner, { id, version: 1, effect: 'created' }, auto);
}

function create(owner: number, args: Input) {
  enabled();
  fields(args, ['anchor', 'title', 'point', 'requestId']);
  fields(args.anchor, ['kind', 'ref']);
  const { kind, ref } = args.anchor;
  if (
    (kind !== 'main_message' && kind !== 'task_delivery') ||
    typeof ref !== 'string' ||
    String(positive(Number(ref))) !== ref
  )
    fail();
  const anchor: FollowupAnchor = { kind, ref };
  const title = text(args.title, limits.title);
  const point = text(args.point, limits.point);
  return command(owner, key(args.requestId), { anchor, title, point }, () =>
    insert(owner, anchor, title, point, false),
  );
}

function change(owner: number, id: number, args: Input) {
  enabled();
  fields(args, ['requestId', 'action', 'version', 'until']);
  positive(id);
  const { action, until } = args;
  const version = positive(args.version);
  if (action !== 'close' && action !== 'reopen' && action !== 'snooze' && action !== 'resume') fail();
  if (until !== undefined && action !== 'snooze' && action !== 'reopen') fail();
  const restore = until === undefined ? undefined : positive(until);
  return command(owner, key(args.requestId), { id, action, version, until }, () => {
    const now = Date.now();
    rozDb.pruneFollowups(owner, now - 7 * day);
    const row = rozDb.followupState(owner, id);
    if (!row) fail('unavailable', 404);
    if (row.version !== version) fail('stale_version', 409);
    const snoozed = (row.snoozed_until ?? 0) > now;
    if (
      !!row.closed_at !== (action === 'reopen') ||
      (action === 'resume' && !snoozed) ||
      (action === 'snooze' && snoozed)
    )
      fail('invalid_transition', 409);
    if (action === 'reopen' && rozDb.followupRows(owner).length >= limits.manual) fail('capacity', 409);
    if (restore && restore > now + day) fail();
    const next = restore ?? (action === 'snooze' ? now + day : 0);
    if (!rozDb.updateFollowup(owner, id, version, now, next > now ? next : null, action === 'close'))
      fail('stale_version', 409);
    return changed(owner, { id, version: version + 1, effect: 'changed' });
  });
}

// Called only for actual final delivery events, inside the report receipt transaction.
function capture(run: RozRun, task: RozTask, eventId: number, candidate: unknown): 'created' | 'skipped' {
  if (
    mode() !== 'auto' ||
    run.role !== 'executor' ||
    run.state !== 'active' ||
    run.scheduledFor ||
    task.revision !== run.revision ||
    task.id !== run.task ||
    task.deletion ||
    task.approval ||
    task.questionId ||
    task.question ||
    task.trackingCron ||
    task.deadline ||
    task.status !== 'running'
  )
    return 'skipped';
  try {
    return runCommittedTransaction(() => {
      fields(candidate, ['title', 'point']);
      if (rozDb.hasFollowupTrigger(run.owner, run.task)) return 'skipped';
      const receipt = insert(
        run.owner,
        { kind: 'task_delivery', ref: String(eventId) },
        text(candidate.title, limits.title),
        text(candidate.point, limits.point),
        true,
      );
      return receipt.effect === 'created' ? 'created' : 'skipped';
    });
  } catch (error) {
    if (
      error instanceof AppError ||
      (error instanceof Error && 'code' in error && String(error.code).startsWith('SQLITE_CONSTRAINT'))
    )
      return 'skipped';
    throw error;
  }
}

function memory(owner: number, request: string, quoted: Set<string>) {
  const { items, serverNow } = list(owner);
  const result: Pick<Followup, 'id' | 'title' | 'point'>[] = [];
  for (const i of items) {
    if (
      i.state !== 'open' ||
      !i.source.available ||
      serverNow - touched(i) >= limits.stale ||
      (i.anchor.kind === 'task_delivery' && quoted.has(i.anchor.ref)) ||
      request.includes('](/roz?followupSource=' + i.id + ')')
    )
      continue;
    result.push({ id: i.id, title: clip(i.title, 24), point: clip(i.point, 48) });
    const json = JSON.stringify({ workingMemory: result });
    if (Array.from(json).length > 360 || Buffer.byteLength(json) > 768) {
      result.pop();
      break;
    }
    if (result.length === 3) break;
  }
  return result.length ? result : undefined;
}

function readTool(owner: number, name: string, args: Input) {
  enabled();
  fields(args, name === 'read_followup' ? ['id'] : ['state']);
  const { items } = list(owner);
  if (name === 'list_followups') {
    const state = args.state === undefined ? 'open' : args.state;
    if (state !== 'all' && state !== 'open' && state !== 'snoozed') fail();
    return items.filter((i) => state === 'all' || i.state === state);
  }
  const id = positive(args.id);
  const found = items.find((i) => i.id === id);
  if (!found) fail('unavailable', 404);
  return { ...found, ...(found.source.available && { excerpt: source(owner, id).excerpt }) };
}

async function write(owner: number, args: Input, id?: number) {
  for (const wait of [0, 40, 120]) {
    if (wait) await delay(wait);
    try {
      return id === undefined ? create(owner, args) : change(owner, id, args);
    } catch (error) {
      if (error instanceof AppError && error.code === 'ROZ_409') fail('replayMismatch', 409);
      if (!(error instanceof Error && 'code' in error && String(error.code).startsWith('SQLITE_BUSY'))) throw error;
    }
  }
  return fail('busy', 503);
}

/** Bounded, owner-scoped working memory. No model write endpoint. */
export const followups = { list, source, create, change, write, resolve, capture, memory, readTool, mode };
