import { memo } from 'react';

import { useProjectCommandState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { CommandPalette } from '@/modules/command-palette';
import { useWorkspaceHost } from '@/shared/context/WorkspaceHostContext';

/** Rendered by ProjectWorkspaceShell to bind this module's project state to the command-palette module. */
function ProjectCommandPalette() {
  const {
    selectedProject,
    handleNewSession,
    openSettings,
    setActiveTab,
  } = useProjectCommandState();
  const workspaceHost = useWorkspaceHost();
  const isAssistantHost = workspaceHost.mode === 'assistant';

  return (
    <CommandPalette
      selectedProject={selectedProject}
      onStartNewChat={isAssistantHost ? undefined : handleNewSession}
      onOpenSettings={openSettings}
      onShowTab={workspaceHost.setActiveTab ?? setActiveTab}
    />
  );
}

export default memo(ProjectCommandPalette);
