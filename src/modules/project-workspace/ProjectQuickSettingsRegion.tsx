import { memo, useCallback } from 'react';

import { usePaletteOps } from '@/modules/command-palette';
import { QuickSettingsPanel } from '@/modules/quick-settings-panel';
import { useProjectCommandState } from '@/modules/project-workspace/context/ProjectsStateContext';
import { useWorkspaceHost } from '@/shared/context/WorkspaceHostContext';
import type { SlashCommand } from '@/shared/types';

/** Rendered by ProjectWorkspaceShell to bind this module's project state and the chat composer to the quick-settings-panel module. */
function ProjectQuickSettingsRegion() {
  const { selectedProject, setActiveTab } = useProjectCommandState();
  const workspaceHost = useWorkspaceHost();
  const paletteOps = usePaletteOps();
  const effectiveSetActiveTab = workspaceHost.setActiveTab ?? setActiveTab;

  // A picked command belongs in the chat composer, which only accepts focus
  // while the Chat tab is showing.
  const handleInsertCommand = useCallback((command: SlashCommand) => {
    effectiveSetActiveTab('chat');
    paletteOps.insertComposerText(`${command.name} `);
  }, [effectiveSetActiveTab, paletteOps]);

  return (
    <QuickSettingsPanel
      selectedProject={selectedProject}
      onInsertCommand={handleInsertCommand}
    />
  );
}

export default memo(ProjectQuickSettingsRegion);
