import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, test, vi } from 'vitest';

import type { Project, RecentConversationListItem, ServerEvent } from '@/shared/types';

/**
 * The Conversations list keeps its own copy of each session's title and is
 * fetched only when its tab opens. A session renamed from the workspace header
 * is patched straight into `projects`, so the list has to fold that title in
 * itself, or the highlighted row would keep the old name beside the new header.
 */

const recentConversationsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    recentConversations: () => recentConversationsResponse(),
    archivedProjects: () => Promise.resolve({ ok: true, json: async () => ({ data: { projects: [] } }) }),
    getArchivedSessions: () => Promise.resolve({ ok: true, json: async () => ({ data: { sessions: [] } }) }),
  },
}));

const { useSidebarController } = await import('@/modules/sidebar/hooks/useSidebarController');

const t = ((key: string) => key) as unknown as TFunction;

const conversation = (sessionId: string, sessionTitle: string): RecentConversationListItem => ({
  sessionId,
  provider: 'claude',
  projectId: 'project-1',
  projectDisplayName: 'repo',
  sessionTitle,
  lastActivity: '2026-09-22T09:30:00.000Z',
});

const buildProject = (summaries: Record<string, string>): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: Object.entries(summaries).map(([id, summary]) => ({ id, summary, __provider: 'claude' as const })),
  sessionMeta: { hasMore: false, total: Object.keys(summaries).length },
});

const renderController = (initialProjects: Project[], overrides: Partial<Parameters<typeof useSidebarController>[0]> = {}) => renderHook(
  ({ projects }: { projects: Project[] }) => useSidebarController({
    projects,
    selectedProject: null,
    selectedSession: null,
    activeSessions: new Set<string>(),
    backgroundSessionIds: new Set<string>(),
    isLoading: false,
    isMobile: false,
    t,
    onRefresh: vi.fn(),
    onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(),
    setCurrentProject: vi.fn(),
    setSidebarVisible: vi.fn(),
    sidebarVisible: true,
    onRenameSession: vi.fn(),
    ...overrides,
  }),
  { initialProps: { projects: initialProjects } },
);

const openConversationsTab = async (initialProjects: Project[]) => {
  const rendered = renderController(initialProjects);
  act(() => {
    rendered.result.current.setSearchMode('conversations');
  });
  await waitFor(() => {
    assert.equal(rendered.result.current.recentConversations.length, 2);
  });
  return rendered;
};

beforeEach(() => {
  localStorage.clear();
  recentConversationsResponse.mockReset();
  recentConversationsResponse.mockResolvedValue({
    ok: true,
    json: async () => ({
      data: {
        conversations: [conversation('session-1', 'Original title'), conversation('session-2', 'session-2')],
        total: 2,
        hasMore: false,
      },
    }),
  });
});

test('a title renamed in `projects` lands on the matching conversation row', async () => {
  const { result, rerender } = await openConversationsTab([buildProject({ 'session-1': 'Original title', 'session-2': '' })]);

  rerender({ projects: [buildProject({ 'session-1': 'Renamed from header', 'session-2': '' })] });

  assert.deepEqual(
    result.current.recentConversations.map((row) => row.sessionTitle),
    ['Renamed from header', 'session-2'],
  );
  // No refetch was needed for the row to catch up.
  assert.equal(recentConversationsResponse.mock.calls.length, 1);
});

test('rows keep their identity, and an unnamed session keeps its id, when nothing was renamed', async () => {
  const { result, rerender } = await openConversationsTab([buildProject({ 'session-1': 'Original title', 'session-2': '' })]);
  const rowsBefore = result.current.recentConversations;

  rerender({ projects: [buildProject({ 'session-1': 'Original title', 'session-2': '' })] });

  assert.equal(result.current.recentConversations, rowsBefore);
});

