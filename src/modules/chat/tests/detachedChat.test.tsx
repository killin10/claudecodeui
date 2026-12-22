import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, ServerEvent } from '@/shared/types';

const history = vi.hoisted(() => vi.fn());
vi.mock('@/shared/api', () => ({ api: { providers: { sessionMessages: history } } }));

const sid = 'main';
const row = (id: string, role: 'user' | 'assistant', content: string, ms = 0): NormalizedMessage => ({
  id, provider: 'pi', sessionId: sid, kind: 'text', role, content,
  timestamp: new Date(Date.now() + ms).toISOString(),
});
const prompt = (runId: string) => ({
  ...row('local_detached_' + runId, 'user', 'same\n\nfollow-up'),
  images: [{ path: 'screen.png' }], files: [{ path: 'note.txt' }],
});
const start = (runId: string): ServerEvent => ({
  kind: 'chat_detached_started', sessionId: sid, runId, prompt: prompt(runId),
});
const settled = (runId: string, success = true): ServerEvent => ({
  kind: 'chat_detached_settled', sessionId: sid, runId, success,
});
const persisted = (rows: NormalizedMessage[]) => history.mockResolvedValue({
  ok: true, json: async () => ({ data: { messages: rows, total: rows.length, hasMore: false } }),
});

function tab(sessionOnly = false) {
  let emit!: (frame: ServerEvent) => void;
  const sendMessage = vi.fn();
  const onSessionProcessing = vi.fn();
  const onSessionIdle = vi.fn();
  const onSteerOutcome = vi.fn();
  const lastSeqRef = { current: new Map([[sid, 350]]) };
  const streamTimersRef = { current: new Map<string, number>() };
  const accumulatedStreamsRef = { current: new Map<string, string>() };
  const view = renderHook((id: string) => {
    const sessionStore = useSessionStore();
    sessionStore.setActiveSession(id);
    useChatRealtimeHandlers({
      isActive: true, sessionOnly, selectedSession: { id }, currentSessionId: id, provider: 'pi',
      subscribe(fn) { emit = fn; return () => {}; }, sendMessage,
      setTokenBudget() {}, setPendingPermissionRequests() {}, pendingPermissionRequests: [],
      lastSeqRef, streamTimersRef, accumulatedStreamsRef, statusCheckSentAtRef: { current: new Map() },
      onSessionProcessing, onSessionIdle, onSteerOutcome, sessionStore,
      async requestLatestMessages(sessionId) { await sessionStore.refreshLatestFromServer(sessionId); },
    });
    return sessionStore;
  }, { initialProps: sid });
  return {
    sendMessage, onSessionProcessing, onSessionIdle, onSteerOutcome,
    seq: () => lastSeqRef.current.get(sid),
    select: view.rerender, rows: () => view.result.current.getMessages(sid),
    refresh: () => act(async () => { await view.result.current.fetchFromServer(sid, {}); }),
    dispatch: (...frames: ServerEvent[]) => act(async () => { frames.forEach(frame => emit(frame)); }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  persisted([]);
});
afterEach(() => { vi.useRealTimers(); history.mockReset(); });

for (const host of ['workspace', 'roz']) {
  it(host + ': takes over once, puts the merged prompt before replay, and reconciles identical sends one-to-one', async () => {
    const page = tab(host === 'roz');
    const prior = { ...prompt('prior'), id: 'prior', timestamp: new Date(Date.now() - 500).toISOString() };
    persisted([prior]);
    await page.refresh();
    await page.dispatch({ kind: 'scheduled_messages_changed', sessionId: sid });
    expect(page.rows()).toEqual([prior]);
    await page.dispatch(start('B'));
    expect(page.sendMessage.mock.calls).toEqual([[{ type: 'chat.subscribe', sessions: [{ sessionId: sid, runId: 'B', lastSeq: 0 }] }]]);
    expect(page.seq()).toBe(0);
    expect(page.onSessionProcessing).toHaveBeenCalledWith(sid);
    expect(page.rows()).toEqual([prior, prompt('B')]);
    const delta = { sessionId: sid, kind: 'stream_delta', seq: 1, runId: 'B', content: 'answer' };
    await page.dispatch(delta, start('B'), delta, { kind: 'stream_end', sessionId: sid, runId: 'B', seq: 2 });
    expect(page.seq()).toBe(2);
    expect(page.sendMessage).toHaveBeenCalledTimes(1);
    expect(page.rows().map(m => m.content)).toEqual([prior.content, prior.content, 'answer']);
    const saved = [prior, { ...prompt('B'), id: 'persisted' }, row('answer', 'assistant', 'answer')];
    persisted(saved);
    await page.dispatch({ kind: 'complete', sessionId: sid, runId: 'B', seq: 3 }, settled('B'), start('B'));
    expect(page.rows()).toEqual(saved);
    await page.refresh();
    expect(page.rows()).toEqual(saved);
  });
}

it('two tabs catch a fast scheduled interruption even when the reply lands after the first tail read', async () => {
  const tabs = [tab(), tab()];
  for (const page of tabs) {
    await page.dispatch({ sessionId: sid, kind: 'complete', runId: 'old', aborted: true, seq: 351 }, start('B'), settled('B'));
    expect(page.rows()).toEqual([prompt('B')]);
    expect(page.onSessionIdle).toHaveBeenLastCalledWith(sid);
  }
  const saved = [{ ...prompt('B'), id: 'stored' }, row('reply', 'assistant', 'done', 100)];
  persisted(saved);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  for (const page of tabs) expect(page.rows()).toEqual(saved);
});

it('ignores other sessions and a late terminal; a failed send leaves no phantom row', async () => {
  const page = tab();
  page.select('away');
  await page.dispatch(start('A'), settled('A'));
  expect(page.sendMessage).not.toHaveBeenCalled();
  page.select(sid);
  await page.dispatch(start('B'), settled('A'));
  expect(page.onSessionIdle).not.toHaveBeenCalled();
  await page.dispatch(settled('B', false));
  expect(page.rows()).toEqual([]);
  await page.dispatch({ kind: 'chat_detached_started', sessionId: sid, runId: 'task', content: 'internal command' });
  expect(page.rows()).toEqual([]);
});

it('reconnect ack recovers a missed start before replay without re-adding a persisted prompt', async () => {
  const page = tab();
  const saved = { ...prompt('B'), id: 'stored' };
  persisted([saved]);
  await page.refresh();
  const ack = { ...start('B'), kind: 'chat_subscribed', detached: true, isProcessing: true };
  await page.dispatch(ack, { ...row('a', 'assistant', 'early'), seq: 1, runId: 'B' }, ack);
  expect(page.seq()).toBe(1);
  expect(page.rows().map(m => m.id)).toEqual(['stored', 'a']);
  expect(page.sendMessage).not.toHaveBeenCalled();
});

it('a lone settlement reconciles the viewed session without clearing a newer run', async () => {
  const page = tab();
  const saved = [row('saved', 'user', 'scheduled'), row('reply', 'assistant', 'ready')];
  persisted(saved);
  await page.dispatch(settled('missed'));
  expect(page.rows()).toEqual(saved);
  expect(page.onSessionIdle).not.toHaveBeenCalled();
});

it('an idle reconnect ack after a lost complete drops the partial stream, not the persisted reply', async () => {
  const page = tab();
  await page.dispatch(start('B'), { kind: 'stream_delta', seq: 1, sessionId: sid, runId: 'B', content: 'par' });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  const saved = [{ ...prompt('B'), id: 'stored' }, row('reply', 'assistant', 'partial recovered', 100)];
  persisted(saved);
  await page.dispatch({ kind: 'chat_subscribed', detached: true, runId: 'B', sessionId: sid, isProcessing: false, success: true });
  expect(page.rows()).toEqual(saved);
});

it('reconnect into the next run discards unfinished old deltas instead of mixing them into the reply', async () => {
  const page = tab();
  await page.dispatch({ kind: 'stream_delta', runId: 'A', seq: 1, sessionId: sid, content: 'cut off' });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  const prior = row('prior', 'assistant', 'cut off then completed', -50);
  persisted([prior]);
  await page.refresh();
  await page.dispatch({ ...start('B'), kind: 'chat_subscribed', detached: true, isProcessing: true },
    { kind: 'stream_delta', runId: 'B', seq: 1, sessionId: sid, content: 'fresh' },
    { kind: 'stream_end', runId: 'B', seq: 2, sessionId: sid });
  expect(page.rows().map(m => m.content)).toEqual([prior.content, prompt('B').content, 'fresh']);
});

it('history winning the wakeup race does not duplicate the live user turn', async () => {
  const page = tab();
  const saved = { ...prompt('B'), id: 'stored' };
  persisted([saved]);
  await page.refresh();
  await page.dispatch(start('B'));
  expect(page.rows()).toEqual([saved]);
});

it('a different upload with identical text cannot consume a detached prompt', async () => {
  const page = tab();
  const prior = { ...prompt('prior'), id: 'other', files: [{ path: 'other.txt' }] };
  persisted([prior]);
  await page.refresh();
  await page.dispatch({ ...start('B'), kind: 'chat_subscribed', detached: true, isProcessing: true });
  expect(page.rows()).toEqual([prior, prompt('B')]);
});

it('steer refusal and queue removal do not echo until the fallback actually runs', async () => {
  const page = tab();
  await page.dispatch({ kind: 'protocol_error', sessionId: sid, code: 'STEER_UNAVAILABLE', messageId: 'm' },
    { kind: 'scheduled_messages_changed', sessionId: sid });
  expect(page.onSteerOutcome).toHaveBeenCalledWith(sid, 'm', 'refused');
  expect(page.rows()).toEqual([]);
  await page.dispatch(start('fallback'));
  expect(page.rows()).toEqual([prompt('fallback')]);
});
