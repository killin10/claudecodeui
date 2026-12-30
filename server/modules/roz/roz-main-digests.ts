import { digestQueueDb } from '@/modules/database/index.js';
import { redactSessionText } from '@/shared/index.js';

import { rozContext } from './roz-context-store.js';
import { INSTRUCTION, parseSummary } from './roz-digest-format.js';
import { rozStrings } from './roz-i18n.js';

type Summary = ReturnType<typeof parseSummary>;
type Day = Summary & {
  date: string;
  threadId?: string;
  status: 'pending' | 'ready';
  sourceMsgCount: number;
  lastActivityAt: string;
  updatedAt: string;
  modelUsed: string;
};
type Cursor = {
  lastEntryId: number;
  // An oversized message is not consumed until its last redacted fragment is saved.
  fragment?: { id: number; offset: number };
};
type State = Cursor & {
  sides?: (Cursor & {threadId:string})[];
  days: Day[];
};
const MAX_DAYS = 90;
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0,10);

function summaryOf({summary,topics,decisions,artifacts,openItems}: Summary) {
  return {summary,topics,decisions,artifacts,openItems};
}

function read(owner: number) {
  const raw = rozContext.mainDigests(owner);
  const state: State = raw === null ? {lastEntryId:0,days:[]} : JSON.parse(raw);
  const {days,sides = []} = state;
  if (!Array.isArray(days) || days.length > MAX_DAYS * 2 || !Array.isArray(sides) ||
      sides.some(side => typeof side.threadId !== 'string' || !side.threadId)) throw Error('Invalid digest sources.');
  for (const {lastEntryId,fragment} of [state,...sides]) {
    if (!Number.isSafeInteger(lastEntryId) || lastEntryId < 0 ||
        (fragment && (!Number.isSafeInteger(fragment.id) || fragment.id <= lastEntryId ||
          !Number.isSafeInteger(fragment.offset) || fragment.offset <= 0))) throw Error('Invalid main digest cursor.');
  }
  for (const day of days) {
    if (day.threadId !== undefined && (typeof day.threadId !== 'string' || !day.threadId)) throw Error('Invalid digest source.');
    if (!['ready','pending'].includes(day.status) || !Number.isSafeInteger(day.sourceMsgCount) ||
        typeof day.modelUsed !== 'string' || !Number.isFinite(Date.parse(day.updatedAt)) ||
        day.date !== dateOf(Date.parse(day.lastActivityAt))) throw Error('Invalid main digest day.');
    Object.assign(day,parseSummary(redactSessionText(JSON.stringify(summaryOf(day)))));
  }
  return {raw,state};
}

function sourceInfo(title: string, date: string, threadId?: string) {
  return {
    threadId:threadId ?? null, sessionId:threadId ? 'roz-side:'+threadId+':'+date : 'roz-main:'+date,
    title:redactSessionText(title)+' · '+date, provider:'Roz', link:threadId ? '/roz?thread='+threadId : '/roz',
  };
}

function project(owner: number) {
  const {days} = read(owner).state;
  if (!days.length) return [];
  const title = rozStrings(owner).digestMain;
  const excluded = digestQueueDb.excludedMainDays(owner);
  // The frozen archive replaces the active projection until restore. Never trust a stored title or URL.
  const sides = new Map(digestQueueDb.sideChats(owner).map(row => [row.id,row.title]));
  return days.filter(day => day.threadId ? sides.has(day.threadId) : !excluded.has(day.date)).map(day => ({
    ...summaryOf(day), status:day.status, sourceMsgCount:day.sourceMsgCount,
    lastActivityAt:day.lastActivityAt, updatedAt:day.updatedAt, modelUsed:redactSessionText(day.modelUsed),
    ...sourceInfo(day.threadId ? sides.get(day.threadId)! : title,day.date,day.threadId),
    projectPath:null, excluded:false, excludeReason:null, excludeOverride:null,
    retryCount:0, nextRetryAt:null, lastError:null,
  }));
}

// Only one slice per conversation in a sweep. A busy branch never holds up another cursor.
function pendingSource(owner: number, state: State, idle: number, visited: Set<string | null>):
    {cursor: Cursor; title: string; threadId?: string} | undefined {
  if (!visited.has(null) && digestQueueDb.mainIdle(owner,state.lastEntryId,idle))
    return {cursor:state,title:rozStrings(owner).digestMain};
  const cursors = new Map(state.sides?.map(c => [c.threadId,c]));
  for (const row of digestQueueDb.sideChats(owner)) {
    if (visited.has(row.id) || row.busy || row.time > Date.now()-idle*60000) continue;
    const saved = cursors.get(row.id);
    if (saved && saved.lastEntryId >= row.latest) continue;
    const cursor = saved ?? {threadId:row.id,lastEntryId:0};
    if (!saved) (state.sides ??= []).push(cursor);
    return {cursor,title:row.title,threadId:row.id};
  }
}

