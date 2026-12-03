import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import { useChatSessionState } from '@/modules/chat/hooks/useChatSessionState';
import { useSessionStore } from '@/modules/chat/hooks/useSessionStore';
import type { NormalizedMessage, Project, SessionActivityMap } from '@/shared/types';

const { messages } = vi.hoisted(() => ({ messages: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: { providers: {
  sessionMessages: messages,
  sessionTokenUsage: async () => ({ ok: false }),
} } }));

const project: Project = { projectId: 'proj', path: '/repo', fullPath: '/repo', displayName: 'repo', isStarred: false };
const running: SessionActivityMap = new Map([['active', { canInterrupt: true, statusText: null, startedAt: 1 }]]);
const resetStreamingState = () => {};
const reply: NormalizedMessage = { id: 'reply', provider: 'opencode', sessionId: 'active', kind: 'text',
  role: 'assistant', content: 'ready', timestamp: new Date().toISOString() };
function page(rows: NormalizedMessage[]) {
  return { ok: true, json: async () => ({ data: { messages: rows, total: rows.length, hasMore: false } }) };
}
function mount() {
  vi.useFakeTimers();
  return renderHook(({ id, busy }) => useChatSessionState({
    sessionStore: useSessionStore(), selectedSession: { id }, selectedProject: project,
    isActive: true, ws: null, sendMessage: resetStreamingState, resetStreamingState,
    processingSessions: busy ? running : new Map(),
    lastSeqRef: { current: new Map() }, statusCheckSentAtRef: { current: new Map() },
  }), { initialProps: { id: 'active', busy: true } });
}
afterEach(() => { vi.useRealTimers(); messages.mockReset(); });

test('an empty active session hydrates after a 98-second native startup without reopening', async () => {
  const start = Date.now();
  messages.mockImplementation(async () => page(Date.now() - start >= 98000 ? [reply] : []));
  const view = mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(112000); });
  assert.equal(view.result.current.chatMessages[0]?.content, 'ready');
  assert.ok(messages.mock.calls.length < 12);
});

test('leaving an empty running session cancels its retry and leaves the idle session empty', async () => {
  messages.mockResolvedValue(page([]));
  const view = mount();
  await act(async () => {});
  view.rerender({ id: 'idle', busy: false });
  await act(async () => { await vi.advanceTimersByTimeAsync(140000); });
  assert.deepEqual(messages.mock.calls.map(([id]) => id), ['active', 'idle']);
  assert.equal(view.result.current.onRetryHistory, undefined);
});

test('timeout offers a manual retry and ending an empty run triggers a final read', async () => {
  messages.mockResolvedValue(page([]));
  const view = mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(150000); });
  assert.equal(typeof view.result.current.onRetryHistory, 'function');
  await act(async () => { view.result.current.onRetryHistory?.(); });
  assert.equal(view.result.current.onRetryHistory, undefined);
  messages.mockResolvedValue(page([reply]));
  view.rerender({ id: 'active', busy: false });
  await act(async () => {});
  assert.equal(view.result.current.chatMessages[0]?.content, 'ready');
});
