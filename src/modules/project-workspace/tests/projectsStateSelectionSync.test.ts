import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { RozWorkspaceSelection, Project } from '@/shared/types';

/**
 * Regression guard for the denormalized selection copy.
 *
 * `selectedProject` is a copy of one row of `projects`. `fetchProjects` used to
 * write only `projects`, so renaming the selected project — which reaches this
 * path through paletteOps.refreshProjects — left the workspace header and the
 * document title showing the old name until an unrelated websocket frame
 * happened to fire.
 */

const projectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const buildProject = (overrides: Partial<Project> = {}): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Original name',
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
  ...overrides,
});

const respondWith = (projects: Project[]) => {
  projectsResponse.mockResolvedValue({
    ok: true,
    json: async () => projects,
  });
};

type ServerEventListener = (event: { kind: string }) => void;

const listeners = new Set<ServerEventListener>();

const emit = (event: { kind: string }) => {
  for (const listener of listeners) {
    listener(event);
  }
};

const renderProjectsState = async (rozSelection?: RozWorkspaceSelection) => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  return renderHook(() =>
    useProjectsState({
      sessionId: rozSelection?.session.id,
      rozSelection,
      navigate: vi.fn(),
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('only explicit new sessions remember a project, not selection or background activity', async () => {
  const { readUserPreference, resetUserPreferences } = await import('@/shared/userSettings');
  const manual = buildProject();
  const other = buildProject({ projectId: 'other', fullPath: '/other' });
  respondWith([manual, other]);
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.projects.length, 2));
  try {
    act(() => result.current.sidebarSharedProps.onNewSession(manual));
    assert.equal(readUserPreference('lastNewSessionProjectId', ''), manual.projectId);
    act(() => result.current.handleProjectSelect(other));
    const delta = {
      kind: 'session_upserted', sessionId: 'auto', provider: 'pi', project: other,
      session: { id: 'auto', lastActivity: '2026-09-22 09:30:01' },
    };
    act(() => emit(delta));
    assert.equal(result.current.projects.find(p => p.projectId === 'other')?.sessions?.[0].id, 'auto');
    assert.equal(readUserPreference('lastNewSessionProjectId', ''), manual.projectId);
    act(() => result.current.sidebarSharedProps.onNewSession(other));
    assert.equal(readUserPreference('lastNewSessionProjectId', ''), other.projectId);
  } finally {
    resetUserPreferences();
  }
});

test('the project page keeps the same UTC activity order as recent conversations', async () => {
  const project = buildProject({ sessions: [{ id: 'iso', lastActivity: '2026-09-22T09:30:00Z' }] });
  respondWith([project]);
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.projects.length, 1));
  const delta = {
    kind: 'session_upserted', sessionId: 'pi-session', provider: 'pi', project,
    session: { id: 'pi-session', lastActivity: '2026-09-22 09:30:01' },
  };
  act(() => emit(delta));
  assert.deepEqual(result.current.projects[0].sessions?.map(row => row.id), ['pi-session', 'iso']);
});

test('a project-tree session pick binds its owner even without a project argument or loaded session row', async () => {
  const alpha = buildProject();
  const beta = buildProject({ projectId: 'beta', path: '/beta', fullPath: '/beta' });
  respondWith([alpha, beta]);
  const { result } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.projects.length, 2));
  act(() => result.current.handleProjectSelect(alpha));
  act(() => result.current.sidebarSharedProps.onSessionSelect({ id: 'off-page', __projectId: 'beta' }));
  assert.equal(result.current.selectedSession?.id, 'off-page');
  assert.equal(result.current.selectedProject?.projectId, 'beta');
});

