import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * A rename confirmed by the backend has to land on both local copies of the
 * session at once: the row in `projects` the sidebar renders, and the
 * `selectedSession` the workspace header and document title read, without
 * depending on the rename's websocket event arriving first.
 */

const projectsResponse = vi.fn();
const renameSessionResponse = vi.fn();
const detailsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    renameSession: (...args: unknown[]) => renameSessionResponse(...args),
    projectTaskmaster: () => Promise.resolve({ ok: false }),
    sessionDetails: (id: string) => detailsResponse(id),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const session: ProjectSession = { id: 'session-1', summary: 'Original title', __provider: 'claude' };
const otherSession: ProjectSession = { id: 'session-2', summary: 'Untouched', __provider: 'claude' };

const buildProject = (overrides: Partial<Project> = {}): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'repo',
  isStarred: false,
  sessions: [session, otherSession],
  sessionMeta: { hasMore: false, total: 2 },
  ...overrides,
});

const renderProjectsState = async () => {
  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');

  return renderHook(({ sessionId }: { sessionId?: string }) =>
    useProjectsState({
      sessionId,
      navigate: vi.fn(),
      subscribe: () => () => {},
      isMobile: false,
      isSessionProcessing: () => false,
    }),
    { initialProps: {} as { sessionId?: string } },
  );
};

const renderWithSelectedSession = async () => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [buildProject()] });
  const { result } = await renderProjectsState();

  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  act(() => {
    result.current.handleSessionSelect({ ...session, __projectId: 'project-1' });
  });
  assert.equal(result.current.selectedSession?.summary, 'Original title');

  return result;
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  renameSessionResponse.mockReset();
  detailsResponse.mockReset().mockResolvedValue({ ok: false });
});

afterEach(() => {
  vi.resetModules();
});

const details = (summary: string, project = buildProject()) => ({
  ok: true, json: async () => ({ data: { summary, provider: 'opencode', project, createdAt: '2026-01-01' } }),
});

async function renderRoute(sessions: ProjectSession[] = []) {
  const project = buildProject({ sessions });
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [project] });
  const { result, rerender } = await renderProjectsState();
  await waitFor(() => assert.equal(result.current.projects.length, 1));
  const pick = (session: ProjectSession) => {
    act(() => result.current.handleSessionSelect(session, project));
    rerender({ sessionId: session.id });
  };
  return { result, rerender, pick };
}

test('a titled off-page selection survives an empty page hit, provider correction and re-selection', async () => {
  const { result, pick } = await renderRoute();
  pick({ id: 'old', summary: 'MR31559004', __provider: 'opencode', __projectId: 'project-1' });
  assert.equal(result.current.selectedSession?.summary, 'MR31559004');
  const row: ProjectSession = { id: 'old', summary: '', __provider: 'pi' };
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [buildProject({ sessions: [row] })] });
  await act(async () => result.current.refreshProjectsSilently());
  assert.equal(result.current.selectedSession?.summary, 'MR31559004');
  assert.equal(result.current.selectedSession?.__provider, 'pi');
  assert.equal(result.current.projects[0].sessions?.[0].summary, 'MR31559004');
  pick(row);
  assert.equal(result.current.selectedSession?.summary, 'MR31559004');
  assert.equal(detailsResponse.mock.calls.length, 0);
});

test.each([true, false])('a placeholder with a matching URL hydrates once (on page: %s)', async (onPage) => {
  const placeholder: ProjectSession = { id: 'old', summary: ' ', __provider: 'opencode' };
  const { result, pick } = await renderRoute(onPage ? [placeholder] : []);
  detailsResponse.mockResolvedValue(details('Recovered title'));
  pick({ ...placeholder, __searchTargetSnippet: 'one-shot' });
  await act(async () => {});
  assert.deepEqual(detailsResponse.mock.calls, [['old']]);
  assert.equal(result.current.selectedSession?.summary, 'Recovered title');
  assert.equal(result.current.selectedSession?.createdAt, '2026-01-01');
  assert.equal(result.current.selectedSession?.__searchTargetSnippet, undefined);
});

