import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, test, vi } from 'vitest';

import { useProjectsState } from '@/modules/project-workspace/hooks/useProjectsState';
import type { Project, ProjectSession } from '@/shared/types';

const mocks = vi.hoisted(() => ({ projects: vi.fn(), projectSessions: vi.fn(), rename: vi.fn() }));
vi.mock('@/shared/api', () => ({ api: {
  projects: mocks.projects, projectSessions: mocks.projectSessions, renameSession: mocks.rename,
  projectTaskmaster: () => Promise.resolve({ ok: false }), sessionDetails: () => Promise.resolve({ ok: false }),
} }));

const root: ProjectSession = { id: 'root', summary: 'Original', provider: 'claude', forkedFromSessionId: null };
const middle: ProjectSession = { id: 'middle', summary: 'Middle', provider: 'claude', forkedFromSessionId: 'root' };
const leaf: ProjectSession = { id: 'leaf', summary: 'Leaf', provider: 'claude', forkedFromSessionId: 'middle', forkAncestors: [middle, root] };
const project: Project = { projectId: 'project', displayName: 'Project', path: '/repo', fullPath: '/repo', sessions: [leaf], sessionMeta: { total: 3, hasMore: true } };
const listeners = new Set<(event: never) => void>();
const subscribe = (listener: (event: never) => void) => { listeners.add(listener); return () => listeners.delete(listener); };
const emit = (event: unknown) => listeners.forEach((listener) => listener(event as never));

const start = async () => {
  const hook = renderHook(() => useProjectsState({
    sessionId: undefined, navigate: vi.fn(), subscribe, isMobile: false, isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(hook.result.current.projects.length, 1));
  return hook.result;
};

beforeEach(() => {
  localStorage.clear(); listeners.clear(); vi.clearAllMocks();
  mocks.projects.mockResolvedValue({ ok: true, json: async () => [project] });
  mocks.rename.mockResolvedValue({ ok: true });
});

test('renaming an off-page ancestor updates its visible context without a refetch', async () => {
  const result = await start();
  await act(async () => { assert.equal(await result.current.renameSession('root', 'Renamed source'), true); });
  assert.equal(result.current.projects[0].sessions?.[0].forkAncestors?.find((ancestor) => ancestor.id === 'root')?.summary, 'Renamed source');
  assert.equal(result.current.projects[0].sessions?.length, 1);
  assert.equal(mocks.projects.mock.calls.length, 1);
});

test('removing an ancestor never resurrects it from another fork snapshot or removes independent forks', async () => {
  const result = await start();
  act(() => result.current.handleSessionDelete('middle'));
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id), ['leaf']);
  assert.deepEqual(result.current.projects[0].sessionMeta, { total: 2, hasMore: true });
  assert.equal(result.current.projects[0].sessions?.[0].forkAncestors?.some((ancestor) => ancestor.id === 'middle'), false);
});

test('an upsert for a known ancestor adds its current row without counting it as a new session', async () => {
  const result = await start();
  act(() => emit({
    kind: 'session_upserted', sessionId: 'root', providerSessionId: 'native-root', provider: 'claude',
    session: { ...root, summary: 'Fresh source' },
    project: { projectId: 'project', path: '/repo', fullPath: '/repo', displayName: 'Project', isStarred: false },
  }));
  assert.equal(result.current.projects[0].sessionMeta?.total, 3);
  assert.equal(result.current.projects[0].sessions?.find((session) => session.id === 'root')?.summary, 'Fresh source');
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id), ['root', 'leaf']);
});

test('loading a larger prefix excludes ancestor context from the requested count and deduplicates the tree', async () => {
  const result = await start();
  mocks.projectSessions.mockResolvedValueOnce({ ok: true, json: async () => ({
    sessions: [leaf, { ...middle, forkAncestors: [root] }], sessionMeta: { total: 3, hasMore: true },
  }) });
  await act(async () => { await result.current.loadMoreProjectSessions('project'); });
  assert.deepEqual(mocks.projectSessions.mock.calls[0], ['project', { limit: 21, offset: 0 }]);
  assert.deepEqual(result.current.projects[0].sessions?.map((session) => session.id).sort(), ['leaf', 'middle']);
  mocks.projectSessions.mockResolvedValueOnce({ ok: true, json: async () => ({
    sessions: [leaf, middle, root], sessionMeta: { total: 3, hasMore: false },
  }) });
  await act(async () => { await result.current.loadMoreProjectSessions('project'); });
  assert.deepEqual(mocks.projectSessions.mock.calls[1], ['project', { limit: 22, offset: 0 }]);
  assert.equal(result.current.projects[0].sessions?.length, 3);
  assert.equal(result.current.projects[0].sessionMeta?.hasMore, false);
});