test('mobile conversation selection goes straight to the session, including within the same project', async () => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const navigate = vi.fn();
  const project = buildProject();
  respondWith([project, buildProject({ projectId: 'other' })]);
  const { result } = renderHook(() => useProjectsState({
    navigate, subscribe: () => () => {}, isMobile: true, isSessionProcessing: () => false,
  }));
  await waitFor(() => assert.equal(result.current.projects.length, 2));
  for (const id of ['off-page', 'another']) {
    act(() => result.current.setSidebarOpen(true));
    const session = { id, __projectId: project.projectId };
    act(() => result.current.sidebarSharedProps.onSessionSelect(session, project));
    assert.equal(result.current.selectedProject?.projectId, project.projectId);
    assert.equal(result.current.selectedSession, session);
    assert.equal(result.current.sidebarOpen, false);
    assert.deepEqual(navigate.mock.calls, [[`/session/${id}`]]);
    navigate.mockClear();
  }
  act(() => result.current.handleProjectSelect(project));
  assert.equal(result.current.selectedSession, null);
  assert.deepEqual(navigate.mock.calls, [['/workspace']]);
});

test('a refresh that renames the selected project updates the selected copy', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();

  // A single project auto-selects, which is how the workspace header gets its value.
  await waitFor(() => {
    assert.equal(result.current.selectedProject?.displayName, 'Original name');
  });

  respondWith([buildProject({ displayName: 'Renamed' })]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });

  assert.equal(result.current.selectedProject?.displayName, 'Renamed');
  assert.equal(result.current.projects[0].displayName, 'Renamed');
});

test('a refresh that changes nothing workspace-visible keeps the selected object identity', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.ok(result.current.selectedProject);
  });
  const selectedBefore = result.current.selectedProject;

  // Same metadata, new session rows — the sidebar changes, the workspace must not.
  respondWith([
    buildProject({
      sessions: [{ id: 'session-1', summary: 'a session' }],
      sessionMeta: { hasMore: false, total: 1 },
    }),
  ]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });

  assert.equal(
    result.current.selectedProject,
    selectedBefore,
    'selectedProject must keep its identity so the main region does not re-render',
  );
});

test('a refresh that no longer lists the selected project leaves the selection alone', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.ok(result.current.selectedProject);
  });
  const selectedBefore = result.current.selectedProject;

  respondWith([buildProject({ projectId: 'project-2', displayName: 'Other' })]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });

  assert.equal(result.current.selectedProject, selectedBefore);
});

test('a superseded refresh does not revert the selection', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.selectedProject?.displayName, 'Original name');
  });

  // An older in-flight request resolves after a newer one. Applying it would put
  // the pre-rename name back in the workspace header.
  let releaseStaleResponse: (() => void) | null = null;
  const staleResponse = new Promise<void>((resolve) => {
    releaseStaleResponse = resolve;
  });
  projectsResponse.mockImplementationOnce(async () => {
    await staleResponse;
    return { ok: true, json: async () => [buildProject({ displayName: 'Stale name' })] };
  });

  const stale = result.current.refreshProjectsSilently();

  respondWith([buildProject({ displayName: 'Renamed' })]);
  await act(async () => {
    await result.current.refreshProjectsSilently();
  });
  assert.equal(result.current.selectedProject?.displayName, 'Renamed');

  await act(async () => {
    releaseStaleResponse?.();
    await stale;
  });

  assert.equal(
    result.current.selectedProject?.displayName,
    'Renamed',
    'a superseded response must not overwrite a newer one',
  );
});

test('a websocket reconnect re-syncs the project list', async () => {
  respondWith([buildProject()]);
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });

  // A session created while the socket was down is only in the server's copy:
  // the list is maintained by incremental deltas, so nothing else recovers it.
  respondWith([
    buildProject(),
    buildProject({ projectId: 'project-2', displayName: 'Created while offline' }),
  ]);

  await act(async () => {
    emit({ kind: 'websocket_reconnected' });
    await Promise.resolve();
  });

  await waitFor(() => {
    assert.equal(result.current.projects.length, 2);
  });
  assert.equal(result.current.projects[1].displayName, 'Created while offline');
});

