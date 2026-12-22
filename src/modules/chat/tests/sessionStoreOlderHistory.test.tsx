import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import { api } from '@/shared/api';
import type { NormalizedMessage } from '@/shared/types';

const sessionId = 'running-session';

function row(number: number): NormalizedMessage {
  return {
    id: String(number),
    sessionId,
    timestamp: new Date(number * 1000).toISOString(),
    provider: 'antigravity',
    kind: 'thinking',
    content: `Step ${number}`,
  };
}

function serveHistory(rows: NormalizedMessage[], onOlderRequest?: () => void) {
  return vi.spyOn(api.providers, 'sessionMessages').mockImplementation(async (_id, options) => {
    const { limit = 20, offset = 0 } = options ?? {};
    if (offset > 0) onOlderRequest?.();
    const end = Math.max(0, rows.length - offset);
    const start = limit === null ? 0 : Math.max(0, end - limit);
    return Response.json({ data: { messages: rows.slice(start, end), total: rows.length, hasMore: start > 0 } });
  });
}

it('one request for earlier history gets past pages already shown by the running turn replay', async () => {
  const rows = Array.from({ length: 2294 }, (_, index) => row(index + 1));
  serveHistory(rows);
  const { result } = renderHook(useSessionStore);
  await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 20 }); });

  // Five more rows persisted after the initial GET. The active turn then replayed
  // all of its output, including several pages that the UI has never fetched.
  rows.push(...Array.from({ length: 5 }, (_, index) => row(2295 + index)));
  act(() => {
    for (const message of rows.slice(2213)) result.current.appendRealtime(sessionId, message);
  });
  const ids = () => result.current.getMessages(sessionId).map((message) => message.id);
  expect(ids()).toEqual(rows.slice(2213).map((message) => message.id));

  await act(async () => {
    const { prependedCount } = await result.current.fetchMore(sessionId);
    expect(prependedCount).toBeGreaterThan(0);
  });
  const oldest = Number(ids()[0]);
  expect(oldest).toBeLessThan(2214);
  expect(ids()).toEqual(rows.slice(oldest - 1).map((message) => message.id));

  await act(async () => { await result.current.refreshLatestFromServer(sessionId); });
  expect(Number(ids()[0])).toBe(oldest);
  await act(async () => { await result.current.fetchMore(sessionId); });
  expect(Number(ids()[0])).toBeLessThan(oldest);
  expect(ids()).toEqual(rows.slice(Number(ids()[0]) - 1).map((message) => message.id));
});

it('limits automatic restoration to one HTTP page even when replay already supplied the rows', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => row(index + 1));
  const requests = serveHistory(rows);
  const { result } = renderHook(useSessionStore);
  await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 20 }); });
  act(() => {
    for (const message of rows.slice(30)) result.current.appendRealtime(sessionId, message);
  });
  requests.mockClear();
  await act(async () => { await result.current.fetchMore(sessionId, { singlePage: true }); });
  expect(requests).toHaveBeenCalledTimes(1);
  expect(result.current.getSessionSlot(sessionId)?.offset).toBe(40);
});

it('can page backwards while every older-page request races a new persisted row', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => row(index + 1));
  let grow = true;
  const requests = serveHistory(rows, () => {
    if (grow) rows.push(row(rows.length + 1));
    if (rows.length > 125) throw new Error('Too many requests for one earlier page');
  });
  const { result } = renderHook(useSessionStore);
  await act(async () => { await result.current.fetchFromServer(sessionId, { limit: 20 }); });
  const ids = () => result.current.getMessages(sessionId).map((message) => message.id);
  expect(ids()[0]).toBe('81');
  await act(async () => { await result.current.fetchMore(sessionId); });
  const oldest = Number(ids()[0]);
  expect(oldest).toBeLessThan(81);
  expect(requests.mock.calls.length).toBeLessThan(25);

  grow = false;
  await act(async () => { await result.current.refreshLatestFromServer(sessionId); });
  expect(ids()).toEqual(rows.slice(oldest - 1).map((message) => message.id));
  await act(async () => { await result.current.fetchMore(sessionId); });
  expect(Number(ids()[0])).toBeLessThan(oldest);
  expect(ids()).toEqual(rows.slice(Number(ids()[0]) - 1).map((message) => message.id));
});
