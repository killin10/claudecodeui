import assert from 'node:assert/strict';

import { act, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { beforeEach, test, vi } from 'vitest';

import type { ActiveSidebarRename, RecentConversationListItem, SessionRowActions, SidebarProjectListProps } from '@/shared/types';

/**
 * The Conversations list renders the same controls as the Projects list, from
 * the same component. These tests assert what the row resolves for it — which
 * session, which project, and the two states that change the row's appearance —
 * by capturing the props of a stubbed SessionOptions, the way
 * sidebarRowProps.test.tsx captures the row props.
 */

const recordedOptionsProps: Record<string, unknown>[] = [];

vi.mock('@/modules/sidebar/SessionOptions', () => ({
  default: (props: Record<string, unknown>) => {
    recordedOptionsProps.push(props);
    return null;
  },
}));

const { default: SidebarRecentConversations } = await import('@/modules/sidebar/SidebarRecentConversations');

const t = ((key: string) => key) as unknown as SidebarProjectListProps['t'];
const NOW = new Date('2026-08-21T10:00:00.000Z');
const noop = () => {};

const conversation = (
  sessionId: string,
  overrides: Partial<RecentConversationListItem> = {},
): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'project one',
  sessionTitle: `title of ${sessionId}`,
  lastActivity: '2026-08-21T09:30:00.000Z',
  ...overrides,
});

const makeActions = (overrides: Partial<SessionRowActions> = {}): SessionRowActions => ({
  activeRename: null,
  activeSessions: new Set<string>(),
  backgroundSessionIds: new Set<string>(),
  attentionSessionIds: new Set<string>(),
  onRenameDraftChange: noop,
  onStartEditingSession: noop,
  onCancelEditingSession: noop,
  onSaveEditingSession: noop,
  onArchiveSession: noop,
  onDeleteSession: noop,
  ...overrides,
});

const list = (
  conversations: RecentConversationListItem[],
  sessionActions: SessionRowActions = makeActions(),
  listKind: 'recent' | 'pinned' = 'recent',
) => (
  <SidebarRecentConversations
    listKind={listKind}
    conversations={conversations}
    total={conversations.length}
    hasMore={false}
    isLoading={false}
    isLoadingMore={false}
    hasError={false}
    selectedSession={null}
    currentTime={NOW}
    sessionActions={sessionActions}
    onConversationSelect={noop}
    onLoadMore={noop}
    onRetry={noop}
    t={t}
  />
);

const renderList = (...args: Parameters<typeof list>) => render(list(...args));

// jsdom has no PointerEvent constructor. Give React's enter/leave plugin real over/out events.
function pointer(target: Element | Window, type: string, pointerType = 'mouse', pointerId = 1) {
  fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType, pointerId }));
}

function renderOrder() {
  const a = conversation('a');
  const b = conversation('b');
  const view = renderList([a, b]);
  const rows = () => view.getAllByTestId('recent-conversation-row');
  const ids = () => rows().map(row => row.getAttribute('href')?.split('/').pop());
  return { ...view, a, b, rows, ids, first: rows()[0] };
}

test('hover holds row positions, not titles, ages, activity, attention or removed sessions', () => {
  const { a, b, rerender, first, ids, rows, getByRole } = renderOrder();
  pointer(first, 'pointerover');
  const updated = { ...a, sessionTitle: 'Edited', lastActivity: '2026-08-21 09:59:00' };
  const next = [conversation('new'), b, updated, conversation('older')];
  rerender(list(next, makeActions({ activeSessions: new Set(['b']), attentionSessionIds: new Set(['a']) })));
  assert.deepEqual(ids().slice(0, 2), ['a', 'b']);
  assert.equal(rows()[0], first);
  assert.ok(first.textContent?.includes('Edited'));
  assert.equal(first.querySelector('time')?.textContent, '1m');
  assert.ok(rows()[1].querySelector('.animate-spin'));
  assert.equal(getByRole('status').closest('[data-sidebar-session-id]')?.getAttribute('data-sidebar-session-id'), 'a');
  assert.ok(ids().includes('older'));
  rerender(list([next[0], b, next[3]]));
  assert.equal(first.isConnected, false);
  assert.equal(ids()[0], 'b');
  pointer(rows()[0], 'pointerout');
  assert.deepEqual(ids(), ['new', 'b', 'older']);
});

test('mouse release inside keeps the order until leave, even after a page was appended', () => {
  const { a, b, first, rerender, ids } = renderOrder();
  pointer(first, 'pointerover');
  pointer(first, 'pointerdown');
  rerender(list([b, a, conversation('older')]));
  pointer(window, 'pointerup');
  rerender(list([conversation('older'), b, a]));
  assert.deepEqual(ids(), ['a', 'b', 'older']);
  pointer(first, 'pointerout');
  assert.deepEqual(ids(), ['older', 'b', 'a']);
});

test('leaving while pressed holds order through the last window pointerup', () => {
  const { a, b, first, rerender, ids } = renderOrder();
  pointer(first, 'pointerover');
  pointer(first, 'pointerdown');
  pointer(first, 'pointerdown', 'touch', 2);
  pointer(first, 'pointerout');
  rerender(list([b, a]));
  assert.deepEqual(ids(), ['a', 'b']);
  pointer(window, 'pointerup');
  assert.deepEqual(ids(), ['a', 'b']);
  pointer(window, 'pointerup', 'touch', 2);
  assert.deepEqual(ids(), ['b', 'a']);
});