function prepare(owner: number, idle: number, visited = new Set<string | null>()) {
  const {raw,state} = read(owner);
  const source = pendingSource(owner,state,idle,visited);
  if (!source) return;
  const {cursor,title,threadId} = source;
  const after = cursor.lastEntryId;
  const rows = digestQueueDb.mainMessages(owner,after,threadId);
  if (!rows.length) return;
  // A later exclusion can remove an unfinished day. Never apply its offset to a different message.
  if (cursor.fragment && rows[0].id !== cursor.fragment.id) {
    if (threadId || rows[0].id < cursor.fragment.id || !digestQueueDb.isExcludedMainEntry(owner, cursor.fragment.id)) return;
    delete cursor.fragment;
  }
  const date = dateOf(rows[0].time);
  const prior = state.days.find(d=>d.date===date && d.threadId===threadId);
  const prefix = INSTRUCTION +
    ' For open items tracking a Roz task itself, keep its exact /roz/tasks/<id> link if provided. ' +
    'Keep external waits and follow-up actions separate, without attaching the originating task link.' +
    '\nPrevious: ' + JSON.stringify(prior ? summaryOf(prior) : null) + '\nNew messages:\n';
  let body = '', text = '', count = 0;
  for (const row of rows.slice(0,100)) {
    if (dateOf(row.time) !== date) break;
    const content = redactSessionText(row.body).trim();
    const offset = cursor.fragment?.offset ?? 0;
    const label = '[' + row.role + '] ';
    const room = 16000 - prefix.length - body.length - label.length - 1;
    if (count && content.length > room) break;
    const part = content.slice(offset,offset+room);
    text += part;
    body += label + part + '\n';
    if (offset + part.length < content.length) {
      cursor.fragment = {id:row.id,offset:offset+part.length};
      break;
    }
    delete cursor.fragment;
    cursor.lastEntryId = row.id;
    count++;
  }
  const complete = !rows[count] || dateOf(rows[count].time) !== date;
  // Do not discard concise decisions or the tail of an unfinished roll-up.
  // A short Side Chat update can be the only activity for that thread that day.
  const smallTalk = threadId ? /^(?:hi|ok|thanks|你好|好的|谢谢|收到)?[!！。 .]*$/i.test(text)
    : (text.length < 12 || (count <= 2 && text.length < 32)) &&
      !/决定|约定|默认|以后|改用|采用|偏好|架构|只用|禁止|decision|always|prefer|default|must|never/i.test(text);
  const trivial = complete && prior?.status !== 'pending' && smallTalk;
  const status = complete ? 'ready' : 'pending';
  return {
    ...sourceInfo(title,date,threadId), date, prompt: trivial ? null : prefix+body, status,
    publish(out: Summary | null, model: string) {
      const eligible = threadId ? digestQueueDb.sideChats(owner).some(row =>
        row.id===threadId && !row.busy && row.time <= Date.now()-idle*60000) : digestQueueDb.mainIdle(owner,after,idle);
      if (!eligible || JSON.stringify(rows) !== JSON.stringify(digestQueueDb.mainMessages(owner,after,threadId))) return false;
      if (out) {
        const updated = Math.max(Date.now(), ...state.days.map(day=>Date.parse(day.updatedAt)+1));
        const next: Day = {
          ...out, date, threadId, status, modelUsed:redactSessionText(model), updatedAt:new Date(updated).toISOString(),
          sourceMsgCount:(prior?.sourceMsgCount ?? 0)+count,
          lastActivityAt:new Date(rows[Math.max(0,count-1)].time).toISOString(),
        };
        // Branch churn must not evict Main history. Cursors outlive retained summaries.
        const sameStream = (day: Day) => !!day.threadId === !!threadId;
        const updatedDays = [...state.days.filter(day => day !== prior && sameStream(day)),next];
        state.days = [...state.days.filter(day => !sameStream(day)), ...updatedDays.slice(-MAX_DAYS)];
      }
      rozContext.mainDigests(owner,JSON.stringify(state),raw);
      return true;
    },
  };
}

/** Serial sweep prepares one slice. Settings, activity search and consolidation share its private projection. */
export const mainDigests = {
  prepare, project,
  pending(owner: number, idle: number) {
    return !!pendingSource(owner,read(owner).state,idle,new Set());
  },
};