test('conversation hits select the session with its project, never the draft action', async () => {
  const project = buildProject({ 'session-1': 'Original title' });
  const onSessionSelect = vi.fn();
  const onProjectSelect = vi.fn();
  const setCurrentProject = vi.fn();
  const { result } = renderController([project], { onSessionSelect, onProjectSelect, setCurrentProject });
  await waitFor(() => assert.equal(result.current.recentConversations.length, 2));
  act(() => result.current.handleConversationResultClick(conversation('session-1', 'Original title')));
  act(() => result.current.handleConversationResultClick({
    projectId: project.projectId, sessionId: 'off-page', provider: 'pi', messageTimestamp: 'time', messageSnippet: 'snippet',
  }));
  assert.equal(onProjectSelect.mock.calls.length, 0);
  assert.deepEqual(setCurrentProject.mock.calls, [[project], [project]]);
  assert.deepEqual(onSessionSelect.mock.calls, [
    [{ ...project.sessions?.[0], __projectId: project.projectId, __searchTargetTimestamp: null, __searchTargetSnippet: null }, project],
    [{ id: 'off-page', __provider: 'pi', __projectId: project.projectId, __searchTargetTimestamp: 'time', __searchTargetSnippet: 'snippet' }, project],
  ]);
});

test('a conversation supplies its title immediately even outside the loaded page, but never promotes an id fallback', async () => {
  const project = buildProject({ blank: ' ' });
  const onSessionSelect = vi.fn();
  const { result } = renderController([project], { onSessionSelect });
  await waitFor(() => assert.equal(result.current.recentConversations.length, 2));
  for (const id of ['old', 'blank', 'unnamed']) {
    act(() => result.current.handleConversationResultClick({
      ...conversation(id, id === 'unnamed' ? id : 'MR31559004'), provider: 'opencode',
    }));
  }
  assert.deepEqual(onSessionSelect.mock.calls.map(([session]) => session.summary), ['MR31559004', 'MR31559004', undefined]);
  assert.equal(onSessionSelect.mock.calls[0][0].__provider, 'opencode');
});

test('a sidebar rename uses the workspace rename action even outside the project page', async () => {
  const onRenameSession = vi.fn().mockResolvedValue(true);
  const { result } = renderController([buildProject({})], { onRenameSession });
  await waitFor(() => assert.equal(result.current.recentConversations.length, 2));
  await act(async () => { await result.current.updateSessionSummary('project-1', 'session-1', ' Edited ', 'claude'); });
  assert.deepEqual(onRenameSession.mock.calls, [['session-1', 'Edited']]);
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Edited');
});

test('SQLite CURRENT_TIMESTAMP and ISO instants share the same UTC sort and stale-event guard', async () => {
  let emit!: (event: ServerEvent) => void;
  const { result } = renderController([], { subscribe(listener) { emit = listener; return () => {}; } });
  await waitFor(() => assert.equal(result.current.recentConversations.length, 2));
  const update = (lastActivity: string) => act(() => emit({
    kind: 'session_upserted', sessionId: 'pi-session', provider: 'pi',
    session: { id: 'pi-session', lastActivity },
  }));
  const ids = () => result.current.recentConversations.map(row => row.sessionId);
  update('2026-09-22T09:29:59.999Z');
  update('2026-09-22 09:30:01');
  assert.equal(ids()[0], 'pi-session');
  update('2026-09-22 09:30:01.123');
  update('2026-09-22T09:30:01.122Z');
  assert.equal(result.current.recentConversations[0].lastActivity, '2026-09-22 09:30:01.123');
});

