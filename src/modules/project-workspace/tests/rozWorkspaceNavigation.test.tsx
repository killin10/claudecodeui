import assert from 'node:assert/strict';
import { transferableAbortController } from 'node:util';

import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import App from '@/App';
import { api } from '@/shared/api';
import { useWorkspaceEditor } from '@/modules/project-workspace/hooks/useWorkspaceEditor';
import { useProjectSidebarState } from '@/modules/project-workspace/context/ProjectsStateContext';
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

const rozProject: Project = {
  projectId: 'assistant-private-project',
  path: '/private-assistant',
  fullPath: '/private-assistant',
  displayName: 'Private Assistant Workspace',
  isStarred: false,
  sessions: [],
  sessionMeta: { hasMore: false, total: 0 },
};

let rozReady = true;
const rozSession: ProjectSession = {
  id: 'assistant-private-session',
  summary: 'Personal Assistant',
  __provider: 'codex',
  __projectId: rozProject.projectId,
};

vi.mock('@/shared/context/ThemeContext', () => ({ ThemeProvider: Pass }));
vi.mock('@/shared/context/UiPreferencesContext', () => ({ UiPreferencesProvider: Pass }));
vi.mock('@/modules/auth', () => ({ AuthProvider: Pass, ProtectedRoute: Pass }));
vi.mock('@/modules/plugins', () => ({ PluginsProvider: Pass }));
vi.mock('@/modules/task-master', () => ({ TaskMasterProvider: Pass, TasksSettingsProvider: Pass }));

vi.mock('@/shared/api', () => ({
  api: {
    projects: async () => new Response(JSON.stringify(projectsList), { status: 200 }),
    projectTaskmaster: async () => new Response(null, { status: 404 }),
    sessionDetails: async () => new Response(null, { status: 404 }),
    projectSessions: async () => new Response(null, { status: 404 }),
  },
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  WebSocketProvider: Pass,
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
  PaletteOpsProvider: Pass, usePaletteOpsRegister: () => {},
}));

vi.mock('@/shared/hooks/useDeviceSettings', () => ({
  useDeviceSettings: () => ({ isMobile: false }),
}));

vi.mock('@/modules/project-workspace/hooks/useVisualViewportKeyboardOffset', () => ({
  useVisualViewportKeyboardOffset: () => {},
}));

vi.mock('@/modules/roz', () => ({
  workspaceFiles: new Map(),
  RozPresenceProvider: Pass,
  RozReviewPage: () => <div data-testid="standalone-review" />,
  useRozSession: (open: boolean) => ({
    // The loading test leaves Roz unresolved while the ordinary project list arrives.
    id: open && rozReady ? rozSession.id : '',
    selection: open && rozReady ? { project: rozProject, session: rozSession } : undefined,
    ready: open && rozReady,
    error: '',
    execution: undefined,
    retry: () => {},
  }),
  RozPage: ({ children }: { children: ReactNode }) => (
    <div data-testid="assistant-page">{children}</div>
  ),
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
    const { sidebarOpen, setSidebarOpen, sidebarSharedProps: { projects, onProjectSelect, onNewSession, onProjectDelete } } = useProjectSidebarState();
    return (
      <nav aria-label="Workspace nav">
        <button type="button" onClick={() => navigate('/workspace')}>Workspace</button>
        {projects.map((p) => (
          <div key={p.projectId}>
            <button onClick={() => onProjectSelect(p)}>Select {p.displayName}</button>
            <button onClick={() => onNewSession(p)}>New {p.displayName} session</button>
            <button onClick={() => onProjectDelete(p.projectId)}>Delete {p.displayName}</button>
          </div>
        ))}
        <button type="button" onClick={() => navigate('/roz', { state: { rozChat: true } })}>Go assistant</button>
        <button onClick={() => setSidebarOpen(true)}>Drawer</button>
        {sidebarOpen && <span>Open drawer</span>}
      </nav>
    );
  },
}));

vi.mock('@/modules/project-workspace/WorkspaceMain', () => ({
  default: function MockWorkspaceMain({
    selectedProject,
    selectedSession, activeTab, setActiveTab,
  }: {
    activeTab: string;
    setActiveTab: (tab: string) => void;
    selectedProject: Project | null;
    selectedSession: ProjectSession | null;
  }) {
    const editor = useWorkspaceEditor({
      selectedProject, selectedSession, routeSessionId: selectedSession?.id, isMobile: false,
      isVisible: true, roz: null,
    });
    return (
      <main data-testid="workspace-main">
        <button onClick={() => {
          editor.handleFileOpen('/repo-1/test.txt');
          editor.handleUnsavedChangesChange(true);
        }}>Edit</button>
        <button onClick={() => setActiveTab('files')}>Tab {activeTab}</button>
        <span data-testid="buffer">{editor.editingFile?.path}</span>
        <span data-testid="selected-project">{selectedProject?.projectId ?? 'none'}</span>
        <span data-testid="selected-session">{selectedSession?.id ?? 'none'}</span>
      </main>
    );
  },
}));

