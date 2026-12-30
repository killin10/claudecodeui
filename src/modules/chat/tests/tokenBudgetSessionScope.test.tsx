import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import { useSessionProtection } from '@/shared/hooks/useSessionProtection';
import type { MarkSessionProcessing, ServerEvent, ProjectSession } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';

/**
 * Several sessions can stream at once, and the server stamps every
 * `token_budget` status event with its session id. The composer counter shows
 * the viewed session's context, so a budget from another running session must
 * not overwrite it — that is what made the number drop and jump around while a
 * response was generating.
 */

const renderHandlers = (onSessionProcessing?: MarkSessionProcessing) => {
  let listener: ((event: ServerEvent) => void) | null = null;
  const budgets: Array<Record<string, unknown> | null> = [];

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'claude',
    onSessionProcessing,
    selectedSession: { id: 'viewed-session' } as ProjectSession,
    currentSessionId: 'viewed-session',
    setTokenBudget: (budget) => budgets.push(budget),
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimersRef: { current: new Map() },
    accumulatedStreamsRef: { current: new Map() },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    requestLatestMessages: async () => {},
    sessionStore: {} as SessionStore,
  }));

  const dispatch = (event: ServerEvent) => listener?.(event);
  return { budgets, dispatch };
};

const budgetEvent = (sessionId: string): ServerEvent => ({
  kind: 'status',
  text: 'token_budget',
  sessionId,
  tokenBudget: { used: 1234, total: 160000 },
} as unknown as ServerEvent);

test('adopts token budgets stamped with the viewed session', () => {
  const { budgets, dispatch } = renderHandlers();

  dispatch(budgetEvent('viewed-session'));

  assert.equal(budgets.length, 1);
  assert.deepEqual(budgets[0], { used: 1234, total: 160000 });
});

test('ignores token budgets from other running sessions', () => {
  const { budgets, dispatch } = renderHandlers();

  dispatch(budgetEvent('some-other-session'));

  assert.equal(budgets.length, 0);
});

test('ACP command status and reset keep the same interruptible turn and survive budget updates', () => {
  const { result } = renderHook(useSessionProtection);
  const { dispatch } = renderHandlers(result.current.markSessionProcessing);
  const sessionId = 'viewed-session';
  const status = { kind: 'status', provider: 'antigravity', sessionId, canInterrupt: true };
  const text = '等待后台命令完成，按停止将中止命令';
  act(() => dispatch({ ...status, text }));
  const activity = result.current.getSessionActivity(sessionId);
  assert.equal(activity?.statusText, text);
  assert.ok(activity.canInterrupt);
  act(() => dispatch(budgetEvent(sessionId)));
  assert.equal(result.current.getSessionActivity(sessionId), activity);
  act(() => dispatch({ ...status, provider: 'claude', text: '' }));
  assert.equal(result.current.getSessionActivity(sessionId), activity, 'other providers still ignore empty updates');
  act(() => dispatch({ ...status, text: '' }));
  assert.deepEqual(result.current.getSessionActivity(sessionId), { ...activity, statusText: null });
  assert.ok(result.current.isSessionProcessing(sessionId));
});

test('sidebar mutation events do not enter the transcript or change its processing state', () => {
  const { budgets, dispatch } = renderHandlers();
  // The fixture deliberately supplies no transcript append method: forwarding
  // either gateway event into the chat store would throw here.
  dispatch({ kind: 'session_removed', sessionId: 'viewed' } as ServerEvent);
  dispatch({ kind: 'sidebar_invalidated' } as ServerEvent);
  assert.deepEqual(budgets, []);
});