test.each(['blur', 'pointercancel'])('%s clears press and pen hover without a leave', (event) => {
  const { a, b, first, rerender, ids } = renderOrder();
  pointer(first, 'pointerover', 'pen');
  rerender(list([b, a]));
  assert.deepEqual(ids(), ['a', 'b']);
  pointer(first, 'pointerdown', 'pen');
  pointer(window, event, 'pen');
  assert.deepEqual(ids(), ['b', 'a']);
});

test('touch only freezes from down to up, without requiring a matching leave', () => {
  const { a, b, first, rerender, ids } = renderOrder();
  pointer(first, 'pointerover', 'touch');
  rerender(list([b, a]));
  assert.deepEqual(ids(), ['b', 'a']);
  pointer(first, 'pointerdown', 'touch');
  rerender(list([a, b]));
  assert.deepEqual(ids(), ['b', 'a']);
  pointer(window, 'pointerup', 'touch');
  assert.deepEqual(ids(), ['a', 'b']);
});

test('recent and pinned links disable drag; pinned rows follow pin order even during hover', () => {
  const { a, b, first, rerender, ids, rows } = renderOrder();
  assert.equal(first.draggable, false);
  rerender(list([a, b], makeActions(), 'pinned'));
  pointer(rows()[0], 'pointerover');
  rerender(list([b, a], makeActions(), 'pinned'));
  assert.deepEqual(ids(), ['b', 'a']);
  assert.equal(rows()[0].draggable, false);
});

beforeEach(() => {
  recordedOptionsProps.length = 0;
});

test('every conversation row gets the shared session controls', () => {
  renderList([conversation('s1'), conversation('s2')], makeActions());

  assert.equal(recordedOptionsProps.length, 2);
  assert.equal(recordedOptionsProps[0].sessionId, 's1');
  assert.equal(recordedOptionsProps[0].sessionName, 'title of s1');
  assert.equal(recordedOptionsProps[0].provider, 'claude');
  assert.equal(recordedOptionsProps[0].projectId, 'project-1');
});

test('a conversation with no known project still renders, and says so', () => {
  renderList([conversation('s1', { projectId: null })], makeActions());

  // SessionOptions withholds rename on a null projectId rather than guessing one.
  assert.equal(recordedOptionsProps.length, 1);
  assert.equal(recordedOptionsProps[0].projectId, null);
});

test('the rename open elsewhere does not put this row into editing', () => {
  const activeRename: ActiveSidebarRename = {
    target: 'session',
    id: 's2',
    projectId: 'project-1',
    draft: 'a new name',
  };
  renderList([conversation('s1'), conversation('s2')], makeActions({ activeRename }));

  assert.equal(recordedOptionsProps[0].isEditing, false);
  assert.equal(recordedOptionsProps[0].renameDraft, '');
  assert.equal(recordedOptionsProps[1].isEditing, true);
  assert.equal(recordedOptionsProps[1].renameDraft, 'a new name');
});

test('a project rename never puts a session row into editing', () => {
  const activeRename: ActiveSidebarRename = { target: 'project', id: 's1', draft: 'x' };
  renderList([conversation('s1')], makeActions({ activeRename }));

  assert.equal(recordedOptionsProps[0].isEditing, false);
});

test('a running session is marked processing and shows a spinner instead of its age', () => {
  const { container } = renderList(
    [conversation('s1'), conversation('s2')],
    makeActions({ activeSessions: new Set(['s1']) }),
  );

  assert.equal(recordedOptionsProps[0].isProcessing, true);
  assert.equal(recordedOptionsProps[1].isProcessing, false);
  assert.equal(container.querySelectorAll('.animate-spin').length, 1);
  assert.equal(container.querySelectorAll('time').length, 1);
});

test('a session with only background work running gets the purple dot, not the spinner, and is not processing', () => {
  // Its turn has ended: the row's destructive actions stay available and
  // nothing spins, but the session still counts as running and says so.
  const { container } = renderList(
    [conversation('s1'), conversation('s2')],
    makeActions({ activeSessions: new Set(['s1']), backgroundSessionIds: new Set(['s1']) }),
  );

  assert.equal(recordedOptionsProps[0].isProcessing, false);
  assert.equal(container.querySelectorAll('.animate-spin').length, 0);
  const dots = container.querySelectorAll('[role="status"].bg-purple-500');
  assert.equal(dots.length, 1);
  assert.equal(dots[0].getAttribute('aria-label'), 'tooltips.backgroundWorkIndicator');
  assert.equal(container.querySelectorAll('time').length, 1, 'the other row shows its age');
});

test('a session needing attention gets the amber dot', () => {
  const { container } = renderList(
    [conversation('s1'), conversation('s2')],
    makeActions({ attentionSessionIds: new Set(['s2']) }),
  );

  const dots = container.querySelectorAll('[role="status"].bg-amber-500');
  assert.equal(dots.length, 1);
  const rows = container.querySelectorAll('[data-testid="recent-conversation-row"]');
  assert.equal(rows.length, 2);
});


test('hovering the conversation row shows its full name and leaving hides it', () => {
  vi.useFakeTimers();
  try {
    const name = 'A full conversation name that is longer than the sidebar width';
    const view = renderList([conversation('hover-session', { sessionTitle: name })], makeActions());
    const row = view.getByTestId('recent-conversation-row');
    assert.equal(view.queryByRole('tooltip'), null);
    // Enter the row itself, not just its title text.
    fireEvent.mouseEnter(row);
    act(() => vi.advanceTimersByTime(400));
    assert.equal(view.getByRole('tooltip').textContent, name);
    fireEvent.mouseLeave(row);
    assert.equal(view.queryByRole('tooltip'), null);
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});