beforeEach(() => {
  // Node's Request (used by the data router) rejects jsdom's cross-realm signal.
  vi.stubGlobal('AbortController', transferableAbortController().constructor);
  localStorage.clear();
  rozReady = true;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('routes a bookmarked task review outside the full conversation workspace', async () => {
  window.history.replaceState({}, '', '/roz/tasks/task/review?tab=diff&scope=last_commit');
  render(<App />);
  await screen.findByTestId('standalone-review');
  expect(screen.queryByTestId('workspace-main')).toBeNull();
  expect(window.location.search).toBe('?tab=diff&scope=last_commit');
});

test('returns to chat across projects and closes the drawer on repeated same-address picks', async () => {
  window.history.replaceState({}, '', '/roz');
  render(<App />);
  fireEvent.click(await screen.findByText('Tab chat'));
  expect(screen.getByText('Tab files')).toBeTruthy();
  fireEvent.click(screen.getByText('Workspace'));
  await waitFor(() => expect(window.location.pathname).toBe('/workspace'));
  fireEvent.click(screen.getByText('Go assistant'));
  await screen.findByTestId('assistant-page');
  await screen.findByText('Tab chat');
  fireEvent.click(screen.getByText('Drawer'));
  expect(screen.getByText('Open drawer')).toBeTruthy();
  fireEvent.click(screen.getByText('Go assistant'));
  await waitFor(() => expect(screen.queryByText('Open drawer')).toBeNull());
});

test('a cancelled dirty-editor transition keeps the URL, selection and mounted buffer, including leaving for Roz', async () => {
  window.history.replaceState({}, '', '/workspace');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<App />);
  fireEvent.click(await screen.findByText('Select Alpha Repo'));
  fireEvent.click(screen.getByText('Edit'));
  fireEvent.click(screen.getByText('Select Beta Repo'));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId('selected-project').textContent).toBe('project-1');
  fireEvent.click(screen.getByText('Go assistant'));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(window.location.pathname).toBe('/workspace');
  expect(screen.getByTestId('buffer').textContent).toBe('/repo-1/test.txt');
  confirm.mockReturnValue(true);
  fireEvent.click(screen.getByText('Go assistant'));
  await screen.findByTestId('assistant-page');
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(window.location.pathname).toBe('/roz');
  expect(screen.getByTestId('buffer').textContent).toBe('');
});

test('declining a project removal redirect keeps the dirty editor mounted', async () => {
  window.history.replaceState({}, '', '/workspace');
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  render(<App />);
  fireEvent.click(await screen.findByText('Select Alpha Repo'));
  fireEvent.click(screen.getByText('Edit'));
  fireEvent.click(screen.getByText('Delete Alpha Repo'));
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Select Alpha Repo')).toBeNull();
  expect(screen.getByTestId('buffer').textContent).toBe('/repo-1/test.txt');
  expect(window.location.pathname).toBe('/workspace');
});

test('home replaces itself with Roz; leaving Roz does not leak its private selection', async () => {
  window.history.replaceState({}, '', '/');
  const historyLength = window.history.length;
  render(<App />);
  await screen.findByTestId('assistant-page');
  assert.equal(window.location.pathname, '/roz');
  assert.equal(window.history.length, historyLength);
  assert.equal(screen.getByTestId('selected-project').textContent, rozProject.projectId);
  assert.equal(screen.getByTestId('selected-session').textContent, rozSession.id);

  fireEvent.click(screen.getByRole('button', { name: 'Workspace' }));
  await waitFor(() => {
    assert.equal(window.location.pathname, '/workspace');
    assert.equal(screen.queryByTestId('assistant-page'), null);
    assert.equal(screen.getByTestId('selected-project').textContent, 'none');
    assert.equal(screen.getByTestId('selected-session').textContent, 'none');
  });
});

test('a single project is auto-selected on the draft route, not while Roz is loading', async () => {
  rozReady = false;
  vi.spyOn(api, 'projects').mockResolvedValue(new Response(JSON.stringify([projectsList[0]])));
  window.history.replaceState({}, '', '/');
  render(<App />);
  await screen.findByRole('button', { name: 'Select Alpha Repo' });
  assert.equal(window.location.pathname, '/roz');
  assert.equal(screen.getByTestId('selected-project').textContent, 'none');

  fireEvent.click(screen.getByRole('button', { name: 'Workspace' }));
  await waitFor(() => assert.equal(screen.getByTestId('selected-project').textContent, projectsList[0].projectId));
});

test('selecting a project or starting a session opens its draft; deleting the current project returns to Roz', async () => {
  window.history.replaceState({}, '', '/assistant');
  render(<App />);
  await screen.findByTestId('assistant-page');
  assert.equal(window.location.pathname, '/roz');
  const assertDraft = (project: Project) => {
    assert.equal(window.location.pathname, '/workspace');
    assert.equal(screen.queryByTestId('assistant-page'), null);
    assert.equal(screen.getByTestId('selected-project').textContent, project.projectId);
    assert.equal(screen.getByTestId('selected-session').textContent, 'none');
  };
  fireEvent.click(await screen.findByRole('button', { name: 'Select Alpha Repo' }));
  assertDraft(projectsList[0]);
  fireEvent.click(screen.getByRole('button', { name: 'Go assistant' }));
  fireEvent.click(screen.getByRole('button', { name: 'New Beta Repo session' }));
  assertDraft(projectsList[1]);

  fireEvent.click(screen.getByRole('button', { name: 'Delete Beta Repo' }));
  await screen.findByTestId('assistant-page');
  assert.equal(window.location.pathname, '/roz');
  assert.equal(screen.getByTestId('selected-session').textContent, rozSession.id);
});
