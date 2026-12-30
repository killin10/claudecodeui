import { digestQueueDb, rozDb, sessionDigestsDb } from '@/modules/database/index.js';
import { generateDigestDraft } from '@/modules/providers/index.js';
import { sessionControlService } from '@/modules/session-control/index.js';
import { redactSessionText } from '@/shared/index.js';

import type { RozThreadDigest, RozDigestItem, RozDigestEvent, RozDigestJob, RozDigestSettings, RozAuxiliary } from '../../../shared/roz.js';

import { availableAuxiliary } from './roz-digest-settings.js';
import { INSTRUCTION, parseSummary } from './roz-digest-format.js';
import { RozError } from './roz-i18n.js';
import { mainDigests } from './roz-main-digests.js';
import { rozSessionReader } from './roz-session-reader.service.js';
import { rozService } from './roz.service.js';

type Summary = ReturnType<typeof parseSummary>;
const MAX_SLICES_PER_CHAT = 5;
type Candidate = ReturnType<typeof digestQueueDb.candidates>[number];
// Rotate through otherwise-eligible rows; hot/running/deferred rows cannot starve the rest.
const lastVisited = new Map<number, string>();
const callsByOwner = new Map<number, number[]>();
const lastSweep = new Map<number, { lastRunAt: string; lastError: string | null }>();

const running = new Set<number>();
const jobs = new Map<number, RozDigestJob>();
const events = new Map<number, RozDigestEvent[]>();
const continuations = new Map<number, number>();
let periodicAt: number | null = null;

/** Worker publishes the deadline when it arms (or cancels) a timer. */
export function setDigestDeadline(at: number | null, owner?: number) {
  if (owner === undefined) periodicAt = at;
  else if (at === null) continuations.delete(owner);
  else continuations.set(owner, at);
}

function hourlyWindow(owner: number, now = Date.now()) {
  const cutoff = now - 3_600_000;
  // After restart we have only the most recent update per digest, not the exact call history.
  const previous = callsByOwner.get(owner) ?? [
    ...digestQueueDb.recentUpdatedTimestamps(owner, new Date(cutoff).toISOString()),
    ...mainDigests.project(owner).map(day => Date.parse(day.updatedAt)),
  ];
  const recent = previous.filter(at => at > cutoff);
  callsByOwner.set(owner, recent);
  return recent;
}

/** Digest sweeps and one-click Follow-ups share the owner's hourly model budget. */
export function reserveModelCall(owner: number, limit: number) {
  const now = Date.now();
  const window = hourlyWindow(owner, now);
  if (window.length >= limit) return false;
  window.push(now);
  return true;
}

/** Roz worker tests use this to simulate a process restart without replacing the database. */
export function resetDigestRuntimeState() {
  running.clear(); jobs.clear(); events.clear(); continuations.clear(); periodicAt = null;
  callsByOwner.clear();
  lastSweep.clear();
  lastVisited.clear();
}

function previous(c: Candidate): Summary {
  return {
    summary: c.summary ?? '',
    topics: JSON.parse(c.topics || '[]'),
    decisions: JSON.parse(c.decisions || '[]'),
    artifacts: JSON.parse(c.artifacts || '[]'),
    openItems: JSON.parse(c.openItems || '[]'),
  };
}

const deps = {
  // A queued candidate can be excluded while the native history reader is counting messages.
  read: (owner: number, input: Record<string, unknown>, valid: () => boolean): Promise<{
    total: number;
    messages: Array<{ role?: string; kind: string; content: string }>;
  }> => rozSessionReader.read(owner, input, true, undefined, valid),
  draft: generateDigestDraft,
  running: async (owner: number, id: string) =>
    (await sessionControlService.show(owner, id)).executionState === 'running',
};