test('live deltas add, reorder and remove conversations without fetching the feed', async () => {
  let listener: (event: any) => void = () => {};
  const subscribe = (fn: typeof listener) => { listener = fn; return () => {}; };
  const projects: Project[] = [];
  const { result } = renderHook(() => useSidebarController({
    subscribe, projects, selectedProject: null, selectedSession: null,
    activeSessions: new Set<string>(), backgroundSessionIds: new Set<string>(),
    isLoading: false, isMobile: false, t, onRefresh: vi.fn(), onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(), onRenameSession: vi.fn(), setCurrentProject: vi.fn(), setSidebarVisible: vi.fn(), sidebarVisible: true,
  }));
  await waitFor(() => assert.equal(result.current.recentConversations.length, 2));
  const calls = recentConversationsResponse.mock.calls.length;
  act(() => listener({ kind: 'session_upserted', sessionId: 'fresh', provider: 'opencode', total: 3,
    project: { projectId: 'project-1', displayName: 'repo' },
    session: { id: 'fresh', summary: 'New session', lastActivity: '2026-11-05T00:00:00Z' } }));
  assert.equal(result.current.recentConversations[0].sessionId, 'fresh');
  assert.equal(result.current.recentConversationsTotal, 3);
  act(() => listener({ kind: 'session_upserted', sessionId: 'fresh', provider: 'opencode', total: 3,
    project: { projectId: 'project-1', displayName: 'repo' },
    session: { id: 'fresh', summary: 'Renamed', lastActivity: '2026-11-05T00:01:00Z' } }));
  assert.equal(result.current.recentConversations.length, 3);
  assert.equal(result.current.recentConversations[0].sessionTitle, 'Renamed');
  act(() => listener({ kind: 'session_removed', sessionId: 'fresh', total: 2 }));
  assert.equal(result.current.recentConversations.length, 2);
  assert.equal(result.current.recentConversationsTotal, 2);
  assert.equal(recentConversationsResponse.mock.calls.length, calls);

  // A reconnect snapshot arriving after a live deletion must not resurrect it.
  const staleResponse = { ok: true, json: async () => ({ data: {
    conversations: [conversation('session-1', 'Original title'), conversation('session-2', 'session-2')], total: 2,
  } }) };
  let resolveSnapshot!: (response: typeof staleResponse) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise(resolve => { resolveSnapshot = resolve; }));
  act(() => listener({ kind: 'websocket_reconnected' }));
  act(() => listener({ kind: 'session_removed', sessionId: 'session-1', total: 1 }));
  await act(async () => { resolveSnapshot(staleResponse); });
  assert.deepEqual(result.current.recentConversations.map(row => row.sessionId), ['session-2']);
  assert.equal(result.current.recentConversationsTotal, 1);
});

test('session deltas do not update unloaded recentConversations when on the projects tab', async () => {
  let listener: (event: any) => void = () => {};
  const subscribe = (fn: typeof listener) => { listener = fn; return () => {}; };
  let rejectInitial!: (reason: Error) => void;
  recentConversationsResponse.mockImplementationOnce(() => new Promise((_, reject) => { rejectInitial = reject; }));
  const projects: Project[] = [];

  const { result } = renderHook(() => useSidebarController({
    subscribe,
    projects,
    selectedProject: null,
    selectedSession: null,
    activeSessions: new Set<string>(),
    backgroundSessionIds: new Set<string>(),
    isLoading: false,
    isMobile: false,
    t,
    onRefresh: vi.fn(),
    onProjectSelect: vi.fn(),
    onSessionSelect: vi.fn(),
    setCurrentProject: vi.fn(),
    setSidebarVisible: vi.fn(),
    sidebarVisible: true,
    onRenameSession: vi.fn(),
  }));

  act(() => {
    result.current.setSearchMode('projects');
  });
  await act(async () => {
    rejectInitial(new Error('offline'));
  });

  const rowsBefore = result.current.recentConversations;
  act(() => {
    listener({
      kind: 'session_upserted',
      sessionId: 'ignored',
      provider: 'claude',
      total: 9,
      project: { projectId: 'project-1', displayName: 'repo' },
      session: { id: 'ignored', summary: 'Should not load', lastActivity: '2026-11-05T00:00:00Z' },
    });
  });

  assert.equal(result.current.recentConversations, rowsBefore);
  assert.equal(result.current.recentConversations.length, 0);
  assert.equal(result.current.recentConversationsTotal, 0);
});