test('loadMoreProjectSessions does not double-replay cross-project deltas or cancel an in-flight fetchProjects', async () => {
  const projectA: Project = {
    projectId: 'project-a',
    displayName: 'Project A',
    path: '/repo-a',
    fullPath: '/repo-a',
    sessions: [{ id: 'a1', summary: 'A1', provider: 'claude' }],
    sessionMeta: { total: 2, hasMore: true },
  };
  const projectB: Project = {
    projectId: 'project-b',
    displayName: 'Project B',
    path: '/repo-b',
    fullPath: '/repo-b',
    sessions: [{ id: 'b1', summary: 'B1', provider: 'claude' }],
    sessionMeta: { total: 1, hasMore: false },
  };
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [projectA, projectB] });

  const hook = renderHook(() => useProjectsState({
    sessionId: undefined, navigate: vi.fn(), subscribe, isMobile: false, isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(hook.result.current.projects.length, 2));

  let resolvePage!: (response: unknown) => void;
  mocks.projectSessions
    .mockImplementationOnce(() => new Promise((resolve) => { resolvePage = resolve; }))
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        sessions: [
          { id: 'a1', summary: 'A1', provider: 'claude' },
          { id: 'a2', summary: 'A2', provider: 'claude' },
        ],
        sessionMeta: { total: 2, hasMore: false },
      }),
    });

  let resolveFullFetch!: (response: unknown) => void;
  mocks.projects.mockImplementationOnce(() => new Promise((resolve) => { resolveFullFetch = resolve; }));

  // Start a full refresh concurrently with per-project pagination.
  let fullFetchPromise!: Promise<void>;
  let loadMorePromise!: Promise<void>;
  act(() => {
    fullFetchPromise = hook.result.current.fetchProjects({ showLoadingState: true });
    loadMorePromise = hook.result.current.loadMoreProjectSessions('project-a');
  });

  // Loading state from fetchProjects must remain true while fetchProjects is still in flight.
  assert.equal(hook.result.current.isLoadingProjects, true);

  // While loadMoreProjectSessions('project-a') is in flight, emit a delta for project-b (no projectTotal)
  // and a delta for project-a.
  act(() => {
    emit({
      kind: 'session_upserted',
      sessionId: 'b2',
      providerSessionId: 'native-b2',
      provider: 'claude',
      session: { id: 'b2', summary: 'B2', provider: 'claude' },
      project: { projectId: 'project-b', path: '/repo-b', fullPath: '/repo-b', displayName: 'Project B', isStarred: false },
    });
    emit({
      kind: 'session_upserted',
      sessionId: 'a3',
      providerSessionId: 'native-a3',
      provider: 'claude',
      session: { id: 'a3', summary: 'A3', provider: 'claude' },
      project: { projectId: 'project-a', path: '/repo-a', fullPath: '/repo-a', displayName: 'Project A', isStarred: false },
    });
  });

  // Delete b2 locally before project-a's page finishes: replaying project-b's earlier upsert
  // delta would resurrect b2 if cross-project deltas were not filtered out.
  act(() => {
    hook.result.current.handleSessionDelete('b2');
  });

  // Resolve loadMoreProjectSessions('project-a') first; project-b must keep b2 deleted (not resurrected)
  // and project-a must have both the paged row a2 and the in-flight delta a3.
  await act(async () => {
    resolvePage({
      ok: true,
      json: async () => ({
        sessions: [
          { id: 'a1', summary: 'A1', provider: 'claude' },
          { id: 'a2', summary: 'A2', provider: 'claude' },
        ],
        sessionMeta: { total: 2, hasMore: false },
      }),
    });
    await loadMorePromise;
  });

  const afterPageA = hook.result.current.projects.find((p) => p.projectId === 'project-a')!;
  const afterPageB = hook.result.current.projects.find((p) => p.projectId === 'project-b')!;
  assert.deepEqual(afterPageA.sessions?.map((s) => s.id).sort(), ['a1', 'a2', 'a3']);
  assert.deepEqual(afterPageB.sessions?.map((s) => s.id), ['b1']);
  assert.equal(afterPageB.sessionMeta?.total, 1);
  // Global loading flag must still reflect the still-in-flight fetchProjects().
  assert.equal(hook.result.current.isLoadingProjects, true);

  // Resolving the concurrent fetchProjects() must NOT have been cancelled by loadMoreProjectSessions.
  const projectC: Project = {
    projectId: 'project-c',
    displayName: 'Project C',
    path: '/repo-c',
    fullPath: '/repo-c',
    sessions: [],
    sessionMeta: { total: 0, hasMore: false },
  };
  mocks.projectSessions.mockResolvedValue({
    ok: true,
    json: async () => ({
      sessions: afterPageA.sessions,
      sessionMeta: { total: 3, hasMore: false },
    }),
  });
  await act(async () => {
    resolveFullFetch({ ok: true, json: async () => [projectA, projectB, projectC] });
    await fullFetchPromise;
  });

  assert.equal(hook.result.current.isLoadingProjects, false);
  assert.equal(hook.result.current.projects.some((p) => p.projectId === 'project-c'), true);
});