test('a superseded first load never renders the sidebar as empty', async () => {
  // The mount fetch is held open so a refresh can supersede it, which is what
  // the websocket's reconnect re-sync does on a real page load.
  let releaseFirstLoad: (() => void) | null = null;
  const firstLoadInFlight = new Promise<void>((resolve) => {
    releaseFirstLoad = resolve;
  });
  projectsResponse.mockImplementationOnce(async () => {
    await firstLoadInFlight;
    return { ok: true, json: async () => [buildProject()] };
  });

  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  // Every render the sidebar would have seen. The bug is not a final state but a
  // frame: `isLoadingProjects` went false while `projects` was still empty, so
  // SidebarProjectsState rendered "No projects found" for as long as the newest
  // response took to land.
  const renderedStates: Array<{ isLoading: boolean; projectCount: number }> = [];
  const { result } = renderHook(() => {
    const state = useProjectsState({
      sessionId: undefined,
      navigate: vi.fn(),
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    });
    renderedStates.push({
      isLoading: state.isLoadingProjects,
      projectCount: state.projects.length,
    });
    return state;
  });

  let releaseRefresh: (() => void) | null = null;
  const refreshInFlight = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });
  projectsResponse.mockImplementationOnce(async () => {
    await refreshInFlight;
    return { ok: true, json: async () => [buildProject()] };
  });

  let refresh: Promise<void> | null = null;
  act(() => {
    refresh = result.current.refreshProjectsSilently();
  });

  // The superseded mount response resolves first and returns without writing
  // `projects`, then the newest one lands.
  await act(async () => {
    releaseFirstLoad?.();
    await firstLoadInFlight;
    await Promise.resolve();
    await Promise.resolve();
  });
  await act(async () => {
    releaseRefresh?.();
    await refresh;
  });

  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  assert.equal(result.current.isLoadingProjects, false);
  assert.ok(
    !renderedStates.some((state) => !state.isLoading && state.projectCount === 0),
    `the sidebar must never see a settled empty list while the load is still in flight: ${JSON.stringify(renderedStates)}`,
  );
});

test('opens the private assistant session when the project list excludes its workspace', async () => {
  respondWith([buildProject()]);
  const project = buildProject({ projectId: 'assistant-project', fullPath: '/roz' });
  const session = { id: 'roz-session', __projectId: project.projectId };
  const { result } = await renderProjectsState({ project, session });

  await waitFor(() => assert.equal(result.current.projects.length, 1));
  assert.equal(result.current.selectedProject?.projectId, project.projectId);
  assert.equal(result.current.selectedSession?.id, session.id);
  assert.equal(result.current.projects[0].projectId, 'project-1');
});

test('leaving the assistant selection clears the private session and restores the prior project', async () => {
  const projectOne = buildProject({ projectId: 'project-1', displayName: 'Project One' });
  const projectTwo = buildProject({ projectId: 'project-2', displayName: 'Project Two', fullPath: '/repo-2' });
  respondWith([projectOne, projectTwo]);

  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  const navigate = vi.fn();
  const subscribe = (listener: ServerEventListener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const isSessionProcessing = () => false;

  const { result, rerender } = renderHook(
    ({ rozSelection }: { rozSelection?: RozWorkspaceSelection }) =>
      useProjectsState({
        sessionId: rozSelection?.session.id,
        rozSelection,
        navigate,
        subscribe,
        isMobile: false,
        isSessionProcessing,
      }),
    { initialProps: { rozSelection: undefined as RozWorkspaceSelection | undefined } },
  );

  await waitFor(() => assert.equal(result.current.projects.length, 2));

  act(() => {
    result.current.handleProjectSelect(projectTwo);
  });
  assert.equal(result.current.selectedProject?.projectId, 'project-2');
  assert.equal(result.current.selectedSession, null);

  const rozProject = buildProject({ projectId: 'assistant-project', displayName: 'Assistant', fullPath: '/roz' });
  const rozSession = { id: 'roz-session', __projectId: rozProject.projectId };

  rerender({ rozSelection: { project: rozProject, session: rozSession } });
  await waitFor(() => {
    assert.equal(result.current.selectedProject?.projectId, 'assistant-project');
    assert.equal(result.current.selectedSession?.id, 'roz-session');
  });

  rerender({ rozSelection: undefined });
  await waitFor(() => {
    assert.equal(result.current.selectedProject?.projectId, 'project-2');
    assert.equal(result.current.selectedSession, null);
  });
});