function buildIncrement(page: Awaited<ReturnType<typeof deps.read>>, start: number, old: Summary) {
  const prefix = INSTRUCTION + '\nPrevious: ' + JSON.stringify(old) + '\nNew messages:\n';
  let body = '',
    chars = 0,
    users = 0,
    changes = false,
    cursor = start,
    excerpt = '';
  for (const msg of page.messages) {
    const tool = msg.kind === 'tool_use' || msg.kind === 'tool_result';
    const content = (tool ? msg.content.slice(0, 800) : msg.content).trim();
    const line = content ? '[' + (msg.role ?? 'system') + '/' + msg.kind + '] ' + content + '\n' : '';
    if (prefix.length + body.length + line.length > 16000) break;
    body += line;
    cursor++;
    if (msg.kind === 'text' && content) {
      chars += content.length;
      if (msg.role === 'user') users++;
      excerpt ||= content.slice(0, 200);
    }
    changes ||= msg.kind === 'tool_use' && !/^\[tool_use: (read|grep|glob|ls|find|search)\]/i.test(content);
  }
  return {
    prompt: prefix + body,
    empty: !body,
    cursor,
    complete: cursor >= page.total,
    chars,
    users,
    changes,
    excerpt,
  };
}

type Result = Pick<RozDigestEvent,'outcome'|'reason'|'mode'|'model'>;

type DigestConfig = RozDigestSettings & { auxiliary: RozAuxiliary };

// Both chat and main digests discard in-flight results after a policy or model change.
function digestConfig(owner: number): DigestConfig | undefined {
  const { digest, auxiliary } = rozService.preferences(owner);
  if (!digest?.enabled || !availableAuxiliary(auxiliary)) return;
  return { ...digest, auxiliary };
}

async function processSlice(
  owner: number,
  c: Candidate,
  io: typeof deps,
  settings: DigestConfig,
  valid: () => boolean,
  job: RozDigestJob,
  result: Result,
  signal?: AbortSignal,
) {
  const idle = async () => valid() && !(await io.running(owner, c.id)) && valid();
  if (hourlyWindow(owner).length >= settings.maxPerHour) {
    result.outcome = 'rate_limited'; result.reason = 'hourly_quota'; return;
  }
  if (!(await idle())) return;
  const page = await io.read(owner, {
    sessionId: c.id,
    direction: 'forward',
    cursor: c.cursor,
    limit: 100,
    includeTools: true,
    maxCharsPerMessage: 4000,
  }, valid);
  if (!valid()) return;
  job.total = page.total;
  if (page.total < c.cursor) throw new Error('History shortened before the saved cursor.');
  const old = previous(c);
  const increment = buildIncrement(page, c.cursor, old);
  if (!increment.complete && increment.cursor === c.cursor) throw new Error('History cursor did not advance.');
  if (
    c.completedAt &&
    increment.complete &&
    increment.chars < 300 &&
    increment.users < 2 &&
    Date.now() - c.time < 4 * 3600000
  )
    return;
  if (!(await idle())) return;
  let out = old,
    model = 'rule';
  const trivial =
    c.users + increment.users === 0 || (c.chars + increment.chars < 40 && !c.changes && !increment.changes);
  if (trivial || increment.empty) {
    out = { ...old, summary: old.summary || increment.excerpt || 'Empty conversation.' };
  } else {
    if (!reserveModelCall(owner, settings.maxPerHour)) {
      result.outcome = 'rate_limited'; result.reason = 'hourly_quota'; return;
    }
    result.mode = 'model'; result.model = redactSessionText(settings.auxiliary.model);
    out = parseSummary(redactSessionText(await io.draft(settings.auxiliary, increment.prompt, signal)));
    model = settings.auxiliary.model;
  }
  if (await idle()) {
    result.mode = trivial || increment.empty ? 'rule' : 'model';
    result.model = result.mode === 'rule' ? null : redactSessionText(model);
    const next = digestQueueDb.save(owner, c, out, increment, model);
    job.cursor = increment.cursor;
    result.outcome = increment.complete ? 'ready' : 'partial';
    result.reason = null;
    return next;
  }
}