test('a truly unnamed session only looks up once, and a name alone needs no lookup', async () => {
  const { result, pick } = await renderRoute();
  detailsResponse.mockResolvedValue(details(''));
  pick({ id: 'new' });
  await act(async () => result.current.refreshProjectsSilently());
  assert.equal(result.current.selectedSession?.summary, '');
  pick({ id: 'named', name: 'Local title', __projectId: 'project-1' });
  assert.deepEqual(detailsResponse.mock.calls, [['new']]);
});

test('neither delayed details nor an older project snapshot undo a confirmed rename', async () => {
  const { result, pick } = await renderRoute();
  let resolveDetails!: (response: ReturnType<typeof details>) => void;
  detailsResponse.mockImplementationOnce(() => new Promise(resolve => { resolveDetails = resolve; }));
  pick({ id: 'old', __provider: 'opencode' });
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  projectsResponse.mockImplementationOnce(async () => {
    await wait;
    return { ok: true, json: async () => [buildProject({ sessions: [{ id: 'old', summary: 'Stale' }] })] };
  });
  const refresh = result.current.refreshProjectsSilently();
  renameSessionResponse.mockResolvedValue({ ok: true });
  await act(async () => { await result.current.renameSession('old', 'Edited'); });
  await act(async () => { resolveDetails(details('Outdated')); });
  assert.equal(result.current.selectedSession?.summary, 'Edited');
  await act(async () => { release(); await refresh; });
  assert.equal(result.current.selectedSession?.summary, 'Edited');
  assert.equal(result.current.projects[0].sessions?.[0].summary, 'Edited');
});

test('a titled selection still resolves an owner absent from the sidebar', async () => {
  const { result, rerender } = await renderRoute();
  detailsResponse.mockResolvedValue(details('Old title', buildProject({ projectId: 'unlisted' })));
  act(() => result.current.handleSessionSelect({ id: 'old', summary: 'Clicked title', __projectId: 'unlisted' }));
  rerender({ sessionId: 'old' });
  await act(async () => {});
  assert.equal(result.current.selectedProject?.projectId, 'unlisted');
  assert.equal(result.current.selectedSession?.summary, 'Clicked title');
});

test('a deep link resolves the owner and ignores stale lookups across A → B → A', async () => {
  const { result, rerender } = await renderRoute([session]);
  let release!: (response: ReturnType<typeof details>) => void;
  detailsResponse.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  rerender({ sessionId: 'old' });
  rerender({ sessionId: session.id });
  assert.equal(result.current.selectedSession?.summary, session.summary);
  detailsResponse.mockResolvedValue(details('Current title', buildProject({ projectId: 'other' })));
  rerender({ sessionId: 'old' });
  await act(async () => {});
  assert.equal(result.current.selectedProject?.projectId, 'other');
  await act(async () => { release(details('Outdated')); });
  assert.equal(result.current.selectedProject?.projectId, 'other');
  assert.equal(result.current.selectedSession?.summary, 'Current title');
  assert.deepEqual(detailsResponse.mock.calls, [['old'], ['old']]);
});

test('a confirmed rename updates the selected session and its sidebar row in place', async () => {
  renameSessionResponse.mockResolvedValue({ ok: true, json: async () => ({}) });
  const result = await renderWithSelectedSession();
  const untouchedProjectsBefore = result.current.projects;

  let renamed: boolean | undefined;
  await act(async () => {
    renamed = await result.current.renameSession('session-1', '  Renamed from header  ');
  });

  assert.equal(renamed, true);
  assert.deepEqual(renameSessionResponse.mock.calls, [['session-1', 'Renamed from header']]);
  assert.equal(result.current.selectedSession?.summary, 'Renamed from header');
  assert.deepEqual(
    result.current.projects[0].sessions?.map((row) => row.summary),
    ['Renamed from header', 'Untouched'],
  );
  // No refetch is needed for the header to catch up.
  assert.equal(projectsResponse.mock.calls.length, 1);
  assert.notEqual(result.current.projects, untouchedProjectsBefore);
});

