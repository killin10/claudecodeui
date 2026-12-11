import assert from 'node:assert/strict';

import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, test, vi } from 'vitest';

import ProjectWorkspaceRoute from '@/modules/project-workspace/ProjectWorkspaceRoute';
import type { Project, ProjectSession } from '@/shared/types';

function Pass({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

const projectsList: Project[] = [
  {
    projectId: 'project-1',
    path: '/repo-1',
    fullPath: '/repo-1',
    displayName: 'Alpha Repo',
    isStarred: false,
    sessions: [],
    sessionMeta: { hasMore: false, total: 0 },
  },
  {
    projectId: 'project-2',
    path: '/repo-2',
    fullPath: '/repo-2',
    displayName: 'Beta Repo',
    isStarred: false,
    sessions: [],
    sessionMeta: { hasMore: false, total: 0 },
  },
];

const assistantProject: Project = {
  projectId: 'assistant-private-project',
  path: '/private-assistant',
  fullPath: '/private-assistant',
  displayName: 'Private Assistant Workspace',
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
};

const assistantSession: ProjectSession = {
  id: 'assistant-private-session',
  summary: 'Personal Assistant',
  __provider: 'codex',
  __projectId: assistantProject.projectId,
};

vi.mock('@/shared/api', () => ({
  api: {
    projects: async () => new Response(JSON.stringify(projectsList), { status: 200 }),
    projectTaskmaster: async () => new Response(null, { status: 404 }),
    sessionDetails: async () => new Response(null, { status: 404 }),
    projectSessions: async () => new Response(null, { status: 404 }),
  },
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    ws: null,
    sendMessage: () => {},
    subscribe: () => () => {},
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  SessionProtectionProvider: Pass,
  useSessionProtectionActions: () => ({
    isSessionProcessing: () => false,
  }),
}));

vi.mock('@/modules/command-palette', () => ({
  PaletteOpsProvider: Pass,
}));

vi.mock('@/shared/hooks/useDeviceSettings', () => ({
  useDeviceSettings: () => ({ isMobile: false }),
}));

vi.mock('@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset', () => ({
  useVisualViewportKeyboardOffset: () => {},
}));

vi.mock('@/modules/personal-agent', () => ({
  AssistantPresenceProvider: Pass,
  useAssistantSession: (open: boolean) => ({
    id: open ? assistantSession.id : '',
    selection: open ? { project: assistantProject, session: assistantSession } : undefined,
    ready: open,
    error: '',
    execution: undefined,
    retry: () => {},
  }),
  AssistantPage: ({ children }: { children: ReactNode }) => (
    <div data-testid="assistant-page">{children}</div>
  ),
}));

vi.mock('@/modules/project-workspace/controllers/ProjectEffects', () => ({
  default: () => null,
}));

vi.mock('@/modules/project-workspace/ProjectCommandPalette', () => ({
  default: () => null,
}));

vi.mock('@/modules/project-workspace/ProjectQuickSettingsRegion', () => ({
  default: () => null,
}));

vi.mock('@/modules/project-workspace/ProjectSidebarRegion', () => ({
  default: function MockSidebar() {
    const navigate = useNavigate();
    return (
      <nav aria-label="Workspace nav">
        <button type="button" onClick={() => navigate('/')}>Go home</button>
        <button type="button" onClick={() => navigate('/assistant')}>Go assistant</button>
      </nav>
    );
  },
}));

vi.mock('@/modules/project-workspace/WorkspaceMain', () => ({
  default: function MockWorkspaceMain({
    selectedProject,
    selectedSession,
  }: {
    selectedProject: Project | null;
    selectedSession: ProjectSession | null;
  }) {
    return (
      <main data-testid="workspace-main">
        <span data-testid="selected-project">{selectedProject?.projectId ?? 'none'}</span>
        <span data-testid="selected-session">{selectedSession?.id ?? 'none'}</span>
      </main>
    );
  },
}));

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.clearAllMocks();
});

test('navigating from / to /assistant and back to / does not leak the private assistant workspace or session', async () => {
  render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="/*" element={<ProjectWorkspaceRoute />} />
      </Routes>
    </MemoryRouter>,
  );

  await waitFor(() => {
    assert.equal(screen.getByTestId('selected-project').textContent, 'none');
    assert.equal(screen.getByTestId('selected-session').textContent, 'none');
  });

  fireEvent.click(screen.getByRole('button', { name: 'Go assistant' }));
  await waitFor(() => {
    assert.ok(screen.getByTestId('assistant-page'));
    assert.equal(screen.getByTestId('selected-project').textContent, assistantProject.projectId);
    assert.equal(screen.getByTestId('selected-session').textContent, assistantSession.id);
  });

  fireEvent.click(screen.getByRole('button', { name: 'Go home' }));
  await waitFor(() => {
    assert.equal(screen.queryByTestId('assistant-page'), null);
    assert.equal(screen.getByTestId('selected-project').textContent, 'none');
    assert.equal(screen.getByTestId('selected-session').textContent, 'none');
  });
});