async function processChat(
  owner: number,
  initial: Candidate,
  settings: DigestConfig,
  io: typeof deps,
  active: () => boolean,
  signal?: AbortSignal,
) {
  const start = Date.now();
  const job: RozDigestJob = {sessionId:redactSessionText(initial.id), title:redactSessionText(initial.title),
    provider:redactSessionText(initial.provider),cursor:initial.cursor,total:initial.cursor,slice:1,
    maxSlices:MAX_SLICES_PER_CHAT,startedAt:new Date(start).toISOString()};
  jobs.set(owner, job);
  const result: Result = {mode:null,model:null,outcome:'skipped',reason:'not_idle_or_changed'};
  let checkpoint = initial;
  const valid = () => active() && !signal?.aborted &&
    JSON.stringify(digestConfig(owner)) === JSON.stringify(settings) &&
    digestQueueDb.current(owner, checkpoint);
  try {
    for (let slice = 0; slice < MAX_SLICES_PER_CHAT; slice++) {
      job.slice = slice + 1;
      const next = await processSlice(owner, checkpoint, io, settings, valid, job, result, signal);
      if (!next) break;
      checkpoint = next;
    }
  } catch (error) {
    if (valid()) {
      const message = redactSessionText(error instanceof Error ? error.message : 'Digest generation failed.').slice(0,300);
      digestQueueDb.fail(owner, checkpoint, message);
      result.outcome = 'failed'; result.reason = message;
    }
  } finally {
    const {sessionId,title,provider,cursor,total} = job;
    const durationMs = Date.now() - start;
    const event = {at:new Date().toISOString(),sessionId,title,provider,cursor,total,durationMs,...result};
    events.set(owner,[event,...(events.get(owner) ?? [])].slice(0,20));
    console.info(`[Digest] owner=${owner} session=${encodeURIComponent(sessionId)} provider=${encodeURIComponent(provider)} outcome=${result.outcome} mode=${result.mode} cursor=${cursor}/${total} durationMs=${durationMs}`);
    jobs.delete(owner);
  }
  return result;
}

async function processDiscussion(owner: number, config: DigestConfig, draft: typeof deps.draft,
  active: () => boolean, visited: Set<string | null>, signal?: AbortSignal) {
  const slice = mainDigests.prepare(owner, config.idleMinutes, visited);
  if (!slice) return false;
  visited.add(slice.threadId);
  if (!slice.prompt) return slice.publish(null,'rule');
  if (!reserveModelCall(owner,config.maxPerHour)) return false;
  const started = Date.now();
  const job = {
    sessionId:slice.sessionId, title:slice.title,
    provider:'Roz', cursor:0, total:1, slice:1, maxSlices:1, startedAt:new Date(started).toISOString(),
  };
  jobs.set(owner,job);
  const result: Result = {mode:'model', model:redactSessionText(config.auxiliary.model), outcome:'skipped', reason:'not_idle_or_changed'};
  try {
    const out = parseSummary(redactSessionText(await draft(config.auxiliary,slice.prompt,signal)));
    if (!active() || signal?.aborted || JSON.stringify(digestConfig(owner))!==JSON.stringify(config) ||
        !slice.publish(out,config.auxiliary.model)) return false;
    job.cursor = 1;
    result.outcome = slice.status === 'ready' ? 'ready' : 'partial';
    result.reason = null;
    return true;
  } catch (error) {
    result.outcome = 'failed';
    result.reason = 'Draft unavailable.';
    throw error;
  } finally {
    const event = {...job,...result,at:new Date().toISOString(),durationMs:Date.now()-started};
    events.set(owner,[event,...(events.get(owner) ?? [])].slice(0,20));
    jobs.delete(owner);
  }
}