test('a rename the backend refuses leaves both copies alone and reports false', async () => {
  renameSessionResponse.mockResolvedValue({ ok: false, status: 400 });
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  const result = await renderWithSelectedSession();
  const projectsBefore = result.current.projects;
  const selectedBefore = result.current.selectedSession;

  let renamed: boolean | undefined;
  await act(async () => {
    renamed = await result.current.renameSession('session-1', 'Refused');
  });

  assert.equal(renamed, false);
  assert.equal(result.current.projects, projectsBefore);
  assert.equal(result.current.selectedSession, selectedBefore);
  assert.equal(consoleError.mock.calls.length, 1);
});

test('a blank title is rejected before any request is made', async () => {
  const result = await renderWithSelectedSession();

  let renamed: boolean | undefined;
  await act(async () => {
    renamed = await result.current.renameSession('session-1', '   ');
  });

  assert.equal(renamed, false);
  assert.equal(renameSessionResponse.mock.calls.length, 0);
  assert.equal(result.current.selectedSession?.summary, 'Original title');
});

test('a rename leaves the one-shot search jump target behind', async () => {
  // The chat re-reads `__searchTargetSnippet` off every new `selectedSession`
  // identity, so carrying it over would scroll back to the matched message.
  renameSessionResponse.mockResolvedValue({ ok: true, json: async () => ({}) });
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [buildProject()] });
  const { result } = await renderProjectsState();
  await waitFor(() => {
    assert.equal(result.current.projects.length, 1);
  });
  act(() => {
    result.current.handleSessionSelect({
      ...session,
      __projectId: 'project-1',
      __searchTargetSnippet: 'matched text',
      __searchTargetTimestamp: '2026-09-22T10:00:00.000Z',
    });
  });
  assert.equal(result.current.selectedSession?.__searchTargetSnippet, 'matched text');

  await act(async () => {
    await result.current.renameSession('session-1', 'Renamed after search');
  });

  assert.equal(result.current.selectedSession?.summary, 'Renamed after search');
  assert.equal('__searchTargetSnippet' in (result.current.selectedSession ?? {}), false);
  assert.equal('__searchTargetTimestamp' in (result.current.selectedSession ?? {}), false);
  assert.equal(result.current.selectedSession?.__provider, 'claude');
});

test('renaming a session other than the selected one leaves the selection untouched', async () => {
  renameSessionResponse.mockResolvedValue({ ok: true, json: async () => ({}) });
  const result = await renderWithSelectedSession();
  const selectedBefore = result.current.selectedSession;

  await act(async () => {
    await result.current.renameSession('session-2', 'Other renamed');
  });

  assert.equal(result.current.selectedSession, selectedBefore);
  assert.equal(result.current.projects[0].sessions?.[1].summary, 'Other renamed');
});

test('renaming an assistant session A -> B -> A clears rozTitleOverride back to A', async () => {
  renameSessionResponse.mockResolvedValue({ ok: true, json: async () => ({}) });
  projectsResponse.mockResolvedValue({ ok: true, json: async () => [buildProject()] });

  const rozSelection = {
    project: {
      projectId: 'assistant-project',
      path: '/roz',
      fullPath: '/roz',
      displayName: 'Assistant',
      isStarred: false,
      sessions: [],
    },
    session: {
      id: 'assistant-session-1',
      summary: 'Title A',
      __provider: 'pi' as const,
    },
  };

  const { useProjectsState } = await import('@/modules/project-workspace/hooks/useProjectsState');
  const { result } = renderHook(() =>
    useProjectsState({
      sessionId: 'assistant-session-1',
      rozSelection,
      navigate: vi.fn(),
      subscribe: () => () => {},
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );

  await waitFor(() => {
    assert.equal(result.current.selectedSession?.summary, 'Title A');
  });

  await act(async () => {
    assert.equal(await result.current.renameSession('assistant-session-1', 'Title B'), true);
  });
  assert.equal(result.current.selectedSession?.summary, 'Title B');

  // Renaming back to the original title while rozSelection still holds 'Title A'
  // must clear the local override instead of leaving 'Title B' stuck in the header.
  await act(async () => {
    assert.equal(await result.current.renameSession('assistant-session-1', 'Title A'), true);
  });
  assert.equal(result.current.selectedSession?.summary, 'Title A');
});