test('fetchProjects ignores unrelated project WS deltas when refreshing an expanded project prefix', async () => {
  const projectA: Project = {
    projectId: 'project-a',
    displayName: 'Project A',
    path: '/repo-a',
    fullPath: '/repo-a',
    sessions: [{ id: 'a1', summary: 'A1', provider: 'claude' }],
    sessionMeta: { total: 2, hasMore: true },
  };
  const projectB: Project = {
    projectId: 'project-b',
    displayName: 'Project B',
    path: '/repo-b',
    fullPath: '/repo-b',
    sessions: [{ id: 'b1', summary: 'B1', provider: 'claude' }],
    sessionMeta: { total: 1, hasMore: false },
  };
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [projectA, projectB] });

  const hook = renderHook(() => useProjectsState({
    sessionId: undefined, navigate: vi.fn(), subscribe, isMobile: false, isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(hook.result.current.projects.length, 2));

  // Expand project-a to 2 sessions so subsequent fetchProjects refreshes its 2-session prefix.
  mocks.projectSessions.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      sessions: [
        { id: 'a1', summary: 'A1', provider: 'claude' },
        { id: 'a2', summary: 'A2', provider: 'claude' },
      ],
      sessionMeta: { total: 2, hasMore: false },
    }),
  });
  await act(async () => {
    await hook.result.current.loadMoreProjectSessions('project-a');
  });
  assert.deepEqual(
    hook.result.current.projects.find((p) => p.projectId === 'project-a')?.sessions?.map((s) => s.id),
    ['a1', 'a2'],
  );

  // During fetchProjects, every prefix read for project-a sees an unrelated WS delta on project-b.
  mocks.projectSessions.mockClear();
  let deltaCount = 0;
  mocks.projectSessions.mockImplementation(async () => {
    deltaCount += 1;
    emit({
      kind: 'session_upserted',
      sessionId: `b-live-${deltaCount}`,
      providerSessionId: `native-b-${deltaCount}`,
      provider: 'claude',
      session: { id: `b-live-${deltaCount}`, summary: `B Live ${deltaCount}`, provider: 'claude' },
      project: { projectId: 'project-b', path: '/repo-b', fullPath: '/repo-b', displayName: 'Project B', isStarred: false },
    });
    return {
      ok: true,
      json: async () => ({
        sessions: [
          { id: 'a1', summary: 'A1', provider: 'claude' },
          { id: 'a2', summary: 'A2', provider: 'claude' },
        ],
        sessionMeta: { total: 2, hasMore: false },
      }),
    };
  });
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [projectA, projectB] });

  await act(async () => {
    await hook.result.current.fetchProjects({ showLoadingState: false });
  });

  // Unrelated project-b deltas must not force retries or collapse project-a back to page 1.
  assert.equal(mocks.projectSessions.mock.calls.length, 1);
  const refreshedA = hook.result.current.projects.find((p) => p.projectId === 'project-a')!;
  const refreshedB = hook.result.current.projects.find((p) => p.projectId === 'project-b')!;
  assert.deepEqual(refreshedA.sessions?.map((s) => s.id), ['a1', 'a2']);
  assert.equal(refreshedA.sessionMeta?.hasMore, false);
  assert.equal(refreshedB.sessions?.some((s) => s.id === 'b-live-1'), true);
});