/** Serial worker entry point. Injected I/O lets tests exercise the real watermark and projection without a model account. */
export async function sweepDigests(
  owner: number,
  days?: number,
  io = deps,
  active = () => true,
  batch = 3,
  signal?: AbortSignal,
  target?: string,
) {
  const config = digestConfig(owner);
  if (!config || !active() || running.has(owner)) return 0;
  const start = Date.now();
  let lastError: string | null = null;
  let processed = 0, visited = 0;
  running.add(owner);
  try {
    if (!target && batch > 0 && !signal?.aborted) {
      try {
        const seen = new Set<string | null>();
        while (processed < batch && active() && !signal?.aborted &&
            await processDiscussion(owner,config,io.draft,active,seen,signal)) processed++;
      } catch (error) {
        lastError = redactSessionText(error instanceof Error ? error.message : 'Main digest failed.').slice(0,300);
      }
    }
    for (const c of digestQueueDb.candidates(owner, days ?? config.backfillDays, config.idleMinutes, lastVisited.get(owner), batch-processed, target)) {
      if (!active() || signal?.aborted) break;
      lastVisited.set(owner, c.id);
      visited++;
      const result = await processChat(owner, c, config, io, active, signal);
      if (result.outcome==='failed') lastError = result.reason;
      if (result.outcome==='rate_limited') break;
      if (result.outcome!=='skipped') processed++;
    }
    return processed;
  } catch (error) {
    lastError = redactSessionText(error instanceof Error ? error.message : 'Digest sweep failed.').slice(0,300);
    throw error;
  } finally {
    running.delete(owner);
    if (active() && !signal?.aborted) lastSweep.set(owner,{lastRunAt:new Date().toISOString(),lastError});
    console.info(`[Digest] owner=${owner} outcome=sweep visited=${visited} processed=${processed} durationMs=${Date.now()-start}`);
  }
}

function labels(json: string): string[] {
  return (JSON.parse(json) as string[]).map(redactSessionText);
}

function activitySummary(row: ReturnType<typeof sessionDigestsDb.search>[number]) {
  const text = redactSessionText(row.summary);
  if (!row.summary_fallback || text.length <= 280) return text;
  const chars = Array.from(text);
  return chars.length <= 280 ? text : chars.slice(0,279).join('').trimEnd() + '…';
}

