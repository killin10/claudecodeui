import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
import ProjectMainRegion from '@/modules/project-workspace/ProjectMainRegion';
import ProjectQuickSettingsRegion from '@/modules/project-workspace/ProjectQuickSettingsRegion';
import { WorkspaceHostContext } from '@/shared/context/WorkspaceHostContext';
import type { AppTab, Project, SlashCommand } from '@/shared/types';

const projectCommandState = vi.hoisted(() => ({
  selectedProject: {
    projectId: 'assistant-project',
    path: '/assistant',
    fullPath: '/assistant',
    displayName: 'Assistant',
  } as Project,
  handleNewSession: vi.fn(),
  openSettings: vi.fn(),
  setActiveTab: vi.fn(),
}));

const paletteOps = vi.hoisted(() => ({
  insertComposerText: vi.fn(),
}));

const projectMainState = vi.hoisted(() => ({
  selectedProject: {
    projectId: 'assistant-project',
    path: '/assistant',
    fullPath: '/assistant',
    displayName: 'Assistant',
  } as Project,
  selectedSession: null,
  activeTab: 'chat' as AppTab,
  setActiveTab: vi.fn(),
  setSidebarOpen: vi.fn(),
  isLoadingProjects: false,
  openSettings: vi.fn(),
  externalMessageUpdate: 0,
  newSessionTrigger: 0,
  registerOptimisticSession: vi.fn(),
  handleProjectSelect: vi.fn(),
  handleNewSession: vi.fn(),
  refreshProjectsSilently: vi.fn(async () => {}),
  renameSession: vi.fn(async () => true),
  routeSessionId: null,
}));

const workspaceMainProps = vi.hoisted(() => ({
  latest: null as { onNewSession?: (project: Project) => void } | null,
}));

vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectCommandState: () => projectCommandState,
  useProjectMainState: () => projectMainState,
}));

vi.mock('@/modules/project-workspace/hooks/useWorkspaceRouteMode', () => ({
  useWorkspaceRouteMode: () => ({ isSchedules: false, isAssistantConversation: true }),
}));

vi.mock('@/modules/project-workspace/WorkspaceMain', () => ({
  default: (props: { onNewSession?: (project: Project) => void }) => {
    workspaceMainProps.latest = props;
    return <div data-testid="workspace-main" />;
  },
}));

vi.mock('@/modules/personal-agent', () => ({
  AssistantPage: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="assistant-page">{children}</div>
  ),
}));

vi.mock('@/modules/schedules', () => ({
  SchedulesPage: () => <div data-testid="schedules-page" />,
}));

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => paletteOps,
  CommandPalette: ({
    selectedProject,
    onStartNewChat,
    onShowTab,
  }: {
    selectedProject: Project | null;
    onStartNewChat?: (project: Project) => void;
    onShowTab?: (tab: AppTab) => void;
  }) => (
    <div>
      <button
        type="button"
        disabled={!selectedProject || !onStartNewChat}
        onClick={() => {
          if (selectedProject && onStartNewChat) onStartNewChat(selectedProject);
        }}
      >
        Start New Chat
      </button>
      <button type="button" onClick={() => onShowTab?.('files')}>
        Show Files Tab
      </button>
    </div>
  ),
}));

vi.mock('@/modules/quick-settings-panel', () => ({
  QuickSettingsPanel: ({
    onInsertCommand,
  }: {
    onInsertCommand?: (command: SlashCommand) => void;
  }) => (
    <button
      type="button"
      onClick={() => onInsertCommand?.({ name: '/review', description: 'Review code' })}
    >
      Insert Command
    </button>
  ),
}));

describe('WorkspaceHostContext integration for shell regions', () => {
  beforeEach(() => {
    projectCommandState.handleNewSession.mockReset();
    projectCommandState.openSettings.mockReset();
    projectCommandState.setActiveTab.mockReset();
    projectMainState.handleNewSession.mockReset();
    workspaceMainProps.latest = null;
    paletteOps.insertComposerText.mockReset();
  });

  it('ProjectQuickSettingsRegion switches to chat via WorkspaceHostContext.setActiveTab on /assistant', () => {
    const setHostTab = vi.fn();

    render(
      <WorkspaceHostContext.Provider value={{ mode: 'assistant', activeTab: 'files', setActiveTab: setHostTab }}>
        <ProjectQuickSettingsRegion />
      </WorkspaceHostContext.Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Insert Command' }));

    expect(setHostTab).toHaveBeenCalledWith('chat');
    expect(projectCommandState.setActiveTab).not.toHaveBeenCalled();
    expect(paletteOps.insertComposerText).toHaveBeenCalledWith('/review ');
  });

  it('ProjectCommandPalette uses WorkspaceHostContext.setActiveTab and disables Start New Chat on /assistant', () => {
    const setHostTab = vi.fn();

    render(
      <WorkspaceHostContext.Provider value={{ mode: 'assistant', activeTab: 'chat', setActiveTab: setHostTab }}>
        <ProjectCommandPalette />
      </WorkspaceHostContext.Provider>,
    );

    const startNewChatButton = screen.getByRole('button', { name: 'Start New Chat' }) as HTMLButtonElement;
    expect(startNewChatButton.disabled).toBe(true);
    fireEvent.click(startNewChatButton);
    expect(projectCommandState.handleNewSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Show Files Tab' }));
    expect(setHostTab).toHaveBeenCalledWith('files');
    expect(projectCommandState.setActiveTab).not.toHaveBeenCalled();
  });

  it('ProjectCommandPalette delegates to ProjectsStateContext in ordinary project mode', () => {
    render(
      <WorkspaceHostContext.Provider value={{ mode: 'project' }}>
        <ProjectCommandPalette />
      </WorkspaceHostContext.Provider>,
    );

    const startNewChatButton = screen.getByRole('button', { name: 'Start New Chat' }) as HTMLButtonElement;
    expect(startNewChatButton.disabled).toBe(false);
    fireEvent.click(startNewChatButton);
    expect(projectCommandState.handleNewSession).toHaveBeenCalledWith(projectCommandState.selectedProject);

    fireEvent.click(screen.getByRole('button', { name: 'Show Files Tab' }));
    expect(projectCommandState.setActiveTab).toHaveBeenCalledWith('files');
  });

  it('ProjectMainRegion omits onNewSession in Personal Agent mode so quotes stay inside the assistant conversation', () => {
    render(
      <WorkspaceHostContext.Provider value={{ mode: 'assistant', activeTab: 'chat' }}>
        <ProjectMainRegion
          assistant={{
            id: 'assistant-session',
            ready: true,
            error: '',
            execution: { provider: 'claude', model: 'sonnet', effort: '', permissionMode: 'default' },
            retry: vi.fn(),
          } as never}
          isMobile={false}
          ws={null}
          sendMessage={vi.fn()}
          navigate={vi.fn()}
        />
      </WorkspaceHostContext.Provider>,
    );

    expect(screen.getByTestId('assistant-page')).toBeTruthy();
    expect(workspaceMainProps.latest?.onNewSession).toBeUndefined();
  });

  it('ProjectMainRegion forwards handleNewSession in ordinary project mode', () => {
    render(
      <WorkspaceHostContext.Provider value={{ mode: 'project' }}>
        <ProjectMainRegion
          isMobile={false}
          ws={null}
          sendMessage={vi.fn()}
          navigate={vi.fn()}
        />
      </WorkspaceHostContext.Provider>,
    );

    expect(workspaceMainProps.latest?.onNewSession).toBe(projectMainState.handleNewSession);
  });
});
