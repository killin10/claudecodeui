import { digestQueueDb } from '@/modules/database/index.js';
import { redactSessionText } from '@/shared/index.js';

import { rozContext } from './roz-context-store.js';
import { INSTRUCTION, parseSummary } from './roz-digest-format.js';
import { rozStrings } from './roz-i18n.js';

type Summary = ReturnType<typeof parseSummary>;
type Day = Summary & {
  date: string;
  status: 'pending' | 'ready';
  sourceMsgCount: number;
  lastActivityAt: string;
  updatedAt: string;
  modelUsed: string;
};
type State = {
  lastEntryId: number;
  // An oversized message is not consumed until its last redacted fragment is saved.
  fragment?: { id: number; offset: number };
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
  const {lastEntryId,fragment,days} = state;
  if (!Number.isSafeInteger(lastEntryId) || lastEntryId < 0 || !Array.isArray(days) || days.length > MAX_DAYS ||
      (fragment && (!Number.isSafeInteger(fragment.id) || fragment.id <= lastEntryId ||
        !Number.isSafeInteger(fragment.offset) || fragment.offset <= 0))) throw Error('Invalid main digest cursor.');
  for (const day of days) {
    if (!['ready','pending'].includes(day.status) || !Number.isSafeInteger(day.sourceMsgCount) ||
        typeof day.modelUsed !== 'string' || !Number.isFinite(Date.parse(day.updatedAt)) ||
        day.date !== dateOf(Date.parse(day.lastActivityAt))) throw Error('Invalid main digest day.');
    Object.assign(day,parseSummary(redactSessionText(JSON.stringify(summaryOf(day)))));
  }
  return {raw,state};
}

function project(owner: number) {
  const {days} = read(owner).state;
  if (!days.length) return [];
  const title = rozStrings(owner).digestMain;
  const excluded = digestQueueDb.excludedMainDays(owner);
  return days.filter(day => !excluded.has(day.date)).map(day => ({
    ...summaryOf(day), status:day.status, sourceMsgCount:day.sourceMsgCount,
    lastActivityAt:day.lastActivityAt, updatedAt:day.updatedAt, modelUsed:redactSessionText(day.modelUsed),
    sessionId:'roz-main:'+day.date, title:title+' · '+day.date, provider:'Roz', link:'/roz',
    projectPath:null, excluded:false, excludeReason:null, excludeOverride:null,
    retryCount:0, nextRetryAt:null, lastError:null,
  }));
}

function prepare(owner: number, idle: number) {
  const {raw,state} = read(owner);
  const after = state.lastEntryId;
  if (!digestQueueDb.mainIdle(owner,after,idle)) return;
  const rows = digestQueueDb.mainMessages(owner,after);
  if (!rows.length) return;
  // A later exclusion can remove an unfinished day. Never apply its offset to a different message.
  if (state.fragment && rows[0].id !== state.fragment.id) {
    if (rows[0].id < state.fragment.id || !digestQueueDb.isExcludedMainEntry(owner, state.fragment.id)) return;
    delete state.fragment;
  }
  const date = dateOf(rows[0].time);
  const prior = state.days.find(d=>d.date===date);
  const prefix = INSTRUCTION +
    ' For open items tracking a Roz task itself, keep its exact /roz/tasks/<id> link if provided. ' +
    'Keep external waits and follow-up actions separate, without attaching the originating task link.' +
    '\nPrevious: ' + JSON.stringify(prior ? summaryOf(prior) : null) + '\nNew messages:\n';
  let body = '', text = '', count = 0;
  for (const row of rows.slice(0,100)) {
    if (dateOf(row.time) !== date) break;
    const content = redactSessionText(row.body).trim();
    const offset = state.fragment?.offset ?? 0;
    const label = '[' + row.role + '] ';
    const room = 16000 - prefix.length - body.length - label.length - 1;
    if (count && content.length > room) break;
    const part = content.slice(offset,offset+room);
    text += part;
    body += label + part + '\n';
    if (offset + part.length < content.length) {
      state.fragment = {id:row.id,offset:offset+part.length};
      break;
    }
    delete state.fragment;
    state.lastEntryId = row.id;
    count++;
  }
  const complete = !rows[count] || dateOf(rows[count].time) !== date;
  // Do not discard concise decisions or the tail of an unfinished roll-up.
  const trivial = complete && prior?.status !== 'pending' && (text.length < 12 || (count <= 2 && text.length < 32)) &&
    !/决定|约定|默认|以后|改用|采用|偏好|架构|只用|禁止|decision|always|prefer|default|must|never/i.test(text);
  const status = complete ? 'ready' : 'pending';
  return {
    date, prompt: trivial ? null : prefix+body, status,
    publish(out: Summary | null, model: string) {
      if (!digestQueueDb.mainIdle(owner,after,idle) ||
          JSON.stringify(rows) !== JSON.stringify(digestQueueDb.mainMessages(owner,after))) return false;
      if (out) {
        const updated = Math.max(Date.now(), ...state.days.map(day=>Date.parse(day.updatedAt)+1));
        const next: Day = {
          ...out, date, status, modelUsed:redactSessionText(model), updatedAt:new Date(updated).toISOString(),
          sourceMsgCount:(prior?.sourceMsgCount ?? 0)+count,
          lastActivityAt:new Date(rows[Math.max(0,count-1)].time).toISOString(),
        };
        state.days = [...state.days.filter(day=>day.date!==date),next].slice(-MAX_DAYS);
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
    return digestQueueDb.mainIdle(owner,read(owner).state.lastEntryId,idle);
  },
};