// Only full task IDs or explicit Roz references qualify. A mixed item stays
// open until every reference resolves; never edit the stored daily digest.
function mainActivity(owner: number) {
  const days = mainDigests.project(owner);
  const refs = new Map<string, string[]>();
  const reference = /(?:(?:\/(?:roz|assistant)\/tasks\/|\btask:)([\w-]+)|(?<![\w/-])[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?![\w/%-]|\.\w)/gi;
  for (const day of days) {
    for (const item of day.openItems) {
      const ids = Array.from(item.matchAll(reference), match => match[1] ?? match[0]);
      if (ids.length) refs.set(item, ids);
    }
  }
  if (!refs.size) return days;
  const completed = new Set(sessionDigestsDb.completedTaskIds(owner, [...refs.values()].flat()));
  return days.map(day => ({
    ...day, openItems: day.openItems.filter(item => !refs.get(item)?.every(id => completed.has(id))),
  }));
}

/** Used by settings status and the main conversation activity MCP tool. */
export const rozDigestService = {
  requireEnabled(owner: number) {
    const { digest, auxiliary } = rozService.preferences(owner);
    if (!digest?.enabled) throw new RozError('actionUnavailable', 400);
    if (!availableAuxiliary(auxiliary)) throw new RozError('auxiliaryRequired', 400);
  },
  status(owner: number) {
    const config = rozService.preferences(owner).digest!;
    const counts = digestQueueDb.counts(owner, config.backfillDays, config.idleMinutes);
    for (const day of mainDigests.project(owner)) {
      if (day.status === 'ready') counts.readyCount++;
      else counts.pendingCount++;
    }
    return {
      enabled: config.enabled,
      ...counts,
      running:running.has(owner), activeJob:jobs.get(owner) ?? null, recentEvents:events.get(owner) ?? [],
      nextRunAt:config.enabled && periodicAt!==null ? new Date(Math.min(periodicAt,continuations.get(owner) ?? Infinity)).toISOString() : null,
      hourlyUsed: hourlyWindow(owner).length,
      maxPerHour: config.maxPerHour,
      ...(lastSweep.get(owner) ?? { lastRunAt: null, lastError: null }),
    };
  },
  canContinue(owner: number, days?: number) {
    const config = digestConfig(owner);
    return !!config && hourlyWindow(owner).length < config.maxPerHour &&
      (digestQueueDb.candidates(owner, days ?? config.backfillDays, config.idleMinutes, '', 1).length > 0 ||
        mainDigests.pending(owner,config.idleMinutes));
  },
  items(owner: number, filter: string, limit: number): RozDigestItem[] {
    const items: RozDigestItem[] = digestQueueDb.items(owner,rozService.preferences(owner).digest!.backfillDays,filter,limit).map(r => ({
      sessionId:r.id,title:redactSessionText(r.title),provider:redactSessionText(r.provider),projectPath:r.project && redactSessionText(r.project),
      excludeReason:r.reason,excludeOverride:r.flag === null ? null : Boolean(r.flag),
      status:r.state,excluded:r.state==='excluded',summary:redactSessionText(r.summary ?? ''),topics:labels(r.topics || '[]'),
      decisions:labels(r.decisions || '[]'),artifacts:labels(r.artifacts || '[]'),openItems:labels(r.openItems || '[]'),
      modelUsed:r.modelUsed && redactSessionText(r.modelUsed),sourceMsgCount:r.sourceMsgCount,retryCount:r.retry,
      nextRetryAt:r.nextRetryAt,lastError:r.lastError && redactSessionText(r.lastError),lastActivityAt:new Date(r.time).toISOString(),
      updatedAt:r.updatedAt,link:'/session/'+encodeURIComponent(r.id),
    }));
    for (const day of mainActivity(owner)) {
      if (filter !== 'all' && filter !== day.status) continue;
      items.push(day.status === 'ready' ? day : {...day,summary:'',topics:[],decisions:[],artifacts:[],openItems:[]});
    }
    return items.sort((a,b)=>b.lastActivityAt.localeCompare(a.lastActivityAt)).slice(0,limit);
  },
  exclusion(owner: number, id: string) {
    const state = digestQueueDb.exclusion(owner,id);
    if (!state) throw new RozError('denied',404);
    return state;
  },
  control(owner: number, id: string, action: 'rerun'|boolean|null) {
    if (action!==true && jobs.get(owner)?.sessionId===redactSessionText(id)) throw new RozError('waitStop',409);
    hourlyWindow(owner); // Seed before the first manual write, which is not a model call.
    const outcome = digestQueueDb.control(owner,id,action);
    if (outcome==='missing') throw new RozError('denied',404);
    if (outcome==='excluded') throw new RozError('digestRestoreFirst',400);
    return outcome;
  },
  list(owner: number, input: Record<string, unknown>, threadId?: string | null) {
    const config = rozService.preferences(owner).digest!;
    for (const key of ['since', 'until', 'projectPath', 'query', 'kind']) {
      if (input[key] !== undefined && (typeof input[key] !== 'string' || (input[key] as string).length > 4096))
        throw new Error(`Invalid ${key}.`);
    }
    if (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || Number(input.limit) < 1))
      throw new Error('Invalid limit.');
    if (input.kind !== undefined && !['all', 'chat', 'task'].includes(String(input.kind)))
      throw new Error('Invalid kind.');
    if (input.onlyOpenItems !== undefined && typeof input.onlyOpenItems !== 'boolean')
      throw new Error('Invalid onlyOpenItems.');
    const params = input as Parameters<typeof sessionDigestsDb.search>[1];
    const items = (
      !config.includeTaskSessions && params.kind === 'task'
        ? []
        : sessionDigestsDb.search(owner, { ...params, kind: config.includeTaskSessions ? params.kind : 'chat' },threadId)
    ).map((r) => ({
      kind: r.kind,
      refId: r.ref_id,
      sessionId: r.session_id,
      provider: r.provider,
      projectPath: r.project_path,
      title: redactSessionText(r.title),
      status: r.status,
      summary: activitySummary(r),
      ...(r.kind === 'chat' ? { topics: labels(r.topics_json), decisions: labels(r.decisions_json) } : {}),
      artifacts: labels(r.artifacts_json),
      openItems: labels(r.open_items_json),
      lastActivityAt: r.last_activity_at,
      link: (r.kind === 'chat' ? '/session/' : '/roz/tasks/') + encodeURIComponent(r.ref_id),
    }));
    const pendingHotSessions =
      threadId !== undefined || params.kind === 'task'
        ? []
        : digestQueueDb
            .hot(owner, params, config.backfillDays)
            .map((r) => ({
              ...r,
              title: redactSessionText(r.title),
              link: '/session/' + encodeURIComponent(r.sessionId),
            }));
    const terms = params.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
    const main = params.kind === 'task' || params.projectPath ? [] : mainActivity(owner).filter(day=>{
      if (threadId !== undefined && day.threadId !== threadId) return false;
      if (day.status !== 'ready' || (params.onlyOpenItems && !day.openItems.length)) return false;
      const time = Date.parse(day.lastActivityAt);
      if ((params.since && !(time >= Date.parse(params.since))) || (params.until && !(time <= Date.parse(params.until)))) return false;
      const text = [day.title,day.summary,...day.topics,...day.decisions,...day.artifacts,...day.openItems,day.provider,day.status].join(' ').toLowerCase();
      return terms.every(term=>text.includes(term));
    }).map(day=>({
      kind:'chat' as const, refId:day.sessionId, sessionId:null, provider:day.provider, projectPath:null,
      title:day.title, status:day.status, summary:day.summary, topics:day.topics, decisions:day.decisions,
      artifacts:day.artifacts, openItems:day.openItems, lastActivityAt:day.lastActivityAt, link:day.link,
    }));
    // Search includes archive labels. Consolidation reads a separate, summary-only increment.
    const side = threadId === null || params.kind==='task' || params.projectPath || params.onlyOpenItems ? [] :
      rozDb.threadDigestRows(owner,threadId).flatMap(({id,digest})=>{
        const d = JSON.parse(digest) as RozThreadDigest;
        if ((params.since && !(d.archivedAt>=Date.parse(params.since))) ||
            (params.until && !(d.archivedAt<=Date.parse(params.until)))) return [];
        const artifacts = d.artifacts.map(a=>a.title);
        const text = [d.title,d.summary,...artifacts,...(d.deliveries ?? []).map(item => item.summary)].join(' ').toLowerCase();
        if (!terms.every(term=>text.includes(term))) return [];
        return [{kind:'chat' as const,refId:'roz-side:'+id,sessionId:null,provider:'roz',projectPath:null,
          title:d.title,status:d.status,summary:d.summary,topics:[],decisions:d.decision ? [d.decision] : [],artifacts,openItems:[],
          ...(d.conclusionLink && {conclusionLink:d.conclusionLink}),
          ...(d.deliveries?.length && {deliveries:d.deliveries.slice(0,10)}),
          lastActivityAt:new Date(d.archivedAt).toISOString(),link:'/roz?thread='+id}];
      });
    const merged = [...items,...main,...side].sort((a,b)=>(b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
    return { digestEnabled: config.enabled, items:merged.slice(0,Math.min(100,params.limit ?? 30)), pendingHotSessions };
  },
};
