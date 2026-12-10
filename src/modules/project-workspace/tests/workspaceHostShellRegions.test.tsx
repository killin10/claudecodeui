import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ProjectCommandPalette from '@/modules/project-workspace/ProjectCommandPalette';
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

vi.mock('@/modules/project-workspace/context/ProjectsStateContext', () => ({
  useProjectCommandState: () => projectCommandState,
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
});