test('an in-flight fetchProjects does not collapse a page loaded by a concurrent loadMoreProjectSessions', async () => {
  const projectA: Project = {
    projectId: 'project-a',
    displayName: 'Project A',
    path: '/repo-a',
    fullPath: '/repo-a',
    sessions: [{ id: 'a1', summary: 'A1', provider: 'claude' }],
    sessionMeta: { total: 2, hasMore: true },
  };
  const projectB: Project = {
    projectId: 'project-b',
    displayName: 'Project B',
    path: '/repo-b',
    fullPath: '/repo-b',
    sessions: [{ id: 'b1', summary: 'B1', provider: 'claude' }],
    sessionMeta: { total: 2, hasMore: true },
  };
  mocks.projects.mockResolvedValueOnce({ ok: true, json: async () => [projectA, projectB] });

  const hook = renderHook(() => useProjectsState({
    sessionId: undefined, navigate: vi.fn(), subscribe, isMobile: false, isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(hook.result.current.projects.length, 2));

  // Expand project-b so fetchProjects will pause while refreshing project-b's prefix,
  // after api.projects() has already resolved with project-a still at 1 session.
  mocks.projectSessions.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      sessions: [
        { id: 'b1', summary: 'B1', provider: 'claude' },
        { id: 'b2', summary: 'B2', provider: 'claude' },
      ],
      sessionMeta: { total: 2, hasMore: false },
    }),
  });
  await act(async () => {
    await hook.result.current.loadMoreProjectSessions('project-b');
  });

  let resolveProjectBRefresh!: (response: unknown) => void;
  mocks.projects.mockResolvedValueOnce({
    ok: true,
    json: async () => [{ ...projectA, displayName: 'Project A Renamed' }, projectB],
  });
  mocks.projectSessions.mockImplementationOnce(() => new Promise((resolve) => {
    resolveProjectBRefresh = resolve;
  }));

  let fullFetchPromise!: Promise<void>;
  act(() => {
    fullFetchPromise = hook.result.current.fetchProjects({ showLoadingState: false });
  });
  // Wait until fetchProjects has started refreshing project-b (meaning it already skipped project-a).
  await waitFor(() => assert.equal(typeof resolveProjectBRefresh, 'function'));

  // Now expand project-a while fetchProjects is still in flight.
  mocks.projectSessions.mockResolvedValueOnce({
    ok: true,
    json: async () => ({
      sessions: [
        { id: 'a1', summary: 'A1', provider: 'claude' },
        { id: 'a2', summary: 'A2', provider: 'claude' },
      ],
      sessionMeta: { total: 2, hasMore: false },
    }),
  });
  await act(async () => {
    await hook.result.current.loadMoreProjectSessions('project-a');
  });
  assert.deepEqual(
    hook.result.current.projects.find((p) => p.projectId === 'project-a')?.sessions?.map((s) => s.id),
    ['a1', 'a2'],
  );

  // Let the earlier fetchProjects commit: project-a must keep its newly loaded page AND pick up its new displayName.
  await act(async () => {
    resolveProjectBRefresh({
      ok: true,
      json: async () => ({
        sessions: [
          { id: 'b1', summary: 'B1', provider: 'claude' },
          { id: 'b2', summary: 'B2', provider: 'claude' },
        ],
        sessionMeta: { total: 2, hasMore: false },
      }),
    });
    await fullFetchPromise;
  });

  const finalA = hook.result.current.projects.find((p) => p.projectId === 'project-a')!;
  assert.equal(finalA.displayName, 'Project A Renamed');
  assert.deepEqual(finalA.sessions?.map((s) => s.id), ['a1', 'a2']);
  assert.deepEqual(finalA.sessionMeta, { total: 2, hasMore: false });
});
